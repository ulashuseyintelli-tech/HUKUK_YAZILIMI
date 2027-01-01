/**
 * TM3 M3 — ClientPayoutService testleri.
 * Acceptance: amount>0; amount<=outstanding; outstanding = ΣPOSTED CLIENT_PAYABLE(confirmed) − ΣRECORDED payout;
 * tenant+case+caseClientId+currency scoped; idempotency (pre + in-tx + P2002); concurrency advisory-lock;
 * foreign/wrong-role caseClientId reject; collection CONFIRMED değilse outstanding'e girmez; BalanceLedger YOK.
 */
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClientPayoutService } from '../client-payout.service';
import { ClientSettlementReadService } from '../client-settlement-read.service';
import { AuditService } from '../../audit/audit.service';
import { PayoutApprovalPolicy, payoutApprovalWindow } from '../../office-approval/client-payout-approval.policy';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import { payoutLockKey } from '../payout-lock';
import { syntheticPeople } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { financeAuthorityLockKey } from '../../work-scope-permission/second-finance-approver';
import { withFakeFinance } from '../../../../test/finance-access-tx';

const D = (n: number) => new Prisma.Decimal(n);
const people = syntheticPeople('t1');
const POSTED_AT = new Date('2026-06-01T00:00:00.000Z');

function payableLine(over: any = {}) {
  const disposition = over.disposition ?? {};
  const dispositionId = over.dispositionId ?? disposition.id ?? 'disp-1';
  const collectionId = over.collectionId ?? disposition.collectionId ?? 'col1';
  return {
    id: over.id ?? 'line-1',
    dispositionId,
    amount: over.amount ?? D(1000),
    caseClientId: over.caseClientId ?? 'cc-A',
    disposition: {
      id: dispositionId,
      collectionId,
      postedAt: over.postedAt ?? disposition.postedAt ?? POSTED_AT,
      manualReversalRequiredAt: over.manualReversalRequiredAt ?? disposition.manualReversalRequiredAt ?? null,
      ...disposition,
    },
  };
}

