import { loadCaseClaimSummaries } from '../case-claim-total';
import { CaseService } from '../case.service';
import { CaseViewScopeService } from '../case-view-scope.service';
import { withCaseFinance } from '../../../common/__tests__/case-order-prisma.mock';

const stub = {} as any;

function caseRecord() {
  return {
    id: 'case-1',
    clientId: null,
    principalAmount: 1000,
    debtors: [],
    lawyers: [],
    lifecycleEvents: [],
    collections: [],
    expenseRequests: [],
    _count: { tasks: 0 },
  };
}

/** Liste servisi; tahsilat toplamı müvekkil mali izni ister (soru 61-A), izinli tek kişi `viewer`'dır. */
const listService = (prisma: any): CaseService => {
  withCaseFinance(prisma, { tenantId: 't1', viewers: ['viewer'] });
  const service: any = new CaseService(prisma, stub, stub, stub, stub, stub, stub, stub, stub, stub);
  service.caseViewScopeService = new CaseViewScopeService(prisma);
  return service;
};

describe('CaseService.findAll ClaimItem total authority', () => {
  it('keeps demanded total zero when ClaimItems exist', async () => {
    const prisma: any = {
      case: {
        findMany: jest.fn().mockResolvedValue([caseRecord()]),
        count: jest.fn().mockResolvedValue(1),
      },
      collection: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
      expenseRequest: { groupBy: jest.fn().mockResolvedValue([]) },
      claimItem: {
        groupBy: jest.fn().mockResolvedValue([{ caseId: 'case-1', currency: 'TRY', status: 'ACTIVE', _sum: { demandedAmount: 0 } }]),
      },
    };
    const service = listService(prisma);

    const result = await service.findAll('t1');

    expect(result.data[0].totalClaim).toBe(0);
    expect(prisma.claimItem.groupBy).toHaveBeenCalledWith({
      by: ['caseId', 'currency', 'status'],
      where: { tenantId: 't1', caseId: { in: ['case-1'] } },
      _sum: { demandedAmount: true },
    });
  });

  it('iptal ve feragat edilen kalem sayılmaz; hepsi iptalse sıfırdır, asıl alacak alanına dönülmez', async () => {
    const group = (status: string, total: number, currency = 'TRY') => ({ caseId: 'case-1', currency, status, _sum: { demandedAmount: total } });
    const totalsOf = async (rows: unknown[]) => {
      const summaryOf = await loadCaseClaimSummaries({ claimItem: { groupBy: async () => rows } } as any, 't1', [caseRecord() as any]);
      return summaryOf(caseRecord() as any);
    };
    expect((await totalsOf([group('ACTIVE', 700), group('COLLECTED', 77.43), group('CANCELLED', 9000), group('WAIVED', 50)])).totalClaim).toBe(777.43);
    expect(await totalsOf([group('CANCELLED', 9000)])).toEqual({ totalClaim: 0, claimTotals: [] });
    expect(await totalsOf([group('ACTIVE', 700), group('ACTIVE', 77.43, 'USD')])).toEqual({ totalClaim: null, claimTotals: [{ currency: 'TRY', total: 700 }, { currency: 'USD', total: 77.43 }] });
  });

  it('uses legacy principal only when no ClaimItem exists', async () => {
    const prisma: any = {
      case: {
        findMany: jest.fn().mockResolvedValue([caseRecord()]),
        count: jest.fn().mockResolvedValue(1),
      },
      collection: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
      expenseRequest: { groupBy: jest.fn().mockResolvedValue([]) },
      claimItem: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
    };
    const service = listService(prisma);

    const result = await service.findAll('t1');

    expect(result.data[0].totalClaim).toBe(1000);
  });

  it('K3-L: tahsilat toplamı yalnız ONAYLI ve mahsubu bekletilmeyen tahsilattan (iptal/iade/taslak ve bekletilen hariç)', async () => {
    const prisma: any = {
      case: {
        findMany: jest.fn().mockResolvedValue([caseRecord()]),
        count: jest.fn().mockResolvedValue(1),
      },
      collection: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 500 } }) },
      expenseRequest: { groupBy: jest.fn().mockResolvedValue([]) },
      claimItem: {
        groupBy: jest.fn().mockResolvedValue([{ caseId: 'case-1', currency: 'TRY', status: 'ACTIVE', _sum: { demandedAmount: 1000 } }]),
      },
    };
    const service = listService(prisma);

    const result = await service.findAll('t1', {}, 'viewer');

    expect(result.data[0].totalCollected).toBe(500);
    expect((await service.findAll('t1', {}, 'izinsiz')).data[0].totalCollected).toBeNull(); // soru 61-A
    expect(prisma.collection.aggregate).toHaveBeenCalledWith({
      where: {
        caseId: 'case-1',
        status: 'CONFIRMED',
        currency: 'TRY', // S7-A: başka para birimi bu toplama eklenmez
        NOT: { allocationHold: { is: { status: 'HELD' } } },
      },
      _sum: { amount: true },
    });
  });
});
