/** @jest-environment node */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { CollectionDispositionStatus, OfficeApprovalExecutionStatus, OfficeApprovalStatus } from '@prisma/client';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import {
  CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
  CLAIM_ITEM_INTENT_VERSION,
} from '../../claim-item/claim-item-approval.constants';
import {
  FINANCIAL_CASE_CLOSE_ACTION_CODE,
  FINANCIAL_CASE_CLOSE_INTENT_VERSION,
  FINANCIAL_CASE_CLOSE_TARGET_TYPE,
} from '../../case-status/financial-case-close.constants';
import { OfficeApprovalDomainSyncService } from '../office-approval-domain-sync.service';
import { cleanCloseFinance } from '../../../common/__tests__/clean-close-finance.mock';
import { withCaseFinance, withCaseOrderTransaction } from '../../../common/__tests__/case-order-prisma.mock';

const decidedAt = new Date('2026-01-01T12:00:00.000Z');

const req = (over: Record<string, unknown> = {}) => ({
  id: 'appr-1',
  tenantId: 't1',
  actionCode: 'COLLECTION_DISPOSITION_POST',
  targetType: 'COLLECTION_DISPOSITION',
  targetRef: 'd1',
  requesterUserId: 'requester-u',
  approverUserId: 'approver-u',
  status: OfficeApprovalStatus.APPROVED,
  decidedAt,
  ...over,
});

const tx = (count = 1) => ({
  collectionDisposition: {
    updateMany: jest.fn().mockResolvedValue({ count }),
  },
});

const collectionVoidReq = (over: Record<string, unknown> = {}) => ({
  id: 'void-appr-1',
  tenantId: 't1',
  actionCode: 'COLLECTION_VOID',
  targetType: 'COLLECTION',
  targetRef: 'col-1',
  requesterUserId: 'requester-u',
  approverUserId: 'approver-u',
  status: OfficeApprovalStatus.APPROVED,
  savedIntent: {
    caseId: 'case-1',
    collectionId: 'col-1',
    cancelReason: 'sehven kayit',
    correlationId: 'corr-void-request',
  },
  ...over,
});

