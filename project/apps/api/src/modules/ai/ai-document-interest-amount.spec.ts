import { AiDocumentService } from './ai-document.service';
import { DOCUMENT_TEXT_KEYS } from '../template-engine/document-text-registry';
import { paymentOrderNoticeText, type PaymentOrderPath } from '../template-engine/payment-order-notice';

const ONAYLI = new Set(DOCUMENT_TEXT_KEYS);
const SEIZURE = { dosyaNo: '1', date: '01.12.2026', muhatap: 'Sentetik', alacakli: 'A', borclu: 'B', borcMiktari: '1.000,00', borcKapsami: 'faiz ve giderler dahil' };

/** Soru 56-A (owner kararı 27.12.2026): kaynağı doğrulanamayan faiz tutarı hazır şablonla dışarı çıkmaz. */
describe('AiDocumentService.generateFromTemplate — faiz tutarı', () => {
  const service = new AiDocumentService({ get: () => undefined } as never);
  const variables = { dosyaNo: '1', alacakli: 'A', borclu: 'B', anaPara: '1.000,00', toplam: '1.777,43', date: '01.12.2026' };
  beforeEach(() => { jest.spyOn(service as any, 'generatePDF').mockResolvedValue(Buffer.from('%PDF-')); });

  it('tutar yazılmışsa belge üretilmez ve nedeni söylenir', async () => {
    await expect(service.generateFromTemplate('ODEME_EMRI', { ...variables, faiz: '777,43' })).rejects.toMatchObject({ response: { code: 'FAIZ_ORANI_DOGRULANMADI' } });
  });
  it('faiz tutarı sıfırsa ve faiz alanı olmayan şablonda belge üretilir', async () => {
    expect((await service.generateFromTemplate('ODEME_EMRI', { ...variables, faiz: '0,00', takipYolu: 'ILAMSIZ_GENEL' }, ONAYLI)).content).toContain('Faiz: 0,00 TL');
    expect((await service.generateFromTemplate('HACIZ_MUZEKKERE', { ...SEIZURE, faiz: '777,43' }, ONAYLI)).content).not.toContain('777,43');
  });
});

/** Ödeme emrinin süreleri takip yoluna göre; dosyadan üretilen ödeme emriyle aynı kaynak (payment-order-notice). */
describe('AiDocumentService.generateFromTemplate — ödeme emri süreleri', () => {
  const service = new AiDocumentService({ get: () => undefined } as never);
  const variables = { dosyaNo: '1', alacakli: 'A', borclu: 'B', anaPara: '1.000,00', faiz: '0', toplam: '1.000,00', date: '01.12.2026' };
  beforeEach(() => { jest.spyOn(service as any, 'generatePDF').mockResolvedValue(Buffer.from('%PDF-')); });

  it.each<[string, PaymentOrderPath, number[]]>([
    ['ILAMSIZ_GENEL', 'ILAMSIZ', [7]], ['KAMBIYO_CEK', 'KAMBIYO', [10, 5, 3]],
    ['IFLAS_ADI', 'IFLAS_ADI', [7]], ['IFLAS_KAMBIYO', 'IFLAS_KAMBIYO', [5]],
  ])('%s', async (takipYolu, path, beklenen) => {
    const { content } = await service.generateFromTemplate('ODEME_EMRI', { ...variables, takipYolu }, ONAYLI);
    expect(content).toContain(paymentOrderNoticeText(path));
    // S44: ihtar metni onaysızsa ya da yalnız başka yolun metni onaylıysa belge çıkmaz
    const oteki = new Set(DOCUMENT_TEXT_KEYS.filter((key) => key !== `ODEME_EMRI_${path}`));
    for (const onaylar of [undefined, oteki]) {
      await expect(service.generateFromTemplate('ODEME_EMRI', { ...variables, takipYolu }, onaylar)).rejects.toMatchObject({ response: { code: 'RESMI_METIN_ONAY_BEKLIYOR', onayBekleyenMetinler: [{ anahtar: `ODEME_EMRI_${path}` }] } });
    }
    expect([...new Set([...content.matchAll(/(\d+) gün/gi)].map((m) => Number(m[1])))]).toEqual(beklenen);
  });

  it.each([[undefined], ['BILINMEYEN'], ['ILAMSIZ_KIRA'], ['ILAMLI'], ['REHIN']])('takip yolu %s: süre tahmin edilmez, belge durur', async (takipYolu) => {
    await expect(service.generateFromTemplate('ODEME_EMRI', { ...variables, ...(takipYolu ? { takipYolu } : {}) })).rejects.toMatchObject({ response: { code: 'ODEME_EMRI_SURESI_BELIRSIZ' } });
  });
});

/** S45: rehnedileni ve malikini taşımayan taslaktan rehin / ipotek ödeme emri çıkmaz. */
describe('AiDocumentService.generateFromTemplate — rehin ve ipotek', () => {
  it.each(['REHIN_TASINIR', 'REHIN_TASINMAZ'])('%s: rehin bilgisi olmadığı için belge durur', async (takipYolu) => {
    const service = new AiDocumentService({ get: () => undefined } as never);
    const variables = { dosyaNo: '1', alacakli: 'A', borclu: 'B', anaPara: '777,43', faiz: '0', toplam: '777,43', date: '01.12.2026', takipYolu };
    await expect(service.generateFromTemplate('ODEME_EMRI', variables)).rejects.toMatchObject({ response: { code: 'REHIN_BILGISI_EKSIK' } });
  });
});

/** Doldurulmayan alan belgeye `{{alan}}` ya da boş satır olarak basılmaz. */
describe('AiDocumentService.generateFromTemplate — boş alan', () => {
  const service = new AiDocumentService({ get: () => undefined } as never);
  beforeEach(() => { jest.spyOn(service as any, 'generatePDF').mockResolvedValue(Buffer.from('%PDF-')); });

  it('bütün alanlar doluysa belge kalıntısız çıkar', async () => {
    expect((await service.generateFromTemplate('HACIZ_MUZEKKERE', SEIZURE, ONAYLI)).content).not.toMatch(/\{\{|\}\}/);
  });
  it.each([...Object.keys(SEIZURE).flatMap((key) => [[key, undefined], [key, '  ']])])('%s = %j: haciz müzekkeresi durur', async (key, value) => {
    await expect(service.generateFromTemplate('HACIZ_MUZEKKERE', { ...SEIZURE, [key as string]: value } as never, ONAYLI)).rejects.toMatchObject({ response: { code: 'SABLON_ALANI_BOS_KALDI' } });
  });
  it('tanınmayan şablon kodu içeriksiz belge üretmez', async () => {
    await expect(service.generateFromTemplate('YOK', {})).rejects.toMatchObject({ response: { code: 'SABLON_ALANI_BOS_KALDI' } });
  });
});
