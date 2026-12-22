// Existing action/lifecycle/response unit fixture explicitly has object access.
// The real intersection and transaction checks are exercised without this mock in client-object-scope-1b.http.db-gated.integration.spec.ts.
jest.mock('../client-object-scope', () => ({
  ...jest.requireActual('../client-object-scope'),
  assertClientObjectScope: jest.fn(async () => undefined),
  clientObjectScope: jest.fn(async () => ({})),
  isClientObjectInScope: jest.fn(async () => true),
}));
/**
 * C0-a — Client mutation audit testleri.
 * Acceptance: create/update/remove → AuditService.logInTransaction (tx içinde);
 * actor YALNIZ auth context (body.userId yok-sayılır); HAM PII (TCKN/telefon/e-posta)
 * audit payload'una düz metin GİRMEZ (masked/digest); reactivate ayrı action.
 */
import { ClientService } from "../client.service";
import { NotFoundException } from '@nestjs/common';
import { disableClientPortalAccessInTx, lockClientPortalState } from '../client-portal-access-state';

const RAW_TCKN = "40294995552";
const RAW_PHONE = "05559998877";
const RAW_EMAIL = "ayse.yilmaz@example.com";

function buildHarness(opts: { existing?: any; created?: any; updated?: any } = {}) {
  const tx = {
    $queryRaw: jest.fn(async (_sql: unknown, clientId: unknown) => [{ id: clientId, isActive: true, hasPortalAccess: false, portalUserId: null }]),
    clientPortalUser: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    client: {
      create: jest.fn().mockResolvedValue(opts.created ?? { id: "c1" }),
      update: jest.fn().mockResolvedValue(opts.updated ?? { id: "c1" }),
      // P0.5: update/remove artık tenant-scoped updateMany + re-fetch findFirst kullanıyor.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(opts.updated ?? { id: "c1" }),
    },
    clientContact: { createMany: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({}) },
  };
  const prisma: any = {
    client: {
      findFirst: jest.fn().mockImplementation(({ where }: any) =>
        where.id && !where.OR ? Promise.resolve(opts.existing ?? { id: where.id, isActive: true }) : Promise.resolve(null),
      ),
    },
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
  };
  // syncContactFollowUpTaskSafe yan-etkisini sustur (tx dışı; audit testini ilgilendirmez)
  const audit = { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn() };
  // Task 8A: bu dosya svc.remove() de test ediyor → officeApproval GERÇEK bir mock olmalı (eligible:true).
  const officeApproval = { isApproverEligible: jest.fn().mockResolvedValue(true) };
  const svc = new ClientService(prisma, audit as any, officeApproval as any);
  jest.spyOn(svc as any, "syncContactFollowUpTaskSafe").mockResolvedValue(undefined);
  return { svc, prisma, tx, audit };
}

const auditInput = (audit: any) => audit.logInTransaction.mock.calls[0][1];
const auditJson = (audit: any) => JSON.stringify(audit.logInTransaction.mock.calls[0][1]);

describe("ClientService.create — audit", () => {
  it("CLIENT_CREATE yazar; actor=req.user.id; ham TCKN/telefon audit'te YOK", async () => {
    const { svc, audit } = buildHarness({
      created: { id: "c1", type: "PERSON", tckn: RAW_TCKN, displayName: "AYŞE YILMAZ", phone: RAW_PHONE, email: RAW_EMAIL, isActive: true, canCollect: true },
    });

    await svc.create("t1", { type: "PERSON", tckn: RAW_TCKN, firstName: "Ayşe", lastName: "Yılmaz", phones: [{ value: RAW_PHONE }] }, { userId: "u-real", tenantId: "t1", role: 'ADMIN' });

    const input = auditInput(audit);
    expect(input.action).toBe("CLIENT_CREATE");
    expect(input.entityType).toBe("CLIENT");
    expect(input.userId).toBe("u-real");
    expect(input.metadata.fieldDiff).toBeDefined();
    // HAM PII negatif assertion
    const json = auditJson(audit);
    expect(json).not.toContain(RAW_TCKN);
    expect(json).not.toContain(RAW_PHONE);
    expect(json).not.toContain(RAW_EMAIL);
    // maskelenmiş iz görünür (TCKN son 4 hane)
    expect(json).toContain("****5552");
  });

  it("body/data.userId actor OLARAK kullanılmaz — yalnız geçilen actor", async () => {
    // 10000000146 = geçerli checksum (Task A/Faz 1: create artık checksum doğruluyor; eski dummy "123" kırardı).
    const { svc, audit } = buildHarness({ created: { id: "c1", type: "PERSON", tckn: "10000000146" } });

    await svc.create("t1", { type: "PERSON", tckn: "10000000146", userId: "HACKER", createdById: "HACKER" } as any, { userId: "u-real", tenantId: "t1", role: 'ADMIN' });

    expect(auditInput(audit).userId).toBe("u-real");
    expect(auditJson(audit)).not.toContain("HACKER");
  });

  it("audit yazılamazsa mutation ROLLBACK — logInTransaction reddederse create reddeder", async () => {
    // 10000000146 = geçerli checksum (Task A/Faz 1: create artık checksum doğruluyor; eski dummy "123" kırardı).
    const { svc, audit } = buildHarness({ created: { id: "c1", type: "PERSON", tckn: "10000000146" } });
    (audit.logInTransaction as jest.Mock).mockRejectedValueOnce(new Error("audit db down"));
    // logInTransaction $transaction callback'i içinde → reddi callback'i reddeder → Prisma rollback.
    await expect(
      svc.create("t1", { type: "PERSON", tckn: "10000000146" }, { userId: "u-real", tenantId: "t1", role: 'ADMIN' }),
    ).rejects.toThrow("audit db down");
  });
});

