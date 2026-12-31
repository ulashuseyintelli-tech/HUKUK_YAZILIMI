import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClientPayoutManualReversalService } from '../client-payout-manual-reversal.service';
import { withFakeFinance } from '../../../../test/finance-access-tx';

const D = (n: number) => new Prisma.Decimal(n);
const PARTNER = { lawyer: { lawyerRank: 'PARTNER' }, staffMember: null };
const MANAGER = { lawyer: null, staffMember: { staffType: 'MANAGER' } };
const PLAIN_LAWYER = { lawyer: { lawyerRank: 'LAWYER' }, staffMember: null };

const OPEN_ROW = {
  id: 'mr-1',
  tenantId: 't1',
  caseId: 'case-1',
  caseClientId: 'cc-1',
  amount: D(500),
  currency: 'TRY',
  status: 'OPEN',
  closureMethod: null,
  confidence: 'EXACT',
  collectionId: 'col-1',
  collectionDispositionId: 'disp-1',
  collectionDispositionLineId: 'line-1',
  clientPayoutId: 'payout-1',
  clientPayoutAllocationId: 'alloc-1',
  openedAt: new Date('2026-06-01T00:00:00.000Z'),
  closedAt: null,
  closedById: null,
  closureNote: null,
  evidenceRef: null,
};

function buildDb(opts: {
  user?: any;
  existing?: any;
  updateCount?: number;
  auditReject?: Error;
} = {}) {
  const closedRow = {
    ...(opts.existing ?? OPEN_ROW),
    status: 'CLOSED',
    closureMethod: 'REFUND',
    closedAt: new Date('2026-06-29T00:00:00.000Z'),
    closedById: 'u1',
    closureNote: 'refund handled externally',
    evidenceRef: 'ev-1',
  };
  const user = { findUnique: jest.fn().mockResolvedValue(opts.user ?? PARTNER) };
  const tx: any = {
    user, $queryRaw: jest.fn().mockResolvedValue([]), // rütbe, işlem içinde satırlar kilitlenip yeniden okunur
    $executeRaw: jest.fn().mockResolvedValue(1),
    clientPayoutManualReversal: {
      findFirst: jest.fn().mockResolvedValue(opts.existing === undefined ? OPEN_ROW : opts.existing),
      updateMany: jest.fn().mockResolvedValue({ count: opts.updateCount ?? 1 }),
      findFirstOrThrow: jest.fn().mockResolvedValue(closedRow),
    },
    auditLog: {
      create: opts.auditReject ? jest.fn().mockRejectedValue(opts.auditReject) : jest.fn().mockResolvedValue({ id: 'audit-1' }),
    },
    clientPayout: { update: jest.fn(), create: jest.fn() },
    clientPayoutAllocation: { update: jest.fn(), create: jest.fn(), createMany: jest.fn() },
    collection: { update: jest.fn() },
    collectionDisposition: { update: jest.fn() },
    balanceLedger: { create: jest.fn() },
    ledgerEntry: { create: jest.fn(), update: jest.fn() },
    ledgerAllocation: { create: jest.fn(), createMany: jest.fn(), update: jest.fn() },
    caseClient: { findFirst: jest.fn().mockResolvedValue({ clientId: 'cl-1' }) },
    caseDocument: { findMany: jest.fn(async ({ where }: any) => (where.id === 'ev-1' ? [{ id: 'ev-1', title: 'Sentetik iade dekontu', createdAt: new Date('2026-06-28'), metadata: null }] : [])) },
    portalDocument: { findMany: jest.fn().mockResolvedValue([]) },
    accountingJournalEntry: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'journal-1', _count: { lines: 2 } }) },
    clientStatement: { update: jest.fn(), create: jest.fn() },
    clientOffset: { create: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
  };
  withFakeFinance(tx, { tenantId: 't1', views: { u1: ['cl-1'], 'manager-1': ['cl-1'] } }, [{ id: 'case-1', tenantId: 't1', clientId: 'cl-1' }]);
  const prisma: any = {
    user,
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
  };
  const audit: any = {
    logInTransaction: opts.auditReject
      ? jest.fn().mockRejectedValue(opts.auditReject)
      : jest.fn().mockImplementation(async (innerTx: any, input: any) => innerTx.auditLog.create({ data: input })),
  };
  return { prisma, tx, audit };
}

