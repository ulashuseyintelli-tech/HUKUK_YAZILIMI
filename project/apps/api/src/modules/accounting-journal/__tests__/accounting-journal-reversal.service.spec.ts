import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fakeFinanceGrants } from '../../../../test/finance-access';
import { AccountingJournalReversalService } from '../accounting-journal-reversal.service';
import { withFakeFinance } from '../../../../test/finance-access-tx';
import { fakeJournalApproval, withJournalEvidence } from './journal-approval.fake';

const D = (value: string | number) => new Prisma.Decimal(value);
const PARTNER = { id: 'user-1', lawyer: { lawyerRank: 'PARTNER' }, staffMember: null };
const MANAGER = { id: 'user-1', lawyer: null, staffMember: { staffType: 'MANAGER' } };
const PLAIN_LAWYER = { id: 'user-1', lawyer: { lawyerRank: 'LAWYER' }, staffMember: null };

/** Taklit büro: tek müvekkil client-1, dosyaların tek müvekkili de odur. Mali izin süzgeci, izinli müvekkiller arasında onu arar. */
const financeDb = {
  permissionGrant: fakeFinanceGrants({ tenantId: 'tenant-1', views: { 'user-1': ['client-1'] } }),
  $queryRaw: jest.fn().mockResolvedValue([]), // bağı silinmiş pay yok
  case: { count: jest.fn(async ({ where }: { where: object }) => (JSON.stringify(where).includes('"every"') && !JSON.stringify(where).includes('"client-1"') ? 0 : 1)) },
  client: { count: jest.fn(async ({ where }: { where: { id: { notIn: string[] } } }) => (where.id.notIn.includes('client-1') ? 0 : 1)) },
};

function originalJournalEntry(overrides: any = {}) {
  return {
    id: 'journal-original-1',
    tenantId: 'tenant-1',
    caseId: 'case-1',
    currency: 'TRY',
    entryType: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT',
    sourceType: 'ACCOUNTING_JOURNAL_ENTRY',
    sourceId: 'manual-1',
    sourceAction: 'manual-adjustment',
    sourceOccurredAt: new Date('2026-06-29T08:00:00.000Z'),
    postedAt: new Date('2026-06-30T08:00:00.000Z'),
    postedById: 'poster-1',
    reversalOfEntryId: null,
    reversedByEntry: null,
    metadata: { sourceVersion: '2026-06-29T08:00:00.000Z:payout-1' },
    lines: [
      {
        lineNo: 1,
        accountCode: 'CASH_CLEARING',
        direction: 'DEBIT',
        amount: D('125.50'),
        currency: 'TRY',
        caseId: 'case-1',
        clientId: 'client-1',
        caseClientId: 'cc-1',
        collectionId: null,
        dispositionLineId: null,
        payoutId: null,
        offsetId: null,
        expenseRequestId: null,
        expensePaymentId: null,
        expenseApplicationId: null,
        balanceLedgerId: null,
      },
      {
        lineNo: 2,
        accountCode: 'CLIENT_PAYABLE',
        direction: 'CREDIT',
        amount: D('125.50'),
        currency: 'TRY',
        caseId: 'case-1',
        clientId: 'client-1',
        caseClientId: 'cc-1',
        collectionId: null,
        dispositionLineId: null,
        payoutId: null,
        offsetId: null,
        expenseRequestId: null,
        expensePaymentId: null,
        expenseApplicationId: null,
        balanceLedgerId: null,
      },
    ],
    ...overrides,
  };
}

