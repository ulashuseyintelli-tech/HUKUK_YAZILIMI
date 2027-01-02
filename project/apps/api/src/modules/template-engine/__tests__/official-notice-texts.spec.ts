import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ThirdPartyService } from '../../debtor/third-party.service';
import { TemplateService } from '../../document/template.service';
import { OFFICIAL_TEXT_VERSIONS, officialText, officialTextDigest, officialTextNotice, type OfficialTextKey } from '../official-notice-texts';
import { AMOUNT_SCOPES, amountScope, feePartsOf } from '../enforcement-letter-texts';
import { resolveLegalPeriodRule } from '../../legal-deadline/legal-period-rule-matrix';
import { assertStoredPeriodsMatch, paymentOrderNoticeText, resolveExecutionOrderPath, resolvePaymentOrderPath, type PaymentOrderPath, type PaymentOrderSource } from '../payment-order-notice';
import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import { sentetikOran } from './sentetik-oran';

/**
 * S44 / S46 (owner 31.12.2026): hapis, tazyik ve sorumluluk ihtarları kanun maddesine (İİK m. 32, 60, 76, 89, 344) ve İcra ve İflas Kanunu
 * Yönetmeliği ekindeki örneklere (4-5, 7, 20, 21, 21/a) göredir; belge metni süreyi elle yazmaz. Değerler sentetiktir.
 */
const veri = (over: Partial<TemplateData>): TemplateData => ({
  fileNumber: 'T-1', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik', city: 'Ankara' }, creditors: [{ type: 'COMPANY', name: 'Sentetik A.Ş.' }], lawyers: [],
  debtors: [{ type: 'COMPANY', name: 'Sentetik Ltd.' }], claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 777.43, currency: 'TRY' }],
  totals: { principal: 777.43, interest: 0, fees: 0, total: 777.43, currency: 'TRY' }, interestInfo: { type: 'YOK', description: '', variableRate: false, demanded: false }, caseType: '', subCategory: '', executionPath: 'HACIZ', ...over,
});
const belge = { fileNumber: 'T', creditor: { name: 'Sentetik A' }, debtor: { name: 'Sentetik B' }, amounts: { principal: 777.43, total: 777.43, currency: 'TRY', scope: 'yalnız asıl alacaktan oluşan' }, dates: { created: new Date() } } as never;
const ucuncu = { name: 'Sentetik Banka', type: 'BANKA' as const, firstServedOn: '03.02.2026', secondServedOn: '03.03.2026' };

/** pdfmake tanımındaki bütün yazı, sırasıyla. */
function yazi(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(yazi).join('');
  if (!node || typeof node !== 'object') return '';
  const { text, content, ol, ul, columns, table, stack } = node as Record<string, any>;
  return [text, content, ol, ul, columns, stack, table?.body].map(yazi).join('') + ' ';
}
const duz = (text: string) => text.replace(/\s+/g, ' ');

