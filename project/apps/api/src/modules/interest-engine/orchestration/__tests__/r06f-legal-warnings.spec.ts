/** Hukuk incelemesinin uyarıları: hiçbiri TL tutarını değiştirmez. 1.000 anapara, %36,5 → günde 1,00. */
import { balance, day, feri, principal, rate } from './r06f-balance.fixture';

type Raw = Awaited<ReturnType<typeof balance>>;
const row = (kind: string, annualRatePercent: number, currency = 'TRY') =>
  ({ kind, currency, validFrom: '2024-01-01', validTo: '2025-12-31', annualRatePercent, sourceReference: 'Sentetik kaynak 1' });
const warnings = (raw: Raw) => raw.currencyResults[0].result!.policyWarnings;
const codes = (raw: Raw) => warnings(raw).map((w) => w.code);
const textOf = (raw: Raw, code: string) => warnings(raw).find((w) => w.code === code)?.message ?? '';
const interest = (raw: Raw) => raw.currencyResults[0].result!.totalInterest;
const AS_OF = '2025-01-11';

describe('H-03: sözleşmede yazılı temerrüt oranı', () => {
  it('TL alacakta kanuni tür seçiliyse oran değişmez, uyarı çıkar', async () => {
    const raw = await balance({ items: [principal('p1', 1000, '2025-01-01', { interestRateSchedule: [row('TEMERRUT', 73)] })] }, AS_OF);
    expect(interest(raw)).toBe(10);
    expect(textOf(raw, 'CONTRACT_DEFAULT_RATE_NOT_APPLIED')).toContain('%73');
  });

  it.each([[7.3, 2], [1.825, 1]])('dövizde banka oranı ile sözleşme temerrüt oranından (%s) yüksek olan uygulanır', async (contractRate, expected) => {
    const items = [principal('p1', 1000, '2025-01-01', { currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [row('DOVIZ_BANKA', 3.65, 'USD'), row('TEMERRUT', contractRate, 'USD')] })];
    const raw = await balance({ items }, AS_OF);
    expect(interest(raw)).toBe(expected);
    const text = raw.currencyResults[0].result!.segments[0].warnings?.join() ?? '';
    expect(text.includes('m.4/a')).toBe(expected === 2);
    expect(text).not.toContain('m.2/3');
  });
});

