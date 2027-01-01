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
