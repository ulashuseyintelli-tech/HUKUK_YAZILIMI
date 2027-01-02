import { TemplateService } from '../../document/template.service';
import { assertCaseDocumentRequirements, assertClientDraftRequirements } from '../case-document-requirements';
import { assertStoredPeriodsMatch, filingExecutionPath, paymentOrderNoticeText, resolvePaymentOrderPath, type PaymentOrderPath, type PaymentOrderSource } from '../payment-order-notice';
import { resolveProceedingSelection } from '../template-case-classification';
import { TemplateEngineService, type TemplateData } from '../template-engine.service';
import { sentetikOran } from './sentetik-oran';

/** Ödeme emrinin süreleri takip yoluna göre: İİK m. 60, 62, 146, 147, 149/b, 150, 155, 168, 171 (mevzuat.gov.tr). Değerler sentetiktir. */

const YOLLAR: Array<[PaymentOrderPath, number[], PaymentOrderSource]> = [
  ['ILAMSIZ', [7], { takipTuruCode: 'ILAMSIZ_GENEL', executionPath: 'HACIZ' }],
  ['KAMBIYO', [10, 5, 3], { takipTuruCode: 'KAMBIYO_CEK', executionPath: 'HACIZ' }],
  ['TASINIR_REHNI', [15, 7], { takipTuruCode: 'REHIN_TASINIR', executionPath: 'REHIN' }],
  ['IPOTEK', [30, 7], { takipTuruCode: 'REHIN_TASINMAZ', executionPath: 'REHIN' }],
  ['IFLAS_ADI', [7], { takipTuruCode: 'IFLAS_ADI', executionPath: 'IFLAS' }],
  ['IFLAS_KAMBIYO', [5], { takipTuruCode: 'IFLAS_KAMBIYO', executionPath: 'IFLAS' }],
];
const gunler = (text: string) => [...new Set([...text.matchAll(/(\d+) (?:g[uü]n)/gi)].map((m) => Number(m[1])))];
const coz = (source: PaymentOrderSource, enstruman: string[] = []) => resolvePaymentOrderPath(source, resolveProceedingSelection(source, enstruman));
const nedeni = (is: () => unknown): string | undefined => {
  try { is(); } catch (error) { return (error as { response?: { code?: string } }).response?.code; }
  return undefined;
};
const veri = (over: Partial<TemplateData>): TemplateData => ({
  fileNumber: 'T-1', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik', city: 'Ankara' }, creditors: [{ type: 'COMPANY', name: 'Sentetik A.Ş.' }], lawyers: [],
  debtors: [{ type: 'COMPANY', name: 'Sentetik Ltd.' }], claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100, currency: 'TRY' }],
  totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' }, interestInfo: { type: 'YOK', description: '', variableRate: false, demanded: false }, caseType: '', subCategory: '', executionPath: 'HACIZ', ...over,
});

