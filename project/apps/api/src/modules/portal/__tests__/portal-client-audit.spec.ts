/**
 * C0 bypass — portal.service.ts client.update audit testleri.
 *
 * Forensic (TM3 C0-a/C0-b): createPortalUser/disablePortalUser, ClientService DIŞINDA
 * prisma.client.update ile Client kaydını değiştiriyordu (hasPortalAccess/portalUserId) ve
 * AUDIT YOKtu (C0-a yalnız ClientService.create/update/remove'u kapsıyordu).
 *
 * Bu testler doğrular:
 *  - 3 path da (reactivate / new-create / disable) AuditLog yazar
 *  - audit mutation ile AYNI $transaction (tx) üzerinden çağrılır (atomik)
 *  - action / entityType / entityId / tenantId doğru
 *  - actor YALNIZ auth context'ten (req.user.id); actor yoksa userId undefined (body/payload türetme YOK)
 *  - ham e-posta / şifre / PII audit payload'una SIZMAZ (KVKK) — diff yalnız operasyonel bayraklar
 *  - audit yazımı THROW ederse service reject eder (audit fail = transaction rollback, C0-a deseni)
 */
import { ForbiddenException } from '@nestjs/common';
import { PortalService } from '../portal.service';
import { withFakeFinance } from '../../../../test/finance-access-tx';

const RAW_EMAIL = 'muvekkil.portal@example.com';
const RAW_PASSWORD = 'CokGizliSifre!9988';

function build(over: any = {}) {
  const currentClient = { isActive: true, ...(over.beforeClient ?? { id: 'c1', hasPortalAccess: false, portalUserId: null }) };
  // Y-18: müvekkilin dosyası yok; etkin büro kullanıcısında dosya kapsamı geçer (kapsam K11 spec'inin [8] kolunda ölçülür).
  const scope = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'aktor' }) },
    findMany: jest.fn().mockResolvedValue([{ id: 'c1', _count: { caseClients: 0 }, caseClients: [] }]),
  };
  const tx = {
    user: scope.user,
    // D5-DIAG-R01: yazımdan önce transaction içinde adres kilidi + çakışma ölçümü (bu dosyada çakışma yok).
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn(async (sql: any) => Array.isArray(sql) ? [currentClient] : []),
    client: {
      findMany: scope.findMany,
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // Gerçek Prisma update TÜM satırı döndürür → mock da before ile birleştirir (sadık diff).
      findUniqueOrThrow: jest.fn().mockResolvedValue({ ...currentClient }),
      update: jest.fn().mockImplementation((a: any) => Promise.resolve({ ...currentClient, ...a.data, id: a.where.id })),
    },
    clientPortalUser: {
      update: jest.fn().mockImplementation((a: any) => Promise.resolve({ id: a.where.id, ...a.data })),
      create: jest.fn().mockImplementation((a: any) => Promise.resolve({ id: 'NEWPU', ...a.data })),
      updateMany: jest.fn().mockResolvedValue({}),
    },
  };
  withFakeFinance(tx, { tenantId: 't1', views: { 'u-admin': ['c1'], 'u-real': ['c1'] } }); // soru 17 (B): hesabı açan kişi bu müvekkilin mali iznini taşır
  const prisma = {
    user: scope.user,
    client: { findMany: scope.findMany, findFirst: jest.fn().mockResolvedValue({ id: 'c1', tenantId: 't1', ...currentClient }) },
    clientPortalUser: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      ...over.clientPortalUser,
    },
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    // D5-DIAG-R01: hesap açma çakışma kapısının biçim farkı sorgusu; bu dosyada başka müvekkilde aynı adres yok.
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  if (over.client) Object.assign(prisma.client, over.client);
  const audit: any = { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn() };
  if (over.audit) Object.assign(audit, over.audit);
  // Task 10-S: officeApproval eligible:true varsayılan (bu dosyanın odağı audit davranışı, capability
  // DEĞİL) — yalnız "actor yoksa" testi bilerek eligible kontrolüne HİÇ ULAŞMAZ (fail-closed önce).
  const officeApproval = {
    isApproverEligible: jest.fn().mockResolvedValue(true),
    isApproverEligibleInTx: jest.fn().mockResolvedValue(true), // K4-3: kilitli tx içi yetkili karar
  };
  const svc = new PortalService(prisma as any, {} as any, audit as any, officeApproval as any, {} as any, {} as any);
  return { svc, prisma, tx, audit, officeApproval };
}

const auditInput = (audit: any) => audit.logInTransaction.mock.calls[0][1];
const auditTxArg = (audit: any) => audit.logInTransaction.mock.calls[0][0];
const auditJson = (audit: any) => JSON.stringify(audit.logInTransaction.mock.calls[0][1]);

