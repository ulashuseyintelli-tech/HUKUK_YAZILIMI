import { DEFAULT_SPECIAL_DAYS } from '../../greeting/default-special-days';
import { defaultMessageTemplateRows } from '../../message-template/message-template-defaults';
import { describesFinance, LAWYER_APPROVED_MESSAGE_TYPES, withoutTags } from '../notification-finance-scope';

/** S34 (A) — serbest metnin para ya da mali işlem anlattığını tanıyan ölçü. */
describe('describesFinance', () => {
  it.each([
    'Tahsil edilen 5.000,00 TL', 'TAHSİLAT yapıldı', 'Ödemeniz alındı', 'ödendi', 'ÖDEMENİZ', 'Borcunuz kalmadı', 'Bakiyeniz güncellendi', 'Masraf avansı', 'faiz işledi', 'Hesap ekstreniz',
    'IBAN bilgisi', 'mahsubu yapıldı', 'Harç yatırıldı', 'EFT yapıldı', 'parayı aldık', '1.234,56 geldi', '500 TL', '500₺', '$ 750', '1250 euro', 'vekâlet ücreti', 'Teminat iadesi',
    '<b>5</b>00 <i>TL</i>', 'Tah<!-- x -->sil', '&Ouml;demeniz', '&#214;demeniz', 'O\u0308demeniz', 'tah\u200bsilat', 'tahsilat&nbsp;var',
    '5.000 liranız hesabınıza yatırıldı.', 'Hesabınıza 5.000 lirası yatırıldı.', '5.000 dolarınız hesabınıza geçti.', '250.000 liralık alacağınızın yarısı geldi.',
    'Alacağınızın 12.500 lirasını borçludan aldık.', 'Size beş bin lirayı yarın yatırıyoruz.', 'Yarın 12.500 ödüyoruz.', 'Borçlu 45.000 yatırdı, hesabınıza geçecek.',
    'Liranızı aldık', 'yüz dolar geldi', 'dolarları gönderdik', '750 euroluk', 'eurosunu', 'sterlini', '5000 TLniz', '5000 T.L.', '40 kuruşunuz', '₺ geldi', 'USD olarak', 'beş bin gönderiyoruz',
    '1,5 milyonu aldık', 'on iki bin geldi', '45.000 geldi', '45000 gönderdik', 'Hesabınıza yarın aktaracağız', 'hesabınıza geçti', 'Alacağınızın tamamı geldi', 'ödüyoruz', 'ödeyeceğiz', 'ödesin',
    'Bu ay <tahsilat 5.000 TL> var', '<tahsilat>', 'Bu ay <5.000 TL> var', '<b title="tahsilat">Bilgi</b>', 'Bilgi <!-- ödemeniz alındı -->', 'tutar < 5.000 TL >', // düz metin kanalında ayraç içi görünür
    'paranızın tamamı', 'paramız', 'paralarınızı', 'peşinatı aldık', 'nakit geldi', 'komisyon kesildi',
  ])('mali: %s', (text) => expect(describesFinance(text)).toBe(true));

  it.each([
    'Duruşma günü 10.11.2026 saat 10.30', 'Belgeleri büromuza getirebilirsiniz', 'Borçlu adresinde bulunamadı', 'Ödemiş İcra Dairesi', 'Borçka Adliyesi', 'Alacaklı vekili sıfatıyla',
    'Dosya numarası 2026/12345', 'Telefon 0312 000 00 00', 'Paraf edilmiş sayfa', 'Tutarlı beyan', 'Sentetik metin', 'Ödev', 'Gelecek hafta yer alacak',
    'Süreniz yarın dolar', 'İtiraz süresi dolarsa', 'Ödülünüz', 'Portal hesabınıza belge gönderdik', 'Portal hesabınız açıldı', 'Hesabınıza giriş yapabilirsiniz', '6.100 sayılı Kanun', '3 binanın tapusu',
    '15 Bingöl', 'Randevu alacağınız gün', 'Esas 2026/45000', 'T.C. kimlik', 'Paragraf 3', 'Parametre', 'Yatay hat', 'Avrupa Birliği', 'Kuruluş yıldönümünüz', 'Binlerce teşekkür', '2026 geldi, yeni yılınız kutlu olsun',
    '<p style="margin:0 0 16px;color:rgb(16,24,40)">Duruşma <strong>10.11.2026</strong></p><br/>', '<div class="tl"><h2>Bilgi</h2></div>', '3 < 5',
    '', null, undefined,
  ])('mali değil: %s', (text) => expect(describesFinance(text)).toBe(false));

  it('programın mali olmayan hazır metinleri ve varsayılan özel gün tebrikleri mali sayılmaz', () => {
    const finance = [...LAWYER_APPROVED_MESSAGE_TYPES, 'EXPENSE_REQUEST', 'EXPENSE_REMINDER', 'EXPENSE_ACTUAL', 'COLLECTION_INFO', 'PAYMENT_INFO', 'STATEMENT_READY', 'CLIENT_APPROVAL', 'DEBTOR_NOTICE'] as string[];
    const plain = defaultMessageTemplateRows('t').filter((row) => !finance.includes(row.category));
    expect(plain.length).toBeGreaterThan(3);
    expect(plain.filter((row) => describesFinance(row.subject, row.body)).map((row) => row.code)).toEqual([]);
    expect(DEFAULT_SPECIAL_DAYS.filter((day) => describesFinance(day.name, day.greetingMessage, day.smsMessage)).map((day) => day.name)).toEqual([]);
  });

  it('konu ya da metinden biri yeter', () => expect(describesFinance('Bilgi', 'Avansınız bitti')).toBe(true));
});

describe('withoutTags', () => {
  it('etiketi, içinde ikinci bir ayraç olsa da ilk kapanışa kadar atar; kapanmamış ayracı bırakır', () => {
    expect(withoutTags('5.0<b class="x">00</b> TL', '')).toBe('5.000 TL');
    expect(withoutTags('tahsilat<br>yapıldı', ' ')).toBe('tahsilat yapıldı');
    expect(withoutTags('a<b<c>d', '')).toBe('ad');
    expect(withoutTags('a > b < c', '')).toBe('a > b < c');
    expect(withoutTags('<>', '')).toBe('');
    expect(withoutTags('', ' ')).toBe('');
  });

  it('kapanmamış 200.000 ayraç süreyi büyütmez', () => {
    const start = Date.now();
    expect(describesFinance('<'.repeat(200_000))).toBe(false);
    expect(Date.now() - start).toBeLessThan(2_000);
  });
});