function buildPrisma(opts: {
  cc?: any;
  existing?: any;
  dupInTx?: any;
  payableLines?: any[];
  confirmedCollections?: any[];
  paid?: Prisma.Decimal | null;
  journalCreateError?: Error;
  // CBND-3 (H3): actor capacity kaynağı (lawyer.lawyerRank / staffMember.staffType). Varsayılan PARTNER
  // (mevcut business-logic testleri authorization'ı DEĞİL, payout hesaplama/idempotency'yi kanıtlar).
  actorUser?: any;
  // PAYOUT-APPROVAL-1 (audit hardening): auditLog.create başarısız olursa fail-closed davranışı sınamak için.
  auditLogCreateError?: Error;
  approval?: any;
} = {}) {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([]), // B10: aktör satırı FOR SHARE kilidi
    // B10: yetki transaction içinde, kilit altında AYNI aktör fikstüründen yeniden okunur.
    user: {
      findUnique: (...args: any[]) => (prisma.user.findUnique as any)(...args),
      findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })), // etkin hesap (mali yetki sahibi / ikinci yetkili)
    },
    officeApprovalRequest: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(opts.approval ?? {
        id: 'oar-1', tenantId: 't1', actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST', status: 'APPROVED',
        requesterUserId: 'u-talep', approverUserId: 'u-onay', decidedAt: new Date(), payloadHash: stableJsonHash({ caseId: 'case1', caseClientId: 'cc-A', amount: '400', currency: 'TRY', note: null, idempotencyKey: 'k1' }),
      }),
    },
    accountingJournalLine: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }), findMany: jest.fn().mockResolvedValue([]) }, // müvekkil iadesi yok
    clientPayout: {
      findUnique: jest.fn().mockResolvedValue(opts.dupInTx ?? null),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: opts.paid ?? null } }),
      create: jest.fn().mockResolvedValue({ id: 'payout-1', paidAt: new Date('2026-06-30T08:00:00.000Z') }),
    },
    auditLog: {
      create: jest.fn().mockImplementation(() => {
        if (opts.auditLogCreateError) return Promise.reject(opts.auditLogCreateError);
        return Promise.resolve({ id: 'audit-1' });
      }),
    },
    clientPayoutAllocation: {
      createMany: jest.fn().mockImplementation((args: any) => Promise.resolve({ count: args.data.length })),
    },
    accountingJournalEntry: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(() => {
        if (opts.journalCreateError) return Promise.reject(opts.journalCreateError);
        return Promise.resolve({ id: 'journal-payout-1', _count: { lines: 2 } });
      }),
    },
    collectionDispositionLine: {
      findMany: jest.fn().mockImplementation((args?: any) => {
        const rows = opts.payableLines ?? [];
        if (args?.where?.disposition?.manualReversalRequiredAt === null) {
          return Promise.resolve(rows.filter((row) => row.disposition?.manualReversalRequiredAt == null));
        }
        return Promise.resolve(rows);
      }),
    },
    collection: { findMany: jest.fn().mockResolvedValue(opts.confirmedCollections ?? []) },
    // TM3 Faz C C-1 — computeOutstanding artık offset okur (tx içinde); no-op (yokken sonuç birebir aynı).
    clientOffset: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }), findMany: jest.fn().mockResolvedValue([]) },
  };
  // Soru 51-B: mali yetki sahibi u-mali, ikinci mali yetkili onayı veren u-onay (iki ayrı kanıtlı kişi). Soru 17-B: ödemeyi yapan müvekkilde izinlidir.
  withFakeFinance(tx, { tenantId: 't1', manager: 'u-mali', second: 'u-onay', views: { [ACTOR.userId]: ['cl-1'] } }, [{ id: 'case1', tenantId: 't1', clientId: 'cl-1' }]);
  const prisma: any = {
    caseClient: { findFirst: jest.fn().mockResolvedValue(opts.cc === undefined ? { id: 'cc-A' } : opts.cc) },
    clientPayout: { findUnique: jest.fn().mockResolvedValue(opts.existing ?? null) },
    // CBND-3 (H3): assertOfficeAdmin actor capacity okuması. Varsayılan PARTNER → mevcut testler
    // (authorization'ı değil, payout iş mantığını kanıtlar) yetkili aktörle çalışmaya devam eder.
    // PAYOUT-APPROVAL-2: isActive/tenantId alanları PayoutApprovalPolicy.assertEligible (finalize testleri) için eklendi.
    user: {
      // R06b S34: talep eden ve onaylayan ayrı, kanıtlı kişilerdir (sentetik TCKN).
      findUnique: jest.fn(async ({ where }: any) => {
        if (opts.actorUser !== undefined && where.id === ACTOR.userId) return opts.actorUser;
        const person = await people({ where });
        return { ...person, isActive: true, lawyer: { ...person.staffMember, lawyerRank: 'PARTNER', canApproveOfficeActions: false }, staffMember: null };
      }),
    },
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
  };
  // Kesinleştirme, talebin kendi dosyasının mali iznini işlemden önce de sorar.
  withFakeFinance(prisma, { tenantId: 't1', manager: 'u-mali', second: 'u-onay', views: { [ACTOR.userId]: ['cl-1'] } }, [{ id: 'case1', tenantId: 't1', clientId: 'cl-1' }]);
  return { prisma, tx };
}
// PAYOUT-APPROVAL-2: create()/planPayoutAllocations testleri officeApproval'a hiç dokunmaz — hafif stub yeter.
function buildOfficeApprovalStub(overrides: any = {}) {
  return {
    createPendingRequest: jest.fn().mockResolvedValue({ id: 'oar-1', status: 'PENDING_APPROVAL' }),
    createPendingRequestInTransaction: jest.fn().mockResolvedValue({ id: 'oar-1', status: 'PENDING_APPROVAL' }),
    getByIdForTenant: jest.fn(),
    markExecutionSucceeded: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}
const svc = (p: any, officeApproval?: any) =>
  new ClientPayoutService(
    p,
    new ClientSettlementReadService(p),
    new AuditService(p),
    officeApproval ?? buildOfficeApprovalStub(),
    new PayoutApprovalPolicy(p),
  );

function firstJournalCreateData(tx: any) {
  expect(tx.accountingJournalEntry.create).toHaveBeenCalledTimes(1);
  return tx.accountingJournalEntry.create.mock.calls[0][0].data;
}

function persistedJournalLine(journalData: any, accountCode: string) {
  const line = journalData.lines.create.find((candidate: any) => candidate.accountCode === accountCode);
  expect(line).toBeDefined();
  return line;
}

const DTO = (over: any = {}) => ({ caseId: 'case1', caseClientId: 'cc-A', amount: '400', idempotencyKey: 'k1', ...over });
const ACTOR = { userId: 'u1' };

// outstanding=1000 senaryosu: 1 payable line (collection CONFIRMED), paid yok
const OUT_1000 = { payableLines: [payableLine()], confirmedCollections: [{ id: 'col1' }] };

describe('ClientPayoutService.create', () => {
  it('happy: amount<=outstanding → RECORDED + advisory-lock + create + allocation source-link', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    const res = await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);
    expect(res.created).toBe(true);
    expect(tx.$executeRaw).toHaveBeenCalled(); // pg_advisory_xact_lock (concurrency guard)
    expect(tx.clientPayout.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: D(400), status: 'RECORDED', paidById: 'u1', caseClientId: 'cc-A' }) }),
    );
    expect(tx.clientPayoutAllocation.createMany).toHaveBeenCalledTimes(1);
    expect(tx.clientPayout.create.mock.invocationCallOrder[0]).toBeLessThan(tx.clientPayoutAllocation.createMany.mock.invocationCallOrder[0]);
    const allocationRows = tx.clientPayoutAllocation.createMany.mock.calls[0][0].data;
    expect(allocationRows).toHaveLength(1);
    expect(allocationRows[0]).toEqual(
      expect.objectContaining({
        tenantId: 't1',
        caseId: 'case1',
        caseClientId: 'cc-A',
        clientPayoutId: 'payout-1',
        collectionId: 'col1',
        collectionDispositionId: 'disp-1',
        collectionDispositionLineId: 'line-1',
        currency: 'TRY',
        allocatedById: 'u1',
      }),
    );
    expect(allocationRows[0].amount.equals(D(400))).toBe(true);
    expect(tx.accountingJournalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entryType: 'CLIENT_PAYOUT_RECORDED',
          sourceType: 'CLIENT_PAYOUT',
          sourceId: 'payout-1',
          sourceAction: 'recorded',
          idempotencyKey: 'acct-journal:v1:t1:CLIENT_PAYOUT:payout-1:recorded:2026-06-30T08:00:00.000Z:payout-1',
          lines: {
            create: expect.arrayContaining([
              expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', payoutId: 'payout-1', caseClientId: 'cc-A' }),
              expect.objectContaining({ accountCode: 'CASH_CLEARING', direction: 'CREDIT', payoutId: 'payout-1', caseClientId: 'cc-A' }),
            ]),
          },
        }),
      }),
    );
    const journalData = firstJournalCreateData(tx);
    expect(journalData).toEqual(
      expect.objectContaining({
        tenantId: 't1',
        caseId: 'case1',
        currency: 'TRY',
        entryType: 'CLIENT_PAYOUT_RECORDED',
        sourceType: 'CLIENT_PAYOUT',
        sourceId: 'payout-1',
        sourceAction: 'recorded',
        idempotencyKey: 'acct-journal:v1:t1:CLIENT_PAYOUT:payout-1:recorded:2026-06-30T08:00:00.000Z:payout-1',
        sourceHash: null,
        sourceOccurredAt: new Date('2026-06-30T08:00:00.000Z'),
        postedAt: new Date('2026-06-30T08:00:00.000Z'),
        postedById: 'u1',
        reversalOfEntryId: null,
      }),
    );
    expect(journalData.metadata).toEqual(
      expect.objectContaining({
        status: 'RECORDED',
        description: 'Client payout recorded',
        sourceVersion: '2026-06-30T08:00:00.000Z:payout-1',
        effectiveDate: '2026-06-30',
        idempotencyMaterial: {
          tenantId: 't1',
          sourceType: 'CLIENT_PAYOUT',
          sourceId: 'payout-1',
          sourceAction: 'recorded',
          sourceVersion: '2026-06-30T08:00:00.000Z:payout-1',
        },
      }),
    );
    expect(journalData.lines.create).toHaveLength(2);
    const payableJournalLine = persistedJournalLine(journalData, 'CLIENT_PAYABLE');
    expect(payableJournalLine).toEqual(
      expect.objectContaining({
        lineNo: 1,
        tenantId: 't1',
        direction: 'DEBIT',
        currency: 'TRY',
        caseId: 'case1',
        clientId: null,
        caseClientId: 'cc-A',
        collectionId: null,
        dispositionLineId: null,
        payoutId: 'payout-1',
        offsetId: null,
        balanceLedgerId: null,
      }),
    );
    expect(payableJournalLine.amount.equals(D(400))).toBe(true);
    const cashJournalLine = persistedJournalLine(journalData, 'CASH_CLEARING');
    expect(cashJournalLine).toEqual(
      expect.objectContaining({
        lineNo: 2,
        tenantId: 't1',
        direction: 'CREDIT',
        currency: 'TRY',
        caseId: 'case1',
        clientId: null,
        caseClientId: 'cc-A',
        collectionId: null,
        dispositionLineId: null,
        payoutId: 'payout-1',
        offsetId: null,
        balanceLedgerId: null,
      }),
    );
    expect(cashJournalLine.amount.equals(D(400))).toBe(true);
    expect(tx.clientPayoutAllocation.createMany.mock.invocationCallOrder[0]).toBeLessThan(tx.accountingJournalEntry.create.mock.invocationCallOrder[0]);
  });

  it('ACCT-1B-3A seam: current runtime always calls journal writer inside successful payout transaction', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);

    const res = await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);

    expect(res).toEqual({ created: true, payoutId: 'payout-1' });
    expect(tx.clientPayout.create).toHaveBeenCalledTimes(1);
    expect(tx.clientPayoutAllocation.createMany).toHaveBeenCalledTimes(1);
    expect(tx.accountingJournalEntry.create).toHaveBeenCalledTimes(1);
    expect(tx.clientPayoutAllocation.createMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.accountingJournalEntry.create.mock.invocationCallOrder[0],
    );
    expect(tx.accountingJournalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entryType: 'CLIENT_PAYOUT_RECORDED',
          sourceType: 'CLIENT_PAYOUT',
          sourceId: 'payout-1',
          sourceAction: 'recorded',
          idempotencyKey: 'acct-journal:v1:t1:CLIENT_PAYOUT:payout-1:recorded:2026-06-30T08:00:00.000Z:payout-1',
        }),
      }),
    );
  });

  it('ACCT-1B-3A seam: current runtime remains fail-closed when journal writer fails', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, journalCreateError: new Error('journal db down') });

    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(/Accounting journal write failed/);

    expect(tx.clientPayout.create).toHaveBeenCalledTimes(1);
    expect(tx.clientPayoutAllocation.createMany).toHaveBeenCalledTimes(1);
    expect(tx.accountingJournalEntry.create).toHaveBeenCalledTimes(1);
  });
  it('over-payout: amount > outstanding → reject', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    await expect(svc(prisma).create('t1', DTO({ amount: '1500' }), ACTOR)).rejects.toThrow(/aşamaz/);
    expect(tx.clientPayoutAllocation.createMany).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
  });

  it('partial: paid=600 → outstanding 400; amount 500 reject, 400 ok', async () => {
    const a = buildPrisma({ ...OUT_1000, paid: D(600) });
    await expect(svc(a.prisma).create('t1', DTO({ amount: '500' }), ACTOR)).rejects.toThrow(/aşamaz/);
    expect(a.tx.clientPayoutAllocation.createMany).not.toHaveBeenCalled();
    expect(a.tx.accountingJournalEntry.create).not.toHaveBeenCalled();
    const b = buildPrisma({ ...OUT_1000, paid: D(600) });
    const res = await svc(b.prisma).create('t1', DTO({ amount: '400' }), ACTOR);
    expect(res.created).toBe(true);
    const allocationRows = b.tx.clientPayoutAllocation.createMany.mock.calls[0][0].data;
    expect(allocationRows).toHaveLength(1);
    expect(allocationRows[0].collectionDispositionLineId).toBe('line-1');
    expect(allocationRows[0].amount.equals(D(400))).toBe(true);
    expect(b.tx.accountingJournalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entryType: 'CLIENT_PAYOUT_RECORDED',
          sourceType: 'CLIENT_PAYOUT',
          sourceId: 'payout-1',
          sourceAction: 'recorded',
          idempotencyKey: 'acct-journal:v1:t1:CLIENT_PAYOUT:payout-1:recorded:2026-06-30T08:00:00.000Z:payout-1',
          lines: {
            create: expect.arrayContaining([
              expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', payoutId: 'payout-1', caseClientId: 'cc-A' }),
              expect.objectContaining({ accountCode: 'CASH_CLEARING', direction: 'CREDIT', payoutId: 'payout-1', caseClientId: 'cc-A' }),
            ]),
          },
        }),
      }),
    );
    expect(b.tx.clientPayoutAllocation.createMany.mock.invocationCallOrder[0]).toBeLessThan(b.tx.accountingJournalEntry.create.mock.invocationCallOrder[0]);
  });

  it('allocation planning consumes prior aggregate paid before splitting new payout by source line order', async () => {
    const lineA = payableLine({ id: 'line-A', dispositionId: 'disp-A', collectionId: 'col-A', amount: D(100), postedAt: new Date('2026-06-01T00:00:00.000Z') });
    const lineB = payableLine({ id: 'line-B', dispositionId: 'disp-B', collectionId: 'col-B', amount: D(50), postedAt: new Date('2026-06-02T00:00:00.000Z') });
    const { prisma, tx } = buildPrisma({
      payableLines: [lineB, lineA],
      confirmedCollections: [{ id: 'col-A' }, { id: 'col-B' }],
      paid: D(80),
    });

    const res = await svc(prisma).create('t1', DTO({ amount: '40' }), ACTOR);

    expect(res.created).toBe(true);
    const allocationRows = tx.clientPayoutAllocation.createMany.mock.calls[0][0].data;
    expect(allocationRows).toHaveLength(2);
    expect(allocationRows[0].collectionDispositionLineId).toBe('line-A');
    expect(allocationRows[0].collectionDispositionId).toBe('disp-A');
    expect(allocationRows[0].collectionId).toBe('col-A');
    expect(allocationRows[0].amount.equals(D(20))).toBe(true);
    expect(allocationRows[1].collectionDispositionLineId).toBe('line-B');
    expect(allocationRows[1].collectionDispositionId).toBe('disp-B');
    expect(allocationRows[1].collectionId).toBe('col-B');
    expect(allocationRows[1].amount.equals(D(20))).toBe(true);
  });

  it('collection CONFIRMED değil → payable outstanding\'e girmez (amount>0 reject)', async () => {
    const { prisma } = buildPrisma({ payableLines: [payableLine()], confirmedCollections: [] });
    await expect(svc(prisma).create('t1', DTO({ amount: '100' }), ACTOR)).rejects.toThrow(/aşamaz/);
  });

  it('manualReversalRequiredAt dolu POSTED payable yeni payout eligibility disinda kalir', async () => {
    const { prisma, tx } = buildPrisma({
      payableLines: [payableLine({ manualReversalRequiredAt: new Date('2026-06-27T00:00:00.000Z') })],
      confirmedCollections: [{ id: 'col1' }],
    });
    await expect(svc(prisma).create('t1', DTO({ amount: '100' }), ACTOR)).rejects.toThrow(/outstanding/i);
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
    expect(tx.clientPayoutAllocation.createMany).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
    expect(tx.collectionDispositionLine.findMany.mock.calls[0][0].where.disposition).toEqual(
      expect.objectContaining({ manualReversalRequiredAt: null }),
    );
  });

  it('idempotency (pre-check, AYNI payload): replay, transaction açılmaz', async () => {
    const { prisma, tx } = buildPrisma({ existing: { id: 'old-payout', caseId: 'case1', caseClientId: 'cc-A', amount: D(400), currency: 'TRY' } });
    const res = await svc(prisma).create('t1', DTO(), ACTOR);
    expect(res).toEqual({ created: false, payoutId: 'old-payout', idempotentReplay: true });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.clientPayoutAllocation.createMany).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
  });

  it('idempotency (in-tx race, AYNI payload): replay', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, dupInTx: { id: 'race-payout', caseId: 'case1', caseClientId: 'cc-A', amount: D(400), currency: 'TRY' } });
    const res = await svc(prisma).create('t1', DTO(), ACTOR);
    expect(res).toEqual({ created: false, payoutId: 'race-payout', idempotentReplay: true });
    expect(tx.clientPayoutAllocation.createMany).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
  });

  it('idempotency reuse FARKLI amount → IDEMPOTENCY_KEY_CONFLICT (sessiz eski dönme YOK)', async () => {
    const { prisma } = buildPrisma({ existing: { id: 'old', caseId: 'case1', caseClientId: 'cc-A', amount: D(300), currency: 'TRY' } });
    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(/farklı payload/i);
  });

  it('idempotency reuse FARKLI caseClientId → conflict', async () => {
    const { prisma } = buildPrisma({ existing: { id: 'old', caseId: 'case1', caseClientId: 'cc-OTHER', amount: D(400), currency: 'TRY' } });
    await expect(svc(prisma).create('t1', DTO(), ACTOR)).rejects.toThrow(/farklı payload/i);
  });

  it('FARKLI tenant aynı key → izinli (tenant-scoped unique; existing yok → create)', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, existing: null });
    const res = await svc(prisma).create('t2', DTO(), ACTOR);
    expect(res.created).toBe(true);
    expect(tx.clientPayout.create).toHaveBeenCalled();
  });

  it('foreign/wrong-role caseClientId → reject', async () => {
    const { prisma } = buildPrisma({ cc: null });
    await expect(svc(prisma).create('t1', DTO(), ACTOR)).rejects.toThrow(/geçersiz\/yabancı|uygun rolde/);
  });

  it('amount <= 0 → reject', async () => {
    const { prisma } = buildPrisma(OUT_1000);
    await expect(svc(prisma).create('t1', DTO({ amount: '0' }), ACTOR)).rejects.toThrow(/pozitif/);
  });

  it('idempotencyKey yoksa → reject', async () => {
    const { prisma } = buildPrisma(OUT_1000);
    await expect(svc(prisma).create('t1', DTO({ idempotencyKey: '' }), ACTOR)).rejects.toThrow(/idempotencyKey/);
  });

  it('journal writer failure rejects payout transaction', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, journalCreateError: new Error('journal db down') });

    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(/Accounting journal write failed/);

    expect(tx.clientPayout.create).toHaveBeenCalled();
    expect(tx.clientPayoutAllocation.createMany).toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).toHaveBeenCalled();
  });
  it('actor (req.user.id) yoksa → reject (body actor olamaz)', async () => {
    const { prisma } = buildPrisma(OUT_1000);
    await expect(svc(prisma).create('t1', DTO(), {})).rejects.toThrow(/actor/);
  });
});

