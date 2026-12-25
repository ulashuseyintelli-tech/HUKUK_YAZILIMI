/**
 * Müvekkil portalı belge yüklemesi — Türkçe harfli dosya adı okunur kaydedilir. Gerçek multer / Busboy hattı; servis kaydı yakalar.
 * Ad, istemcinin gönderdiği ham baytlarla ölçülür: tarayıcı `filename` alanını UTF-8 yazar, Busboy latin1 okur.
 */
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { PortalAuthGuard } from '../portal-auth.guard';
import { PortalController } from '../portal.controller';
import { PortalService } from '../portal.service';

describe('POST /portal/documents/upload — dosya adı', () => {
  const originalRoot = process.env.HUKUK_DATA_ROOT;
  const uploadDocument = jest.fn(async (data: { fileName: string; title: string; filePath: string }) => ({ fileName: data.fileName, title: data.title }));
  let app: INestApplication;
  let root: string;
  let bucket: string;

  beforeAll(async () => {
    root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'portal-upload-name-')));
    process.env.HUKUK_DATA_ROOT = root;
    bucket = join(root, 'portal-documents', 'sentetik-buro');
    const portal = { canActivate(context: any) { context.switchToHttp().getRequest().portalUser = { clientId: 'sentetik-muvekkil', tenantId: 'sentetik-buro' }; return true; } };
    const module = await Test.createTestingModule({ controllers: [PortalController], providers: [
      { provide: PortalService, useValue: { uploadDocument } }, { provide: ClientFinancialDisclosurePortalService, useValue: {} },
    ] }).overrideGuard(PortalAuthGuard).useValue(portal).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => false }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  beforeEach(() => uploadDocument.mockClear());
  afterAll(async () => {
    await app?.close();
    if (fs.existsSync(bucket)) {
      for (const name of fs.readdirSync(bucket)) fs.unlinkSync(join(bucket, name));
      fs.rmdirSync(bucket);
      fs.rmdirSync(join(root, 'portal-documents'));
    }
    fs.rmdirSync(root);
    if (originalRoot === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = originalRoot;
  });

  /** `filename` / `filename*` parametresi ham baytlarıyla gider; `title` verilmez → başlık dosya adından gelir. */
  const upload = (parameter: Buffer) => {
    const body = Buffer.concat([
      Buffer.from('--sinir\r\nContent-Disposition: form-data; name="file"; '), parameter,
      Buffer.from('\r\nContent-Type: application/pdf\r\n\r\n%PDF-sentetik\r\n--sinir--\r\n'),
    ]);
    return http(app.getHttpServer()).post('/portal/documents/upload').set('content-type', 'multipart/form-data; boundary=sinir').send(body);
  };
  const quoted = (name: string, encoding: BufferEncoding = 'utf8') => Buffer.concat([Buffer.from('filename="'), Buffer.from(name, encoding), Buffer.from('"')]);

  it.each([
    ['Türkçe harfler (tarayıcı biçimi)', quoted('Şükrü ÇIĞ – İğdır ödeme.pdf'), 'Şükrü ÇIĞ – İğdır ödeme.pdf'],
    ['yalnız ASCII', quoted('vekalet.pdf'), 'vekalet.pdf'],
    ['gerçek latin1 ad', quoted('ödeme çizelgesi.pdf', 'latin1'), 'ödeme çizelgesi.pdf'],
    ['filename* ile gelen, zaten doğru çözülen ad', Buffer.from("filename*=UTF-8''%C5%9Fubat.pdf"), 'şubat.pdf'],
    ['filename* ile gelen, yalnız latin1 aralığında harf taşıyan ad', Buffer.from("filename*=UTF-8''%C3%B6deme.pdf"), 'ödeme.pdf'],
  ])('%s: kayıt ve başlık okunur; saklanan ad sunucunundur', async (_name, parameter, expected) => {
    const response = await upload(parameter).expect(201);
    expect(response.body).toEqual({ fileName: expected, title: expected });
    expect(basename(uploadDocument.mock.calls[0][0].filePath)).toMatch(/^portal-\d+-\d+\.pdf$/);
  });

  it('uzantı denetimi değişmez: Türkçe adlı desteklenmeyen dosya reddedilir, kayıt ve dosya oluşmaz', async () => {
    const before = fs.existsSync(bucket) ? fs.readdirSync(bucket) : [];
    await upload(quoted('ödeme şubat.html')).expect(400);
    expect(uploadDocument).not.toHaveBeenCalled();
    expect(fs.existsSync(bucket) ? fs.readdirSync(bucket) : []).toEqual(before);
  });
});
