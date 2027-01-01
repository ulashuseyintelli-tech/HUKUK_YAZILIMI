import { REFERANS_SENARYOLARI, urunKaydi } from '../../interest-engine/orchestration/__tests__/faiz-referans.bridge';
import { assertDescribedPeriodMatches, describeWithInterestPeriod } from '../recorded-interest-period';
import { isInterestClaimType } from '../template-case-classification';

/**
 * İşlemiş faiz açıklamasındaki her açık gün: ya kayıtla uyumlu, ya açıkça alacağın günü, ya da belge durur (soru 28-A; K1, K2).
 * Yazım listesi, kural yazılmadan önce yazımın bir avukatça nasıl okunacağına göre hazırlandı; sonuca göre değiştirilmez.
 * {B}: faizin başlangıcı, {S}: faizin bitişi, {D}: alacağın ya da belgenin günü.
 */
const YAZIMLAR = [
  '{B} tarihinden itibaren işlemiş yasal faiz',
  "{B}'den itibaren işlemiş avans faizi",
  '{B} den itibaren işlemiş faiz',
  '{B} dan itibaren işlemiş yasal faiz',
  '{B} itibaren işlemiş faiz',
  '{B} tarihinden başlayarak işlemiş faiz',
  '{B} tarihinden takip tarihine kadar işlemiş faiz',
  "{B}'dan takip tarihine kadar işlemiş yasal faiz",
  '{B} - takip tarihi arası işlemiş faiz',
  "Vade tarihi olan {B}'dan itibaren işlemiş faiz",
  'Vade tarihinden ({B}) itibaren işlemiş faiz',
  'Temerrüt tarihi olan {B} tarihinden itibaren işlemiş faiz',
  'Temerrüt tarihinden ({B}) takip tarihine kadar işlemiş faiz',
  '{B} ihtarname tebliğ tarihinden itibaren işlemiş faiz',
  '{B} ibraz tarihinden itibaren işlemiş avans faizi',
  '{B} olan vade tarihinden itibaren işlemiş faiz',
  'İşlemiş faiz (faiz başlangıç tarihi: {B})',
  'İşlemiş faiz - başlangıç {B}',
  'İşlemiş faiz, faiz başlangıcı {B}',
  'İşlemiş faiz (Başl. {B})',
  "İşlemiş faiz ({B}'den itibaren, %24)",
  'İşlemiş faiz ({B} tarihinden itibaren yıllık %24 yasal faiz)',
  '{B} tarihinden bu yana işlemiş faiz',
  '{B} tarihinde başlayan işlemiş faiz',
  "Takip öncesi faiz ({B}'dan itibaren)",
  '{S} tarihine kadar işlemiş yasal faiz',
  "{S}'ya kadar işlemiş faiz",
  '{S} ye kadar işlemiş faiz',
  '{S} takip tarihine kadar işlemiş faiz',
  "Takip tarihi olan {S}'ya kadar işlemiş faiz",
  'Takip tarihine ({S}) kadar işlemiş faiz',
  'Takip tarihine kadar işlemiş faiz ({S})',
  '{S} tarihi itibariyle işlemiş yasal faiz',
  '{S} itibarıyla işlemiş faiz',
  '{S} tarihi itibariyle birikmiş faiz',
  '{S} takip tarihi itibariyle işlemiş faiz',
  'İşlemiş faiz ({S} itibariyle)',
  'İşlemiş faiz ({S} tarihi itibarıyla)',
  'İşlemiş faiz ({S} tarihine kadar)',
  '{S} tarihi itibari ile işlemiş faiz',
  '{S} tarihine dek işlemiş faiz',
  'Takip tarihi ({S}) itibariyle işlemiş faiz',
  '{S} tarihi itibariyle hesaplanan işlemiş faiz',
  '{B}-{S} arası işlemiş faiz',
  '{B} - {S} tarihleri arası işlemiş faiz',
  '{B} ile {S} tarihleri arasında işlemiş faiz',
  '{B} ila {S} arası işlemiş faiz',
  '{B} ve {S} tarihleri arasındaki işlemiş faiz',
  '{B} tarihinden {S} tarihine kadar işlemiş faiz',
  "{B}'den {S}'ya kadar işlemiş faiz",
  '{B} tarihi ile {S} tarihi arasında işlemiş faiz',
  'İşlemiş faiz ({B} / {S})',
  'İşlemiş faiz {B} - {S} (30 gün)',
  'İşlemiş faiz (başlangıç: {B}, bitiş: {S})',
  'Faiz başlangıç: {B} Faiz bitiş: {S}',
  '{B} tarihinden takip tarihi olan {S} tarihine kadar işlemiş faiz',
  '{B} ile {S} arası işlemiş avans faizi',
  '{D} tarihli faturanın işlemiş faizi',
  '{D} vade tarihli faturanın işlemiş faizi',
  '{D} vadeli bononun işlemiş faizi',
  '{D} keşide tarihli çekin işlemiş faizi',
  '{D} tarihli ve 123 sayılı faturanın işlemiş faizi',
  '{D} tarihli kira sözleşmesinden doğan alacağın işlemiş faizi',
  'Fatura tarihi {D} olan alacağın işlemiş faizi',
  'Ekim 2026 kirasının işlemiş faizi (ödeme günü {D})',
  '{D} tarihli faturanın {B} tarihinden itibaren işlemiş faizi',
  '{D} vadeli senedin {B} - {S} arası işlemiş faizi',
  "{D} tarihli ihtarnameye istinaden {B}'dan itibaren işlemiş faiz",
  '{D} tarihinde teslim edilen malın bedeline {B} tarihinden itibaren işlemiş faiz',
  '{D} - 31.10.2026 kira dönemine ait işlemiş faiz',
  '{D}-31.10.2026 dönemi aidat alacağının işlemiş faizi',
  "{D}'ya ait faturanın işlemiş faizi",
  '{D} tarihinden itibaren ödenmeyen kira alacağının işlemiş faizi',
  '{D} tarihine kadar ödenmesi gereken bedelin işlemiş faizi',
  '{D} düzenleme tarihli, 15.11.2026 vadeli bononun işlemiş faizi',
  '{D} günlü ilama dayalı işlemiş faiz',
  'İşlemiş faiz (fatura: {D})',
  '{D} karar tarihli ilamdaki alacağın işlemiş faizi',
  '{D} tarihli faturadan {S} tarihine kadar işlemiş faiz',
];
const AYLAR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
const BICIMLER: Array<[string, (gun: string) => string]> = [
  ['15.11.2026', (g) => g],
  ['15/11/2026', (g) => g.split('.').join('/')],
  ['15 Kasım 2026', (g) => { const [d, m, y] = g.split('.'); return `${Number(d)} ${AYLAR[Number(m) - 1]} ${y}`; }],
  ['15 KASIM 2026', (g) => { const [d, m, y] = g.split('.'); return `${Number(d)} ${AYLAR[Number(m) - 1].toLocaleUpperCase('tr-TR')} ${y}`; }],
  ['15.11.26', (g) => g.replace('.2026', '.26')],
  ['2026-11-15', (g) => g.split('.').reverse().join('-')],
];
const gun = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const TAKIP = '2026-12-15';
const KAYIT = { interestStartDate: gun('2026-11-15'), interestEndDate: gun('2026-12-15') };
/** Belge durduysa nedeni, durmadıysa belgeye yazılan satır. */
function sonuc(metin: string, row: object = KAYIT, type = 'INTEREST', takip: string | null = TAKIP): { durdu?: string; satir?: string } {
  try {
    assertDescribedPeriodMatches(metin, type, row, takip);
  } catch (e: any) {
    expect(e.response.code).toBe('ISLEMIS_FAIZ_DONEMI_CELISIYOR');
    return { durdu: e.response.message };
  }
  return { satir: describeWithInterestPeriod(metin, type, row, takip) };
}
const duran = (metinler: string[], row?: object) => metinler.filter((m) => sonuc(m, row).durdu);

