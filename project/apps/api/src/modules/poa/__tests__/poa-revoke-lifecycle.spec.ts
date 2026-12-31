// Existing action/lifecycle/response unit fixture explicitly has object access.
// The real intersection and transaction checks are exercised without this mock in client-object-scope-1b.http.db-gated.integration.spec.ts.
jest.mock('../../client/client-object-scope', () => ({
  ...jest.requireActual('../../client/client-object-scope'),
  assertClientObjectScope: jest.fn(async () => undefined),
  clientObjectScope: jest.fn(async () => ({})),
  isClientObjectInScope: jest.fn(async () => true),
}));
/**
 * P1A (owner-locked 2026-07-02) — Vekaletname kalıcı hukuki yetki kaydı: DELETE /poa/:id fiziksel
 * silme DEĞİL, status=REVOKED + isActive=false iptalidir. ClientService.remove() / LawyerService.
 * delete() ile birebir desen: capability-gate (PARTNER veya delege avukat) + audit-in-transaction.
 * PoaLawyer/PoaExpiryNotificationDelivery ilişkilerine DOKUNULMAZ. checkValidPoa()/
 * checkValidPoaForLawyers() revoke sonrası aynı iki alanı okuduğu için otomatik geçersiz sayar.
 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { PoaService } from "../poa.service";
import { PoaStatus } from "@prisma/client";

describe('CL-R14/A — generic active records do not assess operation/case scope', () => {
  const build = (row: any) => {
    const prisma: any = { clientPowerOfAttorney: { findFirst: jest.fn().mockResolvedValue(row), update: jest.fn() } };
    const audit: any = { logInTransaction: jest.fn() };
    return { svc: new PoaService(prisma, audit, {} as any), prisma, audit };
  };
  const read = (svc: PoaService, multiple: boolean) => multiple
    ? svc.checkValidPoaForLawyers('scope-client', ['scope-lawyer'], 'scope-tenant')
    : svc.checkValidPoa('scope-client', 'scope-lawyer', 'scope-tenant');

  describe.each(['GENEL', 'ICRA_TAKIP', 'BU_DOSYA', 'OZEL'])('%s', (scopeType) => {
    it.each([false, true])('keeps active-record compatibility but explicitly leaves scope unassessed (multi=%s)', async (multiple) => {
      const row = { id: 'scope-poa', scopeType, isLimited: false, lawyers: [{ lawyerId: 'scope-lawyer', lawyer: { name: 'Synthetic', surname: 'Lawyer' } }] };
      const { svc, prisma, audit } = build(row);
      const result = await read(svc, multiple);
      expect(result).toMatchObject({ isValid: true, poa: row, scopeStatus: 'NOT_EVALUATED', scopeMessage: expect.stringContaining('kapsamı doğrulanmadı') });
      const where = prisma.clientPowerOfAttorney.findFirst.mock.calls[0][0].where;
      expect(where).toMatchObject({ clientId: 'scope-client', client: { tenantId: 'scope-tenant' }, status: 'ACTIVE', isActive: true });
      expect(where.scopeType).toBeUndefined();
      expect(where.lawyers.some.lawyerId).toEqual(multiple ? { in: ['scope-lawyer'] } : 'scope-lawyer');
      expect(prisma.clientPowerOfAttorney.update).not.toHaveBeenCalled();
      expect(audit.logInTransaction).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('preserves near-expiry days and warning as well as scope clarity (multi=%s)', async (multiple) => {
    const { svc } = build({ id: 'scope-poa', isLimited: true, validUntil: new Date(Date.now() + 2 * 86400000), lawyers: [{ lawyerId: 'scope-lawyer', lawyer: { name: 'Synthetic', surname: 'Lawyer' } }] });
    const result = await read(svc, multiple);
    expect(result).toMatchObject({ isValid: true, daysRemaining: 2, scopeStatus: 'NOT_EVALUATED' });
    expect(result.message).toContain('2 gün içinde sona erecek');
  });

  it.each([false, true])('does not turn an absent record into positive validity or a scope decision (multi=%s)', async (multiple) => {
    const { svc } = build(null);
    expect(await read(svc, multiple)).toMatchObject({ isValid: false, scopeStatus: 'NOT_EVALUATED', scopeMessage: expect.stringContaining('kapsamı doğrulanmadı') });
  });
});

const TENANT = "t1";
const POA_ID = "poa1";

const EXISTING = {
  id: POA_ID,
  clientId: "cli1",
  notaryName: "Ada Lovelace",
  status: PoaStatus.ACTIVE,
  isActive: true,
  isLimited: false,
  validUntil: null,
  tenantId: TENANT,
};

const build = (opts: { existing?: Record<string, unknown>; isEligible?: boolean } = {}) => {
  const existing = opts.existing ?? EXISTING;
  const prisma: any = {
    clientPowerOfAttorney: {
      findFirst: jest.fn().mockResolvedValue(existing), // findOne(existing)
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn(), // hard-delete ÇAĞRILMAMALI
    },
    poaLawyer: {
      deleteMany: jest.fn(), // ÇAĞRILMAMALI (P1A: ilişkiler korunur)
    },
    poaExpiryNotificationDelivery: {
      deleteMany: jest.fn(), // ÇAĞRILMAMALI (P1A: bildirim geçmişi korunur)
    },
    $transaction: jest.fn().mockImplementation((fn: any) => fn(prisma)),
  };
  const audit: any = { log: jest.fn(), logInTransaction: jest.fn().mockResolvedValue(undefined) };
  const officeApproval: any = { isApproverEligible: jest.fn().mockResolvedValue(opts.isEligible ?? true) };
  return { svc: new PoaService(prisma, audit, officeApproval), prisma, audit, officeApproval };
};

describe("P1A PoaService.delete() — revoke lifecycle", () => {
  it("eligible aktör → status=REVOKED + isActive=false ile updateMany çağrılır, hard delete ÇAĞRILMAZ", async () => {
    const { svc, prisma } = build();
    await svc.delete(POA_ID, TENANT, { userId: "u1" });

    expect(prisma.clientPowerOfAttorney.updateMany).toHaveBeenCalledWith({
      where: { id: POA_ID, client: { tenantId: TENANT }, OR: [{ status: { not: PoaStatus.REVOKED } }, { isActive: true }] },
      data: { status: PoaStatus.REVOKED, isActive: false },
    });
    expect(prisma.clientPowerOfAttorney.delete).not.toHaveBeenCalled();
  });

  it("PoaLawyer ilişkileri SİLİNMEZ (deleteMany hiç çağrılmaz)", async () => {
    const { svc, prisma } = build();
    await svc.delete(POA_ID, TENANT, { userId: "u1" });
    expect(prisma.poaLawyer.deleteMany).not.toHaveBeenCalled();
  });

  it("PoaExpiryNotificationDelivery geçmişi SİLİNMEZ (deleteMany hiç çağrılmaz)", async () => {
    const { svc, prisma } = build();
    await svc.delete(POA_ID, TENANT, { userId: "u1" });
    expect(prisma.poaExpiryNotificationDelivery.deleteMany).not.toHaveBeenCalled();
  });

  it("yetkisiz kullanıcı (isApproverEligible=false) → 403, updateMany ÇAĞRILMAZ, audit YOK", async () => {
    const { svc, prisma, audit } = build({ isEligible: false });
    await expect(svc.delete(POA_ID, TENANT, { userId: "u1" })).rejects.toThrow(ForbiddenException);
    expect(prisma.clientPowerOfAttorney.updateMany).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });

  it("actor YOK (undefined) → 403", async () => {
    const { svc, prisma } = build();
    await expect(svc.delete(POA_ID, TENANT, undefined)).rejects.toThrow(ForbiddenException);
    expect(prisma.clientPowerOfAttorney.updateMany).not.toHaveBeenCalled();
  });

  it("audit AYNI transaction içinde actor + tam old snapshot ile yazılır (POA_REVOKE, entityType POA)", async () => {
    const { svc, audit } = build();
    await svc.delete(POA_ID, TENANT, { userId: "u1" });
    expect(audit.logInTransaction).toHaveBeenCalledTimes(1);
    const [, input] = audit.logInTransaction.mock.calls[0];
    expect(input).toMatchObject({
      tenantId: TENANT,
      action: "POA_REVOKE",
      entityType: "POA",
      entityId: POA_ID,
      userId: "u1",
      oldValues: EXISTING,
      newValues: { status: PoaStatus.REVOKED, isActive: false },
    });
  });

  // R06 / S31: ikinci iptal başarı döner, iptal izini çoğaltmaz. S18 (satır 86): ikinci deneme yine de ayrı adla ize yazılır.
  it("zaten iptal edilmiş kayıt tekrar iptal edilirse başarı döner; iptal izi çoğalmaz, ikinci deneme ayrı izle yazılır", async () => {
    const revoked = { ...EXISTING, status: PoaStatus.REVOKED, isActive: false };
    const { svc, prisma, audit } = build({ existing: revoked });
    prisma.clientPowerOfAttorney.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await svc.delete(POA_ID, TENANT, { userId: "u1" })).toEqual({ success: true });
    expect(prisma.clientPowerOfAttorney.updateMany.mock.calls[0][0].where.OR).toEqual([{ status: { not: PoaStatus.REVOKED } }, { isActive: true }]);
    expect(audit.logInTransaction).toHaveBeenCalledTimes(1);
    const [, input] = audit.logInTransaction.mock.calls[0];
    expect(input).toEqual({ tenantId: TENANT, action: "POA_REVOKE_REPEATED", entityType: "POA", entityId: POA_ID, userId: "u1" });
  });

  it.each([
    ["durumu EXPIRED", { status: PoaStatus.EXPIRED }],
    ["bitiş tarihi geçmiş", { isLimited: true, validUntil: new Date("2026-01-01T00:00:00Z") }],
  ])("%s vekâlet açık teyit olmadan iptal edilmez; teyitle iptal edilir ve teyit denetim izindedir", async (_label, patch) => {
    const { svc, prisma, audit } = build({ existing: { ...EXISTING, ...patch } });
    await expect(svc.delete(POA_ID, TENANT, { userId: "u1" })).rejects.toMatchObject({
      status: 409, response: { code: "POA_EXPIRED_REVOKE_CONFIRMATION_REQUIRED" },
    });
    expect(prisma.clientPowerOfAttorney.updateMany).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
    expect(await svc.delete(POA_ID, TENANT, { userId: "u1" }, { confirmExpired: true })).toEqual({ success: true });
    expect(audit.logInTransaction.mock.calls[0][1].metadata).toEqual({ expiredRevokeConfirmed: true });
  });

  it("tenant-scoped: updateMany count=0 (farklı tenant/bulunamadı) → NotFoundException", async () => {
    const { svc, prisma } = build();
    prisma.clientPowerOfAttorney.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.clientPowerOfAttorney.findFirst.mockResolvedValueOnce(EXISTING).mockResolvedValue(null);
    await expect(svc.delete(POA_ID, TENANT, { userId: "u1" })).rejects.toThrow(NotFoundException);
  });
});

/**
 * Fake-store testleri: delete() + checkValidPoa()/checkValidPoaForLawyers() AYNI mock prisma
 * üzerinde, gerçek where-filtre semantiğini (status/isActive/lawyers.some) taklit ederek
 * çalıştırılır. Bu, "revoke sonrası checkValidPoa geçersiz döner" iddiasını uçtan uca kanıtlar
 * (gerçek DB'ye gerek kalmadan).
 */