describe('CBND-3 (H3) ClientPayoutService.create — office-admin capability gate', () => {
  it('yetkisiz aktör (STAJYER_AVUKAT) → ForbiddenException, transaction hiç açılmaz', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, actorUser: { lawyer: { lawyerRank: 'STAJYER_AVUKAT' }, staffMember: null } });
    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
  });

  it('user kaydı yok (UNKNOWN capacity) → ForbiddenException', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, actorUser: null });
    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(ForbiddenException);
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
  });

  it('yetkisiz aktör → hata kodu CLIENT_PAYOUT_FORBIDDEN + requiredCapability CLIENT_PAYOUT_CREATE', async () => {
    const { prisma } = buildPrisma({ ...OUT_1000, actorUser: { lawyer: null, staffMember: { staffType: 'SEKRETER' } } });
    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CLIENT_PAYOUT_FORBIDDEN', requiredCapability: 'CLIENT_PAYOUT_CREATE' }),
    });
  });

  it('yetkili aktör (MANAGER, staffMember üzerinden) → mevcut create davranışı AYNEN çalışır', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, actorUser: { lawyer: null, staffMember: { staffType: 'MANAGER' } } });
    const res = await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);
    expect(res.created).toBe(true);
    expect(tx.clientPayout.create).toHaveBeenCalled();
  });

  it('yetkili aktör (PARTNER, lawyer üzerinden) → mevcut create davranışı AYNEN çalışır (varsayılan mock)', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    const res = await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);
    expect(res.created).toBe(true);
    expect(tx.clientPayout.create).toHaveBeenCalled();
  });

  it('yetkisiz aktör: actor userId var ama capability yok → assertEligibleCaseClient/idempotency sorgularına HİÇ ulaşılmaz (authz en önce)', async () => {
    const { prisma } = buildPrisma({ ...OUT_1000, actorUser: { lawyer: { lawyerRank: 'INTERN' }, staffMember: null } });
    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(ForbiddenException);
    expect(prisma.caseClient.findFirst).not.toHaveBeenCalled();
    expect(prisma.clientPayout.findUnique).not.toHaveBeenCalled();
  });
});

