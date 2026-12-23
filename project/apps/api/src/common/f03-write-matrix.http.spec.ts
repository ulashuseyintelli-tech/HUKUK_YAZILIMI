/**
 * K-EK-12 — varsayılan ret gerçek Nest HTTP hattında: kimlik önce, ret doğrulamadan ve işleyiciden önce, okuma aynen.
 *
 * Gerçek AppModule açılmaz (zamanlayıcı / veritabanı yok); yalnız `F03ProfileModule` ve bu dosyadaki sentetik denetleyiciler.
 * Yolların uygulamadaki gerçek uçlarla eşleşmesi `f03-write-matrix.spec.ts` dosyasında ölçülür.
 */
jest.mock('./f03-boundary', () => ({ ...jest.requireActual('./f03-boundary'), limited: true }));

import {
  Body, CanActivate, Controller, Delete, ExecutionContext, Get, Global, INestApplication, Injectable, Module, Options, Param,
  Patch, Post, Put, SetMetadata, UnauthorizedException, UseGuards, UseInterceptors, ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { IsString } from 'class-validator';
import * as request from 'supertest';
import * as policy from './f03-boundary';
import { PrismaService } from '../prisma/prisma.service';
import { F03ProfileModule } from './f03-profile.module';

const REFUSED = { code: 'F03_READ_ONLY', message: 'Bu profilde bu bölüm yalnızca okunabilir.' };
const reached = jest.fn();
const uploadStarted = jest.fn();

/** Açılış denetimi (K-EK-13) burada ölçülmez: işlev kurulu sayılır. */
@Global()
@Module({ providers: [{ provide: PrismaService, useValue: { $queryRaw: async () => [{ callable: true }] } }], exports: [PrismaService] })
class SyntheticPrismaModule {}

@Injectable()
class SyntheticLogin implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (context.switchToHttp().getRequest().headers['x-test-user']) return true;
    throw new UnauthorizedException();
  }
}

class TitleDto {
  @IsString() title!: string;
}

@Controller('tasks')
@UseGuards(SyntheticLogin)
class ListedController {
  @Get() list() { return []; }
  @Post() create(@Body() dto: TitleDto) { reached('create'); return dto; }
  @Put(':id') update(@Param('id') id: string) { reached('update'); return { id }; }
  @Delete(':id') remove() { reached('remove'); }
  @Post([':id/cancel', ':id/withdraw']) twoPaths() { reached('twoPaths'); }
}

@Controller('cases')
@UseGuards(SyntheticLogin)
class UnlistedController {
  @Get() list() { return [{ id: 'dosya' }]; }
  @Options() options() { return {}; }
  @Post() create(@Body() dto: TitleDto) { reached('create'); return dto; }
  @Patch(':id') patch() { reached('patch'); }
  @Post('yeni-eklenen-uc') brandNew() { reached('brandNew'); }
  @Post('trace') @SetMetadata('allowViewerReadOnlyPost', true) markedButTraced() { reached('markedButTraced'); }
  @Post('suggest-type') @SetMetadata('allowViewerReadOnlyPost', true) preview() { reached('preview'); return { toplam: 1 }; }
  @Post('upload')
  @UseInterceptors({ intercept: (_context, next) => { uploadStarted(); return next.handle(); } })
  upload() { reached('upload'); }
}

describe('F03 kısıtlı profil — varsayılan ret, gerçek HTTP (K-EK-12)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [SyntheticPrismaModule, F03ProfileModule],
      controllers: [ListedController, UnlistedController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.init();
  });

  beforeEach(() => { reached.mockClear(); uploadStarted.mockClear(); });
  afterEach(() => { Object.assign(policy, { limited: true }); });
  afterAll(async () => { await app?.close(); });

  type Verb = 'get' | 'head' | 'options' | 'post' | 'put' | 'patch' | 'delete';
  const call = (verb: Verb, url: string) => request(app.getHttpServer())[verb](`/api${url}`).set('x-test-user', 'sentetik');

  it.each([
    ['post', '/cases'], ['patch', '/cases/1'], ['delete', '/tasks/1'], ['post', '/cases/yeni-eklenen-uc'], ['post', '/cases/trace'],
  ] as const)('matriste olmayan uç: %s %s → 403, işleyici çalışmaz', async (verb, url) => {
    const res = await call(verb, url).send({ title: 'Sentetik' });
    expect({ status: res.status, body: res.body }).toEqual({ status: 403, body: REFUSED });
    expect(reached).not.toHaveBeenCalled();
  });

  it('kimliksiz istek önce kimlik kapısında durur (401); profil bilgisi verilmez', async () => {
    const res = await request(app.getHttpServer()).post('/api/cases').send({ title: 'Sentetik' });
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain('F03_');
  });

  it('ret, gövde doğrulamasından ve dosya yüklemesinden önce verilir', async () => {
    const invalid = await call('post', '/cases').send({ baska: 1 });
    const upload = await call('post', '/cases/upload').send({});
    expect([invalid.status, upload.status]).toEqual([403, 403]);
    expect(uploadStarted).not.toHaveBeenCalled();
  });

  it('matristeki uç çalışır; gövde doğrulaması aynen sürer', async () => {
    expect((await call('post', '/tasks').send({ title: 'Sentetik' })).status).toBe(201);
    expect((await call('put', '/tasks/1').send({})).body).toEqual({ id: '1' });
    expect(reached.mock.calls.flat()).toEqual(['create', 'update']);
    expect((await call('post', '/tasks').send({ baska: 1 })).status).toBe(400);
  });

  it('okuma fiilleri ve belgeli önizleme etkilenmez', async () => {
    expect((await call('get', '/cases')).body).toEqual([{ id: 'dosya' }]);
    expect((await call('head', '/cases')).status).toBe(200);
    expect((await call('options', '/cases')).status).toBe(200);
    expect((await call('post', '/cases/suggest-type')).body).toEqual({ toplam: 1 });
  });

  it('adres yazımı kararı değiştirmez: büyük harf, son eğik çizgi, sorgu, yöntem değiştirme başlığı', async () => {
    for (const url of ['/CASES', '/cases/', '/cases?yol=/tasks', '/cases/yeni-eklenen-uc/']) {
      expect([url, (await call('post', url).send({ title: 'Sentetik' })).status]).toEqual([url, 403]);
    }
    expect((await call('post', '/cases').set('X-HTTP-Method-Override', 'GET').send({ title: 'x' })).status).toBe(403);
    expect((await call('post', '/TASKS/').send({ title: 'Sentetik' })).status).toBe(201);
  });

  it('iki yol taşıyan işleyicinin tek yolu listedeyse uç kapalı kalır', async () => {
    expect((await call('post', '/tasks/1/cancel')).status).toBe(403);
    expect((await call('post', '/tasks/1/withdraw')).status).toBe(403);
  });

  it('profil kapalıyken aynı uçların hepsi çalışır', async () => {
    Object.assign(policy, { limited: false });
    expect((await call('post', '/cases').send({ title: 'Sentetik' })).status).toBe(201);
    expect((await call('post', '/cases').send({ baska: 1 })).status).toBe(400);
    expect((await call('delete', '/tasks/1')).status).toBe(200);
    expect((await call('post', '/cases/upload')).status).toBe(201);
    expect(reached.mock.calls.flat()).toEqual(['create', 'remove', 'upload']);
  });
});
