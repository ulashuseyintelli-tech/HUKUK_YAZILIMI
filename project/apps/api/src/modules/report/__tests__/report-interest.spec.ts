import { ReportService } from '../report.service';
import { averageRate, dailyInterest, interestPeriods, reportInterestOf } from '../report-interest';

/** Dosya raporlarının faizi hesap motorundan okunur; hesaplanamayan faiz ve ona dayanan toplam 0 değil null'dır. */
const segment = (periodStart: string, periodEnd: string, days: number, rate: number, principal: number) =>
  ({ claimBucketId: 'k1', periodStart, periodEnd, days, rate, rateId: `r-${rate}`, rateSource: 'TCMB', principal, segmentInterest: (principal * rate * days) / 365 }) as any;
// 36.500 TL: 30 gün × %24 = 720; 61 gün × %31 = 1.891
const SEGMENTS = [segment('2026-07-01', '2026-07-31', 30, 0.24, 36_500), segment('2026-07-31', '2026-09-30', 61, 0.31, 36_500)];
const balance = (row: object | null, extra: object = {}) =>
  ({ currencyResults: row ? [{ currency: 'TRY', grossPrincipal: 0, ...row }] : [], diagnostics: { perCurrency: [], fatal: [] }, feeProjection: { groups: [] }, asOfDate: '2026-09-30', ...extra }) as any;
const computed = balance({ grossPrincipal: 36_500, result: { totalInterest: 2_611, interestType: 'LEGAL_3095', segments: SEGMENTS, finalDebtStates: [{ claimId: 'k1', currency: 'TRY', principal: 36_500, accruedInterest: 2_611 }] } });
/** 1.000 TL ödeme önce işlemiş faizden düşer (TBK 100). */
const paid = balance({ grossPrincipal: 36_500, result: {
  totalInterest: 2_611, interestType: 'LEGAL_3095', segments: SEGMENTS, finalDebtStates: [{ claimId: 'k1', currency: 'TRY', principal: 36_500, accruedInterest: 1_611 }],
  allocations: [{ claimBucketId: 'k1', allocations: [{ category: 'INTEREST', amountAllocated: 1_000 }] }],
} });

const CASE_ROW = {
  id: 'case-1', fileNumber: '2026/1', client: { displayName: 'Sentetik' }, caseStatus: 'DERDEST', caseDate: new Date('2026-07-01'), createdAt: new Date('2026-07-01'),
  debtors: [], principalAmount: 36_500, currency: 'TRY',
  // Eski alanlar: raporda KULLANILMAZ
  interestRate: 99, interestType: 'YASAL', interestStartDate: new Date('2020-01-01'),
};
function service(computeCaseBalance: jest.Mock, collected = 0) {
  const prisma = {
    case: { findFirst: async () => CASE_ROW },
    collection: { findMany: async () => (collected ? [{ id: 'c1', amount: collected, date: new Date('2026-08-01') }] : []) },
    collectionAllocationHold: { findMany: async () => [] },
    rateSchedule: { findMany: async () => [] },
  };
  return new ReportService(prisma as any, { getCollectedBreakdown: async () => ({}), allocationVerified: async () => true } as any, {} as any, undefined, { computeCaseBalance } as any);
}

describe('rapor faizi — hesap motoru bölümleri', () => {
  it('istenen aralık bölümleri keser; ortalama oran tutar ve güne göre ağırlıklıdır', () => {
    const periods = interestPeriods(SEGMENTS, '2026-07-21', '2026-08-10');
    expect(periods.map((p) => [p.startDate, p.endDate, p.days, p.rate, Math.round(p.interest * 100) / 100])).toEqual([
      ['2026-07-21', '2026-07-31', 10, 24, 240],
      ['2026-07-31', '2026-08-10', 10, 31, 310],
    ]);
    expect(averageRate(periods)).toBe(27.5);
    const daily = dailyInterest(periods, '2026-07-21', '2026-08-10', 30);
    expect(daily).toHaveLength(20);
    expect(daily[0]).toEqual({ date: '2026-07-21', principal: 36_500, rate: 24, dailyInterest: 24, cumulativeInterest: 24 });
    expect(daily[19]).toEqual({ date: '2026-08-09', principal: 36_500, rate: 31, dailyInterest: 31, cumulativeInterest: 550 });
  });

  it.each([
    ['oran tablosunda dönem eksik', balance({ result: null, skippedReason: 'INTEREST_UNRESOLVED' }, { diagnostics: { perCurrency: [{ currency: 'TRY', code: 'RATE_COVERAGE_MISSING' }] } }), 'oran tablosunda oran yok'],
    ['kalemin faiz ayarı eksik', balance({ result: null, skippedReason: 'INTEREST_UNRESOLVED' }), 'faiz türü'],
    ['alacak kalemi kaydı yok', balance(null), 'asıl alacak kalemi kayıtlı değil'],
    ['motor hatası', balance({ result: null, skippedReason: 'ENGINE_ERROR' }), 'hesap özetine'],
  ])('%s → faiz yok, neden yazılır', (_name, result, text) => {
    expect(reportInterestOf(result, 'TRY')).toEqual({ available: false, reason: expect.stringContaining(text) });
  });

  it('aynı günde farklı oran işliyorsa tür KARMA; oran dönem içinde değiştiyse tür değişmez', () => {
    expect(reportInterestOf(computed, 'TRY')).toMatchObject({ interestType: 'LEGAL_3095' });
    const second = { ...segment('2026-07-01', '2026-09-30', 91, 0.42, 10_000), claimBucketId: 'k2' };
    const mixed = balance({ result: { totalInterest: 1, interestType: 'LEGAL_3095', segments: [...SEGMENTS, second] } });
    expect(reportInterestOf(mixed, 'TRY')).toMatchObject({ interestType: 'KARMA' });
  });

  it('bütün asıl alacakta faiz istenmiyorsa faiz bilinen sıfırdır; karışıksa değildir', () => {
    const row = { result: null, skippedReason: 'NON_ACCRUING_NOT_SIMULATED' };
    const unsimulatedPrincipals = [{ currency: 'TRY', kind: 'NON_ACCRUING' }];
    expect(reportInterestOf(balance(row, { unsimulatedPrincipals }), 'TRY')).toMatchObject({ available: true, total: 0 });
    expect(reportInterestOf(balance({ ...row, grossPrincipal: 5 }, { unsimulatedPrincipals }), 'TRY')).toMatchObject({ available: false });
  });
});