describe.each(BICIMLER)('işlemiş faiz açıklaması, gün %s biçiminde', (_ad, bicim) => {
  const kur = (y: string, b = '15.11.2026', s = '15.12.2026') => y.split('{B}').join(bicim(b)).split('{S}').join(bicim(s)).split('{D}').join(bicim('01.10.2026'));

  it('79 yazım: gün kayıtla uyumluysa ya da alacağın günüyse belge durmaz', () => {
    expect(YAZIMLAR).toHaveLength(79);
    expect(duran(YAZIMLAR.map((y) => kur(y)))).toEqual([]);
  });

  it('gün kayıttaki başlangıçtan ya da bitişten başkaysa belge durur', () => {
    const celisen = YAZIMLAR.flatMap((y) => [...(y.includes('{B}') ? [kur(y, '01.11.2026')] : []), ...(y.includes('{S}') ? [kur(y, undefined, '10.12.2026')] : [])]);
    expect(celisen.filter((m) => !sonuc(m).durdu)).toEqual([]);
  });

  it('kayıtlı başlangıç bitiş diye, kayıtlı bitiş başlangıç diye yazılmışsa belge durur', () => {
    const ters = YAZIMLAR.filter((y) => /\{[BS]\}/.test(y)).map((y) => kur(y, '15.12.2026', '15.11.2026'));
    expect(ters.filter((m) => !sonuc(m).durdu)).toEqual([]);
  });

  it('açıklamanın söylediği dönem ikinci kez yazılmaz', () => {
    const iki = YAZIMLAR.filter((y) => /\{[BS]\}/.test(y)).filter((y) => {
      const ek = sonuc(kur(y)).satir!.slice(kur(y).length);
      return (y.includes('{B}') && ek.includes('15.11.2026')) || (y.includes('{S}') && ek.includes('15.12.2026'));
    });
    expect(iki).toEqual([]);
  });
});

describe('rolü yazılı olmayan ya da sessizce geçebilecek günler', () => {
  it.each([
    // tanınmayan yazım
    'İşlemiş faiz, 01.11.2026', '01.11.2026 işlemiş faiz', 'İşlemiş faiz [01.11.2026]', '01.11.2026 sonrası işlemiş faiz', '01.11.2026 itibariyle işleyen faiz', '01.10.2026 vade tarihi itibariyle işlemiş faiz',
    // "tarihli / vade / dönem" alacağı değil faizi anlatıyor ya da neyin günü olduğu yazılı değil
    '01.11.2026 tarihli işlemiş faiz', '01.11.2026 vadeli işlemiş faiz (fatura)', '01.11.2026 başlangıç tarihli fatura faizi', '01.11.2026 temerrüt tarihli alacağın işlemiş faizi', 'İşlemiş faiz (vade: 01.11.2026)',
    '01.11.2026 - 15.12.2026 dönemine ait işlemiş faiz', '01.11.2026 - 15.12.2026 dönemi için fatura alacağının işlemiş faizi', '01.11.2026 - 15.12.2026 arası kira alacağının işlemiş faizi',
    '01.11.2026 tarihinden itibaren kira alacağının işlemiş faizi', '01.11.2026 tarihinden itibaren ödenmeyen işlemiş faiz alacağı', "Fatura tarihi 01.11.2026'dan itibaren işlemiş faiz", "01.11.2026'ya ait işlemiş faiz",
    // başka bir günün belge günü olması bu günü temizlemez
    'İşlemiş faiz 01.11.2026 - 01.10.2026 tarihli fatura', '01.11.2026, 01.10.2026 tarihli faturanın işlemiş faizi', '01.10.2026 tarihli faturanın 01.11.2026 işlemiş faizi', 'Senedin 01.11.2026 işlemiş faizi', 'Fatura 01.11.2026 işlemiş faizi',
    // uyumlu bir gün, yanındaki uyumsuz günü örtmez
    '15.11.2026 tarihinden itibaren işlemiş faiz (01.11.2026)', '15.11.2026 - 15.12.2026 arası işlemiş faiz, başlangıç 01.11.2026', '01.11.2026 tarihinden önce ve 15.11.2026 tarihinden itibaren işlemiş faiz',
    // başka gün yazımları
    '01.11 - 15.12.2026 arası işlemiş faiz', '1 Kasım - 15 Aralık 2026 arası işlemiş faiz', "1 Kasım'dan itibaren işlemiş faiz", '1-15 Aralık 2026 arası işlemiş faiz', '01. 11. 2026 tarihinden itibaren işlemiş faiz', '1 Kasim 2026 dan itibaren islemis faiz',
    '1.Kasım.2026 tarihinden itibaren işlemiş faiz', '2026/11/01 tarihinden itibaren işlemiş faiz', '01.11.2026’dan itibaren işlemiş faiz', '1 Kas 2026 tarihinden itibaren işlemiş faiz',
    '1-15 Kasımlar arası, 01.11.2026 işlemiş faiz', "İşlemiş faiz (15.11.2026 - 15.12.2026'dan itibaren)",
    // takip günü
    '01.12.2026 tarihli takibe kadar işlemiş faiz', 'İşlemiş faiz (takip tarihi: 01.12.2026)', '15.11.2026 tarihli icra takibine kadar işlemiş faiz',
  ])('"%s": belge durur', (metin) => expect(sonuc(metin).durdu).toBeDefined());

  it('alacağın kendi günleri ve kayıtla uyumlu günler belgeyi durdurmaz', () => {
    expect(duran([
      '01.10.2026 ve 05.10.2026 tarihli faturaların işlemiş faizi', '01.10.2026, 05.10.2026 ve 08.10.2026 tarihli faturaların işlemiş faizi', '01.10.2026 tarihli sözleşme gereği işlemiş faiz', 'İşlemiş faiz (01.10.2026 tarihli fatura)',
      '01.10.2026 tarihine kadar ödenmeyen aidat alacağının işlemiş faizi', '01.10.2026 - 31.10.2026 dönemine ait fatura alacağının işlemiş faizi', '1-31 Ekim 2026 kira dönemine ait işlemiş faiz', 'Senet vadesi 01.10.2026 olan alacağın işlemiş faizi',
      '01.10.2026 tarihli nafaka ilamına dayalı, 15.11.2026 tarihinden takip tarihine kadar işlemiş faiz', '15.12.2026 tarihli icra takibine kadar işlemiş faiz', 'İşlemiş faiz (takip tarihi: 15.12.2026)', 'İşlemiş faiz, 15.11.2026', '15 Kasım - 15 Aralık 2026 arası işlemiş faiz',
      'Fatura no 2026/123, 10.250,50 TL alacağın %24,75 işlemiş faizi',
      // oranın değiştiği ara günler: bitişik dilimler birlikte kayıttaki dönemi söyler
      'İşlemiş faiz (15.11.2026 - 30.11.2026 %24, 01.12.2026 - 15.12.2026 %30)', 'İşlemiş faiz (15.11.2026 - 01.12.2026 ve 01.12.2026 - 15.12.2026)',
    ])).toEqual([]);
    expect(duran(['İşlemiş faiz (15.11.2026 - 20.11.2026 %24, 01.12.2026 - 15.12.2026 %30)', 'İşlemiş faiz (01.11.2026 - 30.11.2026 %24, 01.12.2026 - 15.12.2026 %30)'])).toHaveLength(2);
  });

  it('bitişi yazılı olmayan kayıtta faiz takip gününe kadardır: başka bir bitiş günü ya da takip günü bilinmiyorken yazılan bitiş durur', () => {
    const row = { interestStartDate: gun('2026-11-15') };
    expect(sonuc('15.12.2026 tarihine kadar işlemiş faiz', row).satir).toBe('15.12.2026 tarihine kadar işlemiş faiz (başlangıç: 15.11.2026)');
    expect(sonuc('01.12.2026 tarihine kadar işlemiş faiz', row).durdu).toMatch(/01\.12\.2026.*bitiş günü yazılı değil/);
    expect(sonuc('15.11.2026 tarihine kadar işlemiş faiz', row).durdu).toBeDefined();
    expect(sonuc('15.12.2026 tarihine kadar işlemiş faiz', row, 'INTEREST', null).durdu).toBeDefined();
  });

  it('başlangıcı yazılı olmayan kayıtta açıklamanın başlangıcı çelişki değildir; bitişle çelişen ya da rolü belirsiz gün durur', () => {
    const row = { interestEndDate: gun('2026-12-15') };
    expect(duran(['15.11.2026 tarihinden itibaren işlemiş faiz'], row)).toEqual([]);
    expect(duran(['15.12.2026 tarihinden itibaren işlemiş faiz', '10.12.2026 tarihine kadar işlemiş faiz', 'İşlemiş faiz, 01.11.2026'], row)).toHaveLength(3);
  });

  it('neden hangi günün uymadığını, kaydı ve yapılacak işi söyler', () => {
    const neden = (metin: string) => sonuc(metin).durdu!;
    expect(neden('01.11.2026 dan itibaren işlemiş faiz')).toBe('Belge üretilmedi: "01.11.2026 dan itibaren işlemiş faiz" kaleminde açıklama faizin başlangıcı için 01.11.2026, kayıt ise 15.11.2026 diyor. Hangi günün istendiği belli değil. Açıklamadaki günü ya da kalemin faiz gününü düzeltin; gün alacağın kendisine aitse açıklamada bunu yazın (örneğin "01.11.2026 tarihli fatura").');
    expect(neden('15.11.2026 tarihine kadar işlemiş faiz')).toContain('faizin bitişi için 15.11.2026, kayıt ise 15.12.2026 diyor; 15.11.2026 kayıtta başlangıç günüdür.');
    expect(neden('İşlemiş faiz, 1 Kasım 2026')).toContain('açıklamadaki 01.11.2026 günü kayıttaki faiz dönemiyle (15.11.2026 - 15.12.2026) uyuşmuyor ve neyin günü olduğu yazılı değil.');
    expect(neden('İşlemiş faiz (takip tarihi: 01.12.2026)')).toContain('takip günü için 01.12.2026, kayıt ise 15.12.2026 diyor');
  });
});