describe('CBND-5 (H2) ClientPayoutService.create — payoutLockKey paylaşılan fonksiyon', () => {
  it('advisory-lock key payoutLockKey(tenantId, caseId, caseClientId, currency) ile BİREBİR aynı üretilir (refactor davranışı bozmadı)', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);

    // tagged-template çağrısının ilk argümanı strings[], ikincisi interpolated key değeri.
    expect((tx.$executeRaw as jest.Mock).mock.calls[0][1]).toBe(financeAuthorityLockKey('t1')); // müvekkil mali izni her şeyden önce (soru 17-B)
    const call = (tx.$executeRaw as jest.Mock).mock.calls[1];
    expect(call[1]).toBe(payoutLockKey('t1', 'case1', 'cc-A', 'TRY'));
    expect(call[1]).toBe('payout:t1:case1:cc-A:TRY'); // tarihsel format korunuyor
  });

  it('mali yetki kilidi ve TEK ödeme kilidi alınır (payout servisi client-offset kilidini asla almaz)', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);
    expect((tx.$executeRaw as jest.Mock).mock.calls.map((call) => call[1])).toEqual([financeAuthorityLockKey('t1'), 'payout:t1:case1:cc-A:TRY']); // soru 17-B, 51-B
  });
});

describe('PAYOUT-APPROVAL-1 (audit hardening, ilk PR) ClientPayoutService.create — AuditLog', () => {
  it('happy path → CLIENT_PAYOUT_CREATED audit kaydı aynı tx içinde, journal yazımından SONRA yazılır', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    const res = await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);

    expect(res.created).toBe(true);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: 't1',
        action: 'CLIENT_PAYOUT_CREATED',
        entityType: 'ClientPayout',
        entityId: 'payout-1',
        userId: 'u1',
        metadata: expect.objectContaining({
          authorizationMode: 'DIRECT_OFFICE_ADMIN_CAPABILITY',
          authorizedCapacity: 'PARTNER',
          caseId: 'case1',
          caseClientId: 'cc-A',
          amount: '400',
          currency: 'TRY',
          idempotencyKey: 'k1',
          allocationCount: 1,
        }),
      }),
    });
    expect(tx.accountingJournalEntry.create.mock.invocationCallOrder[0]).toBeLessThan(
      tx.auditLog.create.mock.invocationCallOrder[0],
    );
  });

  it('MANAGER capacity ile yetkilendirilmiş payout → audit metadata authorizedCapacity=MANAGER kaydeder', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, actorUser: { lawyer: { lawyerRank: 'MANAGER' }, staffMember: null } });
    const res = await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);

    expect(res.created).toBe(true);
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ authorizedCapacity: 'MANAGER' }),
      }),
    });
  });

  it('idempotent replay (pre-check veya in-tx) → yeni CLIENT_PAYOUT_CREATED audit kaydı YAZILMAZ', async () => {
    const { prisma: preCheckPrisma, tx: preCheckTx } = buildPrisma({
      existing: { id: 'old-payout', caseId: 'case1', caseClientId: 'cc-A', amount: D(400), currency: 'TRY' },
    });
    await svc(preCheckPrisma).create('t1', DTO(), ACTOR);
    expect(preCheckTx.auditLog.create).not.toHaveBeenCalled();

    const { prisma: raceCheckPrisma, tx: raceCheckTx } = buildPrisma({
      ...OUT_1000,
      dupInTx: { id: 'race-payout', caseId: 'case1', caseClientId: 'cc-A', amount: D(400), currency: 'TRY' },
    });
    await svc(raceCheckPrisma).create('t1', DTO(), ACTOR);
    expect(raceCheckTx.auditLog.create).not.toHaveBeenCalled();
  });

  it('fail-closed: auditLog.create başarısız olursa TÜM payout transaction rollback anlamında reject eder', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, auditLogCreateError: new Error('audit db down') });

    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(/audit db down/);

    // Mock-tx seviyesinde önceki adımlar (create/allocation/journal) çağrılmış GÖRÜNÜR (gerçek Postgres'te
    // $transaction callback exception fırlatınca hepsi rollback olur — bu test yalnız audit hatasının
    // yutulmadığını/yukarı fırlatıldığını kanıtlar, mock bir gerçek DB rollback simüle etmez).
    expect(tx.clientPayout.create).toHaveBeenCalledTimes(1);
    expect(tx.accountingJournalEntry.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
  });
});

