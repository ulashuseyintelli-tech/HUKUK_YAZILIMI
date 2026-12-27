import { AiDocumentService } from './ai-document.service';

/** Soru 56-A (owner kararı 27.12.2026): kaynağı doğrulanamayan faiz tutarı hazır şablonla dışarı çıkmaz. */
describe('AiDocumentService.generateFromTemplate — faiz tutarı', () => {
  const service = new AiDocumentService({ get: () => undefined } as never);
  const variables = { dosyaNo: '1', alacakli: 'A', borclu: 'B', anaPara: '1.000,00', toplam: '1.777,43', date: '01.12.2026' };
  beforeEach(() => { jest.spyOn(service as any, 'generatePDF').mockResolvedValue(Buffer.from('%PDF-')); });

  it('tutar yazılmışsa belge üretilmez ve nedeni söylenir', async () => {
    await expect(service.generateFromTemplate('ODEME_EMRI', { ...variables, faiz: '777,43' })).rejects.toMatchObject({ response: { code: 'FAIZ_ORANI_DOGRULANMADI' } });
  });
  it('faiz tutarı sıfırsa ve faiz alanı olmayan şablonda belge üretilir', async () => {
    expect((await service.generateFromTemplate('ODEME_EMRI', { ...variables, faiz: '0,00' })).content).toContain('Faiz: 0,00 TL');
    expect((await service.generateFromTemplate('HACIZ_MUZEKKERE', { faiz: '777,43' })).content).not.toContain('777,43');
  });
});