describe("ClientService.update — audit", () => {
  it("CLIENT_UPDATE; field + contact diff; ham telefon audit'te YOK", async () => {
    const existing = { version: 0, id: "c1", type: "PERSON", tckn: "11111111111", displayName: "ESKI AD", phone: "05550000000", isActive: true, contacts: [] };
    const updated = { id: "c1", type: "PERSON", tckn: RAW_TCKN, displayName: "YENI AD", phone: RAW_PHONE, isActive: true };
    const { svc, audit } = buildHarness({ existing, updated });

    await svc.update("c1", "t1", { expectedVersion: 0, ...({ type: "PERSON", tckn: RAW_TCKN, firstName: "Yeni", lastName: "Ad", phones: [{ value: RAW_PHONE }] }) }, { userId: "u-real", tenantId: "t1", role: 'ADMIN' });

    const input = auditInput(audit);
    expect(input.action).toBe("CLIENT_UPDATE");
    expect(input.userId).toBe("u-real");
    expect(input.metadata.contactsDiff.changed).toBe(true);
    const json = auditJson(audit);
    expect(json).not.toContain(RAW_TCKN);
    expect(json).not.toContain(RAW_PHONE);
  });
});

describe("ClientService.remove — audit", () => {
  it("CLIENT_DELETE; softDelete metadata; old snapshot delete ÖNCESİ; ham PII yok", async () => {
    const existing = { id: "c1", type: "PERSON", tckn: RAW_TCKN, displayName: "AYŞE YILMAZ", isActive: true };
    const { svc, tx, audit } = buildHarness({ existing, updated: { id: "c1", isActive: false } });

    await svc.remove("c1", "t1", { userId: "u-real" });

    expect(tx.client.updateMany).toHaveBeenCalledWith({ where: { id: "c1", tenantId: "t1" }, data: { isActive: false, version: { increment: 1 } } });
    const input = auditInput(audit);
    expect(input.action).toBe("CLIENT_DELETE");
    expect(input.userId).toBe("u-real");
    expect(input.metadata.softDelete).toBe(true);
    expect(input.metadata.oldSnapshot).toBeDefined();
    expect(auditJson(audit)).not.toContain(RAW_TCKN);
  });
});

function fixture(hasPortalAccess = true, accountCount = 1) {
  const order: string[] = [];
  const state = { id: 'client-4a', isActive: false, hasPortalAccess, portalUserId: accountCount ? 'portal-4a' : null };
  const tx = {
    $queryRaw: jest.fn(async (..._args: unknown[]) => { order.push('parent'); return [state]; }),
    clientPortalUser: { updateMany: jest.fn(async (_a: any) => { order.push('account'); return { count: accountCount }; }) },
    client: { updateMany: jest.fn(async (_a: any) => { order.push('flag'); return { count: 1 }; }) },
  };
  const audit = { logInTransaction: jest.fn(async (..._args: any[]) => { order.push('audit'); }) };
  return { tx, audit, order, state };
}

