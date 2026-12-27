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
        aggregate: jest.fn().mockResolvedValue({ _sum: { demandedAmount: 0 }, _count: 1 }),
      },
    };
    const service = listService(prisma);

    const result = await service.findAll('t1');

    expect(result.data[0].totalClaim).toBe(0);
    expect(prisma.claimItem.aggregate).toHaveBeenCalledWith({
      where: { caseId: 'case-1' },
      _sum: { demandedAmount: true },
      _count: true,
    });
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
        aggregate: jest.fn().mockResolvedValue({ _sum: { demandedAmount: null }, _count: 0 }),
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
        aggregate: jest.fn().mockResolvedValue({ _sum: { demandedAmount: 1000 }, _count: 1 }),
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
        NOT: { allocationHold: { is: { status: 'HELD' } } },
      },
      _sum: { amount: true },
    });
  });
});
