/**
 * CodeQL js/reflected-xss (#21): PDF üretilemezse istem metnini taşıyan taslak düz metin olarak döner.
 * Yanıt EK dosyadır ve `nosniff` taşır; içerik, tür, ad ve durum kodu değişmez.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { AiDocumentService } from './ai-document.service';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';

describe('POST /ai/document/download — içerik güvenliği', () => {
  let app: INestApplication;
  const generateDocument = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AiController],
      providers: [
        { provide: AiService, useValue: {} },
        { provide: AiDocumentService, useValue: { generateDocument } },
      ],
    })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(ViewerWriteDenyGuard).useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => { await app.close(); });

  const download = () => request(app.getHttpServer())
    .post('/ai/document/download').send({ prompt: 'deneme' }).buffer(true)
    .parse((res, done) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('end', () => done(null, Buffer.concat(parts)));
    });

  it.each([
    ['PDF', { buffer: Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]), content: 'yok', mimeType: 'application/pdf', filename: 'belge.pdf' },
      Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]), 'application/pdf'],
    ['düz metin', { content: '<script>alert("ğ")</script>', mimeType: 'text/plain', filename: 'belge.txt' },
      Buffer.from('<script>alert("ğ")</script>', 'utf8'), 'text/plain; charset=utf-8'],
  ])('%s: içerik ve başlıklar aynı kalır, tür tahmini kapalıdır', async (_ad, document, bytes, contentType) => {
    generateDocument.mockResolvedValue(document);
    const response = await download();
    expect(generateDocument).toHaveBeenLastCalledWith({ prompt: 'deneme', outputFormat: 'PDF' });
    expect(response.status).toBe(201);
    expect((response.body as Buffer).equals(bytes)).toBe(true);
    expect(response.headers['content-type']).toBe(contentType);
    expect(response.headers['content-disposition']).toBe(`attachment; filename="${document.filename}"`);
    expect(response.headers['content-length']).toBe(String(bytes.length));
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
});