describe('C0 bypass — createPortalUser audit', () => {
  it('yeni create → CLIENT_PORTAL_ACCESS_ENABLE audit; actor=auth; AYNI tx', async () => {
    const { svc, tx, audit } = build();
    await svc.createPortalUser('c1', RAW_EMAIL, RAW_PASSWORD, 't1', { userId: 'u-admin' });

    expect(audit.logInTransaction).toHaveBeenCalledTimes(1);
    expect(auditTxArg(audit)).toBe(tx); // mutation ile atomik aynı transaction
    const input = auditInput(audit);
    expect(input.action).toBe('CLIENT_PORTAL_ACCESS_ENABLE');
    expect(input.entityType).toBe('CLIENT');
    expect(input.entityId).toBe('c1');
    expect(input.tenantId).toBe('t1');
    expect(input.userId).toBe('u-admin');
    expect(input.metadata.portalAction).toBe('CREATE');
    const hpa = input.metadata.fieldDiff.find((e: any) => e.field === 'hasPortalAccess');
    expect(hpa.new).toBe(true);
  });

  it('reactivate → CLIENT_PORTAL_ACCESS_ENABLE audit; portalAction=REACTIVATE; portalUserId mevcut id', async () => {
    const { svc, audit } = build({
      clientPortalUser: { findUnique: jest.fn().mockResolvedValue({ id: 'PU1', isActive: false, email: 'old@x.com' }) },
    });
    await svc.createPortalUser('c1', RAW_EMAIL, RAW_PASSWORD, 't1', { userId: 'u-admin' });

    const input = auditInput(audit);
    expect(input.action).toBe('CLIENT_PORTAL_ACCESS_ENABLE');
    expect(input.metadata.portalAction).toBe('REACTIVATE');
    expect(input.metadata.portalUserId).toBe('PU1');
    expect(input.userId).toBe('u-admin');
  });

  it('actor YALNIZ auth context — geçerli actor ile userId body/clientId/email\'den TÜRETİLMEZ', async () => {
    const { svc, audit } = build();
    await svc.createPortalUser('c1', RAW_EMAIL, RAW_PASSWORD, 't1', { userId: 'u-real' });
    const input = auditInput(audit);
    expect(input.userId).toBe('u-real');
    expect(input.userId).not.toBe('c1');
    expect(auditJson(audit)).not.toContain(RAW_EMAIL);
  });

  it('Task 10-S: actor verilmezse (userId yok) → ForbiddenException, fail-closed (audit ÇAĞRILMAZ)', async () => {
    const { svc, audit } = build();
    await expect(svc.createPortalUser('c1', RAW_EMAIL, RAW_PASSWORD, 't1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('audit payload ham e-posta/şifre İÇERMEZ; diff yalnız operasyonel portal bayrakları (KVKK)', async () => {
    const { svc, audit } = build();
    await svc.createPortalUser('c1', RAW_EMAIL, RAW_PASSWORD, 't1', { userId: 'u-admin' });

    const json = auditJson(audit);
    expect(json).not.toContain(RAW_EMAIL);
    expect(json).not.toContain(RAW_PASSWORD);
    const fields = auditInput(audit).metadata.fieldDiff.map((e: any) => e.field);
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.every((f: string) => f === 'hasPortalAccess' || f === 'portalUserId')).toBe(true);
  });

  it('audit THROW → createPortalUser reject (audit fail = rollback)', async () => {
    const { svc } = build({
      audit: { logInTransaction: jest.fn().mockRejectedValue(new Error('audit down')) },
    });
    await expect(
      svc.createPortalUser('c1', RAW_EMAIL, RAW_PASSWORD, 't1', { userId: 'u-admin' }),
    ).rejects.toThrow('audit down');
  });
});

describe('C0 bypass — disablePortalUser audit', () => {
  function buildDisabled(over: any = {}) {
    return build({
      beforeClient: { id: 'c1', hasPortalAccess: true, portalUserId: 'PU1' },
      ...over,
    });
  }

  it('disable → CLIENT_PORTAL_ACCESS_DISABLE audit; hasPortalAccess true→false; portal user pasif; AYNI tx', async () => {
    const { svc, tx, audit } = buildDisabled();
    await svc.disablePortalUser('c1', 't1', { userId: 'u-admin' });

    expect(auditTxArg(audit)).toBe(tx);
    const input = auditInput(audit);
    expect(input.action).toBe('CLIENT_PORTAL_ACCESS_DISABLE');
    expect(input.entityType).toBe('CLIENT');
    expect(input.entityId).toBe('c1');
    expect(input.userId).toBe('u-admin');
    expect(input.metadata.portalAction).toBe('DISABLE');
    const hpa = input.metadata.fieldDiff.find((e: any) => e.field === 'hasPortalAccess');
    expect(hpa.old).toBe(true);
    expect(hpa.new).toBe(false);
    // portal kullanıcıları da pasifleniyor (aynı tx); CLIENT-P2-U02: AYNI update içinde
    // tokenVersion artışı — mevcut JWT'ler anında geçersiz kılınır.
    expect(tx.clientPortalUser.updateMany).toHaveBeenCalledWith({
      where: { clientId: 'c1', client: { tenantId: 't1' } },
      // D5-SEC-R01: bekleyen sıfırlama token'ı da AYNI update'te geçersizleşir.
      data: { isActive: false, tokenVersion: { increment: 1 }, resetToken: null, resetTokenExp: null },
    });
  });

  it('audit THROW → disablePortalUser reject (audit fail = rollback)', async () => {
    const { svc } = buildDisabled({
      audit: { logInTransaction: jest.fn().mockRejectedValue(new Error('audit down')) },
    });
    await expect(svc.disablePortalUser('c1', 't1', { userId: 'u-admin' })).rejects.toThrow('audit down');
  });
});
