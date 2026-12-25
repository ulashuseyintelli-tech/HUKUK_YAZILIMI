/**
 * POST /ocr/classify-file — metni okunamayan belgede Türkçe harfli dosya adı ipucu olarak kullanılır ve yanıtta okunur görünür.
 * Gerçek multer / Busboy hattı ve gerçek kural tabanlı sınıflandırma; yalnız metin çıkarma boş döner.
 */
// Linux CI: pdf-poppler yüklenirken süreci kapatır; gerekçe ocr-controller-upload-limit.spec.ts içinde.
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); } }));
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../../auth/guards/viewer-write-deny.guard';
import { OcrController } from '../ocr.controller';
import { OcrFeedbackService } from '../ocr-feedback.service';
import { OcrService } from '../ocr.service';

describe('POST /ocr/classify-file — dosya adı ipucu', () => {
  let app: INestApplication;
  const rules = new OcrService({ get: () => undefined } as any, undefined, {} as any);
  const classifyDocument = jest.fn((text: string) => rules.classifyDocument(text));

  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: [OcrController], providers: [
      { provide: OcrService, useValue: { extractText: async () => ({ text: '', method: 'none' }), classifyDocument } },
      { provide: OcrFeedbackService, useValue: {} },
    ] }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(ViewerWriteDenyGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  beforeEach(() => classifyDocument.mockClear());
  afterAll(async () => { await app?.close(); });

  const classify = (filename: string) => http(app.getHttpServer()).post('/ocr/classify-file')
    .attach('file', Buffer.from('%PDF-sentetik'), { filename, contentType: 'application/pdf' });

  it.each([
    ['çek örneği.pdf', 'çek banka keşideci hamiline'],
    ['sözleşme.pdf', 'kira tahliye kiracı kiraya veren kira bedeli'],
    ['borç şubat.pdf', 'fatura alacak borç ödeme'],
    ['fatura.pdf', 'fatura alacak borç ödeme'],
  ])('%s: ipucu bulunur, yanıt adı olduğu gibi yazar', async (filename, hint) => {
    const response = await classify(filename).expect(201);
    expect(classifyDocument).toHaveBeenCalledWith(hint);
    expect(response.body.extractionMethod).toBe('filename-hint');
    expect(response.body.result.explanation).toContain(`Dosya adı "${filename}" üzerinden`);
  });

  it('ipucu taşımayan Türkçe ad: olağan 400', async () => {
    await classify('öğrenci şubesi.pdf').expect(400);
    expect(classifyDocument).not.toHaveBeenCalled();
  });
});