describe('4a transaction-local portal closure', () => {
  it('locks the tenant-bound Client before account/flag/audit and uses the supplied transaction', async () => {
    const { tx, audit, order } = fixture();
    await disableClientPortalAccessInTx(tx as any, audit as any, 'tenant-4a', 'client-4a', 'actor-4a', 'CLIENT_DEACTIVATION');
    expect(order).toEqual(['parent', 'account', 'flag', 'audit']);
    const [sql, clientId, tenantId] = tx.$queryRaw.mock.calls[0];
    expect((sql as TemplateStringsArray).join('')).toContain('FOR UPDATE');
    expect([clientId, tenantId]).toEqual(['client-4a', 'tenant-4a']);
    expect(tx.clientPortalUser.updateMany).toHaveBeenCalledWith({
      where: { clientId: 'client-4a', client: { tenantId: 'tenant-4a' } },
      data: { isActive: false, tokenVersion: { increment: 1 }, resetToken: null, resetTokenExp: null },
    });
    expect(audit.logInTransaction).toHaveBeenCalledWith(tx, expect.objectContaining({
      userId: 'actor-4a', action: 'CLIENT_PORTAL_ACCESS_DISABLE',
      metadata: expect.objectContaining({ source: 'CLIENT_DEACTIVATION', accountRevoked: true }),
    }));
  });

  it('revokes an actual account even when the mirror flag was already false', async () => {
    const { tx, audit } = fixture(false, 1);
    await disableClientPortalAccessInTx(tx as any, audit as any, 'tenant-4a', 'client-4a', 'actor-4a', 'CLIENT_DEACTIVATION');
    expect(tx.clientPortalUser.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.client.updateMany).not.toHaveBeenCalled();
    expect(audit.logInTransaction).toHaveBeenCalledTimes(1);
  });

  it('does not invent a portal account or portal audit for an unrelated Client', async () => {
    const { tx, audit } = fixture(false, 0);
    await disableClientPortalAccessInTx(tx as any, audit as any, 'tenant-4a', 'client-4a', 'actor-4a', 'CLIENT_DEACTIVATION');
    expect(tx.client.updateMany).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('keeps the existing explicit manual-disable audit even without an account', async () => {
    const { tx, audit } = fixture(false, 0);
    await disableClientPortalAccessInTx(tx as any, audit as any, 'tenant-4a', 'client-4a', 'actor-4a', 'PORTAL_DISABLE');
    expect(audit.logInTransaction).toHaveBeenCalledTimes(1);
  });

  it('does not write when the tenant-bound parent is missing', async () => {
    const { tx, audit } = fixture(); tx.$queryRaw.mockResolvedValueOnce([]);
    await expect(lockClientPortalState(tx as any, 'foreign', 'client-4a')).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.clientPortalUser.updateMany).not.toHaveBeenCalled();
    expect(tx.client.updateMany).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('propagates audit failure to the owning transaction', async () => {
    const { tx, audit } = fixture(); audit.logInTransaction.mockRejectedValueOnce(new Error('4a audit failure'));
    await expect(disableClientPortalAccessInTx(tx as any, audit as any, 'tenant-4a', 'client-4a', 'actor-4a', 'CLIENT_DEACTIVATION')).rejects.toThrow('4a audit failure');
  });

  // FINAL-R01 B06-d1: yeniden etkinleştirme kaynağı yalnız HÂLÂ AÇIK hesabı hedefler.
  it('CLIENT_REACTIVATION yalnız açık hesabı kapatır ve ayrı kaynak etiketiyle denetim kaydı yazar', async () => {
    const { tx, audit, order } = fixture(true, 1);
    await disableClientPortalAccessInTx(tx as any, audit as any, 'tenant-4a', 'client-4a', 'actor-4a', 'CLIENT_REACTIVATION');
    expect(order).toEqual(['parent', 'account', 'flag', 'audit']);
    expect(tx.clientPortalUser.updateMany).toHaveBeenCalledWith({
      where: { clientId: 'client-4a', client: { tenantId: 'tenant-4a' }, isActive: true },
      data: { isActive: false, tokenVersion: { increment: 1 }, resetToken: null, resetTokenExp: null },
    });
    expect(audit.logInTransaction).toHaveBeenCalledWith(tx, expect.objectContaining({
      userId: 'actor-4a', action: 'CLIENT_PORTAL_ACCESS_DISABLE',
      metadata: expect.objectContaining({ source: 'CLIENT_REACTIVATION', accountRevoked: true }),
    }));
  });

  it('CLIENT_REACTIVATION açık hesap ve açık bayrak yoksa hiçbir şey yazmaz (hesap icat edilmez, denetim kaydı yok)', async () => {
    const { tx, audit } = fixture(false, 0);
    await disableClientPortalAccessInTx(tx as any, audit as any, 'tenant-4a', 'client-4a', 'actor-4a', 'CLIENT_REACTIVATION');
    expect(tx.client.updateMany).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });
});
