import { StaffService } from '../staff.service';

// Profile guard fixtures exercise the service through the authenticated writer boundary.
// Real F01 checks, row locks and audit rollback are covered by staff-write-audit.db-gated.
export function staffWriteFixture(prisma: any, audit: any = { logInTransaction: jest.fn() }) {
  prisma.$transaction = jest.fn(async (write: (db: unknown) => unknown) => write(prisma));
  prisma.$queryRaw = jest.fn(async () => []);
  prisma.user = { ...prisma.user, findUnique: jest.fn(async () => ({ isActive: true, role: 'ADMIN' })) };
  const approval = { isF01ActorAuthorized: jest.fn(async () => true) };
  const service = new StaffService(prisma, audit, undefined, approval as never);
  const actor = { userId: 'writer', role: 'ADMIN', requestId: 'request', source: 'OFFICE' as const };
  return {
    create: (tenantId: string, data: unknown) => service.create(tenantId, data, actor),
    update: (id: string, tenantId: string, data: unknown) => service.update(id, tenantId, data, actor),
  };
}
