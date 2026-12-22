/**
 * WP-1d-pre / F04 — Dosya açılışında ilk operasyon sorumlusunun izi.
 * Gerçek create callback'i çalışır. Sahiplik izi aynı transaction'a,
 * genel CREATE izi ise başarılı commit sonrasına aittir.
 */

import { CaseService } from '../case.service';

// initial-owner audit'i ayırt eden imza (genel CREATE CASE audit'inde changeType YOK).
const OWNER_INIT_AUDIT = expect.objectContaining({
  metadata: expect.objectContaining({ changeType: 'OPERATION_OWNER_INITIALIZED' }),
});

function setup() {
  const stub = {} as any;
  const service = new CaseService(stub, stub, stub, stub, stub, stub, stub, stub, stub, stub);

  const auditLog = jest.fn(async () => undefined);
  const lawyerFindFirst = jest.fn(async () => null as any);
  const staffFindFirst = jest.fn(async () => null as any);

  const ownerAudit = jest.fn(async () => undefined);
  const createdCase = { id: 'case-1', fileNumber: 'F1', type: 'GENERAL_EXECUTION', clientId: null };
  const tx = {
    auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
      const query = sql.join('?');
      if (query.includes('FROM "User"')) return [{ role: 'USER' }];
      if (query.includes('FROM "Lawyer"')) return [{ id: 'law-X' }];
      if (query.includes('FROM "StaffMember"')) return [{ id: 'stf-Y' }];
      return [];
    }),
    user: { findFirst: jest.fn(async () => ({ id: 'creator-1', role: 'LAWYER' })) },
    lawyer: { findFirst: lawyerFindFirst, findMany: jest.fn(async () => []) },
    staffMember: { findFirst: staffFindFirst, findMany: jest.fn(async () => []) },
    case: {
      create: jest.fn(async () => createdCase),
      findUnique: jest.fn(async () => createdCase),
    },
  };
  const committed = jest.fn();
  const transaction = jest.fn(async (cb: any) => {
    const result = await cb(tx);
    committed();
    return result;
  });

  // pre-tx adımları (bu testin kapsamı dışı) no-op → create() audit'e ulaşır
  (service as any).validateSubCategoryRules = () => {};
  (service as any).validateCaseFkOwnership = jest.fn(async () => {});
  (service as any).resolveInlinePartiesInTx = jest.fn(async () => {});
  (service as any).validateDebtorOwnershipBeforeCreate = jest.fn(async () => {});
  (service as any).domainEventIngestService = { appendInTransaction: jest.fn(async () => undefined) };
  (service as any).auditService = { log: auditLog, logInTransaction: ownerAudit };
  (service as any).clientInfoRequestService = { sendAutoRequestOnCaseCreate: jest.fn(() => Promise.resolve()) };
  (service as any).prisma = {
    lawyer: { findFirst: lawyerFindFirst },
    staffMember: { findFirst: staffFindFirst },
    $transaction: transaction,
  };

  return { service, auditLog, ownerAudit, lawyerFindFirst, staffFindFirst, tx, committed };
}

