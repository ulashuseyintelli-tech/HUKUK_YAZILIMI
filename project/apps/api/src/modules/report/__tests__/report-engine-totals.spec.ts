/** Dosya raporları ile hesap motoru aynı tutarı yazar (gerçek motor, sentetik dosya). 10.000 TL, %36,5 → günde 10 TL. */
import { balanceService, day, feri, interestFree, payment, principal, rate, type Dossier } from '../../interest-engine/orchestration/__tests__/r06f-balance.fixture';
import { ReportService } from '../report.service';

const CASE_ROW = { id: 'c1', fileNumber: '2026/1', client: { displayName: 'Sentetik' }, caseStatus: 'DERDEST', caseDate: day('2025-01-01'), createdAt: day('2025-01-01'), debtors: [], principalAmount: 10_000, currency: 'TRY' };
function reports(dossier: Dossier, collections: Array<Record<string, unknown>> = [], rateRows: Array<{ id: string; verifiedAt: Date | null }> = [], caseRow: object = CASE_ROW) {
  const prisma = {
    case: { findFirst: async () => caseRow },
    collection: { findMany: async () => collections },
    collectionAllocationHold: { findMany: async () => [] },
    rateSchedule: { findMany: async () => rateRows },
  };
  return new ReportService(prisma as never, { getCollectedBreakdown: async () => ({}), allocationVerified: async () => true } as never, {} as never, undefined, balanceService(dossier));
}
const recorded = principal('f', 300, '2024-10-01', { itemType: 'PRE_INTEREST', interestAccrualStatus: 'UNKNOWN', interestTypeCode: null, interestStartDateProvenance: null, interestEndDate: day('2025-01-01') });
const asil = principal('a', 10_000, '2025-01-01');

it('MT-1: kayıtlı takip öncesi faiz faiz raporunun toplamına girer ve ayrıca gösterilir', async () => {
  const service = reports({ items: [asil, recorded] });
  const debt = await service.getCaseDebtReport('t1', 'c1', '2025-01-29');
  const interest = await service.getInterestReport('t1', 'c1', undefined, '2025-01-29');
  expect(debt.claimDetails.interestAmount).toBe(580);
  expect(interest.interestDetails).toMatchObject({ calculatedAmount: 580, recordedInterest: 300, days: 28 });
  expect(interest.summary.totalInterest).toBe(580);
  expect(interest.periods).toHaveLength(1);
  // İstenen aralık takip gününden sonra başlıyorsa kayıtlı faiz o aralığa ait değildir
  expect((await service.getInterestReport('t1', 'c1', '2025-01-09', '2025-01-29')).interestDetails).toMatchObject({ calculatedAmount: 200, recordedInterest: 0 });
});

it('faiz raporunun ana parası borç raporuyla aynıdır; dosya satırındaki eski tutar yazılmaz', async () => {
  const service = reports({ items: [principal('a', 777.43, '2025-01-01')] }); // dosya satırında 10.000 yazıyor
  const debt = await service.getCaseDebtReport('t1', 'c1', '2025-01-29');
  const interest = await service.getInterestReport('t1', 'c1', undefined, '2025-01-29');
  expect([debt.claimDetails.principalAmount, interest.caseInfo.principalAmount]).toEqual([777.43, 777.43]);
});

it('hesap durduğunda ana para kalemlerden yazılır; kalem de dosya tutarı da yoksa sıfır değil boş döner (D09-Y4)', async () => {
  const oku = async (items: Array<Record<string, unknown>>, principalAmount: number | null) => {
    const service = reports({ items }, [], [], { ...CASE_ROW, principalAmount });
    const debt = await service.getCaseDebtReport('t1', 'c1', '2025-01-29');
    const interest = await service.getInterestReport('t1', 'c1', undefined, '2025-01-29');
    expect(debt.claimDetails.interestUnavailableReason).toBeTruthy();
    return [debt.claimDetails.principalAmount, interest.caseInfo.principalAmount];
  };
  const duran = principal('a', 20_000, '2025-01-01', { interestTypeCode: 'MEVDUAT_TL_KAMU' });
  expect(await oku([duran], null)).toEqual([20_000, 20_000]);
  expect(await oku([duran], 777.43)).toEqual([20_000, 20_000]);
  expect(await oku([], 777.43)).toEqual([777.43, 777.43]);
  expect(await oku([], null)).toEqual([null, null]);
});

it('MT-6 / T-03: masraf, vekâlet ve kalan borç motorla aynıdır; tahsilat önce onlara sayılır', async () => {
  const items = [asil, feri('v', 'ATTORNEY_FEE', 5_000), feri('m', 'EXPENSE', 200), feri('h', 'FEE', 100), feri('t', 'CHECK_PENALTY', 50)];
  const report = await reports({ items, payments: [payment('o1', '2025-01-11', 5_310)] }, [{ id: 'x', amount: 5_310, currency: 'TRY', date: day('2025-01-11') }]).getCaseDebtReport('t1', 'c1', '2025-01-21');
  expect(report.claimDetails).toMatchObject({ principalAmount: 10_000, interestAmount: 200, expenseAmount: 200, feeAmount: 100, attorneyFeeAmount: 5_000, otherAmount: 50, totalClaim: 15_550 });
  expect(report.balance).toMatchObject({ remainingDebt: 10_240, remainingPrincipal: 10_000, remainingInterest: 200, remainingExpense: 0, remainingFee: 0, remainingAttorneyFee: 0, remainingOther: 40 });
  expect(report.collectionDetails.totalCollected).toBe(5_310);
});

