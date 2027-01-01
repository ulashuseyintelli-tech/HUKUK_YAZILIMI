/** @jest-environment node */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { OfficeApprovalStatus } from '@prisma/client';
import { CollectionService } from '../collection.service';
import { lockKeys, withFakeFinance } from '../../../../test/finance-access-tx';

function buildService(collection: any, officeApproval: any) {
  const prisma: any = {
    $executeRaw: jest.fn(async () => 1),
    collection: {
      findFirst: jest.fn(async () => collection),
      update: jest.fn(),
    },
    case: { findFirst: jest.fn(async () => ({ caseStatus: 'DERDEST' })) },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  withFakeFinance(prisma, { tenantId: 'tenant-1', views: { 'requester-1': ['cl-1'] } }, [{ id: 'case-1', tenantId: 'tenant-1', clientId: 'cl-1' }]);
  const svc = new CollectionService(
    prisma as any,
    { appendInTransaction: jest.fn() } as any,
    {} as any,
    undefined,
    { write: jest.fn() } as any,
    officeApproval,
  );
  return { svc, prisma };
}

describe('OWN-29-B CollectionService.requestCancel', () => {
  it('confirmed collection icin OfficeApprovalRequest olusturur ve finansal mutasyon yapmaz', async () => {
    const officeApproval = {
      createPendingRequestInTransaction: jest.fn(async () => ({
        id: 'appr-1',
        status: OfficeApprovalStatus.PENDING_APPROVAL,
      })),
    };
    const { svc, prisma } = buildService({ id: 'col-1', caseId: 'case-1', status: 'CONFIRMED' }, officeApproval);

    const result = await svc.requestCancel(
      'tenant-1',
      'col-1',
      { cancelReason: 'sehven kayit' },
      'requester-1',
      'case-1',
      { correlationId: 'corr-void-request' },
    );

    expect(result).toEqual({
      requested: true,
      approvalRequestId: 'appr-1',
      status: OfficeApprovalStatus.PENDING_APPROVAL,
      collectionId: 'col-1',
    });
    expect(officeApproval.createPendingRequestInTransaction).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      actionCode: 'COLLECTION_VOID',
      targetType: 'COLLECTION',
      targetRef: 'col-1',
      requesterUserId: 'requester-1',
      savedIntent: {
        caseId: 'case-1',
        collectionId: 'col-1',
        cancelReason: 'sehven kayit',
        correlationId: 'corr-void-request',
      },
      reason: 'Confirmed/posted tahsilat iptali K4 four-eyes onayı gerektirir.',
      idempotencyKey: 'collection-void:col-1',
    }, prisma);
    expect(prisma.collection.update).not.toHaveBeenCalled();
    // Talep, mali iznin yeniden okunduğu tek işlemin içinde açılır: önce izin kilidi, sonra aynı tahsilatın talep sırası, en son dosya (S49-A: kapatma ile sıralanır).
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(lockKeys(prisma)).toEqual(['finance-authority:tenant-1', 'collection-void-request:tenant-1:col-1', ['case-1']]);
  });

  it('route caseId/tenant guard fail-closed kalir', async () => {
    const officeApproval = { createPendingRequestInTransaction: jest.fn() };
    const { svc } = buildService(null, officeApproval);

    await expect(
      svc.requestCancel('tenant-1', 'col-1', { cancelReason: 'sehven kayit' }, 'requester-1', 'wrong-case'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(officeApproval.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });

  it('gerekcesiz void request acmaz', async () => {
    const officeApproval = { createPendingRequestInTransaction: jest.fn() };
    const { svc } = buildService({ id: 'col-1', caseId: 'case-1', status: 'CONFIRMED' }, officeApproval);

    await expect(
      svc.requestCancel('tenant-1', 'col-1', { cancelReason: '   ' }, 'requester-1', 'case-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(officeApproval.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });

  it('draft/unposted collection icin confirmed void approval acmaz', async () => {
    const officeApproval = { createPendingRequestInTransaction: jest.fn() };
    const { svc } = buildService({ id: 'col-1', caseId: 'case-1', status: 'PENDING' }, officeApproval);

    await expect(
      svc.requestCancel('tenant-1', 'col-1', { cancelReason: 'taslak iptal' }, 'requester-1', 'case-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(officeApproval.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });
});