function buildDb(opts: any = {}) {
  const user = { findFirst: jest.fn().mockResolvedValue('user' in opts ? opts.user : PARTNER) };
  const tx: any = {
    user, $queryRaw: financeDb.$queryRaw, // rütbe, işlem içinde satırlar kilitlenip yeniden okunur
    accountingJournalEntry: {
      findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
        const original = 'original' in opts ? opts.original : originalJournalEntry();
        return !where.sourceType || original?.sourceType === where.sourceType ? original : null;
      }),
    },
  };
  const prisma: any = {
    user,
    ...financeDb,
    // Kaydın dosya ve müvekkilleri işlemden önce, mali izin denetimi için okunur.
    accountingJournalEntry: { findFirst: jest.fn().mockResolvedValue('original' in opts ? opts.original : originalJournalEntry()) },
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
  };
  // Giriş kapısı ve işlem içindeki yeniden okuma aynı izni arar: yalnız `user-1`, yalnız `client-1`.
  for (const target of [tx, prisma]) {
    target.$executeRaw = jest.fn().mockResolvedValue(1);
    withFakeFinance(target, { tenantId: 'tenant-1', views: { 'user-1': ['client-1'] } }, [{ id: 'case-1', tenantId: 'tenant-1', clientId: 'client-1' }]);
    target.accountingJournalEntry = tx.accountingJournalEntry;
  }
  const audit: any = {
    logInTransaction: opts.auditReject
      ? jest.fn().mockRejectedValue(opts.auditReject)
      : jest.fn().mockResolvedValue(undefined),
  };
  const writer: any = {
    write: jest.fn().mockImplementation(async (input: any) => {
      if (opts.writerResult) return opts.writerResult;

      return {
        ok: true,
        output: {
          status: opts.writerStatus ?? 'CREATED',
          journalEntryId: opts.reversalJournalEntryId ?? 'journal-reversal-1',
          idempotencyKey: input.draft.idempotencyKey,
          sourceVersion: input.draft.sourceVersion,
          lineCount: input.draft.lines.length,
        },
      };
    }),
  };

  withJournalEvidence(tx);
  return { prisma, tx, audit, writer, approval: fakeJournalApproval(tx) };
}

function svc(db: any) {
  const service = new AccountingJournalReversalService(db.prisma, db.audit, db.writer, undefined, db.approval.officeApproval, db.approval.domainSync);
  service.onModuleInit();
  return service;
}

/** Talep + ikinci kişinin onayı. */
async function requestAndApprove(db: any, input: any = INPUT) {
  const result = await svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', input);
  expect(db.writer.write).not.toHaveBeenCalled(); // onaya kadar yevmiye yazılmaz
  await db.approval.approve();
  return result;
}

const INPUT = {
  reason: 'Yanlis muhasebe kaydini ters cevirme',
  caseId: 'case-1',
  evidenceRef: 'EV-1',
};