describe('PAYOUT-APPROVAL-2 (Tasarım B) ClientPayoutService.requestPayout', () => {
  it('happy path: OfficeApprovalRequest oluşturur, ClientPayout satırı HENÜZ YARATILMAZ', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    const officeApproval = buildOfficeApprovalStub({
      createPendingRequest: jest.fn().mockResolvedValue({ id: 'oar-1', status: 'PENDING_APPROVAL' }),
    });
    const res = await svc(prisma, officeApproval).requestPayout('t1', DTO({ amount: '400' }), ACTOR);

    expect(res).toEqual({ requested: true, approvalRequestId: 'oar-1', status: 'PENDING_APPROVAL' });
    expect(officeApproval.createPendingRequestInTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't1',
        actionCode: 'CLIENT_PAYOUT_POST',
        targetType: 'CLIENT_PAYOUT_REQUEST',
        targetRef: 'k1',
        requesterUserId: 'u1',
        savedIntent: { caseId: 'case1', caseClientId: 'cc-A', amount: '400', currency: 'TRY', note: null, idempotencyKey: 'k1' },
        idempotencyKey: 'client-payout-request:k1',
      }),
      tx,
    );
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('actor (req.user.id) yoksa → reject', async () => {
    const { prisma } = buildPrisma(OUT_1000);
    await expect(svc(prisma).requestPayout('t1', DTO(), {})).rejects.toThrow(/actor/);
  });

  it('idempotencyKey yoksa → reject', async () => {
    const { prisma } = buildPrisma(OUT_1000);
    await expect(svc(prisma).requestPayout('t1', DTO({ idempotencyKey: '' }), ACTOR)).rejects.toThrow(/idempotencyKey/);
  });

  it('amount <= 0 → reject', async () => {
    const { prisma } = buildPrisma(OUT_1000);
    await expect(svc(prisma).requestPayout('t1', DTO({ amount: '0' }), ACTOR)).rejects.toThrow(/pozitif/);
  });

  it('foreign/wrong-role caseClientId → reject (create() ile AYNI guard)', async () => {
    const { prisma } = buildPrisma({ cc: null });
    await expect(svc(prisma).requestPayout('t1', DTO(), ACTOR)).rejects.toThrow(/geçersiz\/yabancı|uygun rolde/);
  });
});

