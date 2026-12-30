/**
 * G3d - CaseService tahsilat create/cancel -> CollectionService delegasyonu.
 *
 * /cases/:id/collections artik kanonik yola delege eder (event+ledger+guard).
 */

import { ConflictException, NotFoundException } from '@nestjs/common';
import { CaseService } from '../case.service';
import { withCaseFinance } from '../../../common/__tests__/case-order-prisma.mock';
import { withFakeFinance } from '../../../../test/finance-access-tx';

function buildService(coll: any, prisma: any = {}) {
  // CaseService deps sirasi: prisma, audit, clientInfo, interestEngine, expenseRequest,
  // domainEventIngest, collectionService, clientService, lawyerService, debtorService (RFA-016).
  return new CaseService(
    prisma,
    { logInTransaction: jest.fn(async () => undefined) } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    coll,
    {} as any,
    {} as any,
    {} as any,
  );
}

function buildPrisma(collection: any) {
  const prisma: any = {
    collection: {
      findFirst: jest.fn(async () => collection),
      update: jest.fn(async ({ data }) => ({ ...collection, ...data })),
      delete: jest.fn(async () => collection),
    },
  };
  prisma.$executeRaw = jest.fn(async () => 1);
  withFakeFinance(prisma, { tenantId: 't1', views: { u1: ['cl1'] } }, [{ id: 'c1', tenantId: 't1', clientId: 'cl1' }]);
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return prisma;
}

function expectConflict(error: any, response: Record<string, unknown>) {
  expect(error).toBeInstanceOf(ConflictException);
  expect(error.getStatus()).toBe(409);
  expect(error.getResponse()).toMatchObject(response);
}

function expectCollectionRequiresReversal(error: any, fields?: string[]) {
  expectConflict(error, {
    errorCode: 'COLLECTION_REQUIRES_REVERSAL',
    ...(fields ? { fields } : {}),
  });
}