describe('yazılı akdi oran sessizce atlanmaz (AKDI-05, AKDI-06)', () => {
  const akdi = (percent: number, validFrom: string, validTo: string | null, kind = 'AKDI') => ({ ...row(kind, percent), validFrom, validTo });
  const run = (rows: unknown[], extra: Record<string, unknown> = {}) => balance({ items: [principal('p1', 1000, '2025-01-01', { interestRateSchedule: rows, ...extra })] }, AS_OF);

  it('açık uçlu akdi oran kanuni orandan düşükse uygulanmadığı söylenir', async () => {
    const raw = await run([akdi(15, '2025-01-01', null)]);
    expect(interest(raw)).toBe(10);
    const text = textOf(raw, 'CONTRACT_RATE_NOT_APPLIED');
    expect(text).toContain('%15');
    expect(text).toContain('01.01.2025');
    expect(text).toContain('%36,5');
  });

  it.each<[string, unknown[]]>([
    ['uygulanan yüksek akdi oran', [akdi(73, '2025-01-01', '2025-01-05')]],
    ['faiz dönemi dışındaki akdi oran', [akdi(15, '2024-01-01', '2024-12-31')]],
    ['akdi oran yok', []],
  ])('gereksiz uyarı yok: %s', async (_ad, rows) => {
    expect(codes(await run(rows))).not.toContain('CONTRACT_RATE_NOT_APPLIED');
  });

  it('AKDI-06: bitişi yazılı akdi dönem temerrüt dönemiyle çakışıyorsa hesap durur; hangi günlerin çakıştığı yazılır', async () => {
    const contractual = { interestTypeCode: 'CONTRACTUAL', interestRate: 36.5 };
    const raw = await run([akdi(36.5, '2025-01-01', '2025-01-08'), akdi(73, '2025-01-06', null, 'TEMERRUT')], contractual);
    expect(raw.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED', unsimulatedPrincipal: 1000 });
    expect(raw.unsimulatedPrincipals).toEqual([expect.objectContaining({ claimItemId: 'p1', reasonCode: 'CONTRACT_RATE_PERIODS_OVERLAP' })]);
    expect(raw.diagnostics.perCurrency.find((d) => d.code === 'CONTRACT_RATE_PERIODS_OVERLAP')?.message).toContain('06.01.2025–08.01.2025');
    expect(codes(await run([akdi(36.5, '2025-01-01', '2025-01-05'), akdi(73, '2025-01-06', null, 'TEMERRUT')], contractual))).not.toContain('CONTRACT_RATE_PERIODS_OVERLAP');
    expect(codes(await run([akdi(36.5, '2025-01-01', null), akdi(73, '2025-01-06', null, 'TEMERRUT')], contractual))).not.toContain('CONTRACT_RATE_PERIODS_OVERLAP');
  });
});

describe('H-07 ve H-11: sözleşme oranı uyarıları', () => {
  const contract = (rows: unknown[] | null, interestRate = 10) => principal('p1', 1000, '2025-01-01', { interestTypeCode: 'CONTRACTUAL', interestRate, interestRateSchedule: rows });
  it('temerrüt oranı yazılı değil ve akdi oran o günkü kanuni oranın altındaysa uyarır', async () => {
    const rates = [rate('l1', '2024-01-01', '2025-01-05', 9), rate('l2', '2025-01-06', null, 24)];
    for (const rows of [[row('AKDI', 10)], null]) {
      expect(textOf(await balance({ items: [contract(rows)], rates }, AS_OF), 'CONTRACT_RATE_BELOW_LEGAL')).toContain('06.01.2025');
    }
    expect(codes(await balance({ items: [contract([{ ...row('AKDI', 10), validTo: null }, row('TEMERRUT', 10)])], rates }, AS_OF))).not.toContain('CONTRACT_RATE_BELOW_LEGAL');
  });

  it('niteliği yazılmamış tek oranda iki sınır da söylenir', async () => {
    const run = (percent: number) => balance({ items: [contract(null, percent)], rates: [rate('l', '2024-01-01', null, 24)] }, AS_OF);
    const text = textOf(await run(40), 'CONTRACT_RATE_ABOVE_LIMIT');
    expect(text).toContain('m.88 sınırını (%36) aşıyor');
    expect(text).toContain('m.120 sınırı (%48) aşılmıyor');
    expect(text).toContain('5464');
    expect(textOf(await run(50), 'CONTRACT_RATE_ABOVE_LIMIT')).toContain('m.120 sınırı da (%48) aşılıyor');
    expect(codes(await run(36))).not.toContain('CONTRACT_RATE_ABOVE_LIMIT');
  });
});

describe('H-04, H-08, H-09: ilama dayanan kalemler', () => {
  const asil = principal('p1', 1000, '2025-01-01');
  const vekalet = (extra: Record<string, unknown> = {}) => feri('v1', 'ATTORNEY_FEE', 1000, {
    attorneyFeeBasis: 'JUDGMENT_AWARDED', interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day('2025-01-01'), interestStartDateProvenance: 'JUDGMENT_DATE', ...extra,
  });
  const finalized = { caseJudgment: [{ finalizationDate: day('2024-12-01') }] };

  it('onaylanmadan faizsiz kaydedilmiş ilam vekâlet ücreti uyarı alır', async () => {
    const none = { interestAccrualStatus: 'NO_INTEREST', interestTypeCode: null, interestStartDate: null, interestStartDateProvenance: null };
    expect(codes(await balance({ items: [asil, vekalet(none)] }, AS_OF))).toContain('JUDGMENT_FEE_NO_INTEREST_UNCONFIRMED');
    expect(codes(await balance({ items: [asil, vekalet({ ...none, noInterestConfirmedById: 'u1' })] }, AS_OF))).toEqual([]);
    expect(codes(await balance({ items: [asil, vekalet({ ...none, attorneyFeeBasis: null })] }, AS_OF))).toEqual([]);
  });

  it('ilam fer\'isinde yasal faizden başka tür, ilamdaki dayanağı yazılmadan hesaplanmaz (ILAM_FERI-02)', async () => {
    const rates = [rate('l', '2024-01-01', null, 36.5), rate('a', '2024-01-01', null, 73, 'COMMERCIAL_AVANS_3095_2_2')];
    const run = (type: string, extra: Record<string, unknown> = {}) => balance({ items: [asil, vekalet({ interestTypeCode: type, ...extra })], rates, tables: finalized }, AS_OF);
    const stopped = await run('COMMERCIAL_AVANS_3095_2_2');
    expect(stopped.currencyResults[0].result).toBeNull();
    expect(stopped.unsimulatedPrincipals).toContainEqual(expect.objectContaining({ claimItemId: 'v1', reasonCode: 'JUDGMENT_FEE_TYPE_UNCONFIRMED' }));
    const confirmed = await run('COMMERCIAL_AVANS_3095_2_2', { judgmentInterestSource: 'Sentetik ilam hüküm fıkrası 3' });
    expect([interest(confirmed), codes(confirmed)]).toEqual([30, []]);
    expect(interest(await run('LEGAL_3095'))).toBe(20);
    expect(codes(await balance({ items: [asil, vekalet()], tables: finalized }, AS_OF))).toEqual([]);
  });

  it('karar tarihinden faizde kesinleşme bilgisi yoksa sorulur; hesap sürer', async () => {
    const raw = await balance({ items: [principal('p1', 1000, '2025-01-01', { interestStartDateProvenance: 'JUDGMENT_DATE' }), vekalet()] }, AS_OF);
    expect(interest(raw)).toBe(20);
    expect(warnings(raw).filter((w) => w.code === 'JUDGMENT_FINALITY_UNKNOWN').map((w) => w.evidence?.claimItemId)).toEqual(['p1', 'v1']);
    expect(codes(await balance({ items: [asil, vekalet({ metadata: { ilam: { kesinlesmeTarihi: '2024-12-01' } } })] }, AS_OF))).toEqual([]);
  });
});

it('H-13: döviz alacağında TL faiz türünün adı seçiliyse banka oranı uygulandığı söylenir', async () => {
  const raw = await balance({ items: [principal('p1', 1000, '2025-01-01', { currency: 'USD', interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2', interestRateSchedule: [row('DOVIZ_BANKA', 3.65, 'USD')] })] }, AS_OF);
  expect(codes(raw)).toContain('FX_TYPE_NAME_MISMATCH');
});
