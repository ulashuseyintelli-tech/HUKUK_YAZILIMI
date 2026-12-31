import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ThirdPartyService } from '../../debtor/third-party.service';
import { TemplateService } from '../../document/template.service';
import { OFFICIAL_TEXT_VERSIONS, officialTextDigest, officialTextNotice, type OfficialTextKey } from '../official-notice-texts';
import { resolveLegalPeriodRule } from '../../legal-deadline/legal-period-rule-matrix';
import { assertExecutionOrderPeriodKnown, assertStoredPeriodsMatch, paymentOrderNoticeText, resolvePaymentOrderPath, type PaymentOrderPath, type PaymentOrderSource } from '../payment-order-notice';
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
const belge = { fileNumber: 'T', creditor: { name: 'Sentetik A' }, debtor: { name: 'Sentetik B' }, amounts: { principal: 777.43, total: 777.43, currency: 'TRY' }, dates: { created: new Date() } } as never;
const ucuncu = { name: 'Sentetik Banka', type: 'BANKA' as const, firstIhbarnameDate: '01.02.2026', secondIhbarnameDate: '01.03.2026' };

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
    expect(metin).toMatch(/alacaklinin talebi uzerine.*uc ayi gecmemek uzere hapisle tazyik/);
    expect(metin).not.toMatch(/mal beyaninda bulunmaniz, aksi halde hapisle tazyik/);
  });

  it('icra emri: ödeme, icranın geri bırakılması ve mal beyanı ihtarı madde 32 gibidir', () => {
    const metin = motor.generateIcraEmri(veri({ proceedingKind: 'ILAMLI' })).content;
    expect(metin).toMatch(/7 GUN icinde/);
    expect(metin).toMatch(/icranin geri birakilmasina dair .*karar getirmediginiz takdirde cebri icra yapilacagi/);
    expect(metin).toMatch(/mal beyaninda bulunmaniz.*hapisle tazyik olunacaginiz/);
    expect(metin).not.toMatch(/nafaka|344/i);
  });

  it('nafaka icra emri: tazyik hapsi alacaklının şikâyetine bağlıdır ve kararın gereği yerine gelince sona erer (m. 344)', () => {
    const metin = motor.generateIcraEmri(veri({ proceedingKind: 'NAFAKA' })).content;
    expect(metin).toMatch(/alacaklinin sikayeti uzerine .*uc aya kadar tazyik hapsine karar verilecegi/);
    expect(metin).toMatch(/geregi yerine getirilirse tahliye/);
    expect(metin).not.toMatch(/tazyik hapsi ile cezalandiril/);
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
  });

  it('89/1 ve 89/2 kanunun 2-5., 89/3 ise 3-5. fıkralarını muhataba bildirir', () => {
    const metinler = [belgeler.getIhbarname89_1Template(belge, ucuncu), belgeler.getIhbarname89_2Template(belge, ucuncu), belgeler.getIhbarname89_3Template(belge, ucuncu)].map((d) => duz(yazi(d)));
    const fikra = [/keyfiyeti, haciz ihbarnamesinin kendisine tebliğinden itibaren yedi gün içinde/, /mahkemece, dava konusu şeyin yüzde yirmisinden aşağı olmamak üzere/, /338 inci maddenin 1 inci fıkrası/, /65 inci madde hükmü uygulanır/];
    expect(metinler.map((m) => fikra.map((f) => f.test(m)))).toEqual([[true, true, true, true], [true, true, true, true], [false, true, true, true]]);
  });
});

describe('S44: metin sürümü', () => {
  const anahtarlar = Object.keys(OFFICIAL_TEXT_VERSIONS) as OfficialTextKey[];

  it('metin değişirse özet uymaz: sürüm artırılmadan metin değiştirilemez', () => {
    expect(anahtarlar.map((key) => [key, officialTextDigest(key)])).toEqual(anahtarlar.map((key) => [key, OFFICIAL_TEXT_VERSIONS[key].digest]));
  });

  it('hiçbir metin onaylı görünmez; ekrana sürümü ve onay beklediğini söyler', () => {
    expect(anahtarlar).toHaveLength(11);
    for (const key of anahtarlar) {
      expect(OFFICIAL_TEXT_VERSIONS[key].approval).toBe('ONAY_BEKLIYOR');
      expect(officialTextNotice(key)).toMatchObject({ key, approval: 'ONAY_BEKLIYOR', message: expect.stringMatching(/sürüm 2026-12-31\.1.*avukat onayını bekliyor/) });
    }
  });
});

describe('S47: 6183 kapalıdır', () => {
  it('kamu alacağı işareti hangi kayıtta olursa olsun ödeme emri yolu çözülmez, icra emri de çıkmaz; süre tablosunda günü yoktur', () => {
    const kaynaklar: PaymentOrderSource[] = [{ proceedingType: 'PUBLIC_RECEIVABLE' }, { type: 'PUBLIC_RECEIVABLE' }, { subType: 'public_receivable' }, { takipTuruCode: 'PUBLIC_RECEIVABLE', executionPath: 'IPOTEK' }];
    for (const kaynak of kaynaklar) {
      for (const kind of ['ILAMSIZ', 'KAMBIYO_CEK'] as const) expect(() => resolvePaymentOrderPath(kaynak, { kind })).toThrow(/6183 .*ödeme emri üretimi kapalıdır/);
      expect(() => assertExecutionOrderPeriodKnown(kaynak)).toThrow(/6183 .*icra emri düzenlenmez/);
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

  it('89/3 muhatabına on beş gün tanınır: sekizinci günde süre dolmuş sayılmaz, on altıncı günde dolar', () => {
    const servis = new ThirdPartyService({} as never, {} as never, {} as never, {} as never, {} as never);
    const once = (gun: number) => new Date(Date.now() - gun * 86_400_000);
    expect(servis.getIhbarnameStatus({ ihbarname89_3_date: once(8) })).toMatchObject({ nextAction: 'WAIT_RESPONSE' });
    expect(servis.getIhbarnameStatus({ ihbarname89_3_date: once(16) })).toMatchObject({ nextAction: 'COMPLETED' });
    expect(servis.getIhbarnameStatus({ ihbarname89_2_date: once(8) })).toMatchObject({ nextAction: 'SEND_89_3' });
  });
});