describe('CaseService collection delegation (G3d)', () => {
  it('K3-L Faz 1e: gönderen / ileten icra dairesi bu uçtan da taşınır (yalnız doluyken); geçersiz tip 400, yazma yok', async () => {
    const coll = { create: jest.fn(async () => ({ id: 'col1' })), cancel: jest.fn() };
    const svc = buildService(coll);
    const base = { idempotencyKey: 'idem-ident-1', amount: 100, type: 'OTHER', channel: 'ICRA_DAIRESI', date: '2026-01-01' };
    await svc.createCollection('t1', 'c1', { ...base, payerName: '  Üçüncü Kişi Ltd. ', forwardingOfficeName: 'Ankara 5. İcra Dairesi' } as any, 'u1');
    expect((coll.create.mock.calls[0] as unknown[])[1]).toMatchObject({
      payerName: 'Üçüncü Kişi Ltd.',
      forwardingOfficeName: 'Ankara 5. İcra Dairesi',
    });
    await svc.createCollection('t1', 'c1', { ...base, payerName: '   ' } as any, 'u1');
    expect((coll.create.mock.calls[1] as unknown[])[1]).not.toHaveProperty('payerName');
    expect((coll.create.mock.calls[1] as unknown[])[1]).not.toHaveProperty('forwardingOfficeName');
    await expect(svc.createCollection('t1', 'c1', { ...base, payerName: 42 } as any, 'u1')).rejects.toMatchObject({
      response: { code: 'COLLECTION_SOURCE_IDENTITY_INVALID', field: 'payerName' },
    });
    expect(coll.create).toHaveBeenCalledTimes(2);
  });

  it('T1: createCollection -> collectionService.create(tenantId, dto, userId)', async () => {
    const coll = { create: jest.fn(async () => ({ id: 'col1' })), cancel: jest.fn() };
    const svc = buildService(coll);

    await svc.createCollection(
      't1',
      'c1',
      {
        idempotencyKey: 'idem-del-1',
        caseDebtorId: 'd1',
        amount: 1000,
        currency: 'TRY',
        type: 'CASH',
        channel: 'BANKA',
        date: '2026-01-01',
        description: 'x',
      } as any,
      'u1',
    );

    expect(coll.create).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({
        caseId: 'c1',
        idempotencyKey: 'idem-del-1', // P0-1: key delegasyon boyunca taşınır
        caseDebtorId: 'd1',
        amount: 1000,
        type: 'CASH',
        channel: 'BANKA',
        date: '2026-01-01',
      }),
      'u1',
      {
        correlationId: undefined,
        producer: 'CASE_COLLECTION_COMPATIBILITY_API',
        actor: { type: 'HUMAN', userId: 'u1' },
      },
    );
  });

  it('S4-1: getCaseCollections muhasebe/disposition gorunurlugunu tenant+case scope ile ekler', async () => {
    const postedAt = new Date('2026-06-27T10:00:00Z');
    const manualReversalRequiredAt = new Date('2026-06-27T11:00:00Z');
    const collections = [
      { id: 'col-posted', tenantId: 't1', caseId: 'c1', caseDebtorId: 'cd-1', status: 'CONFIRMED' },
      { id: 'col-plain', tenantId: 't1', caseId: 'c1', caseDebtorId: null, status: 'CONFIRMED' },
    ];
    const prisma = {
      case: { findFirst: jest.fn(async () => ({ id: 'c1' })) },
      collection: { findMany: jest.fn(async () => collections) },
      caseDebtor: {
        findMany: jest.fn(async () => [
          {
            id: 'cd-1',
            lifecycleStatus: 'ACTIVE',
            role: 'ASIL_BORCLU',
            debtor: {
              id: 'debtor-1',
              name: 'Ali Borclu',
              identityNo: '12345678901',
              type: 'INDIVIDUAL',
            },
          },
        ]),
      },
      collectionDisposition: {
        findMany: jest.fn(async () => [
          {
            collectionId: 'col-posted',
            status: 'POSTED',
            postedAt,
            manualReversalRequiredAt,
            manualReversalReason: 'manual takip',
          },
        ]),
      },
    };
    // Dağıtım durumu müvekkil mali verisidir (soru 17-B): okuyan kişiye izin verilir.
    const svc = buildService({}, withCaseFinance(prisma, { tenantId: 't1', viewers: ['u1'] }));

    const result = await svc.getCaseCollections('t1', 'c1', 'u1') as any[];

    expect(prisma.case.findFirst).toHaveBeenCalledWith({ where: { id: 'c1', tenantId: 't1' } });
    expect(prisma.collection.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { caseId: 'c1', tenantId: 't1' } }));
    expect(prisma.caseDebtor.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['cd-1'] },
        caseId: 'c1',
        case: { tenantId: 't1' },
      },
      select: {
        id: true,
        lifecycleStatus: true,
        role: true,
        debtor: {
          select: {
            id: true,
            name: true,
            identityNo: true,
            type: true,
          },
        },
      },
    });
    expect(prisma.collectionDisposition.findMany).toHaveBeenCalledWith({
      where: { tenantId: 't1', caseId: 'c1', collectionId: { in: ['col-posted', 'col-plain'] } },
      select: {
        collectionId: true,
        status: true,
        postedAt: true,
        manualReversalRequiredAt: true,
        manualReversalReason: true,
      },
    });
    expect(result[0]).toMatchObject({
      id: 'col-posted',
      debtorFinancialBinding: {
        caseDebtorId: 'cd-1',
        lifecycleStatus: 'ACTIVE',
        role: 'ASIL_BORCLU',
        debtor: {
          id: 'debtor-1',
          displayName: 'Ali Borclu',
          identityNo: '12345678901',
          type: 'INDIVIDUAL',
        },
      },
      accountingDispositionStatus: 'POSTED',
      accountingPostedAt: postedAt,
      manualReversalRequiredAt,
      manualReversalReason: 'manual takip',
    });
    expect(result[1]).toEqual(collections[1]);
  });

  it('DBIND-P2 contract smoke: null/orphan debtor binding additive kalir ve legacy collection shape bozulmaz', async () => {
    const collections = [
      { id: 'col-bound', tenantId: 't1', caseId: 'c1', caseDebtorId: 'cd-1', amount: 100, status: 'CONFIRMED' },
      { id: 'col-null', tenantId: 't1', caseId: 'c1', caseDebtorId: null, amount: 50, status: 'CONFIRMED' },
      { id: 'col-orphan', tenantId: 't1', caseId: 'c1', caseDebtorId: 'cd-foreign', amount: 25, status: 'CONFIRMED' },
    ];
    const prisma = {
      case: { findFirst: jest.fn(async () => ({ id: 'c1' })) },
      collection: { findMany: jest.fn(async () => collections) },
      caseDebtor: {
        findMany: jest.fn(async () => [
          {
            id: 'cd-1',
            lifecycleStatus: 'ACTIVE',
            role: 'ASIL_BORCLU',
            debtor: {
              id: 'debtor-1',
              name: 'Ali Borclu',
              identityNo: '12345678901',
              type: 'INDIVIDUAL',
            },
          },
        ]),
      },
      collectionDisposition: { findMany: jest.fn(async () => []) },
    };
    // Dağıtım durumu müvekkil mali verisidir (soru 17-B): okuyan kişiye izin verilir.
    const svc = buildService({}, withCaseFinance(prisma, { tenantId: 't1', viewers: ['u1'] }));

    const result = await svc.getCaseCollections('t1', 'c1', 'u1') as any[];

    expect(prisma.caseDebtor.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: { in: ['cd-1', 'cd-foreign'] },
        caseId: 'c1',
        case: { tenantId: 't1' },
      },
    }));
    expect(result[0]).toEqual(expect.objectContaining({
      id: 'col-bound',
      caseDebtorId: 'cd-1',
      amount: 100,
      debtorFinancialBinding: {
        caseDebtorId: 'cd-1',
        lifecycleStatus: 'ACTIVE',
        role: 'ASIL_BORCLU',
        debtor: {
          id: 'debtor-1',
          displayName: 'Ali Borclu',
          identityNo: '12345678901',
          type: 'INDIVIDUAL',
        },
      },
    }));
    expect(result[1]).toEqual(collections[1]);
    expect(result[1]).not.toHaveProperty('debtorFinancialBinding');
    expect(result[2]).toEqual(collections[2]);
    expect(result[2]).not.toHaveProperty('debtorFinancialBinding');
  });
  it('T4: cancelCollection route caseId + tenant guard sonrası collectionService.requestCancel delegasyonu yapar', async () => {
    const coll = { create: jest.fn(), requestCancel: jest.fn(async () => ({ requested: true, approvalRequestId: 'appr-1' })) };
    const prisma = buildPrisma({ id: 'col1', tenantId: 't1', caseId: 'c1', status: 'CONFIRMED' });
    const svc = buildService(coll, prisma);

    await svc.cancelCollection('t1', 'c1', 'col1', 'user-1', 'iptal nedeni');

    expect(prisma.collection.findFirst).toHaveBeenCalledWith({
      where: { id: 'col1', caseId: 'c1', tenantId: 't1' },
      select: { id: true },
    });
    expect(coll.requestCancel).toHaveBeenCalledWith('t1', 'col1', { cancelReason: 'iptal nedeni' }, 'user-1', 'c1');
  });

  it('TM3-S2: cancelCollection wrong route caseId fail-closed olur ve requestCancel delegasyonu yapmaz', async () => {
    const coll = { create: jest.fn(), requestCancel: jest.fn(async () => ({ requested: true, approvalRequestId: 'appr-1' })) };
    const prisma = buildPrisma(null);
    const svc = buildService(coll, prisma);

    await expect(svc.cancelCollection('t1', 'wrong-case', 'col1', 'user-1', 'iptal nedeni')).rejects.toBeInstanceOf(NotFoundException);

    expect(prisma.collection.findFirst).toHaveBeenCalledWith({
      where: { id: 'col1', caseId: 'wrong-case', tenantId: 't1' },
      select: { id: true },
    });
    expect(coll.requestCancel).not.toHaveBeenCalled();
  });
  it('TM3-S2: cancelCollection tenant mismatch fail-closed olur ve request/event yolu başlamaz', async () => {
    const coll = { create: jest.fn(), requestCancel: jest.fn(async () => ({ requested: true, approvalRequestId: 'appr-1' })) };
    const prisma = buildPrisma(null);
    const svc = buildService(coll, prisma);

    await expect(svc.cancelCollection('tenant-a', 'case-a', 'collection-b', 'user-1', 'iptal nedeni')).rejects.toBeInstanceOf(NotFoundException);

    expect(prisma.collection.findFirst).toHaveBeenCalledWith({
      where: { id: 'collection-b', caseId: 'case-a', tenantId: 'tenant-a' },
      select: { id: true },
    });
    expect(coll.requestCancel).not.toHaveBeenCalled();
  });
  it('TM3-S1: posted/confirmed delete returns reversal-required conflict and does not hard-delete', async () => {
    const prisma = buildPrisma({ id: 'col1', tenantId: 't1', caseId: 'c1', status: 'CONFIRMED' });
    const svc = buildService({}, prisma);

    try {
      await svc.deleteCollection('t1', 'c1', 'col1');
      throw new Error('deleteCollection should have failed');
    } catch (error: any) {
      expectConflict(error, {
        errorCode: 'COLLECTION_REQUIRES_REVERSAL',
        message: 'Posted/confirmed collection cannot be deleted. Use cancel/reversal flow.',
      });
    }

    expect(prisma.collection.findFirst).toHaveBeenCalledWith({
      where: { id: 'col1', caseId: 'c1', tenantId: 't1' },
    });
    expect(prisma.collection.delete).not.toHaveBeenCalled();
  });

  it('TM3-S1: draft/unposted delete is disabled instead of hard-delete', async () => {
    const prisma = buildPrisma({ id: 'col1', tenantId: 't1', caseId: 'c1', status: 'PENDING' });
    const svc = buildService({}, prisma);

    try {
      await svc.deleteCollection('t1', 'c1', 'col1');
      throw new Error('deleteCollection should have failed');
    } catch (error: any) {
      expectConflict(error, {
        errorCode: 'COLLECTION_DELETE_DISABLED',
        message: 'Collection hard delete is disabled. Use explicit void/discard flow.',
      });
    }

    expect(prisma.collection.delete).not.toHaveBeenCalled();
  });

  it('TM3-S1: delete tenant mismatch fails closed without mutation', async () => {
    const prisma = buildPrisma(null);
    const svc = buildService({}, prisma);

    await expect(svc.deleteCollection('tenant-a', 'case-a', 'collection-b')).rejects.toBeInstanceOf(NotFoundException);

    expect(prisma.collection.findFirst).toHaveBeenCalledWith({
      where: { id: 'collection-b', caseId: 'case-a', tenantId: 'tenant-a' },
    });
    expect(prisma.collection.delete).not.toHaveBeenCalled();
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });

  it('TM3-S1: posted/confirmed ledger-impacting update is rejected', async () => {
    const prisma = buildPrisma({ id: 'col1', tenantId: 't1', caseId: 'c1', status: 'CONFIRMED' });
    const svc = buildService({}, prisma);

    try {
      await svc.updateCollection('t1', 'c1', 'col1', { amount: 2000 } as any, 'u1');
      throw new Error('updateCollection should have failed');
    } catch (error: any) {
      expectCollectionRequiresReversal(error, ['amount']);
    }

    expect(prisma.collection.update).not.toHaveBeenCalled();
  });

  it('TM3-S1: posted/confirmed bankName update is rejected as payment metadata', async () => {
    const prisma = buildPrisma({ id: 'col1', tenantId: 't1', caseId: 'c1', status: 'CONFIRMED' });
    const svc = buildService({}, prisma);

    try {
      await svc.updateCollection('t1', 'c1', 'col1', { bankName: 'Banka A' } as any, 'u1');
      throw new Error('updateCollection should have failed');
    } catch (error: any) {
      expectCollectionRequiresReversal(error, ['bankName']);
    }

    expect(prisma.collection.update).not.toHaveBeenCalled();
  });

  it('TM3-S1: posted/confirmed metadata update stays on shared allowlist', async () => {
    const prisma = buildPrisma({ id: 'col1', tenantId: 't1', caseId: 'c1', status: 'CONFIRMED' });
    const svc = buildService({}, prisma);

    await svc.updateCollection('t1', 'c1', 'col1', { description: 'dekont notu', receiptNo: 'R-1' } as any, 'u1');

    expect(prisma.collection.update).toHaveBeenCalledWith({
      where: { id: 'col1' },
      data: {
        description: 'dekont notu',
        receiptNo: 'R-1',
      },
    });
  });

  it('TM3-S1: status update is rejected even for draft/unposted collection', async () => {
    const prisma = buildPrisma({ id: 'col1', tenantId: 't1', caseId: 'c1', status: 'PENDING' });
    const svc = buildService({}, prisma);

    try {
      await svc.updateCollection('t1', 'c1', 'col1', { status: 'CONFIRMED' } as any, 'u1');
      throw new Error('updateCollection should have failed');
    } catch (error: any) {
      expectCollectionRequiresReversal(error, ['status']);
    }

    expect(prisma.collection.update).not.toHaveBeenCalled();
  });

  it('TM3-S1: update tenant mismatch fails closed without mutation', async () => {
    const prisma = buildPrisma(null);
    const svc = buildService({}, prisma);

    await expect(
      svc.updateCollection('tenant-a', 'case-a', 'collection-b', { amount: 2000 } as any, 'u1'),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(prisma.collection.findFirst).toHaveBeenCalledWith({
      where: { id: 'collection-b', caseId: 'case-a', tenantId: 'tenant-a' },
    });
    expect(prisma.collection.update).not.toHaveBeenCalled();
    expect(prisma.collection.delete).not.toHaveBeenCalled();
  });
});
