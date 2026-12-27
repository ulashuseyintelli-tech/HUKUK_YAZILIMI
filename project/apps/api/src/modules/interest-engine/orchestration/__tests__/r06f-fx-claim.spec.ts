/** H-01: döviz alacağın talep biçimi hesabı belirler. 10.000 USD, 4/a %3,65 → günde 1 USD; TL kanuni %36,5. */
import { buildEngineAccount } from '../../engine-account/engine-account';
import { balance, day, feri, interestFree, payment, principal } from './r06f-balance.fixture';

const FILING = '2025-02-01';
const bank = { kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2025-01-01', validTo: '2025-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı' };
const usd = (id: string, start: string, extra: Record<string, unknown> = {}) =>
  principal(id, 10000, start, { currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [bank], ...extra });
const EXPLICIT = { interestTypeSource: 'REQUEST_EXPLICIT' };
const fxCase = (form: string | null, extra: Record<string, unknown> = {}) => ({
  caseDate: day(FILING), currency: 'USD', fxClaimForm: form, exchangeDate: day(FILING), fxRate: 40, fxRateType: 'EFEKTIF_SATIS', fxRateSource: 'Sentetik kur', metadata: EXPLICIT, ...extra,
});
const VADE = '2025-01-12';
type Raw = Awaited<ReturnType<typeof balance>>;
const codes = (raw: Raw) => raw.diagnostics.perCurrency.map((d) => d.code);
const rows = (raw: Raw) => raw.currencyResults.map((r) => [r.currency, r.result?.totalDue ?? null]);

describe('H-01: döviz talep biçimi', () => {
  it.each(['FIILI_ODEME_KURU', 'AYNEN_ODEME'])('%s: alacak dövizde kalır, döviz faizi sürer', async (form) => {
    const raw = await balance({ caseRow: fxCase(form), items: [usd('a', '2025-01-22')] }, '2025-02-11');
    expect(rows(raw)).toEqual([['USD', 10020]]);
  });

  it('takip kuru: 10 günlük USD faizi ve asıl alacak çevrilir, sonra TL faizi yalnız asıl alacağa işler', async () => {
    const raw = await balance({ caseRow: fxCase('TAKIP_TARIHI_KURU'), items: [usd('a', '2025-01-22')] }, '2025-02-11');
    // 10 USD × 40 = 400 TL; 400.000 × %36,5 × 10/365 = 4.000 TL
    expect(rows(raw)).toEqual([['TRY', 404400]]);
    expect(raw.currencyResults[0].result).toMatchObject({ totalInterest: 4400, preEnforcementInterest: 400, postEnforcementInterest: 4000 });
    const note = raw.diagnostics.perCurrency.find((d) => d.code === 'FX_CLAIM_CONVERTED');
    expect(note).toMatchObject({ currency: 'TRY', message: expect.stringMatching(/01\.02\.2025 günlü 40 efektif satış kuru.*Sentetik kur.*10 USD faiz/) });
    const account = buildEngineAccount({ balance: raw, itemLabels: new Map([['a', 'Asıl Alacak']]) });
    expect(account.paraBirimleri[0]).toMatchObject({ paraBirimi: 'TRY', asilAlacak: 400000, takipOncesiFaiz: 400, takipSonrasiFaiz: 4000, kalanBorc: 404400 });
    expect(account.paraBirimleri[0].donemler.every((d) => d.alacak === 'Asıl Alacak')).toBe(true);
  });

  it('takip kurunda TL ödeme doğrudan sayılır; alacak dövizdeyken yazılmış ödeme kuru uygulanmaz', async () => {
    const paymentConversions = [{ paymentId: 'o1', paymentCurrency: 'TRY', rateDate: '2025-02-11', rate: 50, sourceReference: 'Sentetik kur' }];
    const raw = await balance({ caseRow: fxCase('TAKIP_TARIHI_KURU'), items: [usd('a', FILING, { paymentConversions })], payments: [payment('o1', '2025-02-11', 404000)] }, '2025-02-11');
    expect(rows(raw)).toEqual([['TRY', 0]]);
  });

  it('takip kurunda kayıtlı döviz faizi de takip kuruyla çevrilir', async () => {
    const items = [usd('a', '2025-01-22'), feri('i', 'INTEREST', 10, { currency: 'USD', interestAccrualStatus: null, interestStartDate: day('2025-01-22'), interestEndDate: day(FILING) })];
    const raw = await balance({ caseRow: fxCase('TAKIP_TARIHI_KURU'), items }, '2025-02-11');
    expect(rows(raw)).toEqual([['TRY', 404400]]);
    expect(raw.recordedInterestItems).toEqual([expect.objectContaining({ claimItemId: 'i', amount: 400, currency: 'TRY' })]);
  });

  it('vade kuru: baştan TL faizi işler; kalemin kendi TL türü yeter', async () => {
    const items = [usd('a', VADE, { interestTypeCode: 'LEGAL_3095', interestRateSchedule: null, dueDate: day(VADE) })];
    const raw = await balance({ caseRow: fxCase('VADE_KURU', { exchangeDate: day(VADE), metadata: null }), items }, FILING);
    expect(rows(raw)).toEqual([['TRY', 408000]]);
  });

  it('faiz istenmeyen alacak yalnız çevrilir', async () => {
    const raw = await balance({ caseRow: fxCase('TAKIP_TARIHI_KURU', { metadata: null }), items: [interestFree('a', 10000, { currency: 'USD' })] }, '2025-02-11');
    expect(rows(raw)).toEqual([['TRY', 400000]]);
  });

  const late = { exchangeDate: day(VADE) };
  const legal = (extra: Record<string, unknown> = {}) => usd('a', VADE, { interestTypeCode: 'LEGAL_3095', interestRateSchedule: null, dueDate: day(VADE), ...extra });
  it.each<[string, Record<string, unknown>, Array<Record<string, unknown>>, Array<Record<string, unknown>>, string, string]>([
    ['talep biçimi seçilmemiş', fxCase(null), [usd('a', FILING)], [], '2025-02-11', 'FX_CLAIM_FORM_MISSING'],
    ['belirlenen TL karşılığı', fxCase('TL_KARSILIGI', { fxTlEquivalent: 400000 }), [usd('a', FILING)], [], '2025-02-11', 'FX_TL_EQUIVALENT_NOT_SPLIT'],
    ['kur yazılmamış', fxCase('TAKIP_TARIHI_KURU', { fxRate: null }), [usd('a', FILING)], [], '2025-02-11', 'FX_RATE_MISSING'],
    ['kur türü yazılmamış', fxCase('TAKIP_TARIHI_KURU', { fxRateType: null }), [usd('a', FILING)], [], '2025-02-11', 'FX_RATE_MISSING'],
    ['kur günü takip günü değil', fxCase('TAKIP_TARIHI_KURU', late), [usd('a', FILING)], [], '2025-02-11', 'FX_RATE_DAY_MISMATCH'],
    ['alacağın vadesi yazılmamış', fxCase('VADE_KURU', late), [legal({ dueDate: null })], [], '2025-02-11', 'FX_RATE_DAY_MISMATCH'],
    ['faiz vadeden önce', fxCase('VADE_KURU', late), [legal({ interestStartDate: day('2025-01-02') })], [], '2025-02-11', 'FX_START_BEFORE_MATURITY'],
    ['vade kurunda kayıtlı döviz faizi', fxCase('VADE_KURU', late), [legal(), feri('i', 'INTEREST', 10, { currency: 'USD', interestAccrualStatus: null })], [], '2025-02-11', 'FX_RECORDED_INTEREST_CONVERSION'],
    ['TL faiz türü seçilmemiş', fxCase('TAKIP_TARIHI_KURU', { metadata: null }), [usd('a', FILING)], [], '2025-02-11', 'FX_TL_INTEREST_TYPE_MISSING'],
    ['takipten önce ödeme', fxCase('TAKIP_TARIHI_KURU'), [usd('a', FILING)], [payment('o1', '2025-01-15', 100, 'USD')], '2025-02-11', 'FX_PAYMENT_BEFORE_CONVERSION'],
    ['hesap günü kur gününden önce', fxCase('TAKIP_TARIHI_KURU'), [usd('a', '2025-01-02')], [], '2025-01-12', 'FX_RATE_DAY_AFTER_AS_OF'],
    ['kur başka dövize ait', fxCase('TAKIP_TARIHI_KURU', { currency: 'EUR' }), [usd('a', FILING)], [], '2025-02-11', 'FX_RATE_CURRENCY_MISMATCH'],
  ])('%s → hesap durur, nedeni yazılır', async (_ad, caseRow, items, payments, asOf, code) => {
    const raw = await balance({ caseRow, items, payments }, asOf);
    expect(raw.currencyResults.every((r) => r.result === null)).toBe(true);
    expect(codes(raw)).toContain(code);
    expect(raw.unsimulatedPrincipals).toContainEqual(expect.objectContaining({ claimItemId: 'a', amount: 10000, currency: 'USD', reasonCode: code }));
    const [row] = buildEngineAccount({ balance: raw }).paraBirimleri.filter((r) => r.paraBirimi === 'USD');
    expect(row.gerekceler.join(' ')).not.toMatch(/faiz ayarı çözülemedi|FX_/);
  });

  it('takip kurunda dönemin döviz oranı yoksa durur; TL oranı dövize uygulanmaz', async () => {
    const raw = await balance({ caseRow: fxCase('TAKIP_TARIHI_KURU'), items: [usd('a', '2025-01-22', { interestTypeCode: 'LEGAL_3095', interestRateSchedule: null })] }, '2025-02-11');
    expect(raw.currencyResults.every((r) => r.result === null)).toBe(true);
    expect(codes(raw)).toContain('RATE_CURRENCY_UNSUPPORTED');
  });

  it('dövizle yazılmış masraf çevrilen alacağın yanında sessiz kalmaz', async () => {
    const raw = await balance({ caseRow: fxCase('TAKIP_TARIHI_KURU'), items: [usd('a', FILING), feri('m', 'EXPENSE', 50, { currency: 'USD', issueDate: day(FILING) })] }, '2025-02-11');
    expect(rows(raw)).toEqual([['TRY', 404000], ['USD', null]]);
    expect(codes(raw)).toContain('FX_COMPONENT_NOT_CONVERTED');
  });

  it('dosya TL ise talep biçimi kaydedilemez: döviz kalemi dövizde hesaplanır, uyarı verilir', async () => {
    const raw = await balance({ caseRow: { ...fxCase(null), currency: 'TRY' }, items: [usd('a', FILING)] }, '2025-02-11');
    expect(rows(raw)).toEqual([['USD', 10010]]);
    expect(codes(raw)).toContain('FX_CLAIM_FORM_NOT_RECORDABLE');
  });
});
