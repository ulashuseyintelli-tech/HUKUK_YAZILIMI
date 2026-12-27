/** K-22 / K-23 / K-25: takip öncesi kayıtlı faiz, faiz başlangıcı ve kesinleşme şartı. 10.000 TL → günde 10 TL. */
import { balance, day, feri, payment, principal } from './r06f-balance.fixture';

const FILING = '2025-02-01';
const caseRow = { caseDate: day(FILING) };
const recorded = (id: string, amount: number, extra: Record<string, unknown> = {}) =>
  feri(id, 'INTEREST', amount, { interestAccrualStatus: null, ...extra });
const p = (extra: Record<string, unknown> = {}) => principal('p1', 10000, '2025-01-02', extra);
const row = (raw: Awaited<ReturnType<typeof balance>>) => raw.currencyResults[0];
const codes = (raw: Awaited<ReturnType<typeof balance>>) => raw.diagnostics.perCurrency.map((d) => d.code);

describe('K-22: takip öncesi faiz bir kez sayılır', () => {
  it('kayıt varsa motor takip gününden başlar: 250 kayıtlı + 10 gün × 10', async () => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 250)] }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 350, totalDue: 10350 });
    expect(row(raw).result!.segments.map((s) => [s.claimBucketId, s.periodStart, s.days, s.segmentInterest])).toEqual(
      expect.arrayContaining([['p1', FILING, 10, 100]]),
    );
    expect(raw.recordedInterestItems).toEqual([{ claimItemId: 'i1', itemType: 'INTEREST', amount: 250, currency: 'TRY' }]);
    expect(raw.claimedInterestItems).toBeUndefined();
  });

  it('kayıt yoksa yazılı başlangıçtan hesaplanır: 40 gün', async () => {
    const raw = await balance({ caseRow, items: [p()] }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 400, totalDue: 10400 });
  });

  it.each(['CANCELLED', 'WAIVED'])('%s kaydın tutarı eklenmez, dönemi motordan da geri alınmaz', async (status) => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 250, { status })] }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 100, totalDue: 10100 });
  });

  it('ödeme kayıtlı faizi de anaparadan önce kapatır; kayıtlı faize faiz işlemez', async () => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 250)], payments: [payment('o1', '2025-02-11', 1350)] }, '2025-02-21');
    // 11.02: 250 + 100 faiz, 1.000 anapara → 9.000 × 10 gün = 90
    expect(row(raw).result).toMatchObject({ totalInterest: 440, totalDue: 9090 });
  });

  it('dönem takipten önce bitiyorsa aradaki günler hesaplanmaz, uyarı verilir', async () => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 100, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-01-12') })] }, '2025-02-11');
    expect(row(raw).result!.totalInterest).toBe(200);
    expect(raw.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code: 'RECORDED_INTEREST_GAP', message: expect.stringContaining('12.01.2025') }));
  });

  it.each([
    ['dönem takipten sonraya taşıyor', [recorded('i1', 100, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-02-05') })], [], 'RECORDED_INTEREST_PERIOD_AFTER_FILING'],
    ['iki kaydın dönemi çakışıyor', [
      recorded('i1', 100, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-01-20') }),
      recorded('i2', 100, { interestStartDate: day('2025-01-15'), interestEndDate: day('2025-02-01') }),
    ], [], 'RECORDED_INTEREST_PERIODS_OVERLAP'],
    ['takipten önce ödeme var', [recorded('i1', 100)], [payment('o1', '2025-01-20', 50)], 'PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST'],
  ])('%s → hesap durur', async (_ad, records, payments, code) => {
    const raw = await balance({ caseRow, items: [p(), ...records], payments }, '2025-02-11');
    expect(row(raw)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(codes(raw)).toContain(code);
    expect(raw.claimedInterestItems).toHaveLength(records.length);
  });
});

describe('K-23: takip öncesi başlangıcın dayanağı', () => {
  it('dayanaksız başlangıç hesabı durdurmaz, avukat incelemesi uyarısı verir', async () => {
    const raw = await balance({ caseRow, items: [p({ interestStartDateProvenance: null })] }, '2025-02-11');
    expect(row(raw).result!.totalInterest).toBe(400);
    expect(codes(raw)).toContain('PRE_FILING_START_UNCONFIRMED');
    expect(row(raw).result!.policyWarnings.map((w) => w.code)).toContain('PRE_FILING_START_UNCONFIRMED');
  });
  it('dayanağı yazılı ya da takip gününden başlayan alacakta uyarı yok', async () => {
    expect(codes(await balance({ caseRow, items: [p()] }, '2025-02-11'))).toEqual([]);
    expect(codes(await balance({ caseRow, items: [principal('p1', 10000, FILING, { interestStartDateProvenance: null })] }, '2025-02-11'))).toEqual([]);
  });
});

describe('K-25: kesinleşmeye bağlı başlangıç', () => {
  const finality = { interestStartDateProvenance: 'JUDGMENT_FINALIZATION_DATE' };
  const judgment = (date: string) => ({ caseJudgment: [{ finalizationDate: day(date) }] });

  it('kesinleşme kaydı yoksa ya da başlangıçtan sonraysa asıl alacak hesabı durur', async () => {
    for (const tables of [{ caseJudgment: [] }, judgment('2025-01-10')]) {
      const raw = await balance({ caseRow, items: [p(finality)], tables }, '2025-02-11');
      expect(row(raw)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
      expect(codes(raw)).toContain('FINALITY_RECORD_MISSING');
    }
  });
  it('başlangıç günü kesinleşmişse hesaplanır', async () => {
    const raw = await balance({ caseRow, items: [p(finality)], tables: judgment('2025-01-02') }, '2025-02-11');
    expect(row(raw).result!.totalInterest).toBe(400);
  });
  it('fer\'ide kesinleşme kaydı yoksa yalnız fer\'i faizsiz kalır, uyarı verilir', async () => {
    const fee = feri('v1', 'ATTORNEY_FEE', 2000, { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day(FILING), ...finality });
    const raw = await balance({ caseRow, items: [p(), fee], tables: { caseJudgment: [] } }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 400, totalDue: 12400 });
    expect(raw.diagnostics.perCurrency[0].message).toContain('kesinleşmiş ilam kaydı yok');
  });
});
