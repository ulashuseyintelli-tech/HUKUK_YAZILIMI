/**
 * CANDIDATE-A (OFF/OD-14, WAVE 1 — Session/Lifecycle Safety, RATIFIED Contract) —
 * StaffService.remove() artık $transaction içinde çalışır ve bağlı UserAccount'ı (varsa)
 * AYNI transaction'da deaktive eder. Fail-closed + atomic: userId dolu VE
 * user.updateMany({id,tenantId}) count!==1 ise ConflictException fırlar ve TÜM transaction
 * (StaffMember write dahil) rollback edilir — best-effort/sessiz-no-op YASAK (owner
 * ratifikasyonu, LawyerService.delete() ile BİREBİR desen). userId null ise mevcut
 * profile-only davranış (yalnız StaffMember.isActive=false) korunur.
 *
 * BOUNDARY (RATIFIED Contract): audit log eksikliği bu testte/serviste DÜZELTİLMEZ — ayrı,
 * FUTURE WAVE bulgusu (OFFICE-DELIVERY-MANIFEST.md §2b).
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { StaffService } from '../staff.service';

// Dağıtım iptalinin kendisi PG16 yaşam döngüsü testindedir. Yerel fixture'da kiracı kilidini koru.
jest.mock('../../task/assignment-pool-lifecycle', () => ({
  revokeDistributionAccessInTx: (tx: unknown, input: { tenantId: string }) =>
    jest.requireActual('../../person-availability/manager-continuity').lockManagerScopeInTx(tx, input.tenantId),
}));

const TENANT = 't1';
const STAFF_ID = 'S1';

const EXISTING = {
  id: STAFF_ID,
  tenantId: TENANT,
  firstName: 'Grace',
  lastName: 'Hopper',
  staffType: 'PARALEGAL',
  isActive: true,
};

const build = (
  opts: {
    existing?: Record<string, unknown> | null;
    userUpdateCount?: number;
  } = {},
) => {
  const existing = opts.existing === undefined ? EXISTING : opts.existing;

  const prisma: any = {
    $executeRaw: jest.fn(async () => 1), // mali yetki kilidi (runDeparture)
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) =>
      sql.join('?').includes('"StaffMember"') ? [existing] : [{ id: 'u-linked' }]),
    case: { findFirst: jest.fn().mockResolvedValue(null) },
    task: { findFirst: jest.fn().mockResolvedValue(null) },
    userInvite: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    passwordResetToken: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    permissionGrant: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    clientSpecialCategoryGrantScope: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'audit-test' }) },
    staffMember: {
      findFirst: jest.fn().mockResolvedValue(existing),
      update: jest.fn().mockImplementation(({ where, data }: any) => Promise.resolve({ id: where.id, ...data })),
    },
    user: {
      findUnique: jest.fn(async ({ select }) => select.tokenVersion
        ? { isActive: false, tokenVersion: 0, email: 'staff@example.test' }
        : { isActive: true, role: 'ADMIN' }),
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: opts.userUpdateCount ?? 1 }),
    },
    $transaction: jest.fn().mockImplementation((fn: any) => fn(prisma)),
  };
  const approval = { isF01ActorAuthorized: jest.fn().mockResolvedValue(true) };
  return { svc: new StaffService(prisma, undefined, undefined, approval as any), prisma };
};

describe('CANDIDATE-A — StaffService.remove() deactivate lifecycle', () => {
  it('kayıt bulunamaz (yok/başka tenant) → NotFoundException, transaction hiç açılmaz', async () => {
    const { svc, prisma } = build({ existing: null });
    await expect(svc.remove(STAFF_ID, TENANT, { userId: 'admin-test', role: 'ADMIN', requestId: 'test-profile' })).rejects.toThrow(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('aktör eksikse dağıtım iptalini ve kart yazımını başlatmaz', async () => {
    const { svc, prisma } = build();
    await expect(svc.remove(STAFF_ID, TENANT)).rejects.toMatchObject({ status: 409 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('userId NULL ise user.updateMany HİÇ ÇAĞRILMAZ (mevcut profile-only davranış korunur)', async () => {
    const { svc, prisma } = build(); // EXISTING'de userId yok
    const result = await svc.remove(STAFF_ID, TENANT, { userId: 'admin-test', role: 'ADMIN', requestId: 'test-profile' });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.staffMember.update).toHaveBeenCalledWith({
      where: { id: STAFF_ID },
      data: { isActive: false },
    });
    expect(result.isActive).toBe(false);
  });

  it('bağlı userId VARSA → user.updateMany({id,tenantId}, isActive:false) doğru where ile çağrılır, AYNI transaction içinde', async () => {
    const { svc, prisma } = build({ existing: { ...EXISTING, userId: 'u-linked' } });
    const result = await svc.remove(STAFF_ID, TENANT, { userId: 'admin-test', role: 'ADMIN', requestId: 'test-linked' });
    const locks = prisma.$queryRaw.mock.calls.map(([sql]: [TemplateStringsArray]) => sql.join('?'));
    const staffLock = locks.findIndex((sql: string) => /FROM "StaffMember".*FOR UPDATE/s.test(sql));
    expect(locks[0]).toMatch(/FROM "Tenant".*FOR NO KEY UPDATE/s);
    expect(staffLock).toBeGreaterThan(0);
    expect(prisma.$queryRaw.mock.invocationCallOrder[staffLock]).toBeLessThan(prisma.user.updateMany.mock.invocationCallOrder[0]);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u-linked', tenantId: TENANT },
      data: { isActive: false },
    });
    expect(prisma.staffMember.update).toHaveBeenCalledWith({
      where: { id: STAFF_ID },
      data: { isActive: false },
    });
    expect(result.isActive).toBe(false);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it.each([['u-linked', null], [null, 'u-new'], ['u-linked', 'u-new']])(
    'kilit beklenirken hesap bağı %s → %s değiştiyse hiçbir karta veya hesaba yazılmaz',
    async (before, after) => {
      const { svc, prisma } = build({ existing: { ...EXISTING, userId: before } });
      prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) =>
        sql.join('?').includes('FROM "StaffMember"') ? [{ userId: after, isActive: true }] : []);
      await expect(svc.remove(STAFF_ID, TENANT, { userId: 'admin-test', role: 'ADMIN', requestId: 'test-stale' }))
        .rejects.toThrow(ConflictException);
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(prisma.staffMember.update).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    },
  );

  it('bağlı User ZATEN inactive olsa bile updateMany count=1 döner → idempotent, hata FIRLATILMAZ', async () => {
    const { svc } = build({ existing: { ...EXISTING, userId: 'u-linked' }, userUpdateCount: 1 });
    await expect(svc.remove(STAFF_ID, TENANT, { userId: 'admin-test', role: 'ADMIN', requestId: 'test-linked' })).resolves.toMatchObject({ isActive: false });
  });

  it(
    'user.updateMany count!==1 (tenant uyuşmazlığı/bütünlük sorunu) → ConflictException; ' +
      'StaffMember AKTİF profil YAYINLAMAZ (rollback — gerçek atomicity Prisma $transaction\'ın ' +
      'kendi garantisi, aynı tx callback\'i içinde doğrulandı; bu unit test yalnız fail-closed ' +
      'throw\'u doğrular)',
    async () => {
      const { svc, prisma } = build({ existing: { ...EXISTING, userId: 'u-linked' }, userUpdateCount: 0 });
      await expect(svc.remove(STAFF_ID, TENANT, { userId: 'admin-test', role: 'ADMIN', requestId: 'test-linked' })).rejects.toThrow('Bağlı kullanıcı hesabı deaktive edilemedi');
      // StaffMember write hiç YAPILMADI (User check, StaffMember write'tan ÖNCE çalışır) —
      // fail-closed tasarımın erken-çıkış özelliği.
      expect(prisma.staffMember.update).not.toHaveBeenCalled();
    },
  );

  it('REGRESYON: zaten pasif bir StaffMember tekrar deactivate edilirse idempotent no-op görünümlü davranır', async () => {
    const { svc, prisma } = build({ existing: { ...EXISTING, isActive: false } });
    const result = await svc.remove(STAFF_ID, TENANT, { userId: 'admin-test', role: 'ADMIN', requestId: 'test-profile' });
    expect(prisma.staffMember.update).toHaveBeenCalledTimes(1);
    expect(result.isActive).toBe(false);
  });
});