describe('alacağın günü olup cümlenin faizi yine o günden başlattığı ya da o günde bitirdiği yazımlar', () => {
  // {G}: belgenin günü; faiz aynı günden başlar
  const AYNI_GUNDEN = [
    '{G} vadeli senedin vadesinden itibaren işlemiş faizi', '{G} vadeli bononun vade tarihinden takip tarihine kadar işlemiş faizi', '{G} vadeli alacağa vadeden itibaren işlemiş faiz', '{G} vadeli senedin vadesini izleyen günden itibaren işlemiş faizi',
    '{G} tarihli faturanın fatura tarihinden itibaren işlemiş faizi', '{G} tarihli faturadan itibaren işlemiş faiz', '{G} tarihli faturanın tarihinden beri işlemiş faizi', '{G} tarihli senedin düzenleme tarihinden itibaren işlemiş faizi',
    '{G} ibraz tarihli çekin ibraz tarihinden itibaren işlemiş faizi', '{G} karar tarihli ilamın karar tarihinden takip tarihine kadar işlemiş faizi', '{G} tarihli ilamın karar tarihinden bu yana işlemiş faizi',
    '{G} tarihli ihtarla temerrüde düşüldüğünden bu tarihten itibaren işlemiş faiz', '{G} tarihli protokol uyarınca aynı tarihten itibaren işlemiş faiz', '{G} tarihinde teslim edilen malın bedeline teslim tarihinden itibaren işlemiş faiz',
    '{G} tarihinden itibaren ödenmeyen kira alacağına bu tarihten itibaren işlemiş faiz', '{G} vadeli senedin vade tarihi ile takip tarihi arasında işlemiş faizi', '{G} vadeli senedin vadeyi takip eden günden itibaren işlemiş faizi', '{G} tarihli taahhütnameye, belirtilen tarihten itibaren işlemiş faiz', '{G} tarihli temlik sözleşmesi tarihinden itibaren işlemiş faiz',
    'Senet vadesi {G} olup vadeden itibaren işlemiş faiz', 'Senet vadesi: {G}, bu tarihten itibaren işlemiş faiz', 'Vadesinden itibaren işlemiş faiz ({G} vadeli senet)', '{G} vadeli senedin 15.12.2026 tarihine kadar vadesinden itibaren işlemiş faizi',
    '01.10.2026 düzenleme tarihli, {G} vadeli bononun vadesinden itibaren işlemiş faizi', '01.10.2026 tarihli faturaya, {G} tarihli ihtardan itibaren işlemiş faiz',
  ];
  it('belgenin günü kayıttaki başlangıçtan başkaysa belge durur, kayıttaki başlangıçsa durmaz ve gün ikinci kez yazılmaz', () => {
    const kur = (g: string) => AYNI_GUNDEN.map((y) => y.replace('{G}', g));
    expect(kur('01.11.2026').filter((m) => !/başlangıcı için 01\.11\.2026, kayıt ise 15\.11\.2026/.test(sonuc(m).durdu ?? ''))).toEqual([]);
    expect(duran(kur('15.11.2026'))).toEqual([]);
    expect(kur('15.11.2026').filter((m) => sonuc(m).satir!.slice(m.length).includes('15.11.2026'))).toEqual([]);
  });

  it('faiz belgenin gününe kadar işletilmişse o gün bitiştir', () => {
    const kur = (g: string) => ['{G} vadeli senedin vadesine kadar işlemiş faizi', '{G} tarihli ihtar tarihine kadar işlemiş faiz', '{G} tarihli protokol gereği bu tarihe dek işlemiş faiz'].map((y) => y.replace('{G}', g));
    expect(kur('10.12.2026').filter((m) => !/bitişi için 10\.12\.2026/.test(sonuc(m).durdu ?? ''))).toEqual([]);
    expect(duran(kur('15.12.2026'))).toEqual([]);
  });

  it('faiz belgenin gününden başka, günü yazılı olmayan bir olaydan başlıyorsa gün çelişki değildir; belge kayıtlı başlangıçtan sonraysa durur', () => {
    const kur = (g: string) => ['{G} tarihli ihtarnamenin tebliğinden itibaren işlemiş faiz', '{G} tarihli faturanın vade tarihinden itibaren işlemiş faizi', '{G} düzenleme tarihli bononun vadesinden takip tarihine kadar işlemiş faizi', '{G} tarihli ilamın kesinleşme tarihinden itibaren işlemiş faizi', '{G} tarihli ihtarın tebliğini takip eden günden itibaren işlemiş faiz'].map((y) => y.replace('{G}', g));
    expect(duran(kur('01.10.2026'))).toEqual([]);
    expect(duran(kur('01.12.2026'))).toHaveLength(5);
    expect(duran(['01.12.2026 tarihli ilamdaki alacağın dava tarihinden itibaren işlemiş faizi', '01.10.2026 tarihli sözleşmeden doğan alacağın işlemiş faizi', '01.10.2026 tarihli faturadan dolayı işlemiş faiz', '01.10.2026 tarihli faturanın vade tarihinden (15.11.2026) itibaren işlemiş faizi', "01.10.2026 tarihli ihtarla verilen sürenin bitiminden 15.11.2026'dan itibaren işlemiş faiz"])).toEqual([]);
  });

  it('kira döneminin son günü kayıttaki bitişle aynıysa ve dönemin kime ait olduğu yazılı değilse belge durur', () => {
    expect(duran(['01.11.2026 - 15.12.2026 dönemi kira alacağı işlemiş faizi'])).toHaveLength(1);
    expect(duran(['01.11.2026 - 15.12.2026 dönemi kira alacağı işlemiş faizi'], { interestStartDate: gun('2026-11-15') })).toHaveLength(1);
    expect(duran(['01.10.2026 - 31.10.2026 dönemi kira alacağı işlemiş faizi', '01.11.2026 - 15.12.2026 kira dönemine ait işlemiş faiz', '01.11.2026 - 15.12.2026 dönemine ait kira alacağının işlemiş faizi', '15.11.2026 - 15.12.2026 dönemi kira alacağı işlemiş faizi'])).toEqual([]);
  });
});

it.each([
  '01 .11. 2026 tarihinden itibaren işlemiş faiz', '01,11,2026 tarihinden itibaren işlemiş faiz', '01_11_2026 tarihinden itibaren işlemiş faiz', '01\\11\\2026 tarihinden itibaren işlemiş faiz', '01112026 tarihinden itibaren işlemiş faiz',
  "Kasım 1, 2026'dan itibaren işlemiş faiz", 'Bir Kasım 2026 tarihinden itibaren işlemiş faiz', "01.11'den 15.12'ye kadar işlemiş faiz", '01.11 tarihinden itibaren işlemiş faiz', "01.10.2026 tarihli borca 15.11.2026'dan önce işlemiş faiz",
])('alışılmadık gün yazımı da okunur, "%s": belge durur', (metin) => {
  expect(sonuc(metin).durdu).toBeDefined();
  expect(sonuc(metin.replace('01112026', '15112026').replace('01', '15').replace('Kasım 1,', 'Kasım 15,').replace('Bir Kasım', 'On beş Kasım').replace("15.11.2026'dan önce", "15.12.2026'dan önce").replace('15.10.2026 tarihli', '01.10.2026 tarihli')).durdu).toBeUndefined();
});

