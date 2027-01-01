import { hidePortalDocumentFinance, hidePortalMessageFinance } from '../portal-finance-text';

/** S40-A — portalın büro yüzeyinde gizlenecek metni tanıyan ölçü; hiçbir müvekkile izni olmayan kişiyle ölçülür. Veri sentetiktir. */
const noGrant = { permissionGrant: { findMany: async () => [] } } as never;
const messageHidden = async (content: string) => 'contentHidden' in (await hidePortalMessageFinance(noGrant, 't', 'u', 'c', [{ content }]))[0];
const documentHidden = async (title: string, fileName: string, description: string | null = null) =>
  'contentHidden' in (await hidePortalDocumentFinance(noGrant, 't', 'u', [{ clientId: 'c', title, description, fileName }]))[0];

describe('portal mali metin ölçüsü', () => {
  it.each([
    'Hesap_Ozeti.pdf', 'hesap-ozeti.pdf', 'HesapOzeti.pdf', 'HesapÖzeti.pdf', 'hesapozeti.pdf', 'HESAPOZETI.PDF', 'Hesap.Hareketleri.pdf', 'BankaDekontu.pdf', 'GarantiDekont.pdf', 'garantidekont.pdf',
    'EFTDekontu.pdf', 'Banka_Hesap_Hareketleri.pdf', 'BankaHesapHareketleri.pdf', '12500.00.pdf', 'Evrak_777.43.pdf', 'KiraOdemesi.pdf', 'IMG_Masraf2025.jpg', 'HesapO\u0308zeti.pdf',
  ])('belge adı mali: %s', async (name) => {
    expect(await documentHidden('Evrak', name)).toBe(true);
    expect(await documentHidden(name, 'evrak.pdf')).toBe(true);
  });

  it.each([
    'Kimlik.pdf', 'Kimlik_Fotokopisi.pdf', 'VekaletnameSureti.pdf', 'Tebligat_12.05.2026.pdf', 'Tutanak-2025.11.pdf', '2025.11.14-Tutanak.pdf', 'IMG_20260512_143055.jpg', 'Scan 14.30.pdf', 'İmzaSirküleri.pdf',
    'Esas_2025-1234.pdf', 'BorcluAdresi.pdf', 'belge (2).pdf', 'TCKimlik.pdf',
  ])('belge adı mali değil: %s', async (name) => expect(await documentHidden(name, name)).toBe(false));

  it.each(['Dosyada kalan 77743 göründü, doğru mu?', 'Kalan alacağım 777.43 mü?', '45000 alacağım vardı', 'Alacak 777 olarak mı yazıldı?', '777<b>.43</b> doğru mu?', 'Kalan borç ne kadar?'])(
    'ileti mali: %s', async (text) => expect(await messageHidden(text)).toBe(true));

  it.each([
    'Kalan 2 evrak ne zaman hazır olur?', 'Kalan 120 gün içinde', 'Duruşma 12.05 günü saat 14.30 mu?', 'Duruşma 12.05.2026 günü', '2025/12345 esas alacak davası', 'Alacak davası 2025/12345', '2026 yılında kalan işler',
    'Randevu alacağımız gün', '12345 sayılı dosyadan kalan evrak', 'Alacaklı 12345 numaralı kişi', 'Daire 120.50 m2', 'Duruşma günü belli oldu mu?',
  ])('ileti mali değil: %s', async (text) => expect(await messageHidden(text)).toBe(false));

  it('uzun girdide süre büyümez', async () => {
    const started = Date.now();
    for (const text of ['kalan '.repeat(20_000), '9'.repeat(100_000), `kalan ${'a '.repeat(50_000)}`, 'aB'.repeat(50_000)]) { await messageHidden(text); await documentHidden(text, text); }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