describe('PAYOUT-APPROVAL-2 (Tasarım B) ClientPayoutService.finalize', () => {
  const buildIntent = (over: any = {}) => ({
    caseId: 'case1',
    caseClientId: 'cc-A',
    amount: '400',
    currency: 'TRY',
    note: null,
    idempotencyKey: 'k1',
    ...over,
  });
  const approvedRequest = (over: any = {}) => ({
    id: 'oar-1',
    actionCode: 'CLIENT_PAYOUT_POST',
    targetType: 'CLIENT_PAYOUT_REQUEST',
    status: 'APPROVED',
    requesterUserId: 'u-talep',
    approverUserId: 'u-onay',
    decidedAt: new Date(),
    payloadHash: stableJsonHash(buildIntent()),
    savedIntent: buildIntent(),
    ...over,
  });

  it('happy path: APPROVED talep → create() ile AYNI transaction mantığı çalışır, audit OFFICE_APPROVAL_BINDING mode ile yazılır', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    const officeApproval = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest()) });

    const res = await svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '400' }), ACTOR);

    expect(res).toEqual({ created: true, payoutId: 'payout-1' });
    expect(tx.clientPayout.create).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).toHaveBeenCalled(); // advisory lock finalize'da da alınır (create() ile AYNI)
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'CLIENT_PAYOUT_CREATED',
        metadata: expect.objectContaining({
          authorizationMode: 'OFFICE_APPROVAL_BINDING',
          authorizedCapacity: 'PARTNER',
          approvalRequestId: 'oar-1',
        }),
      }),
    });
    expect(officeApproval.markExecutionSucceeded).toHaveBeenCalledWith('oar-1', 'u1');
  });

  it.each(['PENDING_APPROVAL', 'REJECTED', 'CANCELLED', 'REVISION_REQUESTED'])(
    '%s durumundaki talep finalize EDİLEMEZ',
    async (status) => {
      const { prisma, tx } = buildPrisma(OUT_1000);
      const officeApproval = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest({ status })) });
      await expect(svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(BadRequestException);
      expect(tx.clientPayout.create).not.toHaveBeenCalled();
    },
  );

  it('actionCode/targetType bu payout finalize akışına ait değilse → bulunmayan taleple aynı 404 (S40-A)', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    const officeApproval = buildOfficeApprovalStub({
      getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest({ actionCode: 'COLLECTION_DISPOSITION_POST' })),
    });
    await expect(svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '400' }), ACTOR)).rejects.toMatchObject({ status: 404, message: 'Onay talebi bulunamadı.' });
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
  });

  it('K-EK-09: bayrak açık + kapsam servisi bağlanmamış → 403 CASE_VIEW_SCOPE_UNRESOLVED; ödeme yazılmaz', async () => {
    const flag = 'OFFICE_CASE_VIEW_SCOPE_ENABLED';
    const previous = process.env[flag];
    process.env[flag] = 'true';
    try {
      const { prisma, tx } = buildPrisma(OUT_1000);
      const officeApproval = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest()) });
      await expect(svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '400' }), ACTOR)).rejects.toMatchObject({
        status: 403,
        response: { code: 'CASE_VIEW_SCOPE_UNRESOLVED' },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.clientPayout.create).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env[flag];
      else process.env[flag] = previous;
    }
  });

  it('payload drift: onaylanan tutar ≠ finalize tutarı → PAYOUT_FINALIZE_PAYLOAD_DRIFT ile reddedilir', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    // payloadHash amount=400 için hesaplı (approvedRequest default), finalize amount=999 ile çağrılıyor.
    const officeApproval = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest()) });
    await expect(svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '999' }), ACTOR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'PAYOUT_FINALIZE_PAYLOAD_DRIFT' }),
    });
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
  });

  it('MANAGER capacity finalize edebilir (PayoutApprovalPolicy — isApproverEligible DEĞİL)', async () => {
    const { prisma, tx } = buildPrisma({
      ...OUT_1000,
      actorUser: { isActive: true, tenantId: 't1', lawyer: { lawyerRank: 'MANAGER', canApproveOfficeActions: false }, staffMember: null },
    });
    const officeApproval = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest()) });
    const res = await svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '400' }), ACTOR);
    expect(res.created).toBe(true);
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ metadata: expect.objectContaining({ authorizedCapacity: 'MANAGER' }) }),
    });
  });

  it('Staff (Lawyer linki yok) finalize edemez → Forbidden, transaction hiç açılmaz', async () => {
    const { prisma, tx } = buildPrisma({
      ...OUT_1000,
      actorUser: { isActive: true, tenantId: 't1', lawyer: null, staffMember: { staffType: 'MUHASEBE' } },
    });
    const officeApproval = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest()) });
    await expect(svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '400' }), ACTOR)).rejects.toThrow(ForbiddenException);
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
  });

  it('outstanding aşan onaylı tutar finalize aşamasında taze recompute ile reddedilir (advisory lock altında)', async () => {
    const { prisma, tx } = buildPrisma({ ...OUT_1000, approval: approvedRequest({ payloadHash: stableJsonHash(buildIntent({ amount: '1500' })) }) }); // outstanding=1000
    const officeApproval = buildOfficeApprovalStub({
      getByIdForTenant: jest.fn().mockResolvedValue(approvedRequest({ payloadHash: stableJsonHash(buildIntent({ amount: '1500' })) })),
    });
    await expect(svc(prisma, officeApproval).finalize('t1', 'oar-1', DTO({ amount: '1500' }), ACTOR)).rejects.toThrow(/aşamaz/);
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
    expect(tx.$executeRaw).toHaveBeenCalled(); // lock alındı, SONRA reddedildi (recompute lock altında oldu)
  });

  it('concurrent-finalize simülasyonu: ilk finalize outstanding tüketir, ikincisi taze recompute ile double-spend engellenir', async () => {
    // İki bağımsız APPROVED talep (approve anında ikisi de outstanding=1000'e göre "yeterli" görünüyordu),
    // ama finalize SIRAYLA çalışır ve HER çağrı kendi transaction'ında taze computeOutstanding okur.
    const first = buildPrisma({ ...OUT_1000, paid: null, approval: approvedRequest({ payloadHash: stableJsonHash(buildIntent({ amount: '700', idempotencyKey: 'k1' })) }) });
    const officeApproval1 = buildOfficeApprovalStub({
      getByIdForTenant: jest.fn().mockResolvedValue(
        approvedRequest({ id: 'oar-1', payloadHash: stableJsonHash(buildIntent({ amount: '700', idempotencyKey: 'k1' })) }),
      ),
    });
    const res1 = await svc(first.prisma, officeApproval1).finalize('t1', 'oar-1', DTO({ amount: '700', idempotencyKey: 'k1' }), ACTOR);
    expect(res1.created).toBe(true);

    // İkinci finalize: mock DB'de artık ilk payout'un 700'ü RECORDED olarak "önceden var" — outstanding=300 kaldı.
    const second = buildPrisma({ ...OUT_1000, paid: D(700), approval: approvedRequest({ id: 'oar-2', payloadHash: stableJsonHash(buildIntent({ amount: '700', idempotencyKey: 'k2' })) }) });
    const officeApproval2 = buildOfficeApprovalStub({
      getByIdForTenant: jest.fn().mockResolvedValue(
        approvedRequest({ id: 'oar-2', payloadHash: stableJsonHash(buildIntent({ amount: '700', idempotencyKey: 'k2' })) }),
      ),
    });
    await expect(
      svc(second.prisma, officeApproval2).finalize('t1', 'oar-2', DTO({ amount: '700', idempotencyKey: 'k2' }), ACTOR),
    ).rejects.toThrow(/aşamaz/);
    expect(second.tx.clientPayout.create).not.toHaveBeenCalled();
  });
});