describe('ödeme emri süreleri', () => {
  const motor = new TemplateEngineService({} as never, sentetikOran(), { log: jest.fn() } as never);

  it.each(YOLLAR)('%s: metin ve PDF aynı süreleri yazar', (path, beklenen, source) => {
    expect(coz(source)).toBe(path);
    const metin = motor.generateOdemeEmri(veri({ caseType: source.takipTuruCode!, executionPath: source.executionPath! }));
    expect(gunler(metin.content)).toEqual(beklenen);
    expect(metin.content).not.toMatch(/\{\{/);
    expect(JSON.stringify(metin.title + metin.content).includes('ÖRNEK 7') || metin.content.includes('ÖRNEK NO: 7')).toBe(path === 'ILAMSIZ');
    const pdf = JSON.stringify(new TemplateService().getPaymentOrderTemplate({ fileNumber: 'T', creditor: { name: 'A' }, debtor: { name: 'B' }, amounts: { principal: 1, total: 1, currency: 'TRY' }, dates: { created: new Date() } } as never, path));
    expect(gunler(pdf)).toEqual(beklenen);
  });

  it.each<[PaymentOrderPath, number]>([['ILAMSIZ', 7], ['TASINIR_REHNI', 8], ['IPOTEK', 9], ['KAMBIYO', 10], ['IFLAS_ADI', 11], ['IFLAS_KAMBIYO', 12]])('%s: resmî örnek numarası %i', (path, numara) => {
    const source = YOLLAR.find(([yol]) => yol === path)![2];
    const { title, content } = motor.generateOdemeEmri(veri({ caseType: source.takipTuruCode!, executionPath: source.executionPath! }));
    expect(title).toMatch(new RegExp(`ÖRNEK ${numara}\\b`));
    expect(content.match(/\(ÖRNEK NO: \d+\)/g)).toEqual([`(ÖRNEK NO: ${numara})`]);
  });

  it('haciz dışı yollar mal beyanı ve hapis yazmaz; yolun kendi sonucunu yazar', () => {
    const metin = (path: PaymentOrderPath) => paymentOrderNoticeText(path);
    for (const path of ['TASINIR_REHNI', 'IPOTEK', 'IFLAS_ADI', 'IFLAS_KAMBIYO'] as const) expect(metin(path)).not.toMatch(/hapis|cebri icra/i);
    for (const path of ['IPOTEK', 'IFLAS_ADI', 'IFLAS_KAMBIYO'] as const) expect(metin(path)).not.toMatch(/mal beyan/i);
    expect(metin('TASINIR_REHNI').match(/mal beyan/g)).toHaveLength(1); // yalnız haciz yoluna dönülürse (m. 147/2, Örnek 8)
    expect(metin('TASINIR_REHNI')).toContain('rehnin satılacağı');
    expect(metin('IPOTEK')).toContain('rehin hakkının itiraz konusu yapılamayacağı');
    expect(metin('IFLAS_ADI')).toContain('konkordato teklif edebileceğiniz');
    expect(metin('IFLAS_KAMBIYO')).toContain('ticaret mahkemesinden iflasınızı');
  });

  it.each<[string, PaymentOrderSource, PaymentOrderPath]>([
    ['ilamsız takip türü, ipotek yolu', { takipTuruCode: 'ILAMSIZ_GENEL', executionPath: 'IPOTEK' }, 'IPOTEK'],
    ['taşınır rehni formu', { subType: 'FORM_8', formType: { code: 'FORM_8', procedureType: 'REHIN' } }, 'TASINIR_REHNI'],
    ['çek takibi, iflas yolu', { takipTuruCode: 'KAMBIYO_CEK', executionPath: 'IFLAS' }, 'IFLAS_KAMBIYO'],
    ['genel takip, iflas yolu', { proceedingType: 'GENERAL_EXECUTION', executionPath: 'IFLAS' }, 'IFLAS_ADI'],
    ['iflas, türü adi', { proceedingType: 'BANKRUPTCY', bankruptcyType: 'ORDINARY' }, 'IFLAS_ADI'],
    ['iflas formu (kambiyo)', { formType: { code: 'FORM_12', procedureType: 'KAMBIYO', isKambiyo: true } }, 'IFLAS_KAMBIYO'],
    ['seçim yok', { type: 'GENERAL_EXECUTION' }, 'ILAMSIZ'],
  ])('%s', (_ad, source, beklenen) => expect(coz(source)).toBe(beklenen));

  it.each<[string, PaymentOrderSource, string]>([
    ['rehin türü yazılmamış', { proceedingType: 'GENERAL_EXECUTION', executionPath: 'REHIN' }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['yalnız rehin takibi', { proceedingType: 'PLEDGE' }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['iflas türü yazılmamış', { executionPath: 'IFLAS' }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['iflas takibi, türü boş', { proceedingType: 'BANKRUPTCY' }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['rehin ile iflas birlikte', { takipTuruCode: 'REHIN_TASINIR', executionPath: 'IFLAS' }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['kambiyo ile ipotek birlikte', { takipTuruCode: 'KAMBIYO_CEK', executionPath: 'IPOTEK' }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['adi iflas ile kambiyo birlikte', { takipTuruCode: 'IFLAS_ADI', formType: { isKambiyo: true } }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['kamu alacağı', { proceedingType: 'PUBLIC_RECEIVABLE' }, 'ODEME_EMRI_SURESI_BELIRSIZ'],
    ['ilamlı ipotek formu', { takipTuruCode: 'REHIN_TASINMAZ', formType: { code: 'FORM_6', procedureType: 'IPOTEK', hasJudgment: true } }, 'ILAMLI_TAKIPTE_ICRA_EMRI'],
  ])('%s: ödeme emri durur', (_ad, source, code) => expect(nedeni(() => coz(source))).toBe(code));

  it('ortak belge kapısı ve dosyasız taslak aynı nedenle durur; ilamlı takip türü iflas yolunda icra emri vermez', () => {
    const kapi = (source: PaymentOrderSource, documentType: 'odeme-emri' | 'icra-emri' | 'takip-talebi') => () =>
      assertCaseDocumentRequirements({ source, documentType, selection: resolveProceedingSelection(source), court: { missing: [], conflicting: [], courtInfo: { name: 'M', caseNumber: '1', decisionNumber: '2', decisionDate: '2026-01-01' } } });
    expect(nedeni(kapi({ executionPath: 'IFLAS' }, 'odeme-emri'))).toBe('ODEME_EMRI_SURESI_BELIRSIZ');
    expect(nedeni(kapi({ executionPath: 'IFLAS' }, 'takip-talebi'))).toBeUndefined();
    expect(nedeni(() => assertClientDraftRequirements({ caseType: 'GENEL_ICRA', executionPath: 'REHIN' }, 'odeme-emri'))).toBe('ODEME_EMRI_SURESI_BELIRSIZ');
    expect(nedeni(kapi({ proceedingType: 'JUDGMENT_ENFORCEMENT', judgmentExecutionType: 'MORTGAGE_JUDGMENT' }, 'icra-emri'))).toBe('REHIN_BILGISI_EKSIK');
    expect(nedeni(kapi({ takipTuruCode: 'ILAMLI', executionPath: 'IFLAS' }, 'icra-emri'))).toBe('ICRA_EMRI_SURESI_BELIRSIZ');
    expect(nedeni(kapi({ proceedingType: 'JUDGMENT_ENFORCEMENT', judgmentExecutionType: 'MONEY_OR_SECURITY' }, 'icra-emri'))).toBeUndefined();
  });

  it('kayıtlı şablondaki gün sayısı takip yoluna uymuyorsa belge durur', () => {
    expect(nedeni(() => assertStoredPeriodsMatch('10 GÜN içinde ödemeniz, 7 GÜN içinde itiraz', 'ILAMSIZ'))).toBe('SABLON_SURESI_UYUSMUYOR');
    expect(nedeni(() => assertStoredPeriodsMatch('7 (yedi) gün içinde', 'KAMBIYO'))).toBe('SABLON_SURESI_UYUSMUYOR');
    expect(nedeni(() => assertStoredPeriodsMatch('Süre yazmayan şablon', 'IPOTEK'))).toBe('SABLON_SURESI_UYUSMUYOR');
    expect(nedeni(() => assertStoredPeriodsMatch('7 (yedi) gün içinde', 'ILAMSIZ'))).toBeUndefined();
    expect(nedeni(() => assertStoredPeriodsMatch('Süre yazmayan şablon', 'ILAMSIZ'))).toBeUndefined();
  });

  it.each<[string, PaymentOrderPath, string | undefined]>([
    ['<b>10</b> gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['ON (10) GÜN içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['on gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['ON BEŞ GÜN içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['10&nbsp;gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['10 g&uuml;n içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['7 iş günü içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['10 işgünü içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['10 (on) tam gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['{{paymentDays}} işgünü içinde ödeyin', 'KAMBIYO', 'SABLON_SURESI_UYUSMUYOR'],
    ['7 tam gün içinde ödeyin', 'ILAMSIZ', undefined],
    ['7 (on) gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['5-7 gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['{{fileNumber}} gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['1<b>7</b> gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['süre < 10 gün içinde ödeyin <b>hemen</b>', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'], // işaret olmayan "<" süreyi yutmaz
    ['1<span style="x">7</span> gün içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['<p class="b">7 gün</p><STRONG>7</STRONG> gün içinde ödeyin', 'ILAMSIZ', undefined],
    ["{{subCategory ? '10' : '7'}} gün içinde ödeyin", 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['BES GUN ICINDE odeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['{{date}} günü düzenlendi, son gün ve 01.02.2026 günü dahil; {{paymentDays}} gün içinde ödeyin', 'ILAMSIZ', undefined],
    ['iki hafta içinde ödeyin', 'ILAMSIZ', 'SABLON_SURESI_UYUSMUYOR'],
    ['yedi gün içinde ödeyin; takip günündeki kur ve ödeme günü aynıdır', 'ILAMSIZ', undefined],
    ['<b>7</b>&nbsp;GÜN içinde ödeyin', 'IFLAS_ADI', undefined],
    // Ödeme ve itiraz süresi farklı yolda elle yazılmış sayının hangi süre olduğu metinden doğrulanamaz
    ['5 gün içinde ödeyin, 10 gün içinde itiraz edin', 'KAMBIYO', 'SABLON_SURESI_UYUSMUYOR'],
    ['7 gün içinde ödeyin', 'IPOTEK', 'SABLON_SURESI_UYUSMUYOR'],
    ['{{paymentDays}} gün içinde ödeyin, 10 gün içinde itiraz edin', 'KAMBIYO', 'SABLON_SURESI_UYUSMUYOR'],
    ['{{paymentDays}} gün içinde ödeyin, {{objectionDays}} gün içinde itiraz edin', 'KAMBIYO', undefined],
    ['{{paymentDays}} gün içinde ödeyin, {{objectionDays}} gün içinde itiraz edin', 'IPOTEK', undefined],
  ])('kayıtlı şablon "%s" (%s): %s', (metin, path, code) => expect(nedeni(() => assertStoredPeriodsMatch(metin, path))).toBe(code));

  it.each<[string, PaymentOrderSource, string]>([
    ['yalnız takip türünden taşınır rehni', { takipTuruCode: 'REHIN_TASINIR', executionPath: 'HACIZ' }, 'REHIN'],
    ['yalnız takip türünden ipotek', { proceedingType: 'MORTGAGE', executionPath: 'HACIZ' }, 'IPOTEK'],
    ['yalnız formdan ipotek', { formType: { code: 'FORM_9', procedureType: 'IPOTEK' }, executionPath: 'HACIZ' }, 'IPOTEK'],
    ['yalnız takip türünden iflas', { proceedingType: 'BANKRUPTCY', executionPath: 'HACIZ' }, 'IFLAS'],
    ['türü yazılmamış rehin', { proceedingType: 'PLEDGE', executionPath: 'HACIZ' }, 'REHIN'],
    ['haciz', { takipTuruCode: 'ILAMSIZ_GENEL', executionPath: 'HACIZ' }, 'HACIZ'],
    ['tahliye', { takipTuruCode: 'ILAMSIZ_GENEL', executionPath: 'TAHLIYE' }, 'TAHLIYE'],
    ['yol yazılmamış', { takipTuruCode: 'ILAMSIZ_GENEL' }, 'HACIZ'],
  ])('takip talebinin 9. maddesi: %s', (_ad, source, yol) => expect(filingExecutionPath(source)).toBe(yol));
  it.each<[string, PaymentOrderSource]>([
    ['rehin ile iflas', { takipTuruCode: 'REHIN_TASINIR', executionPath: 'IFLAS' }],
    ['ipotek ile taşınır rehni', { takipTuruCode: 'REHIN_TASINIR', executionPath: 'IPOTEK' }],
    ['ipotek ile kambiyo', { takipTuruCode: 'KAMBIYO_CEK', executionPath: 'IPOTEK' }],
    ['ipotek ile tahliye', { proceedingType: 'MORTGAGE', executionPath: 'TAHLIYE' }],
  ])('takip yolu çelişiyorsa takip talebi durur: %s', (_ad, source) => expect(nedeni(() => filingExecutionPath(source))).toBe('TAKIP_YOLU_BELIRSIZ'));

  it('dosyasız takip talebi taslağı da 9. maddeye takip türünün yolunu yazar', async () => {
    const taslak = await motor.resolveDraftInterest(veri({ caseType: 'REHIN_TASINMAZ', executionPath: 'HACIZ' }), 'buro', 'takip-talebi', 'TEXT');
    expect(taslak.executionPath).toBe('IPOTEK');
    expect(motor.generateTakipTalebi(taslak).content).toMatch(/İPOTEK/);
  });
});