it('alacağın gününün yaygın öteki yazımları belgeyi boşuna durdurmaz', () => {
  expect(duran([
    '01.10.2026 tarih ve 123 sayılı faturanın işlemiş faizi', '01.10.2026 tarih, 123 nolu fatura alacağının işlemiş faizi', '01.10.2026 tarih 2025/101 E. 2026/202 K. sayılı ilama dayalı işlemiş faiz', '01.10.2026 T. 123 no.lu fatura işlemiş faizi',
    '01.10.2026 keşide, 15.11.2026 vade tarihli bononun işlemiş faizi', '01.10.2026 tanzim, 15.11.2026 vade tarihli senedin işlemiş faizi', '01.10.2026 keşide ve 15.11.2026 ibraz tarihli çekin işlemiş faizi',
    "123 no'lu faturanın (01.10.2026) işlemiş faizi", 'Fatura (01.10.2026) işlemiş faizi', '10. taksit (01.10.2026) işlemiş faizi', '01.10.2026 vadesinde ödenmeyen senedin işlemiş faizi', '01.10.2026 başlangıç tarihli kira sözleşmesinden doğan alacağın işlemiş faizi',
    '2026/10-11 ayları kira alacağının işlemiş faizi', '2026/1-12 ayları aidat alacağının işlemiş faizi', '01.01.2026-31.12.2026 yılı aidat borcunun işlemiş faizi', '01.10.2026 tarihinde verilen borcun işlemiş faizi', '01.10.2026 tarihinde gönderilen paranın işlemiş faizi',
    '15/11-15/12/2026 arası işlemiş faiz', '01.10.2026 tarihli ihtarname ile temerrüde düşen borçludan 15.11.2026 tarihinden itibaren işlemiş faiz', '01.10.2026 tarihli ilamın 15.11.2026 tarihli tebliğinden itibaren işlemiş faizi',
  ])).toEqual([]);
  expect(duran(['01.11.2026 tarih ve 123 sayılı faturanın fatura tarihinden itibaren işlemiş faizi', '01.11.2026 tarih itibariyle işlemiş faiz', '01.11.2026 yılı işlemiş faiz', 'İşlemiş faiz (01.11.2026) fatura'])).toHaveLength(4);
});

it('faizi belgenin gününe "arası / sonrası / esas alınarak / başlangıcı" sözüyle bağlayan açıklama da kayıtla karşılaştırılır', () => {
  const kur = (g: string) => [
    '{G} tarihli faturaya fatura tarihi esas alınarak işlemiş faiz', '{G} tarihli fatura bedeline fatura tarihi başlangıç alınarak işlemiş faiz', '{G} vadeli senet, faiz başlangıcı vade tarihi', '{G} vadeli senedin vade-takip arası işlemiş faizi',
    '{G} vadeli senedin vade ve takip tarihleri arasındaki işlemiş faizi', '{G} tarihli faturanın fatura ile takip tarihi arasındaki işlemiş faizi', '{G} tarihli ilamın karar ile takip tarihi arasında işlemiş faizi', '{G} vadeli senedin vade sonrası işlemiş faizi',
    'Tanzim tarihi 01.10.2026, vadesi {G} olan senedin vadesinden itibaren işlemiş faizi', 'Fatura tarihi 01.10.2026, vadesi {G} olan faturanın vadesinden itibaren işlemiş faizi', 'Keşide tarihi 01.10.2026, ibraz tarihi {G} olan çekin ibraz tarihinden itibaren işlemiş faizi',
    'Çek ibraz tarihi {G}, ibraz tarihinden itibaren işlemiş faiz', '01.10.2026 tanzim {G} vade tarihli senedin vade tarihinden itibaren işlemiş faizi',
  ].map((y) => y.replace('{G}', g));
  expect(kur('01.11.2026').filter((m) => !/başlangıcı için 01\.11\.2026, kayıt ise 15\.11\.2026/.test(sonuc(m).durdu ?? ''))).toEqual([]);
  expect(duran(kur('15.11.2026'))).toEqual([]);
  expect(kur('15.11.2026').filter((m) => sonuc(m).satir!.slice(m.length).includes('15.11.2026'))).toEqual([]);
  expect(duran(['01.10.2026 tarihli ihtarnamede verilen sürenin sonundan itibaren işlemiş faiz', '01.10.2026 tarihli kredi sözleşmesinin kat tarihinden itibaren işlemiş faizi'])).toEqual([]);
});

it('adı önünde yazılı gün ("fatura tarihi 01.11.2026") takip gününe bağlanınca faizin başlangıcıdır', () => {
  const ADLAR = ['Fatura tarihi', 'İbraz tarihi', 'Çek ibraz tarihi', 'Karar tarihi', 'İlam tarihi', 'Sözleşme tarihi', 'Teslim tarihi', 'İhtarname tarihi', 'Keşide tarihi', 'Senet vade tarihi', 'Senedin vadesi', 'Vade tarihi', 'Temerrüt tarihi'];
  const kur = (g: string) => [
    ...ADLAR.flatMap((ad) => [`${ad} ${g} ile takip tarihi arasında işlemiş faiz`, `${ad} (${g}) ile takip tarihi (15.12.2026) arası işlemiş faiz`, `${ad}: ${g} - takip tarihi: 15.12.2026 arası işlemiş faiz`, `İşlemiş faiz (faiz başlangıcı: ${ad.toLocaleLowerCase('tr-TR')} ${g})`]),
    ...ADLAR.flatMap((ad) => [`${ad} ${g} ile 15.12.2026 takip tarihi arasında işlemiş faiz`, `${ad} ${g} ile icra takibi arasında işlemiş faiz`, `${ad} (${g}) ile takibin başlatıldığı tarih arasında işlemiş faiz`, `${ad} (${g})'den itibaren işlemiş faiz`, `${ad} (${g}) - 15.12.2026 arası işlemiş faiz`, `${ad} (${g}) ile 15.12.2026 tarihi arasında işlemiş faiz`, `${ad} (${g}) itibarıyla başlayan işlemiş faiz`, `${ad} ${g}, takip tarihine kadar işlemiş faiz`, `${ad} ${g}, takip tarihi 15.12.2026 arası işlemiş faiz`, `${ad} ${g}, 15.12.2026 takip tarihine kadar işlemiş faiz`, `${ad} ${g}, takibe kadar işlemiş faiz`, `${ad} ${g} baz alınarak takip tarihine kadar işlemiş faiz`, `${ad} ${g} dahil takip tarihine kadar işlemiş faiz`, `${ad} ${g} baz alınarak tarafımızdan hesaplanan işlemiş faiz`, `${ad} ${g} baz alınarak asıl alacağa işlemiş faiz`, `${ad} ${g}, takibe kadar borçludan istenen işlemiş faiz`, `${ad} ${g} ile 15.12.2026 tarihli takip arasında işlemiş faiz`, `${ad} ${g} ile icra takibi tarihi arasında işlemiş faiz`]),
    `Fatura tarihi ${g} ile takip günü arasında işlemiş faiz`, `Fatura tarihi ${g} esas alınarak işlemiş faiz`, `İbraz tarihi ${g} sonrası işlemiş faiz`, `Fatura tarihi (${g}) itibarıyla işlemeye başlayan faiz`, `Fatura tarihi ${g}, takip tarihine kadar işlemiş faiz`,
    `${g} fatura tarihi ile takip tarihi arası işlemiş faiz`, `Çekin ibraz tarihi olan ${g} ile takip tarihi arası işlemiş faiz`,
  ];
  expect(kur('01.11.2026').filter((m) => !/başlangıcı için 01\.11\.2026, kayıt ise 15\.11\.2026/.test(sonuc(m).durdu ?? ''))).toEqual([]);
  expect(duran(kur('15.11.2026'))).toEqual([]);
  expect(kur('15.11.2026').filter((m) => sonuc(m).satir!.slice(m.length).includes('15.11.2026'))).toEqual([]);
  expect(duran(['Fatura tarihi 01.10.2026 olan alacağın işlemiş faizi', '01.10.2026 tarihli cari hesap ekstresine göre işlemiş faiz', 'Fatura tarihi 01.10.2026, takip tarihi 15.12.2026 olan alacağın işlemiş faizi', 'Fatura tarihi: (01.10.2026) - işlemiş faiz', 'Fatura tarihi 01.10.2026, temerrüt tarihi ile takip tarihi arası işlemiş faiz', 'Fatura tarihi 01.10.2026, temerrüt sonrası işlemiş faiz', 'Fatura tarihi 01.10.2026, yıllık %24 oran esas alınarak işlemiş faiz', '15.11.2026 - 15.12.2026 - takip öncesi işlemiş faiz', 'Takip tarihi 15.12.2026 - takip öncesi işlemiş faiz', 'Fatura tarihi 01.10.2026 - takip öncesi işlemiş faiz', 'Fatura tarihi 01.10.2026 ve takip tarihi 15.12.2026 olan alacağın işlemiş faizi', 'Fatura tarihi 01.10.2026 - temerrütten takip tarihine kadar işlemiş faiz', 'Fatura tarihi 01.10.2026, 15.11.2026 - 15.12.2026 arası işlemiş faiz', 'Düzenleme tarihi: 01.10.2026, vade tarihi: 15.11.2026, vade tarihinden itibaren işlemiş faiz', 'İrsaliye tarihi (1 Ekim 2026) olan alacağın işlemiş faizi', 'Protokol tarihi 01.10.2026 - işlemiş faiz'])).toEqual([]);
});

