/** Kapak hesabı ve kapanış kontrolü borç raporuyla aynı hesabı yazar (gerçek motor, sentetik dosya). 10.000 TL, %36,5 → günde 10 TL. */
import { balanceService, day, feri, payment, principal, type Dossier } from '../../interest-engine/orchestration/__tests__/r06f-balance.fixture';
import { ReportService } from '../../report/report.service';
import { CollectionService } from '../collection.service';

// Kapanış engeli ayrımı kendi okur; burada yalnız kalan borç ölçülür (engel: case-close-finance-block testi)
jest.mock('../../interest-engine/orchestration/collection-split-check', () => ({ ...jest.requireActual('../../interest-engine/orchestration/collection-split-check'), caseAllocationVerified: async () => true }));

const CASE_ROW = { id: 'c1', fileNumber: '2026/1', client: { displayName: 'Sentetik' }, caseStatus: 'DERDEST', caseDate: day('2025-01-01'), createdAt: day('2025-01-01'), debtors: [], principalAmount: 10_000, currency: 'TRY' };
type Row = Record<string, unknown>;
const collected = (id: string, amount: number, date: string, currency = 'TRY') => ({ id, amount, currency, date: day(date) });

function setup(dossier: Dossier, collections: Row[] = [], engine = true, verified = true) {
  const prisma = {
    case: { findFirst: async () => CASE_ROW },
    caseBalance: { findMany: async () => [] }, // avans hesabı yok
    collection: { findMany: async () => collections, findFirst: async () => null },
    collectionOverpayment: { findFirst: async () => null }, // sonuçlanmamış fazla ödeme yok
    collectionAllocationHold: { findMany: async () => [] },
    ledgerAllocation: { findMany: async () => [], findFirst: async () => null },
    ledgerEntry: { count: async () => 0, findMany: async () => [], findFirst: async () => null },
    claimItem: { findMany: async () => [] },
    collectionAllocation: { findMany: async () => [] },
    rateSchedule: { findMany: async () => [] },
    officeApprovalRequest: { findFirst: async () => null }, // iptali onay bekleyen tahsilat yok
  };
  const balance = engine ? balanceService(dossier) : undefined;
  const cover = new CollectionService(prisma as never, {} as never, {} as never, undefined, {} as never, undefined, {} as never, undefined, balance);
  // Mahsup ayrımının doğrulanması (YR-4) kendi testlerinde ölçülür; burada doğrulanmış sayılır.
  jest.spyOn(cover, 'allocationVerified').mockResolvedValue(verified);
  jest.spyOn(cover, 'getCollectedBreakdown').mockResolvedValue({ PRINCIPAL: 0, INTEREST: 0, EXPENSE: 0, FEE: 0, ATTORNEY_FEE: 0, PENALTY: 0, OTHER: 0 } as never);
  return { cover, report: new ReportService(prisma as never, cover, {} as never, undefined, balance) };
}
const asil = principal('a', 10_000, '2025-01-01');
const items = [asil, feri('v', 'ATTORNEY_FEE', 5_000), feri('m', 'EXPENSE', 200), feri('h', 'FEE', 100), feri('t', 'CHECK_PENALTY', 50)];
const dolar = principal('u', 1_000, '2025-01-01', { currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2025-01-01', validTo: '2030-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı' }] });

it.each<[string, Dossier, Row[]]>([
  ['faiz, masraf, vekâlet ve ödeme', { items, payments: [payment('o1', '2025-01-11', 5_310)] }, [collected('x', 5_310, '2025-01-11')]],
  ['ödemesiz dosya', { items }, []],
  ['hesap gününden sonraki ve başka para birimindeki tahsilat', { items: [asil, dolar] }, [collected('x', 100, '2025-03-01'), collected('y', 40, '2025-01-11', 'USD')]],
  ['hesaplanamayan faiz', { items: [principal('a', 10_000, '2025-01-01', { interestTypeCode: 'MEVDUAT_TL_KAMU' })] }, []],
  ['yalnız fer\'i alacak', { items: [feri('v', 'ATTORNEY_FEE', 5_000)] }, []],
])('kapak hesabı borç raporuyla aynıdır: %s', async (_ad, dossier, collections) => {
  const { cover, report } = setup(dossier, collections);
  const own = await cover.calculateCover('t1', 'c1', day('2025-01-21'));
  const { claimDetails, collectionDetails, balance, otherCurrencies } = await report.getCaseDebtReport('t1', 'c1', '2025-01-21');
  expect(own).toMatchObject({
    principalAmount: claimDetails.principalAmount, interestAmount: claimDetails.interestAmount, expenseAmount: claimDetails.expenseAmount,
    feeAmount: claimDetails.feeAmount, attorneyFeeAmount: claimDetails.attorneyFeeAmount, otherAmount: claimDetails.otherAmount, totalClaim: claimDetails.totalClaim,
    totalCollected: collectionDetails.totalCollected, remainingDebt: balance.remainingDebt,
  });
  expect(own.unavailableReason).toBe(claimDetails.interestUnavailableReason);
  expect(own.otherCurrencies).toEqual((otherCurrencies ?? []).map(({ totalCollected: _t, ...row }) => row));
});

it('kapakta faiz, masraf ve vekâlet ücreti sıfır yazılmaz', async () => {
  const { cover } = setup({ items, payments: [payment('o1', '2025-01-11', 5_310)] }, [collected('x', 5_310, '2025-01-11')]);
  expect(await cover.calculateCover('t1', 'c1', day('2025-01-21'))).toMatchObject({ interestAmount: 200, expenseAmount: 200, attorneyFeeAmount: 5_000, totalClaim: 15_550, remainingDebt: 10_240 });
});

describe('kapanış kontrolü motorun kalanına bakar', () => {
  const check = (dossier: Dossier, collections: Row[] = [], engine = true) => setup(dossier, collections, engine).cover.checkCaseCompletion('t1', 'c1');
  it('tahsilatın ayrımı doğrulanamadıysa kapak da kapanış da kalan borç yazmaz; borç bitmiş görünse de dosya kapanmaz', async () => {
    const { cover } = setup({ items: [asil, dolar], payments: [payment('o1', '2025-01-11', 10_100)] }, [collected('x', 10_100, '2025-01-11')], true, false);
    const own = await cover.calculateCover('t1', 'c1', day('2025-01-21'));
    expect(own).toMatchObject({ allocationVerified: false, remainingDebt: null, collectionDetails: null, totalCollected: 10_100, unavailableReason: expect.stringMatching(/ayrımı doğrulanamadı/) });
    expect(own.otherCurrencies.map((row) => [row.currency, row.remainingDebt])).toEqual([['USD', null]]);
    expect(await cover.checkCaseCompletion('t1', 'c1')).toMatchObject({ canClose: false, remainingDebt: null, message: expect.stringMatching(/ayrımı doğrulanamadı/) });
  });
  it('asıl alacak kadar tahsilat faiz ve masraf kalmışken dosyayı kapattırmaz', async () => {
    const result = await check({ items, payments: [payment('o1', '2025-01-11', 10_000)] }, [collected('x', 10_000, '2025-01-11')]);
    expect(result.canClose).toBe(false);
    expect(result.remainingDebt).toBeGreaterThan(5_000);
  });
  it('borcun tamamı ödenmişse kapatılabilir', async () => {
    expect(await check({ items: [asil], payments: [payment('o1', '2025-01-11', 10_100)] }, [collected('x', 10_100, '2025-01-11')])).toMatchObject({ canClose: true, remainingDebt: 0 });
  });
  it('başka para biriminde borç varken kapatılmaz', async () => {
    const result = await check({ items: [asil, dolar], payments: [payment('o1', '2025-01-11', 10_100)] }, [collected('x', 10_100, '2025-01-11')]);
    expect(result).toMatchObject({ canClose: false, remainingDebt: 0 });
    expect(result.message).toContain('USD');
  });
  it.each<[string, Dossier, boolean]>([
    ['hesaplanamayan faiz', { items: [principal('a', 10_000, '2025-01-01', { interestTypeCode: 'MEVDUAT_TL_KAMU' })] }, true],
    ['hesap motoru yok', { items: [asil] }, false],
    ['para birimi yazılmamış masraf', { items: [asil, feri('m', 'EXPENSE', 700, { currency: '' })] }, true],
  ])('kalan borç bilinmiyorsa kapatılmaz ve nedeni yazılır: %s', async (_ad, dossier, engine) => {
    const result = await check(dossier, [collected('x', 99_999, '2025-01-11')], engine);
    expect(result).toMatchObject({ canClose: false, remainingDebt: null });
    expect(result.message).toMatch(/dosya kapatılamaz\. \S/);
  });
});
