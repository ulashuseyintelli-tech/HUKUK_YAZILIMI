/**
 * Yükleme ve gövde ayrıştırma sınırları, üretimle aynı HTTP platformu üzerinde.
 *  - Köşeli parantezli alan adı reddedilir (GHSA-535w-7cp7-47q4, GHSA-72gw-mp4g-v24j): `i[4294967294]` + `i[x]`
 *    eski sürümde süreci kilitliyordu; burada aynı reddi veren zararsız adlar sınanır.
 *  - Boyut sınırı ve hata yanıtları multer yükseltmesinden önceki ile aynıdır.
 *  - Sıkıştırılmış gövdeden sonra gelen fazla bayt süreci düşürmez (GHSA-27r3-jxmh-p828).
 */
import { Body, Controller, INestApplication, Module, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { UploadFileInterceptor } from '../upload-file.interceptor';

const LIMIT = 1000;

@Controller()
class UploadProbeController {
  @Post('yukle')
  @UseInterceptors(UploadFileInterceptor('file', { limits: { fileSize: LIMIT } }))
  upload(@UploadedFile() file: Express.Multer.File | undefined, @Body() body: Record<string, string>) {
    return { size: file?.size ?? null, body, ...(file && file.originalname !== 'a.pdf' ? { name: file.originalname } : {}) };
  }
}

@Module({ controllers: [UploadProbeController] })
class UploadProbeModule {}

describe('UploadFileInterceptor', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = await NestFactory.create(UploadProbeModule, new ExpressAdapter(), { logger: false });
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}/yukle`;
  });

  afterAll(async () => {
    await app?.close();
  });

  const send = async (fields: Array<[string, string]>, size = 3, fileField = 'file', fileName = 'a.pdf') => {
    const form = new FormData();
    for (const [name, value] of fields) form.append(name, value);
    form.append(fileField, new Blob([Buffer.alloc(size, 65)]), fileName);
    const response = await fetch(url, { method: 'POST', body: form });
    return { status: response.status, body: await response.json() };
  };

  it('düz alan adları ve Türkçe değerler geçer', async () => {
    expect(await send([['type', 'VEKALET'], ['title', 'İş ğüşöç']])).toEqual({
      status: 201,
      body: { size: 3, body: { type: 'VEKALET', title: 'İş ğüşöç' } },
    });
  });

  it.each(['a[b]', 'a[]', 'a[0]', 'a[b][c]'])('köşeli parantezli alan adı 400: %s', async (name) => {
    expect((await send([[name, '1']])).status).toBe(400);
  });

  it('dosya sınırın bir bayt altındaysa geçer, tam sınırda ve üstünde 413 döner', async () => {
    expect((await send([], LIMIT - 1)).status).toBe(201);
    const refused = { status: 413, body: { message: 'File too large', error: 'Payload Too Large', statusCode: 413 } };
    expect(await send([], LIMIT)).toEqual(refused);
    expect(await send([], LIMIT + 1)).toEqual(refused);
  });

  it.each([
    ['a%0Ab%0D.pdf', 'a%0Ab%0D.pdf'],
    ['a%22b.pdf', 'a%22b.pdf'],
    ['İş ğüşöç 100%.pdf', 'İş ğüşöç 100%.pdf'],
  ])('dosya adı satır sonu ya da tırnak taşımaz: %s', async (sent, received) => {
    const { body } = await send([], 3, 'file', sent);
    // multer adı latin1 okur; UTF-8'e çevirme uçların kendi işidir ve bu arayüz onu değiştirmez.
    expect(Buffer.from(body.name, 'latin1').toString('utf8')).toBe(received);
  });

  it('beklenmeyen dosya alanı 400 döner', async () => {
    expect(await send([], 3, 'baska')).toEqual({ status: 400, body: { message: 'Unexpected field', error: 'Bad Request', statusCode: 400 } });
  });

  it('bütün yükleme uçları bu arayüzü kullanır', () => {
    const root = path.resolve(__dirname, '../..');
    const direct = (fs.readdirSync(root, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__') && !file.endsWith('upload-file.interceptor.ts'))
      .filter((file) => /\b(?:File|Files|AnyFiles|FileFields)Interceptor\(/.test(fs.readFileSync(path.join(root, file), 'utf8').replace(/UploadFileInterceptor\(/g, '')));
    expect(direct).toEqual([]);
  });
});

describe('gövde ayrıştırıcı', () => {
  it('sıkıştırılmış gövdeden sonra gelen fazla bayt süreci düşürmez', () => {
    // Çökme yakalanmamış istisnadır; jest sürecinde görünmesin diye ayrı süreçte sınanır.
    const script = `
      const http = require('http'), zlib = require('zlib');
      const nest = require('module').createRequire(require.resolve('@nestjs/platform-express'));
      const app = nest('express')();
      app.use(nest('body-parser').json());
      app.post('/', (req, res) => res.json(req.body));
      const server = app.listen(0, '127.0.0.1', () => {
        const request = http.request({ port: server.address().port, host: '127.0.0.1', method: 'POST',
          headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
        request.on('error', () => {});
        request.on('response', (response) => response.resume());
        request.write(Buffer.concat([zlib.gzipSync('{"a":1}'), Buffer.alloc(16)]));
        setTimeout(() => request.write(Buffer.from('fazla')), 200);
        setTimeout(() => { console.log('AYAKTA'); process.exit(0); }, 600);
      });`;
    const result = spawnSync(process.execPath, ['-e', script], { cwd: __dirname, encoding: 'utf8', timeout: 20000 });
    expect({ status: result.status, out: result.stdout.trim() }).toEqual({ status: 0, out: 'AYAKTA' });
  });
});
