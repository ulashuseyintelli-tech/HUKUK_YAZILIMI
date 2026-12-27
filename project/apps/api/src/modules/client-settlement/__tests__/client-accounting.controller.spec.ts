import { fakeFinanceGrants } from '../../../../test/finance-access';
import { ClientAccountingController } from '../client-accounting.controller';

function summary() {
  return {
    clientId: 'client-1',
    currency: 'TRY',
    clientScoped: {
      payableNet: '0',
      paidToClient: '0',
      expenseRequested: '0',
      expensePaid: '0',
      expenseUnpaid: '0',
      offsetApplied: '0',
      offsettableNetPosition: '0',
    },
    caseScopedContext: {
      debtorCollection: '0',
      pendingDistribution: '0',
      advanceBalance: '0',
    },
    needsReview: false,
    caseBreakdown: [],
  };
}

describe('ClientAccountingController', () => {
  it('routes summary through the fallback-safe summary read service and preserves response shape', async () => {
    const readService = { listClientCases: jest.fn() };
    const summaryReadService = { getClientAccountingSummary: jest.fn().mockResolvedValue(summary()) };
    const movementsReadService = { getClientAccountingMovements: jest.fn() };
    // Mali izin (soru 17-B): özeti isteyen kişi yalnız bu müvekkile izinlidir.
    const prisma = {
      permissionGrant: fakeFinanceGrants({ tenantId: 'tenant-1', views: { 'user-1': ['client-1'] } }),
      $queryRaw: jest.fn().mockResolvedValue([]), // bağı silinmiş pay yok
      // Taklit büro: dosyaların tek müvekkili client-1. Mali izin süzgeci, izinli müvekkiller arasında onu arar.
      case: { count: jest.fn(async ({ where }: { where: object }) => (JSON.stringify(where).includes('"every"') && !JSON.stringify(where).includes('"client-1"') ? 0 : 1)) },
    };
    const controller = new ClientAccountingController(readService as any, summaryReadService as any, movementsReadService as any, undefined, prisma as any);

    const out = await controller.summary({ user: { id: 'user-1', tenantId: 'tenant-1' } }, 'client-1', 'USD');

    expect(out).toEqual({ data: summary() });
    expect(summaryReadService.getClientAccountingSummary).toHaveBeenCalledWith('tenant-1', 'client-1', 'USD');
    expect(movementsReadService.getClientAccountingMovements).not.toHaveBeenCalled();
  });
});