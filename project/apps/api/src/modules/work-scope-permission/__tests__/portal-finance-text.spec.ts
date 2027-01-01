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
    'Kalan_45000.pdf', 'Alacak_45000.pdf', 'Kalan45000.pdf', 'Alacak-45000.pdf', '45000_kalan.pdf', 'Kalan_2000.pdf', '45000_kaldi.pdf', 'Kalan_777.4.pdf', 'Evrak_45000_TL.pdf', 'Dava_45000_TL.pdf', 'Dosya_250_bin.pdf', 'Dilekce_45000_EUR.pdf', 'Banka_45000_geldi.pdf', 'Evrak_20260512_45000_gonderildi.pdf',
    'Dosya_45000_kaldi.pdf', 'Kalan_miktar_2000.pdf', 'Kalan_45_000.pdf', '45_000_kaldi.pdf', '2000_daha_kaldi.pdf', 'Kalan_2025.pdf', '34_ABC_123_kalan_45000.pdf',
  ])('belge adı mali: %s', async (name) => {
    expect(await documentHidden('Evrak', name)).toBe(true);
    expect(await documentHidden(name, 'evrak.pdf')).toBe(true);
  });

  it.each([
    'Kimlik.pdf', 'Kimlik_Fotokopisi.pdf', 'VekaletnameSureti.pdf', 'Tebligat_12.05.2026.pdf', 'Tutanak-2025.11.pdf', '2025.11.14-Tutanak.pdf', 'IMG_20260512_143055.jpg', 'Scan 14.30.pdf', 'İmzaSirküleri.pdf',
    'Esas_2025-1234.pdf', 'BorcluAdresi.pdf', 'belge (2).pdf', 'TCKimlik.pdf',
    'Evrak_20260512_gonderildi.pdf', 'Evrak_20260512_143055_gonderildi.pdf', 'PTT_1234567890123_gonderi.pdf', '12345678_gonderi_barkodu.pdf', 'Alacak davası dilekçesi 20260512.pdf', 'Alacak davasi 12345.pdf',
    'AlacakDavasi_2025-1234.pdf', 'Alacak_2025-1234.pdf', 'Alacak_2026-05-12_143055.pdf', 'Alacak_Davasi_Esas_No_12345.pdf', 'Evrak_alacak_kisi_0532_111_22_33.pdf',
    '2025_kalan_isler.pdf', '2024_2025_kalan_dosyalar.pdf', 'Kalan_2025_tarihli_evrak.pdf', 'Ada_305_Parsel_1234_kaldi.pdf', '34_ABC_123_kaldi.pdf', '34ABC123_kaldi.pdf', 'Salon_305_kaldi.pdf',
  ])('belge adı mali değil: %s', async (name) => expect(await documentHidden(name, name)).toBe(false));

  it.each(['Dosyada kalan 77743 göründü, doğru mu?', 'Kalan alacağım 777.43 mü?', '45000 alacağım vardı', 'Alacak 777 olarak mı yazıldı?', '777<b>.43</b> doğru mu?', 'Kalan borç ne kadar?',
    'Kalan: 77743', 'Kalan:77743', 'Kalan = 45000', 'Alacağım: 45000', 'Alacak: 45000 olarak mı yazıldı?', 'Kalan (45000) doğru mu?', 'Kalan -45000', 'Kalan – 45000', 'Kalan45000', 'Kalanı 45000 göründü', 'Kalanım 45000 mi?',
    '45000 (kalan) doğru mu?', 'Dosya alacağım 45000', 'Belgede alacağım 45000 görünüyor', 'Evraktaki alacak 45000 mi?', '45000 dosya alacağı var', 'Kalan dosya 45000 mi?', 'Dosya 45000 alacak görünüyor', '45000 alacak kişi benim', 'Alacak davası 45000 olarak mı açıldı?',
    '45000 kaldı', '45000 kalmış', '45000 KALDI mı?', 'Geriye 45000 kaldı', '45000 daha kaldı', '45000 kalıyor', '45000 kalacak', 'Geriye kaldı: 45000', '777.4 kaldı', '2000 kaldı',
    'Kalan 777.4', 'Kalan 777,4', 'Kalan: 45000.5 mi?', 'Kalan 2000 mi?', 'Kalan 1950', 'Kalan2025', 'Kalan: 2000', 'Kalan 2000.5', '2000 kalan var', 'Alacağım 2000 mi?', '2000 alacağım var',
    "45000'i kaldı", "45000'im kaldı", '45000’i kaldı', '45000i kaldı', "2000'i kaldı", "Dosya 45000'i kaldı", 'Dosya 45000 kaldı', 'Dosya 45000 daha kaldı', 'Dosya: 45000 kalmış', 'Dosya 45 000 kaldı', 'Dosya 45000 kalan var',
    '2000 daha kaldı', '1950 daha kaldı', 'Kalan miktar 2000', 'Kalan toplam miktar: 2000', 'Kalan sadece 2000', '45 000 kaldı', '45\u00a0000 kaldı', 'Kalan 45 000', 'Kalan 1 250 000', '2 000 kaldı', "45 000'i kaldı",
    '12 AY 4500 KALDI', '12 AY 4500 kaldı', '12 ay 4500 kaldı', 'Kalan daire 45000', 'Daire 45000 kaldı', 'Ada 305 için 45000 kaldı', 'Parsel 45000 alacağım var', 'Daire 305 alacağım var', '34 ABC 123 için 45000 kaldı', '120 dk sonra 45000 kaldı', '2000 kalan dosya alacağı',
    'Evrakı alacağım, kalan 45000 mi?', 'Telefonum 0532 111 22 33, alacağım 45000', 'Kalan evrak için 0532 111 22 33 arayın, alacağım: 45000'])(
    'ileti mali: %s', async (text) => expect(await messageHidden(text)).toBe(true));

  it.each([
    'Kalan 2 evrak ne zaman hazır olur?', 'Kalan 120 gün içinde', 'Duruşma 12.05 günü saat 14.30 mu?', 'Duruşma 12.05.2026 günü', '2025/12345 esas alacak davası', 'Alacak davası 2025/12345', '2026 yılında kalan işler',
    'Randevu alacağımız gün', '12345 sayılı dosyadan kalan evrak', 'Alacaklı 12345 numaralı kişi', 'Daire 120.50 m2', 'Duruşma günü belli oldu mu?',
    'Kalan evrak için 0532 111 22 33 arayabilirsiniz', 'Kalan evrak için 05321112233 arayın', 'Kalan evrak için +90 532 111 22 33', 'Kalan evrak: 0 (212) 555 44 33', 'Kalan evrak için 532 111 22 33 arayın',
    'Randevu alacağım telefonum 0532 111 22 33', 'Randevu alacağım oda 305', 'Randevu alacağım 305 mi?', 'Belgelerimi alacağım saat 305', 'Evrakı alacak kişi 0532 111 22 33', 'Evrakı alacak kişi 305 içinde', 'Belgeleri alacak kişinin telefonu 05321112233',
    'Esas no 12345 alacak davası ne durumda?', 'Esas no: 12345 alacak davası', 'Dosya no 12345 alacak davası', 'Dosya 12345 alacak davası', 'Alacak dilekçesi 10000000146 TC ile verildi', 'Kalan evrak barkodu 1234567890123',
    "2025'ten kalan dosya", '2025’ten kalan dosya', "Kalan 2026'da biter", '2025 yılından kalan dosya', 'Kalan 2025 yılı işleri', 'Kalan 2025 dosyaları', 'Mayıs 2025 kalan işler', '31.12.2025 kalan işler', 'Kalan süre Mayıs 2026', '2025/123 kaldı mı?', 'Kalan: 2025/123',
    'Duruşmaya 120 gün kaldı', '100 saat kaldı', '150 sayfa kaldı', "Evrak 2025'te kaldı", '2 evrak kaldı', 'Esas no 12345 kaldı mı?', 'Oda 305 kaldı', '0532 111 22 33 kaldı', '305 numarada kaldım', '12345 sayılı dosya kaldı', 'Kaydı 305 kaldırın', '2025 alacak davası',
    'Kalan 150 klasör evrak var', 'Alacak davası (2025/12345)', 'Alacak davası E-12345', 'Kalan süre: 120 gün',
    'Ada 305 kaldı', 'Parsel 1234 kaldı', 'Ada 305 parsel 1234 kaldı', '1234 parsel kaldı', 'Salon 305 kaldı', 'Daire 305 kaldı', '120 dk kaldı', '120 sn kaldı', '500 m kaldı', '34 ABC 123 kaldı', '34 ABC 123 plakalı araç kaldı',
    'Kalan 2025 tarihli evrak', '2025 kalan evraklar', '2025 kalan işler', 'Duruşma 2026 kaldı', "Duruşma 2026'ya kaldı", '2026 başında kalan işler', "2025'in kalan işleri", 'Kalan 1 250 sayfa', 'Dosya 12345 kalan evrak', 'Dosya no 45000 kaldı',
  ])('ileti mali değil: %s', async (text) => expect(await messageHidden(text)).toBe(false));

  it('uzun girdide süre büyümez', async () => {
    const started = Date.now();
    for (const text of ['kalan '.repeat(20_000), '9'.repeat(100_000), `kalan ${'a '.repeat(50_000)}`, 'aB'.repeat(50_000), `kalan ${'a-'.repeat(50_000)}`, `kalan${' -('.repeat(30_000)}`,
      '123 - a '.repeat(12_000), '45000 kal '.repeat(10_000), 'kaldi '.repeat(15_000), '2025 '.repeat(20_000), '123 '.repeat(25_000), 'kalan toplam '.repeat(8_000), '34 ABC '.repeat(15_000), 'dosya 45000 '.repeat(8_000), 'evrak '.repeat(15_000), '0532 111 '.repeat(10_000), 'dosya 1/'.repeat(12_000), 'no 1-1'.repeat(15_000), `no 1${'-1'.repeat(50_000)}`]) { await messageHidden(text); await documentHidden(text, text); }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