it('T-09: durma nedeni motorun kendi gerekçesidir', async () => {
  const report = await reports({ items: [principal('kalem-7f3', 10_000, '2025-01-01', { interestTypeCode: 'MEVDUAT_TL_KAMU' })] }).getCaseDebtReport('t1', 'c1', '2025-01-21');
  expect(report.claimDetails.interestUnavailableReason).toContain('seçilen faiz türü hesaplanmıyor');
  expect(report.claimDetails.interestUnavailableReason).not.toContain('kalem-7f3');
  expect(report.claimDetails.interestUnavailableReason).not.toContain('başlangıç tarihi eksik');
  expect(report.claimDetails).toMatchObject({ expenseAmount: null, totalClaim: null });
});

it('T-10: başka para birimindeki borç raporda söylenir; o para birimindeki tahsilat TL toplamına eklenmez', async () => {
  const usd = principal('u', 1_000, '2025-01-01', { currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2025-01-01', validTo: '2025-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı' }] });
  const report = await reports({ items: [asil, usd], rates: [rate('l', '2024-01-01', null, 36.5)] }, [{ id: 'x', amount: 100, currency: 'TRY', date: day('2025-01-11') }, { id: 'y', amount: 40, currency: 'USD', date: day('2025-01-11') }])
    .getCaseDebtReport('t1', 'c1', '2025-01-11');
  expect(report.collectionDetails.totalCollected).toBe(100);
  expect(report.otherCurrencies).toEqual([{ currency: 'USD', totalClaim: 1_001, remainingDebt: 1_001, totalCollected: 40 }]);
});

it('kapak oran uyarısı: her para biriminin her dönemi doğrulanmış satırdansa kalkar; tek dönem yeter', async () => {
  const verified = async (dossier: Dossier, rows: Array<[string, Date | null]>) => {
    const { claimDetails } = await reports(dossier, [], rows.map(([id, verifiedAt]) => ({ id, verifiedAt }))).getCaseDebtReport('t1', 'c1', '2025-01-21');
    expect(claimDetails.interestVerified).toBe(false); // belge / rapor kapısı (soru 56-A) değişmez
    return claimDetails.interestRatesVerified;
  };
  const rates = [rate('l1', '2024-01-01', '2025-01-10', 36.5), rate('l2', '2025-01-11', null, 73)];
  const ok = day('2025-01-01');
  expect(await verified({ items: [asil], rates }, [['l1', ok], ['l2', ok]])).toBe(true);
  expect(await verified({ items: [asil], rates }, [['l1', ok], ['l2', null]])).toBe(false);
  expect(await verified({ items: [asil], rates }, [['l1', ok]])).toBe(false);
  const usd = principal('u', 1_000, '2025-01-01', { currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2025-01-01', validTo: '2025-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı' }] });
  expect(await verified({ items: [asil, usd], rates }, [['l1', ok], ['l2', ok]])).toBe(false);
});

it.each(['2026-02-30', '30.02.2026', ''])('takvimde olmayan gün (%s) kaydırılmaz, reddedilir', async (value) => {
  const service = reports({ items: [asil] });
  const bad = value || '2026-13-01';
  await expect(service.getCaseDebtReport('t1', 'c1', bad)).rejects.toThrow('takvimde');
  await expect(service.getInterestReport('t1', 'c1', undefined, bad)).rejects.toThrow('takvimde');
  await expect(service.getInterestReport('t1', 'c1', bad)).rejects.toThrow('takvimde');
});

it.each([
  ['faiz istenmiyor', interestFree('a', 10_000)],
  ['faiz henüz başlamadı', principal('a', 10_000, '2025-06-01')],
])('%s: faiz bilinen sıfırdır; toplam ve kalan borç masrafla birlikte yazılır', async (_name, item) => {
  const paid = [payment('o1', '2025-01-11', 1_000)];
  const report = await reports({ items: [item, feri('m', 'EXPENSE', 200), feri('v', 'ATTORNEY_FEE', 300)], payments: paid }).getCaseDebtReport('t1', 'c1', '2025-01-21');
  expect(report.claimDetails).toMatchObject({ interestAmount: 0, expenseAmount: 200, attorneyFeeAmount: 300, totalClaim: 10_500 });
  expect(report.balance).toMatchObject({ remainingDebt: 9_500, remainingPrincipal: 9_500, remainingInterest: 0, remainingExpense: 0, remainingAttorneyFee: 0 });
});