describe('ReportService — dosya borç raporu ve faiz raporu', () => {
  it('borç raporu: faiz motorun toplamıdır, Case.interestRate kullanılmaz', async () => {
    const compute = jest.fn(async () => paid);
    const report = await service(compute, 1_000).getCaseDebtReport('t1', 'case-1', '2026-09-30');
    expect(compute).toHaveBeenCalledWith('t1', 'case-1', '2026-09-30');
    expect(report.claimDetails).toMatchObject({ interestAmount: 2_611, interestRate: 28.69, interestType: 'LEGAL_3095', totalClaim: 39_111, interestStartDate: '2026-07-01T00:00:00.000Z' });
    expect(report.balance).toMatchObject({ remainingDebt: 38_111, remainingInterest: 1_611 });
    // D09-7: tek oran ortalamadır; dönemlerin gerçek oranları ayrıca gelir
    expect(report.claimDetails.interestRates).toEqual([24, 31]);
  });

  it('borç raporu: faiz hesaplanamıyorsa toplam, kalan borç ve kalan ana para null; ana para ve tahsilat görünür', async () => {
    const report = await service(jest.fn(async () => balance(null)), 1_000).getCaseDebtReport('t1', 'case-1', '2026-09-30');
    expect(report.claimDetails).toMatchObject({ principalAmount: 36_500, interestAmount: null, totalClaim: null, interestUnavailableReason: expect.stringContaining('Faiz hesaplanamadı') });
    expect(report.claimDetails.interestRate).toBeUndefined();
    expect(report.claimDetails.interestRates).toEqual([]);
    expect(report.balance).toMatchObject({ remainingDebt: null, remainingInterest: null, remainingPrincipal: null });
    expect(report.collectionDetails.totalCollected).toBe(1_000);
  });

  it('faiz raporu: başlangıç verilmezse motorun ilk günü; dönemler ayrı satır', async () => {
    const report = await service(jest.fn(async () => computed)).getInterestReport('t1', 'case-1', undefined, '2026-09-30');
    expect(report.interestDetails).toMatchObject({ type: 'LEGAL_3095', startDate: '2026-07-01T00:00:00.000Z', days: 91, rate: 28.69, calculatedAmount: 2_611 });
    expect(report.periods.map((p) => [p.startDate, p.rate, p.interest])).toEqual([['2026-07-01', 24, 720], ['2026-07-31', 31, 1_891]]);
    expect(report.dailyBreakdown).toHaveLength(30);
  });

  it('faiz raporu: hesaplanamıyorsa tutar ve oran null, neden yazılır', async () => {
    const report = await service(jest.fn(async () => balance(null))).getInterestReport('t1', 'case-1', '2026-07-01', '2026-09-30');
    expect(report.interestDetails).toMatchObject({ type: null, rate: null, calculatedAmount: null, unavailableReason: expect.stringContaining('Faiz hesaplanamadı') });
    expect(report.summary).toMatchObject({ totalInterest: null, averageRate: null });
    expect(report.dailyBreakdown).toEqual([]);
  });

  it('başka hata yutulmaz', async () => {
    await expect(service(jest.fn().mockRejectedValue(new Error('baglanti'))).getCaseDebtReport('t1', 'case-1')).rejects.toThrow('baglanti');
  });
});
