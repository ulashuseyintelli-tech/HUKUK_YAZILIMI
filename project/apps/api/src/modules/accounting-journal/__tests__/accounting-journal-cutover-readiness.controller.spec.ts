import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AdminGuard } from '../../auth/guards/admin.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { fakeFinanceGrants } from '../../../../test/finance-access';
import { AccountingJournalCutoverReadinessController } from '../accounting-journal-cutover-readiness.controller';

function serviceMock() {
  return {
    getCutoverReadiness: jest.fn().mockResolvedValue({ report: 'cutover-readiness' }),
  } as any;
}

/** Taklit büro: tek müvekkil client-1, dosyaların tek müvekkili de odur. Mali izin süzgeci, izinli müvekkiller arasında onu arar. */
const financeDb = {
  permissionGrant: fakeFinanceGrants({ tenantId: 'tenant-auth', views: { 'admin-1': ['client-1'] } }),
  $queryRaw: jest.fn().mockResolvedValue([]), // bağı silinmiş pay yok
  case: { count: jest.fn(async ({ where }: { where: object }) => (JSON.stringify(where).includes('"every"') && !JSON.stringify(where).includes('"client-1"') ? 0 : 1)) },
  client: { count: jest.fn(async ({ where }: { where: { id: { notIn: string[] } } }) => (where.id.notIn.includes('client-1') ? 0 : 1)) },
};
/** Uç, oturumdaki yöneticiyle çağrılır; yönetici büronun bütün müvekkillerinin mali iznini taşır (soru 17-B). */
const controllerFor = (service: any) => ({
  getCutoverReadiness: (tenantId: string, query: any) => new AccountingJournalCutoverReadinessController(service, undefined, financeDb as any).getCutoverReadiness(tenantId, query, 'admin-1'),
});

function classGuards(): any[] {
  return Reflect.getMetadata(GUARDS_METADATA, AccountingJournalCutoverReadinessController) || [];
}

function methodGuards(): any[] {
  return Reflect.getMetadata(
    GUARDS_METADATA,
    AccountingJournalCutoverReadinessController.prototype.getCutoverReadiness,
  ) || [];
}

describe('AccountingJournalCutoverReadinessController', () => {
  it('auth tenant delegation: tenantId is taken from CurrentUser context and filters are forwarded', async () => {
    const service = serviceMock();
    const controller = controllerFor(service);

    await controller.getCutoverReadiness('tenant-auth', {
      tenantId: 'tenant-query',
      currency: 'TRY',
      caseId: 'case-1',
      postedFrom: '2026-06-01',
      postedTo: '2026-06-30T23:59:59.999Z',
    });

    expect(service.getCutoverReadiness).toHaveBeenCalledWith({
      tenantId: 'tenant-auth',
      currency: 'TRY',
      caseId: 'case-1',
      postedFrom: '2026-06-01T00:00:00.000Z',
      postedTo: '2026-06-30T23:59:59.999Z',
    });
  });

  it('guard metadata: class uses JwtAuthGuard and endpoint uses AdminGuard', () => {
    expect(classGuards()).toContain(JwtAuthGuard);
    expect(methodGuards()).toContain(AdminGuard);
  });

  it('read-only service delegation: returns the service report without primary switch behavior', async () => {
    const service = serviceMock();
    const controller = controllerFor(service);

    await expect(controller.getCutoverReadiness('tenant-auth', {})).resolves.toEqual({
      report: 'cutover-readiness',
    });
    expect(service.getCutoverReadiness).toHaveBeenCalledTimes(1);
    expect(service.getCutoverReadiness).toHaveBeenCalledWith({ tenantId: 'tenant-auth' });
  });

  it('invalid repeated query value is rejected before service delegation', async () => {
    const service = serviceMock();
    const controller = controllerFor(service);

    await expect(
      controller.getCutoverReadiness('tenant-auth', { currency: ['TRY', 'USD'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(service.getCutoverReadiness).not.toHaveBeenCalled();
  });

  it('invalid date query is rejected before service delegation', async () => {
    const service = serviceMock();
    const controller = controllerFor(service);

    await expect(
      controller.getCutoverReadiness('tenant-auth', { postedFrom: 'not-a-date' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(service.getCutoverReadiness).not.toHaveBeenCalled();
  });
});