describe('S44: yaptırım ve sorumluluk ihtarları', () => {
  const motor = new TemplateEngineService({} as never, sentetikOran(), { log: jest.fn() } as never);
  const belgeler = new TemplateService();

  it('ilamsız ödeme emri: tazyik yalnız mal beyanına bağlı, alacaklının talebiyle ve en çok üç ay; metin ve PDF aynı cümleyi yazar', () => {
    const pdf = duz(yazi(belgeler.getPaymentOrderTemplate(belge, 'ILAMSIZ')));
    const ihtar = paymentOrderNoticeText('ILAMSIZ');
    expect(pdf).toContain(ihtar);
    expect(ihtar).toMatch(/itiraz etmezseniz .*mal beyanında bulunmanız.*bulunmazsanız alacaklının talebi üzerine.*üç ayı geçmemek üzere hapisle tazyik olunacağınız/);
    expect(ihtar).toMatch(/gerçeğe aykırı beyanda bulunursanız ayrıca hapisle cezalandırılacağınız/);
    const metin = motor.generateOdemeEmri(veri({ caseType: 'ILAMSIZ_GENEL' })).content;
    expect(metin).toMatch(/alacaklının talebi üzerine.*üç ayı geçmemek üzere hapisle tazyik/);
    expect(metin).not.toMatch(/mal beyaninda bulunmaniz, aksi halde hapisle tazyik/);
  });

  it('ilamsız ödeme emri Yönetmelik m. 29/1 b-g bentlerinin bütün ihtarlarını sırasıyla taşır', () => {
    const ihtar = paymentOrderNoticeText('ILAMSIZ');
    const bentler = [
      /7 GÜN içinde yukarıda yazılı borcu ve takip masraflarını icra dairesinin banka hesabına ödemeniz/, /teminat verilmesi yükümlülüğüne ilişkinse teminatı bu süre içinde göstermeniz/,
      /alacaklının takip hakkına itirazınız varsa bunu aynı süre içinde icra dairesine bildirmeniz/, /bir kısmına itiraz ediyorsanız itiraz ettiğiniz kısmı ve miktarını açıkça göstermeniz, aksi halde itiraz etmemiş sayılacağınız/,
      /imza size ait değilse .*ayrıca ve açıkça bildirmeniz, aksi halde senedin icra takibinde sizden sadır sayılacağı/, /duruşmada hazır bulunmanız, bulunmazsanız itirazınızın geçici olarak kaldırılacağı/,
      /İİK m\. 74 gereğince mal beyanında bulunmanız/, /itirazla birlikte yurt içinde bir adres bildirmek zorunda olduğunuz/,
      /yeni adresiniz de tespit edilemediği takdirde, takip talebinde gösterilen adrese çıkarılacak tebligatın size yapılmış sayılacağı/, /cebri icraya devam olunacağı ihtar olunur\.$/,
    ];
    const yerler = bentler.map((bent) => ihtar.search(bent));
    expect(yerler.every((yer) => yer >= 0)).toBe(true);
    expect([...yerler].sort((a, b) => a - b)).toEqual(yerler);
  });

  it('icra emri: ödeme, icranın geri bırakılması ve mal beyanı ihtarı madde 32 gibidir', () => {
    const metin = motor.generateIcraEmri(veri({ proceedingKind: 'ILAMLI' })).content;
    expect(metin).toMatch(/7 GÜN içinde/);
    expect(metin).toMatch(/icranın geri bırakılmasına dair .*karar getirmediğiniz takdirde cebri icra yapılacağı/);
    expect(metin).toMatch(/mal beyanında bulunmanız.*hapisle tazyik olunacağınız/);
    expect(metin).not.toMatch(/nafaka|344/i);
  });

  it('nafaka icra emri: tazyik hapsi alacaklının şikâyetine bağlıdır ve kararın gereği yerine gelince sona erer (m. 344)', () => {
    const metin = motor.generateIcraEmri(veri({ proceedingKind: 'NAFAKA' })).content;
    expect(metin).toMatch(/alacaklının şikâyeti üzerine .*üç aya kadar tazyik hapsine karar verileceği/);
    expect(metin).toMatch(/gereği yerine getirilirse tahliye/);
    expect(metin).not.toMatch(/tazyik hapsi ile cezalandırıl/);
  });

  it('89/1: itiraz etmemenin sonucu borcun zimmette sayılmasıdır; dayanağı olmayan "cezai yaptırım" tehdidi yoktur', () => {
    const metin = duz(yazi(belgeler.getIhbarname89_1Template(belge, ucuncu)));
    expect(metin).toMatch(/borçluya yapılan ödemenin geçerli olmayacağı/);
    expect(metin).toMatch(/7 \(yedi\) gün içinde yazılı veya sözlü olarak icra dairesine bildirmeniz.*borcun zimmetinizde.*sayılacağı/);
    expect(metin).not.toMatch(/cezai yaptırım|oranında sorumlu tutulacağınız/);
  });

  it('89/2: "kesin olarak sorumlu" demez; itiraz, ödeme / teslim ve on beş günlük üçüncü bildirim sırası yazar', () => {
    const metin = duz(yazi(belgeler.getIhbarname89_2Template(belge, ucuncu)));
    expect(metin).not.toMatch(/kesin olarak sorumlu/i);
    expect(metin).toMatch(/süresi içinde itiraz edilmediğinden borç zimmetinizde, mal yedinizde sayılmıştır/);
    expect(metin).toMatch(/7 \(yedi\) gün içinde.*itirazda bulunmadığınız takdirde zimmetinizde sayılan borcu.*yedinizde sayılan malı/);
    expect(metin).toMatch(/15 \(onbeş\) gün içinde.*menfi tespit davası/);
    // Yönetmelik m. 43: ödeme ve teslim de aynı yedi gün içindedir
    expect(metin).toMatch(/zimmetinizde sayılan borcu aynı 7 \(yedi\) gün içinde icra dairesinin banka hesabına yatırmanız/);
  });

  it('89/2 ve 89/3 önceki ihbarnamenin TEBLİĞ gününü, haczin konusunu ve tutarını yazar; 89/3 itirazsızlığın yanında ödememeyi de sayar (Yönetmelik m. 43, 44)', () => {
    const [iki, uc] = [belgeler.getIhbarname89_2Template(belge, { ...ucuncu, type: 'ISVEREN' }), belgeler.getIhbarname89_3Template(belge, ucuncu)].map((d) => duz(yazi(d)));
    expect(iki).toContain('(İİK m. 89/3)');
    expect(iki).toMatch(/yalnız asıl alacaktan oluşan ₺777,43 tutarındaki borcu için tarafınız nezdinde bulunan maaş ve ücret alacaklarının 1\/4'ü üzerine konulan hacze ilişkin Birinci Haciz İhbarnamesi \(89\/1\) size 03\.02\.2026 tarihinde tebliğ edilmiştir/);
    expect(uc).toMatch(/₺777,43 tutarındaki borcu için tarafınız nezdinde bulunan mevduat, hak ve alacakları üzerine konulan hacze ilişkin İkinci Haciz İhbarnamesi \(89\/2\) size 03\.03\.2026 tarihinde tebliğ edilmiş; süresi içinde itiraz etmediğiniz, borcu ödemediğiniz veya malı teslim etmediğiniz için/);
    expect(uc).toMatch(/15 \(onbeş\) gün içinde borcu icra dairesinin banka hesabına yatırmanız/);
  });

  it('üç ihbarname tarafların ve vekillerin adını ve adresini yazar (Yönetmelik m. 42/2)', () => {
    const taraflar = { ...(belge as object), creditors: [{ name: 'Alacaklı Bir', address: 'Adres 1' }, { name: 'Alacaklı İki', address: 'Adres 2' }], debtor: { name: 'Sentetik B', address: 'Adres 3' }, lawyers: [{ name: 'Av. Sentetik Vekil', address: 'Adres 4' }], debtorLawyer: { name: 'Av. Karşı Vekil', address: 'Adres 5' } } as never;
    for (const belgeTanimi of [belgeler.getIhbarname89_1Template(taraflar, ucuncu), belgeler.getIhbarname89_2Template(taraflar, ucuncu), belgeler.getIhbarname89_3Template(taraflar, ucuncu)]) {
      const metin = duz(yazi(belgeTanimi));
      for (const satir of ['Alacaklı: Alacaklı Bir, Adres: Adres 1', 'Alacaklı: Alacaklı İki, Adres: Adres 2', 'Alacaklı vekili: Av. Sentetik Vekil, Adres: Adres 4', 'Borçlu: Sentetik B, Adres: Adres 3', 'Borçlu vekili: Av. Karşı Vekil, Adres: Adres 5']) expect(metin).toContain(satir);
    }
  });

  it('tutarın kapsamı hesabın içeriğinden yazılır: "faiz ve giderler dahil" yalnız ikisi de varsa', () => {
    const k = (principal: number, interest: number, expenses: number, feeParts?: { costs: number; others: number }) => amountScope({ principal, interest, expenses, ...(feeParts ? { feeParts } : {}) });
    const [gider, diger] = [{ costs: 7, others: 0 }, { costs: 0, others: 7 }];
    expect([k(100, 5, 7, gider), k(100, 5, 0), k(100, 0, 7, gider), k(100, 0, 0), k(100, 5, 7, diger), k(100, 5, 7, { costs: 3, others: 4 }), k(0, 5, 0), k(0, 5, 7, gider), k(100, 5, 0, { costs: 0, others: 0 })])
      .toEqual(['faiz ve giderler dahil', 'faiz dahil', 'giderler dahil', 'yalnız asıl alacaktan oluşan', 'faiz ve diğer alacaklar dahil', 'faiz, giderler ve diğer alacaklar dahil', 'yalnız faizden oluşan', 'faiz ve giderlerden oluşan', 'faiz dahil']);
    // Ayrım bilinmiyor ya da toplamı tutmuyorsa gider denmez
    expect([k(100, 5, 7), k(100, 5, 7, { costs: 9, others: 0 })]).toEqual(Array(2).fill('faiz ve diğer alacaklar dahil'));
    const kalem = (type: string, amount: number) => ({ type, amount });
    expect(feePartsOf([kalem('PRINCIPAL', 100), kalem('PRE_INTEREST', 5), kalem('EXPENSE', 1), kalem('FEE', 2), kalem('ATTORNEY_FEE', 4), kalem('YARGILAMA_GIDERI', 8), kalem('CHECK_PENALTY', 0), kalem('CONTRACTUAL_PENALTY', 16), kalem('TAX_KDV', 32)])).toEqual({ costs: 15, others: 48 });
    expect(new Set(AMOUNT_SCOPES).size).toBe(15);
    for (const key of ['HACIZ_BANKA', 'IHBARNAME_89_1', 'IHBARNAME_89_2', 'IHBARNAME_89_3', 'ALACAK_HACZI_TALEBI'] as const) for (const soz of AMOUNT_SCOPES) expect(officialText(key)).toContain(`"${soz}"`);
  });

  it('satış talebi: araçta muhafaza, kıymet takdiri ve satış birlikte istenir; gider cümlesi yalnız bildirildiyse basılır (İİK m. 106)', () => {
    const s = (assetKind: 'ARAC' | 'DIGER', expensesPaid?: unknown) => duz(yazi(belgeler.getSaleRequestTemplate(belge, { items: ['mal'], assetKind, expensesPaid: expensesPaid as never })));
    expect(s('ARAC', true)).toMatch(/aracın muhafaza altına alınmasını, kıymet takdirinin yapılmasını ve satışını talep ediyorum\..*Muhafaza, kıymet takdiri ve satış giderlerinin tamamı peşin olarak yatırılmıştır/);
    expect(s('DIGER', true)).toMatch(/malların kıymet takdirinin yapılmasını ve satışını talep ediyorum\. +Kıymet takdiri ve satış giderlerinin tamamı peşin olarak yatırılmıştır/);
    for (const bildirim of [undefined, false, 'true']) for (const tur of ['ARAC', 'DIGER'] as const) expect(s(tur, bildirim)).not.toContain('yatırılmıştır');
  });

  it('89/1 ve 89/2 kanunun 2-5., 89/3 ise 3-5. fıkralarını muhataba bildirir', () => {
    const metinler = [belgeler.getIhbarname89_1Template(belge, ucuncu), belgeler.getIhbarname89_2Template(belge, ucuncu), belgeler.getIhbarname89_3Template(belge, ucuncu)].map((d) => duz(yazi(d)));
    const fikra = [/keyfiyeti, haciz ihbarnamesinin kendisine tebliğinden itibaren yedi gün içinde/, /mahkemece, dava konusu şeyin yüzde yirmisinden aşağı olmamak üzere/, /338 inci maddenin 1 inci fıkrası/, /65 inci madde hükmü uygulanır/];
    expect(metinler.map((m) => fikra.map((f) => f.test(m)))).toEqual([[true, true, true, true], [true, true, true, true], [false, true, true, true]]);
  });
});

describe('S44: haciz, satış ve 89 belgelerinde onaya sunulmamış sabit cümle yoktur', () => {
  const sablon = new TemplateService();
  // Dosyadan dolan yerler kendi adlarıyla doldurulur: belgedeki satır onay metnindeki satırla doğrudan karşılaştırılır
  const veriler = { ...(belge as object), executionOffice: 'Sentetik Daire', creditor: { name: '{alacaklı}', address: '{alacaklı adresi}' }, debtor: { name: '{borçlu}' }, amounts: { principal: 777.43, total: 777.43, currency: 'TRY', scope: '{kapsam}' } } as never;
  const kisi = { name: 'Sentetik Banka', firstServedOn: '{birinci ihbarnamenin tebliğ tarihi}', secondServedOn: '{ikinci ihbarnamenin tebliğ tarihi}' };
  const dis = { externalOffice: '{öteki icra dairesi}', externalCaseNo: '{öteki dosya no}', counterpartyName: '{karşı borçlu}', claimAmount: 61.17 };
  const haciz = (tur: string) => sablon.getSeizureNoticeTemplate(veriler, tur, { bankName: 'X', employer: 'X', plate: '{araç}' });
  const BELGELER: Array<[string, OfficialTextKey, () => { content: unknown }]> = [
    ['banka haczi', 'HACIZ_BANKA', () => haciz('BANK')], ['araç haczi', 'HACIZ_ARAC', () => haciz('VEHICLE')], ['taşınmaz haczi', 'HACIZ_TASINMAZ', () => haciz('PROPERTY')], ['maaş haczi', 'MAAS_HACZI', () => haciz('SALARY')],
    ...(['ARAC', 'DIGER'] as const).map((assetKind): [string, OfficialTextKey, () => { content: unknown }] => [`satış talebi ${assetKind}`, 'SATIS_TALEBI', () => sablon.getSaleRequestTemplate(veriler, { items: ['mal'], assetKind, expensesPaid: true })]),
    ['alacak haczi', 'ALACAK_HACZI_TALEBI', () => sablon.getAlacakHacziTalebiTemplate(veriler, dis)],
    ...(['BANKA', 'ISVEREN', 'KIRACI', 'DIGER'] as const).map((type): [string, OfficialTextKey, () => { content: unknown }] => [`89/1 ${type}`, 'IHBARNAME_89_1', () => sablon.getIhbarname89_1Template(veriler, { ...kisi, type })]),
    ['89/2', 'IHBARNAME_89_2', () => sablon.getIhbarname89_2Template(veriler, { ...kisi, type: 'BANKA' })], ['89/3', 'IHBARNAME_89_3', () => sablon.getIhbarname89_3Template(veriler, { ...kisi, type: 'BANKA' })],
  ];
  /** Tablo, imza sütunu ve mal listesi dışındaki satırlar. */
  const satirlar = (node: any): string[] => (Array.isArray(node) ? node.flatMap(satirlar) : node?.stack ? satirlar(node.stack) : node?.text !== undefined ? [duz(yazi(node.text)).trim()] : []);
  const ETIKET = /^(|T\.C\.|Sentetik Daire|(Dosya No|Tarih|Sayın): .*|[A-ZÇĞİÖŞÜ ]+:|₺777,43)$/;
  const HAKLAR = /nezdinde bulunan (mevduat, hak ve|maaş ve ücret|kira|hak ve) alacakları(nın 1\/4'ü)?/;

  it.each(BELGELER)('%s', (_ad, key, kur) => {
    const onay = officialText(key).split('\n').map((satir) => duz(satir).trim());
    const basilan = satirlar(kur().content).filter((satir) => !ETIKET.test(satir));
    expect(basilan.length).toBeGreaterThan(2);
    const eksik = basilan.map((satir) => satir.replace('₺777,43', '{tutar}').replace('₺61,17', '{öteki dosyadaki alacak}').replace(' kayıtlı taşınmaz ', ' kayıtlı {taşınmaz} ').replace(HAKLAR, '{hak ve alacak}').replace(/\d{2}\.\d{2}\.\d{4} günü itibarıyla/, '{gün} günü itibarıyla'))
      .filter((satir) => !onay.includes(satir));
    expect(eksik).toEqual([]);
    for (const satir of basilan) { const hak = HAKLAR.exec(satir); if (hak) expect(officialText(key)).toContain(`"${hak[0]}"`); } // türe göre değişen söz de onaya sunulur
  });

  it('maaş haczinin talep cümlesi ve 1/4 oranı onay metnindedir', () => {
    expect(officialText('MAAS_HACZI')).toContain("borçluya ödenen maaş ve ücretin 1/4'üne haciz konulması rica olunur.");
  });
});

describe('S45: rehin, ipotek, iflas ve kambiyo ihtarları resmî örnekteki unsurları taşır', () => {
  it('kambiyo (Örnek 10, m. 168/4 ve 168/6): imza inkârının sonucu ve iki ayrı mal beyanı süresi', () => {
    const metin = paymentOrderNoticeText('KAMBIYO');
    expect(metin).toMatch(/5 GÜN içinde ayrıca ve açıkça bir dilekçe ile icra mahkemesine bildirmeniz, aksi halde senetteki imzanın bu takipte sizden sadır sayılacağı/);
    expect(metin).toMatch(/haksız yere inkâr ederseniz .*yüzde onu oranında para cezasına/);
    expect(metin).toMatch(/itiraz etmediğiniz ve borcu ödemediğiniz takdirde 10 GÜN içinde İİK m\. 74, itiraz edip de itirazınız reddedildiği takdirde 3 GÜN içinde İİK m\. 75 gereğince mal beyanında bulunmanız.*hapisle tazyik.*ayrıca hapisle cezalandırılacağınız/);
  });

  it('taşınır rehni (Örnek 8, m. 146-147) ve ipotek (Örnek 9, m. 149/b-150)', () => {
    const [rehin, ipotek] = [paymentOrderNoticeText('TASINIR_REHNI'), paymentOrderNoticeText('IPOTEK')];
    for (const metin of [rehin, ipotek]) expect(metin).toMatch(/cihet ve miktarını açıkça göstermediğiniz takdirde itiraz etmemiş sayılacağınız.*imzayı inkâr ediyorsanız bunu ayrıca ve açıkça bildirmeniz/);
    expect(rehin).toMatch(/rehin hakkına açıkça itiraz etmediğiniz takdirde .*tartışma konusu olamayacağı.*haciz yolu ile devamını .*mal beyanında bulunmanızı isteyebileceği/);
    expect(ipotek).toMatch(/rehin hakkının itiraz konusu yapılamayacağı/);
  });

  it('kambiyo iflas (Örnek 12): itiraz edilirse alacaklının ne isteyebileceği de yazar', () => {
    expect(paymentOrderNoticeText('IFLAS_KAMBIYO')).toMatch(/itiraz ve şikâyetinizin kaldırılmasını ve iflasınıza karar verilmesini isteyebileceği/);
  });

  it('icra emri: ipotekte 30 gün ve taşınmazın satışı (Örnek 6), taşınır rehninde 7 gün ve rehnedilmiş malın satışı (Örnek 44); hapis tehdidi yoktur', () => {
    const [ipotek, rehin] = [officialText('ICRA_EMRI_IPOTEK'), officialText('ICRA_EMRI_TASINIR_REHNI')];
    expect(ipotek).toMatch(/30 GÜN içinde.*icra mahkemesinden icranın geri bırakılmasına dair bir karar getirilmezse alacaklının taşınmazın satışını isteyebileceği/);
    expect(rehin).toMatch(/7 GÜN içinde.*geri bırakılmasına dair bir karar getirilmezse alacaklının rehnedilmiş malın satışını isteyebileceği/);
    for (const metin of [ipotek, rehin]) expect(metin).not.toMatch(/hapis|mal beyan|itiraz/i);
  });
});

describe('S44: metin sürümü', () => {
  const anahtarlar = Object.keys(OFFICIAL_TEXT_VERSIONS) as OfficialTextKey[];

  it('metin değişirse özet uymaz: sürüm artırılmadan metin değiştirilemez', () => {
    expect(anahtarlar.map((key) => [key, officialTextDigest(key)])).toEqual(anahtarlar.map((key) => [key, OFFICIAL_TEXT_VERSIONS[key].digest]));
  });

  it('depoda hiçbir metin onaylı değildir; ekran büronun onayına göre konuşur', () => {
    expect(anahtarlar).toHaveLength(19);
    for (const key of anahtarlar) {
      expect(OFFICIAL_TEXT_VERSIONS[key].approval).toBe('ONAY_BEKLIYOR');
      expect(officialTextNotice(key, false)).toMatchObject({ key, approval: 'ONAY_BEKLIYOR', message: expect.stringMatching(new RegExp(`sürüm ${OFFICIAL_TEXT_VERSIONS[key].version.replace('.', '\\.')}\\).*onay bekliyor`)) });
      expect(officialTextNotice(key, true)).toMatchObject({ approval: 'ONAYLI', message: expect.not.stringContaining('bekliyor') });
    }
  });
});

describe('S47: 6183 kapalıdır', () => {
  it('kamu alacağı işareti hangi kayıtta olursa olsun ödeme emri yolu çözülmez, icra emri de çıkmaz; süre tablosunda günü yoktur', () => {
    const kaynaklar: PaymentOrderSource[] = [{ proceedingType: 'PUBLIC_RECEIVABLE' }, { type: 'PUBLIC_RECEIVABLE' }, { subType: 'public_receivable' }, { takipTuruCode: 'PUBLIC_RECEIVABLE', executionPath: 'IPOTEK' }];
    for (const kaynak of kaynaklar) {
      for (const kind of ['ILAMSIZ', 'KAMBIYO_CEK'] as const) expect(() => resolvePaymentOrderPath(kaynak, { kind })).toThrow(/6183 .*ödeme emri üretimi kapalıdır/);
      expect(() => resolveExecutionOrderPath(kaynak, { kind: 'ILAMLI' })).toThrow(/6183 .*icra emri düzenlenmez/);
    }
    expect(resolveLegalPeriodRule('PUBLIC_RECEIVABLE', null)?.performanceDays ?? null).toBeNull();
    expect(resolveLegalPeriodRule('PUBLIC_RECEIVABLE', null)?.objectionDays ?? null).toBeNull();
  });
});

describe('S46: süre merkezden gelir', () => {
  const kaynak = (yol: string) => readFileSync(join(__dirname, '../../../..', yol), 'utf8');
  const YOLLAR: PaymentOrderPath[] = ['ILAMSIZ', 'KAMBIYO', 'TASINIR_REHNI', 'IPOTEK', 'IFLAS_ADI', 'IFLAS_KAMBIYO'];
  const hazir = [...kaynak('prisma/seed-document-templates.ts').matchAll(/code: '(\w+)'[\s\S]*?templateContent: `([\s\S]*?)`/g)].map(([, code, metin]) => [code, metin] as const);

  it('kurulumla gelen bütün ödeme emri şablonları altı takip yolunun hepsinde süre denetiminden geçer', () => {
    const emirler = hazir.filter(([code]) => code.startsWith('ODEME_EMRI'));
    expect(emirler.map(([code]) => code)).toEqual(['ODEME_EMRI_GENEL', 'ODEME_EMRI_NAFAKA', 'ODEME_EMRI_DOVIZ']);
    for (const [, metin] of emirler) for (const yol of YOLLAR) expect(() => assertStoredPeriodsMatch(metin, yol)).not.toThrow();
  });

  it('hazır şablonlarda ve belge metinlerinde elle yazılmış gün sayısı yoktur', () => {
    const ELLE = /(?<![\w$}{])\d+\s*(?:\([^)]*\)\s*)?g[uü]n(?:l[uü]k)?\b/gi;
    for (const [code, metin] of hazir) expect({ code, bulunan: metin.match(ELLE) }).toEqual({ code, bulunan: null });
    for (const yol of ['src/modules/document/template.service.ts', 'src/modules/template-engine/template-engine.service.ts', 'src/modules/ai/ai-document.service.ts', 'src/modules/ai/ai.service.ts']) {
      const satirlar = kaynak(yol).split('\n').filter((satir) => !/^\s*(\/\/|\*|\/\*)/.test(satir));
      expect({ yol, bulunan: satirlar.flatMap((satir) => satir.replace(/\/\/.*$/, '').match(ELLE) ?? []) }).toEqual({ yol, bulunan: [] });
    }
  });

  it('89/3 muhatabına on beş gün tanınır: tebliğin sekizinci gününde süre dolmuş sayılmaz', () => {
    const servis = new ThirdPartyService({} as never, {} as never, {} as never, {} as never, {} as never);
    const once = (gun: number) => new Date(Date.now() - gun * 86_400_000);
    const onceki = { ihbarname89_1_date: once(160), ihbarname89_1_served_on: once(155), ihbarname89_2_date: once(120), ihbarname89_2_served_on: once(115) };
    const uc = (gun: number) => servis.getIhbarnameStatus({ ...onceki, ihbarname89_3_date: once(60), ihbarname89_3_served_on: once(gun) });
    expect(uc(8)).toMatchObject({ nextAction: 'WAIT_RESPONSE' });
    expect(uc(25)).toMatchObject({ nextAction: 'COMPLETED' }); // son gün tatile rastlasa da dolmuştur; kesin gün garnishment-notice-period testinde
    // Gönderim günü tek başına süreyi başlatmaz (İİK m. 89)
    expect(servis.getIhbarnameStatus({ ihbarname89_3_date: once(60) })).toMatchObject({ nextAction: 'ENTER_SERVICE_DAY' });
  });
});