describe("P1A — revoke sonrası checkValidPoa()/checkValidPoaForLawyers() geçersiz sayar", () => {
  const buildFakeStore = () => {
    const row: any = {
      id: POA_ID,
      clientId: "cli1",
      tenantId: TENANT,
      status: PoaStatus.ACTIVE,
      isActive: true,
      isLimited: false,
      validUntil: null,
      lawyers: [{ lawyerId: "law1" }],
    };

    const matchesWhere = (where: any): boolean => {
      if (where.id && where.id !== row.id) return false;
      if (where.clientId && where.clientId !== row.clientId) return false;
      if (where.client?.tenantId && where.client.tenantId !== row.tenantId) return false;
      if (where.status && where.status !== row.status) return false;
      if (where.isActive !== undefined && where.isActive !== row.isActive) return false;
      if (where.lawyers?.some?.lawyerId) {
        const want = where.lawyers.some.lawyerId;
        const ids = row.lawyers.map((l: any) => l.lawyerId);
        const ok = typeof want === "string" ? ids.includes(want) : ids.some((id: string) => want.in.includes(id));
        if (!ok) return false;
      }
      if (where.OR) {
        const orOk = where.OR.some((cond: any) =>
          cond.isLimited === false ? row.isLimited === false : row.isLimited === true,
        );
        if (!orOk) return false;
      }
      return true;
    };

    const prisma: any = {
      clientPowerOfAttorney: {
        findFirst: jest.fn().mockImplementation(({ where }: any) => Promise.resolve(matchesWhere(where) ? { ...row } : null)),
        updateMany: jest.fn().mockImplementation(({ where, data }: any) => {
          if (!matchesWhere({ id: where.id, client: where.client })) return Promise.resolve({ count: 0 });
          Object.assign(row, data);
          return Promise.resolve({ count: 1 });
        }),
        delete: jest.fn(),
      },
      poaLawyer: { deleteMany: jest.fn() },
      poaExpiryNotificationDelivery: { deleteMany: jest.fn() },
      $transaction: jest.fn().mockImplementation((fn: any) => fn(prisma)),
    };
    const audit: any = { logInTransaction: jest.fn().mockResolvedValue(undefined) };
    const officeApproval: any = { isApproverEligible: jest.fn().mockResolvedValue(true) };
    return { svc: new PoaService(prisma, audit, officeApproval) };
  };

  it("revoke ÖNCESİ checkValidPoa geçerli döner", async () => {
    const { svc } = buildFakeStore();
    const res = await svc.checkValidPoa("cli1", "law1", TENANT);
    expect(res.isValid).toBe(true);
  });

  it("delete() (revoke) SONRASI checkValidPoa artık geçersiz döner", async () => {
    const { svc } = buildFakeStore();
    await svc.delete(POA_ID, TENANT, { userId: "u1" });
    const res = await svc.checkValidPoa("cli1", "law1", TENANT);
    expect(res.isValid).toBe(false);
    expect(res.message).toBe("Geçerli vekalet bulunamadı");
  });

  it("delete() (revoke) SONRASI checkValidPoaForLawyers artık geçersiz döner", async () => {
    const { svc } = buildFakeStore();
    await svc.delete(POA_ID, TENANT, { userId: "u1" });
    const res = await svc.checkValidPoaForLawyers("cli1", ["law1"], TENANT);
    expect(res.isValid).toBe(false);
  });
});