const svc = (db: any) => new ClientPayoutManualReversalService(db.prisma, db.audit);

describe('ClientPayoutManualReversalService.close', () => {
  it('closes OPEN workflow with REFUND and transactional audit', async () => {
    const db = buildDb();
    const res = await svc(db).close('t1', 'u1', 'mr-1', {
      closureMethod: 'REFUND',
      evidenceRef: 'ev-1',
    });

    expect(res.status).toBe('CLOSED');
    expect(db.tx.clientPayoutManualReversal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'mr-1', tenantId: 't1', status: 'OPEN' },
        data: expect.objectContaining({
          status: 'CLOSED',
          closureMethod: 'REFUND',
          closedById: 'u1',
          evidenceRef: 'ev-1',
        }),
      }),
    );
    expect(db.audit.logInTransaction).toHaveBeenCalledWith(
      db.tx,
      expect.objectContaining({
        action: 'CLIENT_PAYOUT_MANUAL_REVERSAL_CLOSED',
        entityType: 'ClientPayoutManualReversal',
        entityId: 'mr-1',
        userId: 'u1',
        metadata: expect.objectContaining({
          manualReversalId: 'mr-1',
          tenantId: 't1',
          caseId: 'case-1',
          caseClientId: 'cc-1',
          closureMethod: 'REFUND',
          evidenceRef: 'ev-1',
          authorizationMode: 'DIRECT_OFFICE_ADMIN_CAPABILITY',
        }),
      }),
    );
    expect(db.audit.logInTransaction.mock.calls[0][1].metadata).not.toHaveProperty('closureNote');
  });

  it('closes OPEN workflow with OFFSET as metadata-only and never calls ClientOffset paths', async () => {
    const db = buildDb();
    await svc(db).close('t1', 'u1', 'mr-1', {
      closureMethod: 'OFFSET',
      closureNote: 'offset decision approved manually',
    });

    expect(db.tx.clientPayoutManualReversal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ closureMethod: 'OFFSET' }) }),
    );
    expect(db.tx.clientOffset.create).not.toHaveBeenCalled();
    expect(db.tx.clientOffset.findMany).not.toHaveBeenCalled();
    expect(db.tx.clientOffset.aggregate).not.toHaveBeenCalled();
    expect(db.tx.accountingJournalEntry.findFirst).not.toHaveBeenCalled();
    expect(db.tx.accountingJournalEntry.create).not.toHaveBeenCalled();
  });

  it('closes OPEN workflow with WAIVER when strong closure note is provided', async () => {
    const db = buildDb({ user: MANAGER });
    await svc(db).close('t1', 'manager-1', 'mr-1', {
      closureMethod: 'WAIVER',
      closureNote: 'authorized waiver decision by office management',
    });

    expect(db.tx.clientPayoutManualReversal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ closureMethod: 'WAIVER', closedById: 'manager-1' }) }),
    );
  });

  it('tenant mismatch is blocked as not found and does not mutate', async () => {
    const db = buildDb({ existing: null });

    await expect(
      svc(db).close('other-tenant', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' }),
    ).rejects.toThrow(NotFoundException);
    expect(db.tx.clientPayoutManualReversal.updateMany).not.toHaveBeenCalled();
  });

  it('CLOSED workflow cannot be closed again', async () => {
    const db = buildDb({ existing: { ...OPEN_ROW, status: 'CLOSED', closureMethod: 'REFUND' } });

    await expect(
      svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' }),
    ).rejects.toThrow(ConflictException);
    expect(db.tx.clientPayoutManualReversal.updateMany).not.toHaveBeenCalled();
  });

  it('CANCELLED workflow cannot be closed', async () => {
    const db = buildDb({ existing: { ...OPEN_ROW, status: 'CANCELLED' } });

    await expect(
      svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' }),
    ).rejects.toThrow(ConflictException);
  });

  it('race-safe update count 0 is conflict, not silent success', async () => {
    const db = buildDb({ updateCount: 0 });

    await expect(
      svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' }),
    ).rejects.toThrow(ConflictException);
    expect(db.tx.clientPayoutManualReversal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'mr-1', tenantId: 't1', status: 'OPEN' } }),
    );
    expect(db.audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('audit failure rejects so the same transaction rolls back the closure write', async () => {
    const db = buildDb({ auditReject: new Error('audit down') });

    await expect(
      svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' }),
    ).rejects.toThrow('audit down');
    expect(db.tx.clientPayoutManualReversal.updateMany).toHaveBeenCalled();
    expect(db.audit.logInTransaction).toHaveBeenCalledWith(db.tx, expect.any(Object));
  });

  it('REFUND yalnız iade fişini yazar; ödeme, pay, tahsilat, dağıtım, kanuni defter ve ekstre kaydı değişmez', async () => {
    const db = buildDb();
    await svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' });

    expect(db.tx.clientPayout.update).not.toHaveBeenCalled();
    expect(db.tx.clientPayout.create).not.toHaveBeenCalled();
    expect(db.tx.clientPayoutAllocation.update).not.toHaveBeenCalled();
    expect(db.tx.clientPayoutAllocation.create).not.toHaveBeenCalled();
    expect(db.tx.clientPayoutAllocation.createMany).not.toHaveBeenCalled();
    expect(db.tx.collection.update).not.toHaveBeenCalled();
    expect(db.tx.collectionDisposition.update).not.toHaveBeenCalled();
    expect(db.tx.balanceLedger.create).not.toHaveBeenCalled();
    expect(db.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(db.tx.ledgerEntry.update).not.toHaveBeenCalled();
    expect(db.tx.ledgerAllocation.create).not.toHaveBeenCalled();
    expect(db.tx.ledgerAllocation.createMany).not.toHaveBeenCalled();
    expect(db.tx.ledgerAllocation.update).not.toHaveBeenCalled();
    expect(db.tx.accountingJournalEntry.create).toHaveBeenCalledTimes(1);
    const { data } = db.tx.accountingJournalEntry.create.mock.calls[0][0];
    expect(data).toMatchObject({ sourceType: 'CLIENT_PAYOUT', sourceAction: 'refunded', sourceId: 'mr-1' });
    const lines = Array.isArray(data.lines.create) ? data.lines.create : data.lines.createMany.data;
    expect(lines.map((line: any) => [line.accountCode, line.direction, String(line.amount), line.payoutId]).sort()).toEqual([
      ['CASH_CLEARING', 'DEBIT', String(OPEN_ROW.amount), 'payout-1'], ['CLIENT_PAYABLE', 'CREDIT', String(OPEN_ROW.amount), 'payout-1'],
    ]);
    expect(db.tx.clientStatement.update).not.toHaveBeenCalled();
    expect(db.tx.clientStatement.create).not.toHaveBeenCalled();
  });

  it('non office-admin actor is forbidden before transaction', async () => {
    const db = buildDb({ user: PLAIN_LAWYER });

    await expect(
      svc(db).close('t1', 'lawyer-1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' }),
    ).rejects.toThrow(ForbiddenException);
    expect(db.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('REFUND dayanağı dosyanın evrakı değilse kapanmaz; hangi ödemenin iade edildiği kayıtlı değilse kapanmaz', async () => {
    const db = buildDb();
    await expect(svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'baska-evrak' })).rejects.toThrow(BadRequestException);
    expect(db.tx.clientPayoutManualReversal.updateMany).not.toHaveBeenCalled();
    await expect(svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', closureNote: 'müvekkil iade etti' })).rejects.toThrow(/dayanak evrak/);
    const unlinked = buildDb({ existing: { ...OPEN_ROW, clientPayoutId: null } });
    await expect(svc(unlinked).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND', evidenceRef: 'ev-1' })).rejects.toThrow(ConflictException);
  });

  it('validates method-specific closure evidence', async () => {
    const db = buildDb();
    await expect(svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'REFUND' } as any)).rejects.toThrow(BadRequestException);
    await expect(svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'OFFSET' } as any)).rejects.toThrow(BadRequestException);
    await expect(
      svc(db).close('t1', 'u1', 'mr-1', { closureMethod: 'WAIVER', closureNote: 'too short' }),
    ).rejects.toThrow(BadRequestException);
  });
});