it('"<gün> ile … arası": araya hangi söz girerse girsin gün aralığın ilk ucudur', () => {
  const ARA = ['icra müdürlüğüne başvuru tarihi arasında', 'icra müdürlüğüne yapılan başvuru arasında', 'icra dairesine müracaat günü arası', 'icra müdürlüğüne başvuru tarihi olan 15.12.2026 arasında', 'hesap tarihi arası', 'karar tarihi arasındaki dönem için'];
  const kur = (g: string) => ['Fatura tarihi', 'Karar tarihi', 'Senet vadesi', ''].flatMap((ad) => ARA.flatMap((ara) => [`${ad} ${g} ile ${ara} işlemiş faiz`, `${ad} (${g}) ile ${ara} işlemiş faiz`])).map((m) => m.trim());
  expect(kur('01.11.2026').filter((m) => !/başlangıcı için 01\.11\.2026, kayıt ise 15\.11\.2026/.test(sonuc(m).durdu ?? ''))).toEqual([]);
  expect(duran(kur('15.11.2026'))).toEqual([]);
  expect(kur('15.11.2026').filter((m) => sonuc(m).satir!.slice(m.length).includes('15.11.2026'))).toEqual([]);
  // Aralık başka uçtan başlıyorsa ya da "arası" kişileri anlatıyorsa gün alacağın kalır
  expect(duran([
    'Fatura tarihi 01.10.2026 ile taraflar arasındaki sözleşmeye göre işlemiş faiz', 'Fatura tarihi 01.10.2026, temerrüt tarihi ile takip tarihi arası işlemiş faiz',
    'Fatura tarihi 01.10.2026 ile belirli alacağın temerrüt ve takip tarihi arası işlemiş faizi', 'Fatura tarihi 01.10.2026 ile belirli alacağın 15.11.2026-15.12.2026 arası işlemiş faizi',
  ])).toEqual([]);
});

it('"Takip / bitiş tarihi <gün> ile … arası" aralığın başlangıcı değildir: takip ve bitiş günü kayıtla karşılaştırılır', () => {
  const ARA = ['temerrüt tarihi arasında', 'vade tarihi arası', 'başlangıç tarihi arasında', 'ihtarın tebliğ tarihi arasındaki dönem için', 'icra müdürlüğüne başvuru tarihi arasında', 'hesap tarihi arası'];
  const kur = (ad: string, g: string) => ARA.flatMap((ara) => [`${ad} ${g} ile ${ara} işlemiş faiz`, `${ad} (${g}) ile ${ara} işlemiş faiz`]);
  // Kayıttaki başlangıç günü takip günü diye yazılmışsa belge yanlış takip tarihiyle basılmaz
  for (const ad of ['Takip tarihi', 'İcra takip tarihi', 'Takip günü']) {
    expect(kur(ad, '15.11.2026').filter((m) => !/takip günü için 15\.11\.2026, kayıt ise 15\.12\.2026/.test(sonuc(m).durdu ?? ''))).toEqual([]);
    expect(duran(kur(ad, '15.12.2026'))).toEqual([]);
  }
  expect(kur('Bitiş tarihi', '15.11.2026').filter((m) => !/bitişi için 15\.11\.2026, kayıt ise 15\.12\.2026/.test(sonuc(m).durdu ?? ''))).toEqual([]);
  expect(duran(kur('Bitiş tarihi', '15.12.2026'))).toEqual([]);
  expect(duran(kur('Takip tarihi olan', '15.12.2026'))).toEqual([]);
  expect(duran(ARA.flatMap((ara) => [`15.12.2026 takip tarihi ile ${ara} işlemiş faiz`]))).toEqual([]);
  expect(duran(['15.12.2026 tarihi ile temerrüt tarihi arasında işlemiş faiz', 'Hesap tarihi 15.12.2026 ile vade tarihi arasında işlemiş faiz'])).toEqual([]);
});

it('"<gün> ile … arasındaki" kişileri ya da yalnız alacağı anlatıyorsa gün alacağın kalır', () => {
  expect(duran([
    ...['borçlu', 'müvekkil şirket', 'banka', 'alıcı firma', 'başvuran borçlu', 'başvurucu', 'taraflar'].map((kisi) => `Fatura tarihi 01.10.2026 ile ${kisi} arasındaki cari hesap alacağının işlemiş faizi`),
    'Fatura tarihi 01.10.2026 ile sabit alacağın temerrüt tarihi/takip tarihi arası işlemiş faizi',
    'Fatura tarihi 01.10.2026 ile belirli alacağın takip öncesi 30 gün arası işlemiş faizi',
    'Fatura tarihi 01.10.2026 ile teslim tarihi arasında fark bulunan alacağın işlemiş faizi',
    'Fatura tarihi 01.10.2026 ile cari hesap arasındaki fark alacağının işlemiş faizi',
    'Fatura tarihi 01.10.2026 ile icra müdürlüğüne başvuru tarihi arasında ödenmeyen alacağın işlemiş faizi',
    ...['vade', 'başvuru'].map((olay) => `Fatura tarihi 01.10.2026 ile ${olay} tarihi arasında ödenmeyen alacağın 15.11.2026 tarihinden itibaren işlemiş faizi`),
    'Karar tarihi 01.10.2026 ile kesinleşen ilamın taraflarının arasındaki alacağın işlemiş faizi',
  ])).toEqual([]);
});

it('ölçülen çok uzun metinler sunucuyu meşgul etmez', () => {
  const N = 64_000;
  const doldur = (s: string) => s.repeat(Math.ceil(N / s.length)).slice(0, N);
  const F = '01.10.2026 tarihli faturanın işlemiş faizi ';
  const METINLER = [
    ...['a', 'başl', 'tarih', 'dan', '1', '.', '(', ' ', 'aa ', 'faiz başlangıcı ', 'vade tarihinden itibaren ', 'vade tarihine kadar ', 'vade itibarıyla ', 'fatura ile takip '].map((s) => F + doldur(s)),
    `${doldur('a')} ${F}`, `Fatura tarihi 01.10.2026 ile ${doldur('aa ')}`,
    ...['01.10.2026 ', '01.10.2026 ve ', '1 Ekim ', '01.10.2026 tarihli fatura ', 'vade 01.10.2026 '].map(doldur),
  ];
  const yavas = METINLER.flatMap((metin) => {
    const bas = performance.now();
    sonuc(metin);
    const ms = performance.now() - bas;
    return ms > 2_000 ? [`${metin.slice(0, 60)}…: ${ms.toFixed(0)} ms`] : [];
  });
  expect(yavas).toEqual([]);
}, 600_000);

