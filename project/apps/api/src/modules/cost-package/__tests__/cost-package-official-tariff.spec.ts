/**
 * Masraf paketi — resmî harç, pul ve tebligat kalemleri işlem gününün yıl tarifesinden okunur (KAYNAK-2027 A1).
 * Paket satırındaki sabit tutar (kayıtlı eski yıl tutarı) hiçbir durumda önerilmez. Büro tahmini kalemler paketteki tutarla kalır.
 */
import { ConflictException } from '@nestjs/common';
import { ExpenseCalculatorService } from '@/modules/expense-request/expense-calculator.service';
import { StageTriggerService } from '@/modules/stage-trigger/stage-trigger.service';
import { readCaseAdvance } from '@/modules/case-balance/case-advance-reader';
import { CostPackageService } from '../cost-package.service';

jest.mock('@/modules/case-balance/case-advance-reader', () => ({ readCaseAdvance: jest.fn() }));

const STALE = { BASVURMA_HARCI: 615.4, VEKALET_HARCI: 87.5, VEKALET_PULU: 138, TEBLIGAT_GIDERI: 15, HACIZ_HARCI: 500 };
const item = (itemCode: string, label: string, defaultAmount: number, sortOrder: number, isEditable = false, calcRule: unknown = null) =>
  ({ itemCode, label, defaultAmount, sortOrder, isEditable, calcRule });
const OPENING = {
  code: 'UYAP_PRE', name: 'Açılış paketi', messageTemplateCode: null, items: [
    item('BASVURMA_HARCI', 'Başvurma Harcı', STALE.BASVURMA_HARCI, 1),
    item('VEKALET_HARCI', 'Vekalet Harcı', STALE.VEKALET_HARCI, 2),
    item('PESIN_HARC', 'Peşin Harç', 5722.19, 3, true, { type: 'percentage', rate: 0.009, base: 'principalAmount', min: 100 }),
    item('DOSYA_GIDERI', 'Dosya Gideri', 2, 4),
    item('TEBLIGAT_GIDERI', 'Tebligat Gideri', STALE.TEBLIGAT_GIDERI, 5, true, { type: 'per_unit', unitAmount: 15, multiplier: 'debtorCount' }),
    item('VEKALET_PULU', 'Vekalet Pulu', STALE.VEKALET_PULU, 6),
  ],
};
const SEIZURE = {
  code: 'HACIZ', name: 'Haciz paketi', messageTemplateCode: null, items: [
    item('HACIZ_HARCI', 'Haciz Harcı', STALE.HACIZ_HARCI, 1, true),
    item('HACIZ_YOLLUK', 'Haciz Yolluk Gideri', 350, 2, true),
  ],
};
/** Sentetik 2027 tarifesi: gerçek tutar değildir. */
const TARIFF = {
  year: 2027,
  fixedFees: { application_fee: { amount: 777.43 }, poa_copy_fee: { amount: 111.11 }, bar_stamp_fee: { amount: 222.22 }, file_expense: { amount: 999 } },
  rateFees: { ilamsiz_pesin_harc: { rate: 0.005 }, kambiyo_pesin_harc: { rate: 0.005 } },
  postage: { NORMAL: { amount: 333.33 } },
  seizureFees: { haciz_harci: { amount: 1234.56 }, haciz_yolluk: { amount: 888 } },
  saleFees: {},
};

