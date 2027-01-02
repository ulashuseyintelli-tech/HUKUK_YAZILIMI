/**
 * CodeQL js/reflected-xss (#22): takip talebi metin indirmesi kullanıcı girdisini aynen taşır.
 * Yanıt her zaman düz metin EK dosyadır; `nosniff` tarayıcının metni HTML sanmasını engeller.
 * İçerik, tür, ad ve durum kodu değişmez.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrismaService } from '@/prisma/prisma.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../../auth/guards/viewer-write-deny.guard';
import { CaseViewScopeGuard } from '../../case/case-view-scope.guard';
import { TemplateEngineController } from '../template-engine.controller';
import { DraftClientIdentityService } from '../draft-client-identity.service';
import { TemplateEngineService } from '../template-engine.service';

const CONTENT = 'TAKİP TALEBİ\nAlacaklı: <script>alert("ğ")</script> & Oğlu\n';

describe('POST /template-engine/takip-talebi/download — içerik güvenliği', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TemplateEngineController],
      providers: [
        { provide: TemplateEngineService, useValue: { generateTakipTalebi: () => ({ content: CONTENT }), withIdentityNotice: (doc: unknown) => doc, resolveDraftInterest: async (data: unknown) => data } },
        { provide: PrismaService, useValue: {} }, // adres uyarısı yalnız :caseId taşıyan uçta veritabanına bakar
        { provide: DraftClientIdentityService, useValue: { checkTypedNumbers: async (data: unknown) => data } }, // R06b S24: yalnız elle yazılan numara denetlenir
      ],
    })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(ViewerWriteDenyGuard).useValue({ canActivate: () => true })
      .overrideGuard(CaseViewScopeGuard).useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => { await app.close(); });

  const download = (body: object) => request(app.getHttpServer())
    .post('/template-engine/takip-talebi/download').send(body).buffer(true)
    .parse((res, done) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('end', () => done(null, Buffer.concat(parts)));
    });

  it('içeriği bayt bayt, aynı tür, ad, uzunluk ve durumla verir', async () => {
    const response = await download({ fileNumber: '2026-1' });
    expect(response.status).toBe(201);
    expect((response.body as Buffer).equals(Buffer.from(CONTENT, 'utf8'))).toBe(true);
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="takip-talebi-2026-1.txt"');
    expect(response.headers['content-length']).toBe(String(Buffer.byteLength(CONTENT, 'utf8')));
  });

  it('dosya numarası yoksa sabit adı kullanır', async () => {
    const response = await download({});
    expect(response.headers['content-disposition']).toBe('attachment; filename="takip-talebi-belge.txt"');
  });

  it('tarayıcının türü tahmin etmesini kapatır', async () => {
    const response = await download({ fileNumber: '2026-1' });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
});