it('en uzun kabul edilen açıklamada (2000 karakter) iki parçalı birleşimler de hızlı okunur', () => {
  const PARCA = ['01.10.2026 tarihli fatura ', '01.10.2026, ', '01.10.2026 ', 'vadeden itibaren ', 'vade tarihine kadar ', 'bu tarihten itibaren ', 'vade itibarıyla ', 'fatura ', '1 Ekim ', 'ile ', 'arası ', 'arasında ', 'tarihleri ', 'itibaren ', 'faiz '];
  const doldur = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const yavas = PARCA.flatMap((a) => PARCA.flatMap((b) => [doldur(a + b, 2_000), doldur(a, 1_000) + doldur(b, 1_000)])).flatMap((metin) => {
    const bas = performance.now();
    sonuc(metin);
    const ms = performance.now() - bas;
    return ms > 500 ? [`${metin.slice(0, 60)}…: ${ms.toFixed(0)} ms`] : [];
  });
  expect(yavas).toEqual([]);
}, 120_000);

it('yinelenen "arasında" sözü belgeyi kilitlemez', () => {
  // Sözcük iki yoldan okunabilirse süre yinelenme sayısıyla üstel artar; 26 yineleme farkı gösterir, 2000 karakter hiç bitmezdi
  const bas = performance.now();
  sonuc(`01.10.2026 ${'arasında '.repeat(26)}`);
  expect(performance.now() - bas).toBeLessThan(500);
});

it('191 referans senaryosunun işlemiş faiz kalemleri ve olağan dosyanın açıklaması durmaz', () => {
  const kalemler = REFERANS_SENARYOLARI.flatMap((s) => {
    const { items, caseRow } = urunKaydi(s);
    return items.filter((item: any) => isInterestClaimType(item.itemType)).map((item: any) => ({ id: s.id, item, takip: caseRow.caseDate.toISOString().slice(0, 10) }));
  });
  expect(REFERANS_SENARYOLARI).toHaveLength(191);
  expect(kalemler.length).toBeGreaterThan(0);
  expect(kalemler.filter(({ item, takip }) => sonuc(item.description ?? '', item, item.itemType, takip).durdu).map(({ id }) => id)).toEqual([]);
  expect(duran(['İşlemiş faiz', 'İşlemiş Faiz (YASAL)', 'Takip Öncesi Faiz'])).toEqual([]);
});

describe('faizin bittiği gün: "itibaren (bu gün dahil) faiz istenmemektedir"', () => {
  const BITEN = [
    '{S} tarihinden itibaren (bu gün dahil) faiz istenmemektedir', '{S} tarihinden sonra faiz istenmemektedir', '{S} tarihinden itibaren faiz istenmemektedir', "{S}'dan itibaren (bu gün dahil) ayrıca faiz talep edilmemektedir",
  ];
  const kur = (y: string, s: string) => y.split('{S}').join(s);

  it.each(BITEN)('%s: gün ikinci başlangıç değil bitiştir; eski ve yeni söz aynı okunur', (soz) => {
    const aciklama = (s: string) => `15.11.2026 tarihinden itibaren işlemiş faiz; ${kur(soz, s)}`;
    expect(sonuc(aciklama('15.12.2026'))).toEqual({ satir: aciklama('15.12.2026') });
    expect(sonuc(aciklama('10.12.2026')).durdu).toContain('faizin bitişi');
    expect(sonuc(`İşlemiş faiz, ${kur(soz, '15.12.2026')}`).satir).toMatch(/ \(başlangıç: 15\.11\.2026\)$/);
    expect(sonuc(`İşlemiş faiz, ${kur(soz, '15.11.2026')}`).durdu).toContain('faizin bitişi'); // başlangıç günü bitiş diye yazılmış
  });

  it('belgenin dönem yazımı (son gün hariç) kayıtla aynı dönemdir ve ikinci kez yazılmaz', () => {
    for (const metin of ['İşlemiş faiz, 15.11.2026 - 15.12.2026 arasında (son gün hariç) yıllık %24,00', '15.11.2026 tarihinden (bu gün dahil) 15.12.2026 tarihine kadar (bu gün hariç) işlemiş faiz']) expect(sonuc(metin)).toEqual({ satir: metin });
    expect(sonuc('İşlemiş faiz, 15.11.2026 - 10.12.2026 arasında (son gün hariç) yıllık %24,00').durdu).toBeDefined();
  });

  it('"(bu gün dahil)" gerçek başlangıcı değiştirmez; "faiz istenmesi" ve "faize faiz istenmemektedir" bitiş sayılmaz', () => {
    for (const soz of ['işlemiş faiz', 'faiz istenmesi', 'işlemiş faize faiz istenmemektedir']) {
      expect(sonuc(`15.11.2026 tarihinden itibaren (bu gün dahil) ${soz}`).durdu).toBeUndefined();
      expect(sonuc(`01.11.2026 tarihinden itibaren (bu gün dahil) ${soz}`).durdu).toContain('faizin başlangıcı');
    }
  });

  it('gün alacağın belgesine bağlanmışsa da bitiş olarak okunur', () => {
    const metin = '15.12.2026 tarihli protokol uyarınca aynı tarihten itibaren (bu gün dahil) faiz istenmemektedir; senedin işlemiş faizi';
    expect(sonuc(metin).durdu).toBeUndefined();
    expect(sonuc(metin.replace('15.12', '10.12')).durdu).toContain('faizin bitişi');
  });

  // Bitiş sözü ancak "itibaren / sonra" ile doğrudan faizin istenmediğine bağlıysa okunur; işlemiş faize ayrıca faiz istenmediğini yazmak olağandır.
  const BASLATAN = [
    'İşlemiş faiz {B} tarihinden itibaren hesaplanmış olup ayrıca faiz istenmemektedir', '{B} tarihinden itibaren işlemiş olup ayrıca faiz istenmemektedir',
    '{B} tarihinden itibaren işleyen tutara ayrıca faiz istenmemektedir', '{B} tarihinden itibaren hesaplanan bu tutara faiz işletilmez',
    "İşlemiş faiz {B}'dan sonra hesaplanmış olup faiz istenmemektedir", 'İşlemiş faiz {B} tarihinden itibaren, ayrıca faiz istenmemektedir',
    '{B} vadeli senedin vadesinden itibaren hesaplanmış olup ayrıca faiz istenmemektedir', 'İşlemiş faiz; {B} tarihinden evvel faiz istenmemektedir',
    "İşlemiş faiz; {B}'dan evvelki günler için faiz istenmemektedir", '{B} tarihinden itibaren ticari faiz istenmemekte, yasal faiz istenmektedir',
  ];
  it.each(BASLATAN)('%s: gün faizin başlangıcıdır; kayıttaki başlangıçsa belge çıkar, kayıttaki bitişse durur', (soz) => {
    const yaz = (gun: string) => soz.split('{B}').join(gun);
    expect(sonuc(yaz('15.11.2026'))).toEqual({ satir: `${yaz('15.11.2026')} (bitiş: 15.12.2026)` });
    expect(sonuc(yaz('15.12.2026')).durdu).toContain('faizin başlangıcı');
  });

  it.each(['İşlemiş faiz; {B} tarihinden önceki dönem için faiz istenmemektedir', '{B} tarihinden önceki süre faiz istenmemektedir'])('%s: önceki dönem faizin bitişi değildir', (soz) => {
    expect(sonuc(soz.replace('{B}', '15.11.2026')).satir).toMatch(/ \(15\.11\.2026 - 15\.12\.2026\)$/);
    expect(sonuc(soz.replace('{B}', '10.11.2026')).durdu).toBeDefined();
  });

  it.each([
    'itibaren artık faiz istenmemektedir', 'itibaren yasal faiz istenmemektedir', 'itibaren avans faizi istenmemektedir', 'sonra herhangi bir faiz işletilmeyecektir', 'sonraki dönem için faiz istenmemektedir',
    'itibaren asıl alacağa faiz işletilmez',
  ])('15.12.2026 tarihinden %s: gün bitiştir', (soz) => {
    expect(sonuc(`İşlemiş faiz; 15.12.2026 tarihinden ${soz}`).satir).toMatch(/ \(başlangıç: 15\.11\.2026\)$/);
    expect(sonuc(`İşlemiş faiz; 15.11.2026 tarihinden ${soz}`).durdu).toContain('faizin bitişi');
  });

  it('bitiş gününü faize dahil sayan açıklama kayıtla aynı dönem değildir: belge durur; başlangıcın dahil olması çelişki değildir', () => {
    for (const metin of [
      'İşlemiş faiz 15.11.2026 (bu gün dahil) - 15.12.2026 (bu gün dahil)', 'İşlemiş faiz (15.11.2026 - 15.12.2026 (bu gün dahil))', '15.11.2026 tarihinden 15.12.2026 tarihine kadar (bu gün dahil) işlemiş faiz',
      'İşlemiş faiz, 15.11.2026 - 15.12.2026 arasında (son gün dahil) yıllık %24,00',
    ]) {
      expect(sonuc(metin).durdu).toContain('bitiş gününü (15.12.2026) faize dahil sayıyor');
      const haric = metin.replace(/(bu|son) gün dahil(?!.*gün dahil)/, '$1 gün hariç');
      expect(sonuc(haric)).toEqual({ satir: haric });
    }
    expect(sonuc('15.12.2026 tarihi itibarıyla (bu gün dahil) faiz istenmemektedir; işlemiş faiz').durdu).toBeUndefined(); // dahil olan, faizin istenmediği dönemdir
  });
});