describe('WP-1d-pre CaseService.create() — creation-anı operasyon owner audit', () => {
  it('LAWYER owner set → initial-owner audit (old null/null → new lawyer; actor+tenant+changeType)', async () => {
    const { service, auditLog, ownerAudit, lawyerFindFirst, tx, committed } = setup();
    lawyerFindFirst.mockResolvedValue({ id: 'law-X' });

    await service.create('tenant-1', { type: 'GENERAL_EXECUTION', responsibleLawyerId: 'law-X', creditors: [] } as any, 'creator-1');

    expect(auditLog).not.toHaveBeenCalledWith(OWNER_INIT_AUDIT);
    expect(ownerAudit).toHaveBeenCalledTimes(1);
    expect(ownerAudit.mock.invocationCallOrder[0]).toBeLessThan(committed.mock.invocationCallOrder[0]);
    expect(ownerAudit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        tenantId: 'tenant-1',
        action: 'CREATE',
        entityType: 'CASE',
        entityId: 'case-1',
        userId: 'creator-1',
        oldValues: { responsibleLawyerId: null, responsibleStaffId: null },
        newValues: { responsibleLawyerId: 'law-X', responsibleStaffId: null },
        metadata: expect.objectContaining({
          changeType: 'OPERATION_OWNER_INITIALIZED',
          source: 'CaseService.create',
          createdById: 'creator-1',
          temporalOrigin: true,
        }),
      }),
    );
  });

  it('STAFF owner set → initial-owner audit (old null/null → new staff)', async () => {
    const { service, auditLog, ownerAudit, staffFindFirst, tx, committed } = setup();
    staffFindFirst.mockResolvedValue({ id: 'stf-Y' });

    await service.create('tenant-1', { type: 'GENERAL_EXECUTION', responsibleStaffId: 'stf-Y', creditors: [] } as any, 'creator-1');

    expect(auditLog).not.toHaveBeenCalledWith(OWNER_INIT_AUDIT);
    expect(ownerAudit).toHaveBeenCalledTimes(1);
    expect(ownerAudit.mock.invocationCallOrder[0]).toBeLessThan(committed.mock.invocationCallOrder[0]);
    expect(ownerAudit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        tenantId: 'tenant-1',
        action: 'CREATE',
        entityType: 'CASE',
        entityId: 'case-1',
        userId: 'creator-1',
        oldValues: { responsibleLawyerId: null, responsibleStaffId: null },
        newValues: { responsibleLawyerId: null, responsibleStaffId: 'stf-Y' },
        metadata: expect.objectContaining({ changeType: 'OPERATION_OWNER_INITIALIZED' }),
      }),
    );
  });

  it('canonical owner YOK → initial-owner audit YAZILMAZ (legacy sorumluPersonelId ile karıştırma yok)', async () => {
    const { service, auditLog, ownerAudit } = setup();

    await service.create('tenant-1', { type: 'GENERAL_EXECUTION', creditors: [] } as any, 'creator-1');

    expect(auditLog).not.toHaveBeenCalledWith(OWNER_INIT_AUDIT);
    expect(ownerAudit).not.toHaveBeenCalled();
    // ...ama genel CREATE CASE audit'i yine yazılır (regresyon yok)
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CREATE',
        entityType: 'CASE',
        description: expect.stringContaining('Yeni takip'),
      }),
    );
  });

  it('create başarısız olursa ilk sorumlu izi yazılmaz', async () => {
    const { service, auditLog, ownerAudit, lawyerFindFirst, tx } = setup();
    lawyerFindFirst.mockResolvedValue({ id: 'law-X' });
    tx.case.create.mockRejectedValueOnce(new Error('tx failed'));

    await expect(
      service.create('tenant-1', { type: 'GENERAL_EXECUTION', responsibleLawyerId: 'law-X' } as any, 'creator-1'),
    ).rejects.toThrow('tx failed');

    expect(ownerAudit).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalledWith(OWNER_INIT_AUDIT);
  });

  it('zorunlu iz yazılamazsa dosya yazılan callback reddedilir, commit ve sonrasındaki izler çalışmaz', async () => {
    const { service, auditLog, ownerAudit, staffFindFirst, tx, committed } = setup();
    staffFindFirst.mockResolvedValue({ id: 'stf-Y' });
    ownerAudit.mockRejectedValueOnce(new Error('owner audit failed'));

    await expect(
      service.create('tenant-1', { type: 'GENERAL_EXECUTION', responsibleStaffId: 'stf-Y' } as any, 'creator-1'),
    ).rejects.toThrow('owner audit failed');

    expect(tx.case.create).toHaveBeenCalledTimes(1);
    expect(ownerAudit).toHaveBeenCalledWith(tx, OWNER_INIT_AUDIT);
    expect(committed).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });
});