function setup(pkg: { items: unknown[] }, options: { tariff?: unknown; caseRow?: object } = {}) {
  const caseRow = { id: 'case-1', tenantId: 'tenant-1', currency: 'TRY', type: 'GENERAL_EXECUTION', principalAmount: 1000, debtors: [{}, {}], ...options.caseRow };
  const prisma = {
    case: { findFirst: jest.fn().mockResolvedValue(caseRow) },
    costPackage: { findFirst: jest.fn().mockResolvedValue(pkg) },
    due: { findMany: jest.fn().mockResolvedValue([]) },
    claimItem: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const tariffs = { getActiveSharedTariff: jest.fn().mockReturnValue('tariff' in options ? options.tariff : TARIFF), getTariff: jest.fn().mockReturnValue(null) };
  const calculator = new ExpenseCalculatorService(tariffs as never);
  return new (CostPackageService as any)(prisma, calculator) as CostPackageService;
}
const amounts = (result: { items: Array<{ itemCode: string; suggestedAmount: number }> }) => Object.fromEntries(result.items.map((row) => [row.itemCode, row.suggestedAmount]));

describe('Masraf paketi — resmî kalemler yılın tarifesinden', () => {
  beforeAll(() => jest.useFakeTimers({ now: new Date('2027-01-15T09:00:00Z'), advanceTimers: true }));
  afterAll(() => jest.useRealTimers());

  it('açılış paketi: harç, pul ve tebligat tarifeden; peşin harçta alt sınır yok; dosya gideri paketteki tutar', async () => {
    const result = await setup(OPENING).computeExpenseRequest('tenant-1', { caseId: 'case-1', packageCode: 'UYAP_PRE' });
    expect(amounts(result)).toEqual({
      BASVURMA_HARCI: 777.43, VEKALET_HARCI: 111.11, PESIN_HARC: 5, DOSYA_GIDERI: 2, TEBLIGAT_GIDERI: 666.66, VEKALET_PULU: 222.22,
    });
    expect(result.totalSuggested).toBe(1784.42);
    expect(result.incompleteSuggestion).toBeUndefined();
  });

  it('haciz paketi: haciz harcı tarifeden, yolluk büro tahmini olarak paketten', async () => {
    const result = await setup(SEIZURE).computeExpenseRequest('tenant-1', { caseId: 'case-1', packageCode: 'HACIZ' });
    expect(amounts(result)).toEqual({ HACIZ_HARCI: 1234.56, HACIZ_YOLLUK: 350 });
  });

  it('ilama dayanan takipte peşin harç kalemi önerilmez', async () => {
    const result = await setup(OPENING, { caseRow: { proceedingType: 'JUDGMENT_ENFORCEMENT' } }).computeExpenseRequest('tenant-1', { caseId: 'case-1', packageCode: 'UYAP_PRE' });
    expect(result.items.map((row) => row.itemCode)).not.toContain('PESIN_HARC');
    expect(result.incompleteSuggestion).toBeUndefined();
  });

  it('yılın tarifesi yoksa resmî kaleme tutar yazılmaz; neden ve eksik kalemler bildirilir', async () => {
    const result = await setup(OPENING, { tariff: null }).computeExpenseRequest('tenant-1', { caseId: 'case-1', packageCode: 'UYAP_PRE', acceptIncomplete: true });
    expect(amounts(result)).toEqual({ DOSYA_GIDERI: 2 });
    expect(result.incompleteSuggestion).toMatchObject({ reasonCode: 'COST_PACKAGE_TARIFF_MISSING' });
    expect(result.incompleteSuggestion!.message).toContain('2027 yılı harç ve masraf tarifesi kayıtlı değil');
    expect(result.incompleteSuggestion!.notCalculableItems.map((row) => row.itemCode)).toEqual(['BASVURMA_HARCI', 'VEKALET_HARCI', 'PESIN_HARC', 'TEBLIGAT_GIDERI', 'VEKALET_PULU']);
    expect(JSON.stringify(result)).not.toMatch(/615|87\.5|138|5722/);
  });

  it('eksik öneriyi işlemeyen çağıran 409 alır', async () => {
    const attempt = setup(OPENING, { tariff: null }).computeExpenseRequest('tenant-1', { caseId: 'case-1', packageCode: 'UYAP_PRE' });
    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({ response: { code: 'COST_PACKAGE_TARIFF_MISSING' } });
  });

  it('tarifede yalnız bir kalem eksikse yalnız o kalem tutarsız kalır', async () => {
    const tariff = { ...TARIFF, postage: { NORMAL: { amount: null } } };
    const result = await setup(OPENING, { tariff }).computeExpenseRequest('tenant-1', { caseId: 'case-1', packageCode: 'UYAP_PRE', acceptIncomplete: true });
    expect(result.incompleteSuggestion!.notCalculableItems.map((row) => row.itemCode)).toEqual(['TEBLIGAT_GIDERI']);
    expect(amounts(result)).toMatchObject({ BASVURMA_HARCI: 777.43 });
  });

  it('dövizli dosyada tarife de yoksa peşin harç bir kez sayılır, iki neden de yazılır', async () => {
    const result = await setup(OPENING, { tariff: null, caseRow: { currency: 'USD' } }).computeExpenseRequest('tenant-1', { caseId: 'case-1', packageCode: 'UYAP_PRE', acceptIncomplete: true });
    expect(result.incompleteSuggestion!.notCalculableItems.filter((row) => row.itemCode === 'PESIN_HARC')).toHaveLength(1);
    expect(result.incompleteSuggestion!.message).toMatch(/tarifesi kayıtlı değil[\s\S]*dosya para birimi USD/);
  });

  it('paket listesi resmî kalemin kayıtlı eski tutarını göstermez', async () => {
    const prisma = { costPackage: { findMany: jest.fn().mockResolvedValue([OPENING]) } };
    const [pkg] = await (new (CostPackageService as any)(prisma, {}) as CostPackageService).findAll('tenant-1');
    expect(pkg.items.map((row) => row.defaultAmount)).toEqual([null, null, null, 2, null, null]);
    expect(pkg.items.map((row) => row.calcRule)).toEqual([null, null, null, null, null, null]);
  });

  it('UYAP hazırlığı: tarife yokken yüksek avans "hazır" sayılmaz', async () => {
    const costPackages = setup(OPENING, { tariff: null });
    const service = Object.assign(Object.create(StageTriggerService.prototype), {
      prisma: {}, costPackageService: costPackages, expenseGateService: { checkGateForCase: jest.fn().mockResolvedValue({ isBlocked: false }) },
    });
    jest.mocked(readCaseAdvance).mockResolvedValue({ account: { balance: 1_000_000, currency: 'TRY' }, ownership: { linkedClientIds: new Set(['client-1']), hasOtherClient: () => false } } as never);
    const result = await service.handleUyapPrepare('tenant-1', 'case-1', { debtors: [{}] }, {}, 'user-1');
    expect(result.action).toBe('BLOCKED');
    expect(result.blockReason).toContain('2027 yılı harç ve masraf tarifesi kayıtlı değil');
    expect(result.blockReason).not.toMatch(/\d TL/);
  });
});