describe('AccountingJournalReversalService', () => {
  // Owner kararı 27.12.2026 (soru 80): masraf ödemesi yalnız belge ve ikinci kişi onayıyla düzeltilir; genel uç yan yol olamaz.
  it('refuses an expense payment entry and writes neither journal nor audit', async () => {
    const db = buildDb({ original: originalJournalEntry({ sourceType: 'EXPENSE_PAYMENT', sourceId: 'expense-payment-1' }) });

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT))
      .rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNTING_JOURNAL_REVERSAL_EXPENSE_PAYMENT' } });

    expect(db.writer.write).not.toHaveBeenCalled();
    expect(db.audit.logInTransaction).not.toHaveBeenCalled();
  });

  // Owner kararı S16-A: işlemden doğan fiş genel uçtan terslenmez; belge zorunludur; mükerrer ters kayıt reddedilir.
  it.each(['COLLECTION', 'COLLECTION_DISPOSITION_LINE', 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION', 'CLIENT_PAYOUT', 'CLIENT_OFFSET', 'EXPENSE_REQUEST'])('refuses a source-owned %s entry', async (sourceType) => {
    const db = buildDb({ original: originalJournalEntry({ sourceType, sourceId: 'kaynak-1' }) });

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT))
      .rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNTING_JOURNAL_REVERSAL_SOURCE_OWNED' } });
    expect(db.approval.create).not.toHaveBeenCalled();
    expect(db.writer.write).not.toHaveBeenCalled();
  });

  it.each([[undefined, 'case-1'], ['EV-1', undefined], ['EV-9', 'case-1'], ['EV-1', 'case-9']])('refuses missing or foreign evidence (%s, %s)', async (evidenceRef, caseId) => {
    const db = buildDb();

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', { ...INPUT, evidenceRef, caseId } as never)).rejects.toMatchObject({ status: 400 });
    expect(db.approval.create).not.toHaveBeenCalled();
  });

  it('stays closed when the approval engine is not wired', async () => {
    const db = buildDb();
    await expect(new AccountingJournalReversalService(db.prisma, db.audit, db.writer).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT))
      .rejects.toMatchObject({ status: 409, response: { code: 'LEDGER_CORRECTION_APPROVAL_UNAVAILABLE' } });
    expect(db.writer.write).not.toHaveBeenCalled();
  });

  it('creates a tenant-scoped generic reversal draft and audits in the same transaction', async () => {
    const db = buildDb();

    const result = await requestAndApprove(db);

    expect(db.prisma.user.findFirst).toHaveBeenCalledWith({
      where: { id: 'user-1', tenantId: 'tenant-1', isActive: true },
      select: {
        id: true,
        lawyer: { select: { lawyerRank: true } },
        staffMember: { select: { staffType: true } },
      },
    });
    expect(db.tx.accountingJournalEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'journal-original-1', tenantId: 'tenant-1' },
        select: expect.objectContaining({
          lines: expect.objectContaining({ orderBy: { lineNo: 'asc' } }),
        }),
      }),
    );
    expect(db.writer.write).toHaveBeenCalledTimes(1);
    expect(db.writer.write.mock.calls[0][1]).toBe(db.tx);

    const draft = db.writer.write.mock.calls[0][0].draft;
    expect(draft).toMatchObject({
      tenantId: 'tenant-1',
      caseId: 'case-1',
      currency: 'TRY',
      entryType: 'ACCOUNTING_JOURNAL_REVERSAL',
      sourceType: 'ACCOUNTING_JOURNAL_ENTRY',
      sourceId: 'journal-original-1',
      sourceAction: 'reversal',
      sourceVersion: '2026-06-30T08:00:00.000Z:journal-original-1:reversal',
      postedById: 'user-1',
      reversalOf: { journalEntryId: 'journal-original-1' },
      metadata: expect.objectContaining({
        authorizationMode: 'OFFICE_APPROVAL_SECOND_PERSON',
        officeApprovalRequestId: 'approval-1',
        approvedById: 'user-2',
        evidenceCaseId: 'case-1',
        sourceName: 'accounting-journal-generic-reversal',
        reason: INPUT.reason,
        evidenceRef: 'EV-1',
      }),
    });
    expect(draft.sourceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(draft.lines).toEqual([
      expect.objectContaining({ lineNo: 1, accountCode: 'CASH_CLEARING', direction: 'CREDIT', amount: '125.50' }),
      expect.objectContaining({ lineNo: 2, accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', amount: '125.50' }),
    ]);
    expect(db.audit.logInTransaction).toHaveBeenCalledWith(
      db.tx,
      expect.objectContaining({
        tenantId: 'tenant-1',
        userId: 'user-1',
        action: 'ACCOUNTING_JOURNAL_ENTRY_REVERSED',
        entityType: 'AccountingJournalEntry',
        entityId: 'journal-reversal-1',
        metadata: expect.objectContaining({
          originalJournalEntryId: 'journal-original-1',
          reversalJournalEntryId: 'journal-reversal-1',
          authorizationMode: 'OFFICE_APPROVAL_SECOND_PERSON',
          officeApprovalRequestId: 'approval-1',
        }),
      }),
    );
    expect(db.writer.write.mock.invocationCallOrder[0]).toBeLessThan(db.audit.logInTransaction.mock.invocationCallOrder[0]);
    expect(db.approval.create.mock.calls[0][0]).toMatchObject({
      tenantId: 'tenant-1', actionCode: 'JOURNAL_ENTRY_REVERSAL', targetType: 'ACCOUNTING_JOURNAL_ENTRY', targetRef: 'journal-original-1', requesterUserId: 'user-1',
      savedIntent: { caseId: 'case-1', amount: '125.50', documentId: 'EV-1', lines: [{ accountCode: 'CASH_CLEARING', direction: 'CREDIT' }, { accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT' }] },
    });
    expect(result).toEqual({ status: 'PENDING_APPROVAL', officeApprovalRequestId: 'approval-1', message: expect.any(String) });
  });

  it('allows MANAGER office-admin capacity', async () => {
    const db = buildDb({ user: MANAGER });

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT)).resolves.toMatchObject({
      status: 'PENDING_APPROVAL',
    });
  });

  it('rejects non-office-admin actors before reading the journal entry', async () => {
    const db = buildDb({ user: PLAIN_LAWYER });

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT)).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.prisma.accountingJournalEntry.findFirst).not.toHaveBeenCalled();
    expect(db.tx.accountingJournalEntry.findFirst).not.toHaveBeenCalled();
    expect(db.writer.write).not.toHaveBeenCalled();
    expect(db.audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('treats missing tenant-scoped original entry as not found', async () => {
    const db = buildDb({ original: null });

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT)).rejects.toBeInstanceOf(NotFoundException);
    expect(db.writer.write).not.toHaveBeenCalled();
    expect(db.audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('rejects reversal-of-reversal before calling the writer', async () => {
    const db = buildDb({
      original: originalJournalEntry({ entryType: 'ACCOUNTING_JOURNAL_REVERSAL', reversalOfEntryId: 'journal-parent-1' }),
    });

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT)).rejects.toBeInstanceOf(ConflictException);
    expect(db.writer.write).not.toHaveBeenCalled();
    expect(db.audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('rejects empty original journal line snapshots', async () => {
    const db = buildDb({ original: originalJournalEntry({ lines: [] }) });

    await expect(svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT)).rejects.toBeInstanceOf(ConflictException);
    expect(db.writer.write).not.toHaveBeenCalled();
  });

  it('requires a meaningful reversal reason before authorization', async () => {
    const db = buildDb();

    await expect(
      svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', { ...INPUT, reason: 'short' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('uses deterministic sourceVersion, idempotency key and sourceHash for the same original snapshot', async () => {
    const db = buildDb();

    await requestAndApprove(db);
    await db.approval.approve();

    const firstDraft = db.writer.write.mock.calls[0][0].draft;
    const secondDraft = db.writer.write.mock.calls[1][0].draft;
    expect(secondDraft.sourceVersion).toBe(firstDraft.sourceVersion);
    expect(secondDraft.idempotencyKey).toBe(firstDraft.idempotencyKey);
    expect(secondDraft.sourceHash).toBe(firstDraft.sourceHash);
  });

  it('refuses an already reversed entry at request time and a concurrent duplicate at approval time', async () => {
    const reversed = buildDb({ original: originalJournalEntry({ reversedByEntry: { id: 'journal-reversal-1' } }) });
    await expect(svc(reversed).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT))
      .rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNTING_JOURNAL_REVERSAL_ALREADY_REVERSED' } });
    expect(reversed.approval.create).not.toHaveBeenCalled();

    const raced = buildDb({ writerStatus: 'REPLAYED' });
    await expect(requestAndApprove(raced)).rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNTING_JOURNAL_REVERSAL_ALREADY_REVERSED' } });
    expect(raced.audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('refuses the approval when the requester lost the rank or the saved intent changed', async () => {
    const db = buildDb();
    await svc(db).reverseEntry('tenant-1', 'user-1', 'journal-original-1', INPUT);
    await expect(db.approval.approve({ payloadHash: 'baska' })).rejects.toMatchObject({ response: { code: 'OFFICE_APPROVAL_REQUEST_STALE' } });
    db.tx.user.findFirst.mockResolvedValue(PLAIN_LAWYER);
    await expect(db.approval.approve()).rejects.toMatchObject({ response: { code: 'OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED' } });
    expect(db.writer.write).not.toHaveBeenCalled();
  });

  it('fails closed when writer rejects the reversal draft', async () => {
    const db = buildDb({
      writerResult: {
        ok: false,
        errors: [
          {
            code: 'SOURCE_HASH_MISMATCH',
            message: 'Accounting journal source hash mismatch.',
            details: { sourceType: 'ACCOUNTING_JOURNAL_ENTRY' },
          },
        ],
      },
    });

    await expect(requestAndApprove(db)).rejects.toBeInstanceOf(ConflictException);
    expect(db.audit.logInTransaction).not.toHaveBeenCalled();
  });
});