describe('faizin bitişi yalnız programın kendi cümlesiyle ve dar eşdeğerleriyle okunur', () => {
  // Faiz türünü ayıran cümle faizi bitirmez: gün, istenen öteki faizin başlangıcıdır.
  it.each([
    'İşlemiş faiz: {B} tarihinden itibaren yasal faiz istenmemekte, %36 akdi faiz istenmektedir', '{B} tarihinden itibaren yasal faiz istenmemektedir; yıllık %36 akdi faiz istenmektedir',
    '{B} tarihinden itibaren yasal faiz istenmemekte, 3095 sayılı Kanun m. 2/2 uyarınca avans faizi istenmektedir', '{B} tarihinden itibaren temerrüt faizi istenmemekte, sözleşmenin 5. maddesindeki akdi faiz istenmektedir',
    '{B} tarihinden itibaren yasal faiz istenmemektedir, avans faizi hesaplanmıştır', '{B} tarihinden itibaren yasal faiz istenmemektedir, avans faizi uygulanmıştır',
    '{B} tarihinden itibaren ticari faiz talep edilmemekte, yasal faiz üzerinden hesap yapılmaktadır', '{B} tarihinden itibaren yasal faiz istenmemekte olup sözleşmedeki oran uygulanmıştır',
    '{B} tarihinden itibaren yasal faiz istenmemektedir. Sözleşmedeki oran esas alınmıştır.', '%36 akdi faiz istenmekte olup {B} tarihinden itibaren yasal faiz istenmemektedir',
    'İşlemiş avans faizi; {B} tarihinden itibaren (bu gün dahil) yasal faiz istenmemektedir', '{B} tarihinden itibaren faiz istenmemektedir; %36 akdi faiz istenmektedir', '{B} tarihinden itibaren yasal faiz istenmemektedir; işlemiş akdi faiz',
    '{B} tarihinden itibaren faiz istenmemektedir; hesap sözleşmeye göre yapılmıştır', '{B} tarihinden itibaren faiz istenmemesi kararlaştırılmıştır',
    // Önündeki metin başka bir faizi, oranı, kanunu ya da hesabı hangi sözle anlatırsa anlatsın türü yazılı ret bitiş değildir
    'İşlemiş faiz avans üzerinden hesaplanmıştır; {B} tarihinden itibaren yasal faiz istenmemektedir', 'Sözleşmedeki yüzde 36 üzerinden işlemiş faiz; {B} tarihinden itibaren yasal faiz istenmemektedir',
    'İşlemiş faiz (reeskont); {B} tarihinden itibaren yasal faiz istenmemektedir', 'İşlemiş avans farkı; {B} tarihinden itibaren yasal faiz istenmemektedir', 'İşlemiş faiz, TCMB avans; {B} tarihinden itibaren yasal faiz istenmemektedir',
    'İşlemiş faiz 3095 sayılı Kanun m. 2/2 uyarınca; {B} tarihinden itibaren yasal faiz istenmemektedir', 'İşlemiş faiz sözleşmeye göre hesaplanmıştır. {B} tarihinden itibaren yasal faiz istenmemektedir.',
    'Avans üzerinden işlemiş faiz; {B} takip tarihinden itibaren yasal faiz istenmemektedir', 'İşlemiş faiz, yıllık 36 puan; {B} tarihinden itibaren ticari faiz istenmemektedir', 'İşlemiş gecikme zammı; {B} tarihinden itibaren yasal faiz istenmemektedir',
    '{B} tarihinden itibaren yasal faiz istenmemektedir', 'İşlemiş avans faizi; {B} tarihinden itibaren başka faiz istenmemektedir',
  ])('%s: gün başlangıç olarak okunur', (soz) => {
    const yaz = (gun: string) => soz.split('{B}').join(gun);
    expect(sonuc(yaz('15.11.2026'))).toEqual({ satir: `${yaz('15.11.2026')} (bitiş: 15.12.2026)` });
    expect(sonuc(yaz('15.12.2026')).durdu).toContain('faizin başlangıcı');
  });

  it.each([
    '15.11.2026 tarihinden itibaren işlemiş faiz; {S} tarihinden itibaren (bu gün dahil) yasal faiz istenmemektedir', "15.11.2026'dan itibaren işlemiş yasal faiz; {S}'dan itibaren ayrıca yasal faiz istenmemektedir.",
    'İşlemiş yasal faiz (15.11.2026 - 15.12.2026); {S} tarihinden sonra yasal faiz istenmemektedir', '15.11.2026 - 15.12.2026 arası işlemiş faiz; {S} tarihinden itibaren avans faizi istenmemektedir',
  ])('%s: önünde yalnız işlemiş faizin adı ve dönemi varsa türü yazılı ret de bitiştir', (soz) => {
    expect(sonuc(soz.replace('{S}', '15.12.2026')).durdu).toBeUndefined();
    expect(sonuc(soz.replace('{S}', '10.12.2026')).durdu).toContain('faizin bitişi');
    expect(sonuc(soz.replace('{S}', '15.11.2026')).durdu).toContain('faizin bitişi');
  });

  it.each(['{S} vadeli senedin vadesinden itibaren yasal faiz istenmemekte, %36 akdi faiz istenmektedir'])('%s: alacağın gününe bağlı söz de bitiş sayılmaz', (soz) => {
    expect(sonuc(soz.replace('{S}', '15.11.2026')).durdu).toBeUndefined();
    expect(sonuc(soz.replace('{S}', '15.12.2026')).durdu).toContain('faizin başlangıcı');
  });

  it.each(['{S} takip tarihinden itibaren (bu gün dahil) faiz istenmemektedir', '{S} takip gününden sonra faiz istenmemektedir.', "Takip tarihi olan {S}'dan itibaren faiz istenmemektedir"])('%s: takip günüyle yazılan bitiş belgeyi durdurmaz; takip günü de kayıtla karşılaştırılır', (soz) => {
    const yaz = (gun: string) => `15.11.2026 tarihinden itibaren işlemiş faiz; ${soz.replace('{S}', gun)}`;
    expect(sonuc(yaz('15.12.2026'))).toEqual({ satir: yaz('15.12.2026') });
    expect(sonuc(yaz('10.12.2026')).durdu).toBeDefined();
    expect(sonuc(yaz('15.11.2026')).durdu).toBeDefined();
    const erken = { interestStartDate: new Date('2026-11-15T00:00:00.000Z'), interestEndDate: new Date('2026-12-01T00:00:00.000Z') };
    expect(sonuc(yaz('01.12.2026'), erken).durdu).toContain('takip günü için 01.12.2026'); // faizin bitişi doğru, takip günü yanlış
  });
});

it.each(['itibaren', 'sonra'])('"%s (bu gün hariç) faiz istenmemektedir" o günü faize katar: programın cümlesi değildir, belge durur', (soz) => {
  expect(sonuc(`15.11.2026 tarihinden itibaren işlemiş faiz; 15.12.2026 tarihinden ${soz} (bu gün hariç) faiz istenmemektedir`).durdu).toBeDefined();
});