describe('M-4/J-08 payout approval validity and replay', () => {
  const decidedAt = new Date('2030-01-01T10:00:00.000Z');
  const deadline = new Date('2030-01-08T10:00:00.000Z');
  const intent = { caseId: 'case1', caseClientId: 'cc-A', amount: '400', currency: 'TRY', note: null, idempotencyKey: 'k1' };
  const approval = (over: any = {}) => ({ id: 'oar-1', tenantId: 't1', actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST',
    status: 'APPROVED', requesterUserId: 'u-talep', approverUserId: 'u-onay', decidedAt, payloadHash: stableJsonHash(intent), savedIntent: intent, ...over });

  afterEach(() => jest.useRealTimers());

  it.each([-1, 0, 1])('168-hour boundary offset %i ms is exact', (offset) => {
    const now = new Date(deadline.getTime() + offset);
    expect(payoutApprovalWindow(decidedAt, now)).toEqual({ validUntil: deadline, expired: offset >= 0 });
  });

  it.each([null, new Date(NaN), new Date('2031-01-01')])('unprovable or future decision time fails closed: %s', (date) => {
    expect(payoutApprovalWindow(date, deadline)).toEqual({ validUntil: null, expired: true });
  });

  it('a lock wait crossing the deadline rejects before any financial write', async () => {
    jest.useFakeTimers().setSystemTime(new Date(deadline.getTime() - 1));
    const { prisma, tx } = buildPrisma({ ...OUT_1000, approval: approval() });
    tx.$executeRaw.mockImplementation(async () => { jest.setSystemTime(deadline); return 1; });
    const office = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approval()) });
    await expect(svc(prisma, office).finalize('t1', 'oar-1', DTO(), ACTOR)).rejects.toMatchObject({ response: { code: 'PAYOUT_APPROVAL_EXPIRED' } });
    expect(tx.officeApprovalRequest.findFirst).toHaveBeenCalledWith({ where: { id: 'oar-1', tenantId: 't1' } });
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
    expect(tx.clientPayoutAllocation.createMany).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(office.markExecutionSucceeded).not.toHaveBeenCalled();
  });

  it.each(['fast', 'locked'])('recorded %s replay succeeds after expiry without a new financial audit', async (path) => {
    jest.useFakeTimers().setSystemTime(deadline);
    const recorded = { id: 'old', caseId: 'case1', caseClientId: 'cc-A', amount: D(400), currency: 'TRY' };
    const { prisma, tx } = buildPrisma({ ...OUT_1000, ...(path === 'fast' ? { existing: recorded } : { dupInTx: recorded }) });
    const office = buildOfficeApprovalStub({ getByIdForTenant: jest.fn().mockResolvedValue(approval()) });
    await expect(svc(prisma, office).finalize('t1', 'oar-1', DTO(), ACTOR)).resolves.toMatchObject({ created: false, payoutId: 'old', idempotentReplay: true });
    expect(tx.officeApprovalRequest.findFirst).not.toHaveBeenCalled();
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('ordinary request replay does not automatically renew an approved intent', async () => {
    const { prisma, tx } = buildPrisma();
    tx.officeApprovalRequest.findUnique.mockResolvedValue(approval());
    const office = buildOfficeApprovalStub();
    await expect(svc(prisma, office).requestPayout('t1', DTO(), ACTOR)).resolves.toEqual({ requested: true, approvalRequestId: 'oar-1', status: 'APPROVED' });
    expect(office.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });

  it.each(['PENDING_APPROVAL', 'APPROVED'])('aynı anahtar farklı içerikle (%s talep) 409 alır; ortak onay motoruna gidilmez, mevcut talep dönmez', async (status) => {
    const { prisma, tx } = buildPrisma();
    tx.officeApprovalRequest.findUnique.mockResolvedValue(approval({ status }));
    const office = buildOfficeApprovalStub();
    await expect(svc(prisma, office).requestPayout('t1', DTO({ amount: '399' }), ACTOR)).rejects.toMatchObject({ response: { code: 'PAYOUT_APPROVAL_RENEWAL_CONFLICT' } });
    expect(office.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });

  it.each(['REJECTED', 'CANCELLED', 'REVISION_REQUESTED', 'EXPIRED'])('karara bağlanmış talebin (%s) anahtarı farklı içerikle bugünkü gibi yeni talep açar', async (status) => {
    const { prisma, tx } = buildPrisma();
    tx.officeApprovalRequest.findUnique.mockResolvedValue(approval({ id: 'eski', status }));
    const office = buildOfficeApprovalStub();
    await expect(svc(prisma, office).requestPayout('t1', DTO({ amount: '399' }), ACTOR)).resolves.toEqual({ requested: true, approvalRequestId: 'oar-1', status: 'PENDING_APPROVAL' });
    expect(office.createPendingRequestInTransaction).toHaveBeenCalledTimes(1);
  });

  it('explicit expired renewal preserves financial identity and uses the existing transactional request mechanism', async () => {
    jest.useFakeTimers().setSystemTime(deadline);
    const { prisma, tx } = buildPrisma({ approval: approval() });
    const office = buildOfficeApprovalStub();
    await svc(prisma, office).requestPayout('t1', { ...DTO(), renewApprovalRequestId: 'oar-1' }, ACTOR);
    expect(office.createPendingRequestInTransaction).toHaveBeenCalledWith(expect.objectContaining({
      targetRef: 'k1', idempotencyKey: 'client-payout-request:k1', savedIntent: intent,
    }), tx);
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
  });

  it('explicit renewal is refused when the payout was already recorded', async () => {
    jest.useFakeTimers().setSystemTime(deadline);
    const { prisma } = buildPrisma({ approval: approval(), dupInTx: { id: 'recorded' } });
    const office = buildOfficeApprovalStub();
    await expect(svc(prisma, office).requestPayout('t1', { ...DTO(), renewApprovalRequestId: 'oar-1' }, ACTOR)).rejects.toMatchObject({ response: { code: 'PAYOUT_ALREADY_RECORDED' } });
    expect(office.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });
});

describe('B4 + B10 — payout yürütmesi transaction içinde, kilit altında yetkilendirilir', () => {
  it('create: PARTNER avukata bağlı VIEWER → tx içinde 403 FINANCIAL_EXECUTION_DENIED_VIEWER; kilit alındı, hiçbir yazma YOK', async () => {
    const { prisma, tx } = buildPrisma({
      ...OUT_1000,
      actorUser: { role: 'VIEWER', isActive: true, tenantId: 't1', lawyer: { lawyerRank: 'PARTNER', canApproveOfficeActions: false }, staffMember: null },
    });
    await expect(svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'FINANCIAL_EXECUTION_DENIED_VIEWER' }),
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(3); // sahibi okunamayan pay okuması, sonra Lawyer → User FOR SHARE
    expect((tx.$executeRaw as jest.Mock).mock.calls.map((call) => call[1])).toEqual([financeAuthorityLockKey('t1')]); // yalnız paylaşımlı izin kilidi
    expect(tx.clientPayout.create).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
  });

  it('create: yetkili aktörde kilit, advisory lock ve ilk yazmadan ÖNCE alınır', async () => {
    const { prisma, tx } = buildPrisma(OUT_1000);
    await svc(prisma).create('t1', DTO({ amount: '400' }), ACTOR);
    const lockAt = (tx.$queryRaw as jest.Mock).mock.invocationCallOrder[1]; // [0] sahibi okunamayan pay okuması
    // Sıra: müvekkil mali izni kilidi (soru 17-B, 51-B) → aktör satırı kilidi → ödeme kilidi.
    const [authorityAt, payoutLockAt] = (tx.$executeRaw as jest.Mock).mock.invocationCallOrder;
    expect(authorityAt).toBeLessThan(lockAt);
    expect(lockAt).toBeLessThan(payoutLockAt);
    expect(lockAt).toBeLessThan((tx.clientPayout.create as jest.Mock).mock.invocationCallOrder[0]);
  });
});
