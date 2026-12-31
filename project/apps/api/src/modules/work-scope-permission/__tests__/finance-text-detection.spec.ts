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
    // V-2: biçim özniteliğinin değeri gibi yazılmış tutar da düz metin kanalında görünür
    '<x style="tahsilat 5.000 TL">', "<n width='5.000 TL hesabınıza yatırıldı'>", '<x class="5.000 TL">', '<x height="tahsilat">', '<x class="ödemeniz alındı">', '<x style=\'color:red;5.000 TL\'>',
    '<x style="width:5.000 TL">', '<x style="margin:0 0 5.000px TL">', '<x width="5.000">', '<x style="content:5.000,00">', '<x style="tahsilat:var">', '<x width="500" height="TL">', '500 <x class="TL">', '<x class="5.000 tl">',
    '<x class="para yatirildi hesabiniza">', '<x STYLE = "avans">',
    // Küçük harfli kısaltma, yanında sayı ya da cümle varken sınıf adı değildir
    '<x class="5000 tl">', '<x class="750 tl">', '<x class="750 para">', '<x class="tl 750">', '<x class="size 750 tl verdik">', '<x class="yedi yüz elli tl">', '<x class="para geldi">', '<x class="w-750 tl">',
    '<x class="7\u200b50 tl">', '<x class="750\u00a0tl">', '<x class="&#55;50 tl">', '<x class="750-verdik tl">', '3 <span class="tl">madde</span>', '500\n<x class="tl">',
    '<x style="scale(5.000)">', '<x style="500 euro sans">', '<x style="para-border-div">', '<x style="mso-element:para geldi">',
    'paranızın tamamı', 'paramız', 'paralarınızı', 'peşinatı aldık', 'nakit geldi', 'komisyon kesildi',
  ])('mali: %s', (text) => expect(describesFinance(text)).toBe(true));

  it.each([
    'Duruşma günü 10.11.2026 saat 10.30', 'Belgeleri büromuza getirebilirsiniz', 'Borçlu adresinde bulunamadı', 'Ödemiş İcra Dairesi', 'Borçka Adliyesi', 'Alacaklı vekili sıfatıyla',
    'Dosya numarası 2026/12345', 'Telefon 0312 000 00 00', 'Paraf edilmiş sayfa', 'Tutarlı beyan', 'Sentetik metin', 'Ödev', 'Gelecek hafta yer alacak',
    'Süreniz yarın dolar', 'İtiraz süresi dolarsa', 'Ödülünüz', 'Portal hesabınıza belge gönderdik', 'Portal hesabınız açıldı', 'Hesabınıza giriş yapabilirsiniz', '6.100 sayılı Kanun', '3 binanın tapusu',
    '15 Bingöl', 'Randevu alacağınız gün', 'Esas 2026/45000', 'T.C. kimlik', 'Paragraf 3', 'Parametre', 'Yatay hat', 'Avrupa Birliği', 'Kuruluş yıldönümünüz', 'Binlerce teşekkür', '2026 geldi, yeni yılınız kutlu olsun',
    '<p style="margin:0 0 16px;color:rgb(16,24,40)">Duruşma <strong>10.11.2026</strong></p><br/>', '<div class="tl"><h2>Bilgi</h2></div>', '3 < 5',
    '<td width="600" height="16.5" class="tl text-2xl col-6" style="width:100%;line-height:1.625;font-size:0.875rem;letter-spacing: 0.025em;opacity: 0.125;color:rgba(16, 24, 40, 0.875);background:#1000 url(x.png)">Bilgi</td>',
    '<p class="MsoNormal" style="mso-para-margin:0cm;mso-margin-top-alt:auto;margin-bottom:.0001pt;font-family:&quot;Segoe UI&quot;,Arial;font-size:12.0pt;line-height: 1.500">Duruşma</p>',
    '<table width="100%" cellpadding="0" style="border-collapse:collapse;border: 1px solid #e5e7eb"><tr><td class="para" style="padding:24px 32px;background:linear-gradient(90deg, rgb(1,20,30) 0%, hsl(210, 40%, 98.125%) 33.333%)">Bilgi</td></tr></table>',
    // K-2: Word'ün kenarlıklı paragrafı, ölçekleme, yazı tipi adı; saat, tarih ve esas numarasından sonra gelen sınıf
    '<div style=\'mso-element:para-border-div;border:none;border-bottom:solid windowtext 1.0pt;padding:0cm 0cm 1.0pt 0cm\'>Bilgi</div>', '<div style="transform:scale(1.125)">Bilgi</div>',
    '<div style="transform: scale3d(1.125, 1.125, 1)">Bilgi</div>', '<p style="font-family:Euro Sans">Bilgi</p>', '<p style="font-family:Eurostile,Arial">Bilgi</p>', 'Saat 14:30 <span class="tl">salonda</span>',
    'Duruşma 10.11.2026 <span class="para">salonda</span>', '2026/123 <b class="tl">sayılı</b>', '<td class="col-12 para">Bilgi</td>', '<p class="MsoNormal para">Bilgi</p>', '<p class="text-gray-500 mt-4 para">Bilgi</p>', '<p class="">Bilgi</p>',
    '<div style="flex: 1 1 33.333%;transition:all 0.150s cubic-bezier(0.4, 0, 0.2, 1);font:normal 14px/1.571 Tahoma,sans-serif">Bilgi</div>',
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

  // Etiket başına bütün metni ya da uzun bir diziyi yeniden okuyan arama burada dakikalar sürer
  const fill = (part: string) => part.repeat(Math.ceil(200_000 / part.length));
  it.each([
    ['etiket', fill('<x class="a">')], ['sayıdan sonra boşluk ve etiket', fill(`1${' '.repeat(500)}<x class="a">`)], ['uzun boşluk', `1${fill(' ')}<x class="tl">`], ['kapanmamış ayraç ve sınıf', fill('<x class=')],
    ['kapanmamış tırnak', `<x ${fill(' style="')}>`], ['karışık tırnak', `<x ${fill(` class="' style='`)}>`], ['kapanmamış etiketler', fill('<x style="1')], ['sınıf boşluğu', `<x class="${fill(' ')}tl">`],
    ['eşitlikten önce boşluk', `<x class${fill(' ')}>`], ['sınıf adı', `<x class="${fill('col-')}!">`], ['sınıf adları', `<x class="${fill('tl ')}">`], ['biçimde rakam', `<x style="${fill('1')}">`], ['biçimde nokta', `<x style="${fill('1.')}">`],
    ['renk', `<x style="rgb(1${fill(' ')}">`], ['renk virgülü', `<x style="${fill('rgb(1 , ')}">`], ['eğri', `<x style="cubic-bezier(${fill('1')}">`], ['eğri boşluğu', `<x style="cubic-bezier(1${fill(' ')}">`],
    ['ölçek', `<x style="${fill('scale(1.1,')}">`], ['satır yüksekliği', `<x style="line-height:${fill(' ')}">`], ['bölü', `<x style="${fill('/ ')}">`], ['yazı tipi', `<x style="1${fill(' ')}euro">`],
  ])('200.000 karakterlik metin süreyi büyütmez: %s', (_name, text) => {
    const start = Date.now();
    describesFinance(text);
    expect(Date.now() - start).toBeLessThan(2_000);
  });
});