const collectionVoidTx = () => ({
  officeApprovalRequest: {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  collection: {
    findFirst: jest.fn().mockResolvedValue({
      id: 'col-1',
      tenantId: 't1',
      caseId: 'case-1',
      status: 'CONFIRMED',
      amount: 100,
      currency: 'TRY',
      date: new Date('2026-01-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }),
    update: jest.fn().mockResolvedValue({
      id: 'col-1',
      tenantId: 't1',
      caseId: 'case-1',
      status: 'CANCELLED',
      amount: 100,
      currency: 'TRY',
      cancelledAt: new Date('2026-01-02T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    }),
  },
  icrabotTimelineEntry: {
    findFirst: jest.fn().mockResolvedValue({ body: { header: { eventId: 'pay-evt-1' } } }),
  },
  accountingJournalEntry: {
    findFirst: jest.fn().mockResolvedValue({ id: 'journal-1', metadata: { sourceVersion: 'recorded-v1' } }),
  },
  ledgerEntry: {
    findFirst: jest.fn().mockResolvedValue(null),
  },
  collectionOverpayment: {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  collectionDisposition: {
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  // K3-L: iptal yürütücüsü COL-LOCK-001 (advisory lock) + tahsilat satırını FOR UPDATE okur; bekletme kaydını kapatır
  $executeRaw: jest.fn().mockResolvedValue(undefined),
  $queryRaw: jest.fn().mockResolvedValue([{ status: 'CONFIRMED' }]),
  collectionAllocationHold: {
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
});

describe('DBIND-P1 OfficeApprovalDomainSyncService', () => {
  let svc: OfficeApprovalDomainSyncService;

  beforeEach(() => {
    svc = new OfficeApprovalDomainSyncService();
  });

  it('generic actionCode/targetType icin no-op kalir', async () => {
    const db = tx();

    await svc.syncAfterDecision(db as any, req({ actionCode: 'CHANGE_STATUS', targetType: 'LegalCase' }) as any);

    expect(db.collectionDisposition.updateMany).not.toHaveBeenCalled();
  });

  it('APPROVED: DISTRIBUTION_RECOMMENDED guard ile DISTRIBUTION_APPROVED yapar', async () => {
    const db = tx();

    await svc.syncAfterDecision(db as any, req() as any);

    expect(db.collectionDisposition.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        tenantId: 't1',
        approvalRequestId: 'appr-1',
        status: CollectionDispositionStatus.DISTRIBUTION_RECOMMENDED,
      },
      data: {
        status: CollectionDispositionStatus.DISTRIBUTION_APPROVED,
        approvedAt: decidedAt,
        approvedById: 'approver-u',
      },
    });
  });

  it.each([
    OfficeApprovalStatus.REJECTED,
    OfficeApprovalStatus.REVISION_REQUESTED,
    OfficeApprovalStatus.CANCELLED,
  ])('%s: DISTRIBUTION_RECOMMENDED guard ile HELD_PENDING_DISTRIBUTION durumuna dondurur', async (status) => {
    const db = tx();

    await svc.syncAfterDecision(db as any, req({ status }) as any);

    expect(db.collectionDisposition.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        tenantId: 't1',
        approvalRequestId: 'appr-1',
        status: CollectionDispositionStatus.DISTRIBUTION_RECOMMENDED,
      },
      data: {
        status: CollectionDispositionStatus.HELD_PENDING_DISTRIBUTION,
        approvalRequestId: null,
        approvedAt: null,
        approvedById: null,
      },
    });
  });

  it('guard count=0 ise drift yaratmadan ConflictException firlatir', async () => {
    const db = tx(0);

    await expect(svc.syncAfterDecision(db as any, req() as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it('APPROVED_WITH_CHANGES disposition approval icin fail-closed kalir', async () => {
    const db = tx();

    await expect(
      svc.syncAfterDecision(db as any, req({ status: OfficeApprovalStatus.APPROVED_WITH_CHANGES }) as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.collectionDisposition.updateMany).not.toHaveBeenCalled();
  });

  describe('CLIENT_PAYOUT_POST (musteriye odeme talebi) — degistirerek onay kapali', () => {
    const payoutReq = (over: Record<string, unknown> = {}) =>
      req({ actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST', targetRef: 'payout-req-1', ...over });

    it('APPROVED_WITH_CHANGES fail-closed: BadRequest, hicbir yazma yok', async () => {
      const db = tx();
      await expect(
        svc.syncAfterDecision(db as any, payoutReq({ status: OfficeApprovalStatus.APPROVED_WITH_CHANGES }) as any),
      ).rejects.toThrow('değiştirilerek onaylanamaz');
      await expect(
        svc.syncAfterDecision(db as any, payoutReq({ status: OfficeApprovalStatus.APPROVED_WITH_CHANGES }) as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.collectionDisposition.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      OfficeApprovalStatus.APPROVED,
      OfficeApprovalStatus.REJECTED,
      OfficeApprovalStatus.REVISION_REQUESTED,
      OfficeApprovalStatus.CANCELLED,
    ])('%s: etkilenmez (no-op; kesinlestirme ayri uctan)', async (status) => {
      const db = tx();
      await expect(svc.syncAfterDecision(db as any, payoutReq({ status }) as any)).resolves.toBeUndefined();
      expect(db.collectionDisposition.updateMany).not.toHaveBeenCalled();
    });

    it('baska onay turu etkilenmez: genel (CHANGE_STATUS) talep APPROVED_WITH_CHANGES hata vermez', async () => {
      const db = tx();
      await expect(
        svc.syncAfterDecision(db as any, req({ actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', status: OfficeApprovalStatus.APPROVED_WITH_CHANGES }) as any),
      ).resolves.toBeUndefined();
    });
  });

  it('APPROVED kayitta approverUserId yoksa disposition approved yazmaz', async () => {
    const db = tx();

    await expect(svc.syncAfterDecision(db as any, req({ approverUserId: null }) as any)).rejects.toBeInstanceOf(ConflictException);
    expect(db.collectionDisposition.updateMany).not.toHaveBeenCalled();
  });
});

describe('OWN-29-C OfficeApprovalDomainSyncService financial case close', () => {
  const financialCloseReq = (over: Record<string, unknown> = {}) => ({
    id: 'financial-close-appr-1',
    tenantId: 't1',
    actionCode: FINANCIAL_CASE_CLOSE_ACTION_CODE,
    targetType: FINANCIAL_CASE_CLOSE_TARGET_TYPE,
    targetRef: 'case-1',
    requesterUserId: 'requester-u',
    approverUserId: 'approver-u',
    status: OfficeApprovalStatus.APPROVED,
    savedIntent: {
      version: FINANCIAL_CASE_CLOSE_INTENT_VERSION,
      caseId: 'case-1',
      status: 'HITAM',
      reason: 'tam ödeme',
    },
    ...over,
  });

  const financialCloseTx = (count = 1) => withCaseFinance(withCaseOrderTransaction({
    ...cleanCloseFinance(),
    officeApprovalRequest: {
      updateMany: jest.fn().mockResolvedValue({ count }),
    },
    case: {
      findFirst: jest.fn().mockResolvedValue({ caseStatus: 'DERDEST', isAutomationEnabled: true }),
      update: jest.fn().mockResolvedValue({ id: 'case-1', caseStatus: 'HITAM' }),
    },
    caseStatusHistory: {
      create: jest.fn().mockResolvedValue({ id: 'hist-1' }),
    },
    decisionLog: {
      create: jest.fn().mockResolvedValue({ id: 'decision-1' }),
    },
  }, [{ caseStatus: 'DERDEST', isAutomationEnabled: true }] as never), { tenantId: 't1', viewers: ['approver-u'] }); // onaylayan mali izinli

  it('FINAL-R01 A-10: yeniden denenen kapanışta geçmiş satırı gerçek deneme sayısını taşır', async () => {
    const db = financialCloseTx();
    await new OfficeApprovalDomainSyncService().syncAfterDecision(db as any, financialCloseReq({ retryCount: 2 }) as any);
    expect(db.caseStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ approvalRequestId: 'financial-close-appr-1', approvalAttempt: 2 }),
    });
  });

  it('APPROVED FINANCIAL_CASE_CLOSE execution lock alir, CaseStatusService helper ile uygular ve SUCCEEDED isaretler', async () => {
    const svc = new OfficeApprovalDomainSyncService();
    const db = financialCloseTx();

    await svc.syncAfterDecision(db as any, financialCloseReq() as any);

    expect(db.officeApprovalRequest.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'financial-close-appr-1',
        status: OfficeApprovalStatus.APPROVED,
        executionStatus: OfficeApprovalExecutionStatus.NOT_RUN,
      },
      data: {
        executionStatus: OfficeApprovalExecutionStatus.RUNNING,
        runningStartedAt: expect.any(Date),
      },
    });
    expect(db.case.findFirst).toHaveBeenCalledWith({
      where: { id: 'case-1', tenantId: 't1' },
      select: { caseStatus: true, isAutomationEnabled: true },
    });
    expect(db.case.update).toHaveBeenCalledWith({
      where: { id: 'case-1' },
      data: {
        caseStatus: 'HITAM',
        isAutomationEnabled: false,
        nextActionAt: null,
      },
    });
    expect(db.caseStatusHistory.create).toHaveBeenCalledWith({
      data: {
        caseId: 'case-1',
        fromStatus: 'DERDEST',
        toStatus: 'HITAM',
        reason: 'tam ödeme',
        changedById: 'approver-u',
        automationWasEnabled: false,
        // FINAL-R01 A-10: kapanış satırı, onu yürüten onay talebine bağlıdır.
        approvalRequestId: 'financial-close-appr-1',
        approvalAttempt: 0,
      },
    });
    expect(db.decisionLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        caseId: 'case-1',
        decisionType: 'STATUS_CHANGE',
        decision: 'Statü değiştirildi: DERDEST -> HITAM',
        reasoning: 'tam ödeme',
        isAutomatic: false,
      }),
    });
    expect(db.officeApprovalRequest.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: 'financial-close-appr-1',
        executionStatus: OfficeApprovalExecutionStatus.RUNNING,
      },
      data: {
        executionStatus: OfficeApprovalExecutionStatus.SUCCEEDED,
        executedAt: expect.any(Date),
      },
    });
  });

  it.each([
    OfficeApprovalStatus.REJECTED,
    OfficeApprovalStatus.REVISION_REQUESTED,
    OfficeApprovalStatus.CANCELLED,
  ])('%s FINANCIAL_CASE_CLOSE icin status mutation yapmaz', async (status) => {
    const svc = new OfficeApprovalDomainSyncService();
    const db = financialCloseTx();

    await svc.syncAfterDecision(db as any, financialCloseReq({ status }) as any);

    expect(db.case.update).not.toHaveBeenCalled();
    expect(db.officeApprovalRequest.updateMany).not.toHaveBeenCalled();
  });

  it('duplicate execution lock count=0 ise status mutation yapmaz', async () => {
    const svc = new OfficeApprovalDomainSyncService();
    const db = financialCloseTx(0);

    await expect(svc.syncAfterDecision(db as any, financialCloseReq() as any)).rejects.toBeInstanceOf(ConflictException);
    expect(db.case.update).not.toHaveBeenCalled();
  });

  it('APPROVED_WITH_CHANGES FINANCIAL_CASE_CLOSE icin fail-closed kalir', async () => {
    const svc = new OfficeApprovalDomainSyncService();
    const db = financialCloseTx();

    await expect(
      svc.syncAfterDecision(db as any, financialCloseReq({ status: OfficeApprovalStatus.APPROVED_WITH_CHANGES }) as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.case.update).not.toHaveBeenCalled();
  });

  it('savedIntent financial-close olmayan status tasiyorsa mutation baslamadan fail-closed olur', async () => {
    const svc = new OfficeApprovalDomainSyncService();
    const db = financialCloseTx();

    await expect(
      svc.syncAfterDecision(db as any, financialCloseReq({ savedIntent: {
        version: FINANCIAL_CASE_CLOSE_INTENT_VERSION,
        caseId: 'case-1',
        status: 'ISLEMDE',
        reason: 'kapanış değil',
      } }) as any),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(db.officeApprovalRequest.updateMany).not.toHaveBeenCalled();
    expect(db.case.update).not.toHaveBeenCalled();
  });
});

describe('OWN-29-B OfficeApprovalDomainSyncService collection void', () => {
  it('APPROVED COLLECTION_VOID icin execution lock alir, reversal executor calisir ve SUCCEEDED isaretler', async () => {
    const domainEventIngest = { appendInTransaction: jest.fn().mockResolvedValue(undefined) };
    const journalWriter = {
      write: jest.fn().mockResolvedValue({
        ok: true,
        output: { journalEntryId: 'journal-void-1' },
      }),
    };
    const auditService = { logInTransaction: jest.fn().mockResolvedValue(undefined) };
    const svc = new OfficeApprovalDomainSyncService(
      domainEventIngest as any,
      journalWriter as any,
      auditService as any,
    );
    const db = collectionVoidTx();

    await svc.syncAfterDecision(db as any, collectionVoidReq() as any);

    expect(auditService.logInTransaction).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        action: 'COLLECTION_VOID_EXECUTED',
        entityType: 'COLLECTION',
        entityId: 'col-1',
        metadata: expect.objectContaining({
          correlationId: 'corr-void-request',
          causationId: 'void-appr-1',
          approvalRequestId: 'void-appr-1',
        }),
      }),
    );

    expect(db.officeApprovalRequest.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'void-appr-1',
        status: OfficeApprovalStatus.APPROVED,
        executionStatus: OfficeApprovalExecutionStatus.NOT_RUN,
      },
      data: {
        executionStatus: OfficeApprovalExecutionStatus.RUNNING,
        runningStartedAt: expect.any(Date),
      },
    });
    expect(db.collection.update).toHaveBeenCalledWith({
      where: { id: 'col-1' },
      data: {
        status: 'CANCELLED',
        cancelledAt: expect.any(Date),
        cancelReason: 'sehven kayit',
      },
    });
    expect(journalWriter.write).toHaveBeenCalledTimes(1);
    expect(domainEventIngest.appendInTransaction).toHaveBeenCalledWith(db, expect.objectContaining({
      header: expect.objectContaining({
        eventType: 'PAYMENT_REVERSED',
        actor: { type: 'HUMAN', userId: 'approver-u' },
      }),
      payload: expect.objectContaining({
        collectionId: 'col-1',
        cancelReason: 'sehven kayit',
      }),
    }));
    expect(db.officeApprovalRequest.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: 'void-appr-1',
        executionStatus: OfficeApprovalExecutionStatus.RUNNING,
      },
      data: {
        executionStatus: OfficeApprovalExecutionStatus.SUCCEEDED,
        executedAt: expect.any(Date),
      },
    });
  });

  it.each([
    OfficeApprovalStatus.REJECTED,
    OfficeApprovalStatus.REVISION_REQUESTED,
    OfficeApprovalStatus.CANCELLED,
  ])('%s COLLECTION_VOID icin finansal mutasyon yapmaz', async (status) => {
    const svc = new OfficeApprovalDomainSyncService({ appendInTransaction: jest.fn() } as any, { write: jest.fn() } as any);
    const db = collectionVoidTx();

    await svc.syncAfterDecision(db as any, collectionVoidReq({ status }) as any);

    expect(db.collection.update).not.toHaveBeenCalled();
    expect(db.officeApprovalRequest.updateMany).not.toHaveBeenCalled();
  });

  it('APPROVED_WITH_CHANGES COLLECTION_VOID icin fail-closed kalir', async () => {
    const svc = new OfficeApprovalDomainSyncService({ appendInTransaction: jest.fn() } as any, { write: jest.fn() } as any);
    const db = collectionVoidTx();

    await expect(
      svc.syncAfterDecision(db as any, collectionVoidReq({ status: OfficeApprovalStatus.APPROVED_WITH_CHANGES }) as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.collection.update).not.toHaveBeenCalled();
  });
});

describe('OWN-29-D OfficeApprovalDomainSyncService claim item high-impact', () => {
  const claimItemService = () => new OfficeApprovalDomainSyncService({
    appendInTransaction: jest.fn().mockResolvedValue({ aggregateVersion: 1n }),
  } as any);

  const item = {
    id: 'ci-1',
    tenantId: 't1',
    caseId: 'case-1',
    itemType: 'PRINCIPAL',
    amount: 1000,
    originalAmount: 1000,
    demandedAmount: 1000,
    collectedAmount: 0,
    currency: 'TRY',
    interestType: null,
    interestTypeCode: null,
    interestRate: null,
    interestStartDate: null,
    interestEndDate: null,
    dueDate: null,
    interestAccrualStatus: 'UNKNOWN',
    interestStartDateProvenance: null,
    noInterestReason: null,
    noInterestConfirmedById: null,
    noInterestConfirmedAt: null,
    isAllDebtorsLiable: true,
    liableDebtorIds: [],
    status: 'ACTIVE',
    description: 'old',
    referenceNo: 'ref-old',
    sortOrder: 0,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  const snapshot = (over: Record<string, unknown> = {}) => ({
    id: 'ci-1',
    tenantId: 't1',
    caseId: 'case-1',
    itemType: 'PRINCIPAL',
    amount: 1000,
    originalAmount: 1000,
    demandedAmount: 1000,
    collectedAmount: 0,
    currency: 'TRY',
    interestType: null,
    interestTypeCode: null,
    interestRate: null,
    interestStartDate: null,
    interestEndDate: null,
    dueDate: null,
    interestAccrualStatus: 'UNKNOWN',
    interestStartDateProvenance: null,
    noInterestReason: null,
    noInterestConfirmedById: null,
    noInterestConfirmedAt: null,
    isAllDebtorsLiable: true,
    liableDebtorIds: [],
    status: 'ACTIVE',
    description: 'old',
    referenceNo: 'ref-old',
    sortOrder: 0,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  });

  const claimItemReq = (intentOver: Record<string, unknown> = {}, reqOver: Record<string, unknown> = {}) => {
    const currentSnapshot = snapshot();
    return {
      id: 'claim-appr-1',
      tenantId: 't1',
      actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
      targetType: 'CLAIM_ITEM',
      targetRef: 'ci-1',
      requesterUserId: 'requester-u',
      approverUserId: 'approver-u',
      status: OfficeApprovalStatus.APPROVED,
      savedIntent: {
        version: CLAIM_ITEM_INTENT_VERSION,
        operation: 'UPDATE',
        caseId: 'case-1',
        claimItemId: 'ci-1',
        proposedPatch: { amount: 1200 },
        currentSnapshot,
        currentSnapshotHash: stableJsonHash(currentSnapshot),
        reason: 'test',
        ...intentOver,
      },
      ...reqOver,
    };
  };

  function claimItemTx(over: Record<string, any> = {}): any {
    return {
      // Kalem güncelleme / silme onayı dosya kilidini (COL-LOCK-001) kalemi okumadan ÖNCE alır; dosya satırını da kilitleyip okur.
      $executeRaw: jest.fn().mockResolvedValue(undefined),
      $queryRaw: jest.fn().mockResolvedValue([{ caseStatus: 'DERDEST', status: 'ACTIVE', isArchived: false }]),
      officeApprovalRequest: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      claimItem: {
        findFirst: jest.fn().mockResolvedValue(item),
        update: jest.fn().mockResolvedValue({ ...item, amount: 1200, updatedAt: new Date('2026-01-02T00:00:00.000Z') }),
        create: jest.fn().mockResolvedValue(item),
      },
      case: {
        findFirst: jest.fn().mockResolvedValue({ id: 'case-1', currency: 'TRY' }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      ...over,
    };
  }

  it('APPROVED high-impact update execution lock alir, patch uygular, audit yazar ve SUCCEEDED isaretler', async () => {
    const svc = claimItemService();
    const db = claimItemTx();

    await svc.syncAfterDecision(db as any, claimItemReq() as any);

    expect(db.officeApprovalRequest.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'claim-appr-1',
        status: OfficeApprovalStatus.APPROVED,
        executionStatus: OfficeApprovalExecutionStatus.NOT_RUN,
      },
      data: {
        executionStatus: OfficeApprovalExecutionStatus.RUNNING,
        runningStartedAt: expect.any(Date),
      },
    });
    expect(db.claimItem.update).toHaveBeenCalledWith({
      where: { id: 'ci-1' },
      data: { demandedAmount: 1200, amount: 1200 },
    });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'CLAIM_ITEM_HIGH_IMPACT_UPDATE_APPLIED',
        entityType: 'ClaimItem',
        entityId: 'ci-1',
        userId: 'approver-u',
        metadata: expect.objectContaining({
          source: 'USER_HIGH_IMPACT_CHANGE_REQUEST',
          approvalRequestId: 'claim-appr-1',
        }),
      }),
    });
    expect(db.officeApprovalRequest.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: 'claim-appr-1',
        executionStatus: OfficeApprovalExecutionStatus.RUNNING,
      },
      data: {
        executionStatus: OfficeApprovalExecutionStatus.SUCCEEDED,
        executedAt: expect.any(Date),
      },
    });
  });

  it('executor NO_INTEREST stateini ayni contract ile tekrar dogrular ve server time uygular', async () => {
    const svc = claimItemService();
    const db = claimItemTx();
    const request = claimItemReq({
      proposedPatch: {
        interestAccrualStatus: 'NO_INTEREST',
        interestType: null,
        interestTypeCode: null,
        interestRate: null,
        noInterestReason: 'sözleşmede faiz yok',
        noInterestConfirmedById: 'requester-u',
      },
    });

    await svc.syncAfterDecision(db as any, request as any);

    expect(db.claimItem.update).toHaveBeenCalledWith({
      where: { id: 'ci-1' },
      data: expect.objectContaining({
        interestAccrualStatus: 'NO_INTEREST',
        interestType: null,
        interestTypeCode: null,
        interestRate: null,
        noInterestReason: 'sözleşmede faiz yok',
        noInterestConfirmedById: 'requester-u',
        noInterestConfirmedAt: expect.any(Date),
      }),
    });
  });

  it('executor ACCRUES gecisinde aktif kayittaki faizsizlik beyanini null yapar (owner 5-A)', async () => {
    const svc = claimItemService();
    const db = claimItemTx();
    const request = claimItemReq({
      proposedPatch: {
        interestAccrualStatus: 'ACCRUES',
        interestTypeCode: 'LEGAL_3095',
        interestType: 'YASAL',
        interestRate: null,
        interestStartDate: '2026-01-15T00:00:00.000Z',
        interestStartDateProvenance: 'DOCUMENT_DUE_DATE',
        noInterestReason: null,
        noInterestConfirmedById: null,
      },
    });

    await svc.syncAfterDecision(db as any, request as any);

    expect(db.claimItem.update).toHaveBeenCalledWith({
      where: { id: 'ci-1' },
      data: expect.objectContaining({
        interestAccrualStatus: 'ACCRUES',
        interestTypeCode: 'LEGAL_3095',
        noInterestReason: null,
        noInterestConfirmedById: null,
        noInterestConfirmedAt: null,
      }),
    });
  });

  it.each([
    ['USER_COMMAND source', {}],
    ['caseId-as-source', { sourceId: 'case-1' }],
    ['document without V1 checksum/version/legal basis', {
      sourceDocumentId: 'doc-1',
      sourceDocumentType: 'SOZLESME',
    }],
  ])('legacy CREATE intent (%s) execution lock veya business write uretmeden fail-closed kalir', async (_name, source) => {
    const domainEventIngest = { appendInTransaction: jest.fn() };
    const svc = new OfficeApprovalDomainSyncService(domainEventIngest as any);
    const db = claimItemTx({
      $executeRaw: jest.fn(),
      caseDocument: { findFirst: jest.fn() },
    });
    const request = claimItemReq({
      operation: 'CREATE',
      claimItemId: undefined,
      proposedPatch: {
        caseId: 'case-1',
        itemType: 'PRINCIPAL',
        amount: 1000,
        ...source,
      },
      currentSnapshot: undefined,
      currentSnapshotHash: undefined,
    }, {
      targetType: 'CLAIM_ITEM_CASE',
      targetRef: 'case-1',
    });

    await expect(svc.syncAfterDecision(db as any, request as any)).rejects.toMatchObject({
      response: {
        code: 'FORMATION_CONTEXT_REQUIRED',
        message: 'Complete claim formation context is required.',
      },
      status: 400,
    });

    expect(db.officeApprovalRequest.updateMany).not.toHaveBeenCalled();
    expect(db.case.findFirst).not.toHaveBeenCalled();
    expect(db.caseDocument.findFirst).not.toHaveBeenCalled();
    expect(db.claimItem.findFirst).not.toHaveBeenCalled();
    expect(db.claimItem.create).not.toHaveBeenCalled();
    expect(db.claimItem.update).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(domainEventIngest.appendInTransaction).not.toHaveBeenCalled();
  });

  it('APPROVED amount=0 update mirrorlar ve originalAmount alanini yazmaz', async () => {
    const svc = claimItemService();
    const db = claimItemTx({
      claimItem: {
        findFirst: jest.fn().mockResolvedValue(item),
        update: jest.fn().mockResolvedValue({ ...item, demandedAmount: 0, amount: 0 }),
        create: jest.fn(),
      },
    });

    await svc.syncAfterDecision(db as any, claimItemReq({ proposedPatch: { amount: 0 } }) as any);

    expect(db.claimItem.update).toHaveBeenCalledWith({
      where: { id: 'ci-1' },
      data: { demandedAmount: 0, amount: 0 },
    });
    expect(db.claimItem.update.mock.calls[0][0].data).not.toHaveProperty('originalAmount');
  });

  it('APPROVED executor FATURA PRINCIPAL -> TAX_KDV gecisini reddeder', async () => {
    const svc = claimItemService();
    const invoicePrincipal = { ...item, sourceDocumentType: 'FATURA' };
    const db = claimItemTx({
      claimItem: {
        findFirst: jest.fn().mockResolvedValue(invoicePrincipal),
        update: jest.fn(),
        create: jest.fn(),
      },
    });

    await expect(
      svc.syncAfterDecision(db as any, claimItemReq({ proposedPatch: { itemType: 'TAX_KDV' } }) as any),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(db.claimItem.update).not.toHaveBeenCalled();
  });

  it('stale ClaimItem snapshot proposal uygulanmasini engeller', async () => {
    const svc = claimItemService();
    const db = claimItemTx({
      claimItem: {
        findFirst: jest.fn().mockResolvedValue({ ...item, amount: 1500 }),
        update: jest.fn(),
        create: jest.fn(),
      },
    });

    await expect(svc.syncAfterDecision(db as any, claimItemReq() as any)).rejects.toBeInstanceOf(ConflictException);
    expect(db.claimItem.update).not.toHaveBeenCalled();
  });

  it('duplicate finalize lock count=0 ise cift mutasyon uretmez', async () => {
    const svc = claimItemService();
    const db = claimItemTx({
      officeApprovalRequest: {
        updateMany: jest.fn().mockResolvedValueOnce({ count: 0 }),
      },
    });

    await expect(svc.syncAfterDecision(db as any, claimItemReq() as any)).rejects.toBeInstanceOf(ConflictException);
    expect(db.claimItem.update).not.toHaveBeenCalled();
  });

  it('APPROVED_WITH_CHANGES claim item high-impact icin fail-closed kalir', async () => {
    const svc = claimItemService();
    const db = claimItemTx();

    await expect(
      svc.syncAfterDecision(db as any, claimItemReq({}, { status: OfficeApprovalStatus.APPROVED_WITH_CHANGES }) as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.claimItem.update).not.toHaveBeenCalled();
  });
});

describe('K3 PR-3 OfficeApprovalDomainSyncService claim item formation batch', () => {
  const batchReq = (status: OfficeApprovalStatus) =>
    req({
      id: 'batch-appr-1',
      actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
      targetType: 'CLAIM_ITEM_FORMATION_BATCH',
      targetRef: 'batch-1',
      status,
    });

  it('isleyici kayitli degilken ONAY fail-closed (FORMATION_BATCH_HANDLER_UNAVAILABLE); ret/revizyon/iptal no-op', async () => {
    const svc = new OfficeApprovalDomainSyncService();
    await expect(svc.syncAfterDecision({} as any, batchReq(OfficeApprovalStatus.APPROVED) as any)).rejects.toMatchObject({
      response: { code: 'FORMATION_BATCH_HANDLER_UNAVAILABLE' },
    });
    await expect(
      svc.syncAfterDecision({} as any, batchReq(OfficeApprovalStatus.APPROVED) as any),
    ).rejects.toBeInstanceOf(ConflictException);
    for (const status of [
      OfficeApprovalStatus.REJECTED,
      OfficeApprovalStatus.REVISION_REQUESTED,
      OfficeApprovalStatus.CANCELLED,
    ]) {
      await expect(svc.syncAfterDecision({} as any, batchReq(status) as any)).resolves.toBeUndefined();
    }
  });

  it('kayitli isleyici yalniz ONAY icin ayni tx ile cagrilir; degistirerek onay reddedilir; ikinci farkli kayit reddedilir', async () => {
    const svc = new OfficeApprovalDomainSyncService();
    const handler = jest.fn().mockResolvedValue(undefined);
    svc.registerClaimItemFormationBatchHandler(handler);
    svc.registerClaimItemFormationBatchHandler(handler);
    expect(() => svc.registerClaimItemFormationBatchHandler(jest.fn())).toThrow('already registered');

    const txClient = { marker: 'tx' };
    const approved = batchReq(OfficeApprovalStatus.APPROVED);
    await svc.syncAfterDecision(txClient as any, approved as any);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(txClient, approved);

    for (const status of [
      OfficeApprovalStatus.REJECTED,
      OfficeApprovalStatus.REVISION_REQUESTED,
      OfficeApprovalStatus.CANCELLED,
    ]) {
      await svc.syncAfterDecision(txClient as any, batchReq(status) as any);
    }
    expect(handler).toHaveBeenCalledTimes(1);
    await expect(
      svc.syncAfterDecision(txClient as any, batchReq(OfficeApprovalStatus.APPROVED_WITH_CHANGES) as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