describe('bitiş gününü faize dahil sayan yazımlar aynı nedenle durur', () => {
  it.each([
    'İşlemiş faiz {B} - {S} (dahil)', 'İşlemiş faiz {B} (dahil) - {S} (dahil)', '{B} - {S} tarihleri arası (her iki gün dahil) işlemiş faiz', '{B} - {S} (bitiş günü dahil) işlemiş faiz', '{B} - {S} (bitiş tarihi dahil) işlemiş faiz',
    '{B} - {S} (takip günü dahil) işlemiş faiz', "{B}'dan {S} dahil olmak üzere işlemiş faiz", '{B} tarihinden {S} tarihine kadar ({S} dahil) işlemiş faiz', '{B} - {S} ( son gün dahil ) işlemiş faiz', '{B} - {S} (son gün dahildir) işlemiş faiz',
    '{B} - {S} (bugün dahil) işlemiş faiz', '{B} - {S} (bu tarih dahil) işlemiş faiz', '{B} - {S} [son gün dahil] işlemiş faiz', '{B} - {S} arasında, son gün dahil, işlemiş faiz', '{B} - {S} arasında (son gün dahil, yıllık %24) işlemiş faiz',
    '{B} - {S} arasında yıllık %24 oranı üzerinden (son gün dahil) işlemiş faiz', '{B} - {S} arasında yıllık %24.00 (son gün dahil) işlemiş faiz', 'İşlemiş faiz {B} - {S} arasında yıllık %24 üzerinden (son gün dahil)', 'İşlemiş faiz (son gün dahil): {B} - {S}',
    '{B} - {S} arasında (ilk ve son gün dahil) işlemiş faiz', '{B} tarihinden {S} tarihi dahil işlemiş faiz', '{B} - {S} arası işlemiş faiz. Son gün dahildir.',
    'İşlemiş faiz {B} - {S} (bitiş günü de dahil)', 'İşlemiş faiz {B} - {S} (son gün de dahil)', 'İşlemiş faiz {B} - {S} (ilk ve son günler dahil)', 'İşlemiş faiz {B} - {S} (başlangıç ve bitiş günleri dahil)', 'İşlemiş faiz {B} - {S} (her iki tarih de dahil)',
    'İşlemiş faiz {B} - {S} (tarihler dahil)', 'İşlemiş faiz {B} - {S} (bitiş günü faize dahildir)', 'İşlemiş faiz {B} - {S} (son gün faize dahil edilmiştir)', 'İşlemiş faiz {B} - {S}, dahil', 'İşlemiş faiz {B} - {S} ({S} günü de dahil)',
    '{B} - {S} arası, son gün dahil olmak üzere hesaplanan işlemiş faiz', '{B} tarihinden {S} tarihi dahil yıllık %24,00 oranı üzerinden işlemiş faiz', 'İşlemiş faiz {B} - {S} (son gün dahil), sonrası için faiz istenmemektedir',
    '{B} - {S} (son gün dahil) işlemiş faiz; takipten sonra faiz istenmemektedir', 'İşlemiş faiz (son gün dahil): {B} tarihinden itibaren {S} tarihine kadar',
  ])('%s', (soz) => {
    expect(sonuc(soz.split('{B}').join('15.11.2026').split('{S}').join('15.12.2026')).durdu).toContain('bitiş gününü (15.12.2026) faize dahil sayıyor');
  });

  it.each([
    '15.11.2026 (dahil) - 15.12.2026 (hariç) işlemiş faiz', '15.11.2026 tarihinden (dahil) itibaren işlemiş faiz', '15.11.2026 tarihi dahil 15.12.2026 tarihine kadar işlemiş faiz', '15.11.2026 - 15.12.2026 arasında (ilk gün dahil, son gün hariç) işlemiş faiz',
    '15.11.2026 - 15.12.2026 arasında (başlangıç günü dahil) işlemiş faiz', 'İşlemiş faiz 15.11.2026 - 15.12.2026 (KDV dahil)', 'İşlemiş faiz 15.11.2026 - 15.12.2026, masraf dahil', 'İşlemiş faiz 15.11.2026 - 15.12.2026 (son gün dahil değildir)', 'İşlemiş faiz 15.11.2026 - 15.12.2026 (bitiş günü dahil edilmemiştir)',
    '15.11.2026 - 15.12.2026 işlemiş faiz; takip tarihinden itibaren (takip günü dahil) faiz istenmemektedir', '01.10.2026 tarihli (KDV dahil) faturanın işlemiş faizi', '15.11.2026 (bugün dahil) tarihinden itibaren işlemiş faiz', '15.11.2026 - 15.12.2026 arası işlemiş faiz. Takip günü dahil olmak üzere sonrası için faiz istenmemektedir', 'İşlemiş faiz 15.11.2026 - 15.12.2026, son gün dahil olmaksızın',
    // Dahil olan, faizin istenmediği ya da takipten sonra işleyecek dönemdir
    '15.11.2026 - 15.12.2026 arası işlemiş faiz; 15.12.2026 (bu tarih dahil) ve sonrası için faiz istenmemektedir', '15.11.2026 - 15.12.2026 işlemiş faiz, takip tarihi dahil olmak üzere işleyecek faiz ayrıca talep edilmiştir',
    '15.11.2026 - 15.12.2026 arası işlemiş faiz; 15.12.2026 (dahil) sonrası için faiz istenmemektedir', '15.11.2026 - 15.12.2026 arası işlemiş faiz; 15.12.2026 dahil sonraki dönem için faiz istenmemektedir',
    'İşlemiş faiz 15.11.2026 - 15.12.2026 (15.12.2026 dahil sonrası işleyecek faiz)', '15.11.2026 - 15.12.2026 işlemiş faiz; takip tarihi dahil, sonrası için ayrıca istenecektir', '15.11.2026 - 15.12.2026 işlemiş faiz (takip günü dahil işleyecek faiz ayrıca istenir)',
    '15.11.2026 tarihinden itibaren işlemiş faiz; 15.12.2026 (bu gün dahil) tarihinden itibaren faiz istenmemektedir',
    ...['dahil', 'hariç'].map((soz) => `15.11.2026 - 15.12.2026 arası işlemiş faiz; 15.12.2026 tarihi (bu gün ${soz}) sonrası için faiz istenmemektedir`), '15.11.2026 tarihinden itibaren işlemiş faiz; 15.12.2026 tarihinden (bu gün dahil) sonrası için faiz istenmemektedir',
    // Açıklama bitiş gününün dahil olmadığını söylüyor
    ...['dahil sayılmamıştır', 'dahil sayılmaz', 'dahil olmayıp', 'dahil olmamıştır', 'dahil olmayarak', 'dahil olmadığı halde', 'dahil etmeden', 'dahil etmeksizin', 'dahil hesaplanmamıştır', 'dahil tutulmamıştır', 'faize dahil değildir', 'de dahil değil', 'faize dahil edilmemiştir'].map((soz) => `İşlemiş faiz 15.11.2026 - 15.12.2026 (son gün ${soz})`),
    // Dahil olan başka bir şeydir
    'İşlemiş faiz 15.11.2026 - 15.12.2026 (dahil edilen masraflar hariç)', 'İşlemiş faiz 15.11.2026 - 15.12.2026 (dahil KDV)', 'İşlemiş faiz 15.11.2026 - 15.12.2026 (dahil: 15.11.2026, hariç: 15.12.2026)', 'İşlemiş faiz 15.11.2026 - 15.12.2026, dahil edilen masraflar hariç',
  ])('%s: başlangıcın ya da başka bir şeyin dahil olması durdurmaz', (metin) => {
    expect(sonuc(metin).durdu).toBeUndefined();
  });
});

it('"dahil" notu ve bitiş sözü yinelenen en uzun açıklama (2000 karakter) hızlı okunur; başlangıcı hariç tutan not dönemi kayıtla aynı göstermez', () => {
  for (const parca of ['15.12.2026 (son gün dahil) ', 'son gün dahil ', '15.12.2026 ( bu gün dahil ', '15.12.2026 tarihinden itibaren yasal faiz istenmemektedir ', 'bu gün dahil, 15.12.2026 yasal faiz ']) {
    const basla = performance.now();
    sonuc(parca.repeat(Math.floor(2000 / parca.length)));
    expect(performance.now() - basla).toBeLessThan(1_000);
  }
  expect(sonuc('İşlemiş faiz, 15.11.2026 (bu gün hariç) - 15.12.2026').satir).toMatch(/ \(15\.11\.2026 - 15\.12\.2026\)$/);
});
