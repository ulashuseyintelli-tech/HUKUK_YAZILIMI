import { describesFinance } from '../notification-finance-scope';

/** S34 (A) — serbest metnin para ya da mali işlem anlattığını tanıyan ölçü. */
describe('describesFinance', () => {
  it.each([
    'Tahsil edilen 5.000,00 TL', 'TAHSİLAT yapıldı', 'Ödemeniz alındı', 'ödendi', 'ÖDEMENİZ', 'Borcunuz kalmadı', 'Bakiyeniz güncellendi', 'Masraf avansı', 'faiz işledi', 'Hesap ekstreniz',
    'IBAN bilgisi', 'mahsubu yapıldı', 'Harç yatırıldı', 'EFT yapıldı', 'parayı aldık', '1.234,56 geldi', '500 TL', '500₺', '$ 750', '1250 euro', 'vekâlet ücreti', 'Teminat iadesi',
    '<b>5</b>00 <i>TL</i>', 'Tah<!-- x -->sil', '&Ouml;demeniz', '&#214;demeniz', 'O\u0308demeniz', 'tah\u200bsilat', 'tahsilat&nbsp;var',
  ])('mali: %s', (text) => expect(describesFinance(text)).toBe(true));

  it.each([
    'Duruşma günü 10.11.2026 saat 10.30', 'Belgeleri büromuza getirebilirsiniz', 'Borçlu adresinde bulunamadı', 'Ödemiş İcra Dairesi', 'Borçka Adliyesi', 'Alacaklı vekili sıfatıyla',
    'Dosya numarası 2026/12345', 'Telefon 0312 000 00 00', 'Paraf edilmiş sayfa', 'Tutarlı beyan', 'Sentetik metin', 'Ödev', 'Gelecek hafta yer alacak', '', null, undefined,
  ])('mali değil: %s', (text) => expect(describesFinance(text)).toBe(false));

  it('konu ya da metinden biri yeter', () => expect(describesFinance('Bilgi', 'Avansınız bitti')).toBe(true));
});
