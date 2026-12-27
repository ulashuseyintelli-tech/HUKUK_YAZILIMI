import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  AccountingJournalWriterService,
  buildAccountingJournal,
  reverseAccountingJournalEntryInTransaction,
  validateJournalDraft,
  type CollectionDispositionExpenseApplicationJournalSource,
} from '../accounting-journal';
import { syncExpenseTasksWithRemaining } from '../expense-request/expense-task-link';
import { ClientSettlementReadService } from './client-settlement-read.service';
import { clientOffsetLockKey } from './expense-remaining-lock';

/**
 * Kesinleşmiş dağıtımın, tahsilat iptalinde yazılan ters kayıtları: dağıtım fişinin tersi ve masraf iadesinin geri alınması.
 * İki yazar da yinelenebilir; daha önce yazılmış ters kayıt atlanır.
 *
 * <remarks>Çağrıldığı yerler: executeCollectionCancelInTransaction (iptalle aynı işlemde), CollectionReversalService (olay kuyruğu:
 * bu değişiklikten önce iptal edilmiş tahsilatların eksik kalan ters kayıtları).</remarks>
 */
export interface DispositionReversalTarget {
  id: string;
  tenantId: string;
  caseId: string;
  collectionId: string;
}

interface ExpenseApplicationJournalRow {
  id: string;
  caseId: string;
  expenseRequestId: string;
  collectionDispositionId: string;
  collectionDispositionLineId: string;
  kind: 'APPLY' | 'REVERSAL';
  amount: Prisma.Decimal;
  currency: string;
  reimbursementScope: 'CLIENT_FRONTED' | 'FIRM_FRONTED';
  reversesApplicationId: string | null;
  createdAt: Date;
  createdById: string | null;
}

interface PostedDispositionLineJournalEvidence {
  id: string;
  sourceId: string;
  reversedByEntry: { id: string } | null;
}

/** Dağıtımın bütün satırlarının kesinleşme fişi var mı? Yoksa ters fiş yazılamaz (eski kayıt; kuyruk görünür hata verir). */
export async function hasPostedDispositionLineJournals(tx: Prisma.TransactionClient, disp: DispositionReversalTarget): Promise<boolean> {
  const lines = await tx.collectionDispositionLine.findMany({ where: { dispositionId: disp.id }, select: { id: true } });
  const posted = await tx.accountingJournalEntry.findMany({
    where: {
      tenantId: disp.tenantId, caseId: disp.caseId, sourceType: 'COLLECTION_DISPOSITION_LINE', sourceAction: 'posted', sourceId: { in: lines.map(({ id }) => id) },
    },
    select: { sourceId: true },
  });
  const withJournal = new Set(posted.map(({ sourceId }) => sourceId));
  return lines.length > 0 && lines.every(({ id }) => withJournal.has(id));
}

/** Dağıtım satırlarının kesinleşme fişlerini tersler; tersi olan atlanır, fişi eksik dağıtım COLLECTION_DISPOSITION_LINE_POSTED_JOURNAL_MISSING ile durur. */
export async function reversePostedDispositionLineJournals(
  tx: Prisma.TransactionClient,
  journalWriter: AccountingJournalWriterService,
  disp: DispositionReversalTarget,
  by: { userId: string | null; ref: string | null },
): Promise<number> {
  const { collectionId } = disp;
  const lines = await tx.collectionDispositionLine.findMany({
    where: {
      dispositionId: disp.id,
      disposition: {
        tenantId: disp.tenantId,
        caseId: disp.caseId,
        collectionId,
        status: 'POSTED',
      },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });

  const lineIds = lines.map((line) => line.id);
  if (lineIds.length === 0) {
    throw new ConflictException({
      errorCode: 'COLLECTION_DISPOSITION_LINE_POSTED_JOURNAL_MISSING',
      message: 'POSTED collection disposition reversal requires posted disposition line journal evidence.',
      collectionId,
      collectionDispositionId: disp.id,
    });
  }

  const journals = await tx.accountingJournalEntry.findMany({
    where: {
      tenantId: disp.tenantId,
      caseId: disp.caseId,
      sourceType: 'COLLECTION_DISPOSITION_LINE',
      sourceAction: 'posted',
      sourceId: { in: lineIds },
    },
    select: {
      id: true,
      sourceId: true,
      reversedByEntry: { select: { id: true } },
    },
    orderBy: { sourceId: 'asc' },
  }) as PostedDispositionLineJournalEvidence[];

  const journalByLineId = new Map(journals.map((journal) => [journal.sourceId, journal]));
  const missingLineIds = lineIds.filter((lineId) => !journalByLineId.has(lineId));
  if (missingLineIds.length > 0) {
    throw new ConflictException({
      errorCode: 'COLLECTION_DISPOSITION_LINE_POSTED_JOURNAL_MISSING',
      message: 'POSTED collection disposition reversal requires original posted journal entries for every disposition line.',
      collectionId,
      collectionDispositionId: disp.id,
      missingDispositionLineIds: missingLineIds,
    });
  }

  let reversalCount = 0;
  for (const lineId of lineIds) {
    const journal = journalByLineId.get(lineId)!;
    if (journal.reversedByEntry) continue;

    await reverseAccountingJournalEntryInTransaction(
      tx,
      journalWriter,
      disp.tenantId,
      by.userId ?? by.ref ?? 'PAYMENT_REVERSED',
      journal.id,
      {
        reason: 'PAYMENT_REVERSED POSTED collection disposition journal storno.',
        evidenceRef: `PAYMENT_REVERSED:${by.ref ?? 'unknown'}:collection:${collectionId}:disposition:${disp.id}:line:${lineId}`,
      },
    );
    reversalCount++;
  }

  return reversalCount;
}

/**
 * FAZ-1b â€” POSTED disposition reverse: her APPLY reimbursement application iÃ§in bir REVERSAL row.
 * Ä°dempotent (mevcut REVERSAL'lar pre-check + CDEApp_line_kind_key/CDEApp_reverses_key DB guard). YalnÄ±z expense
 * projection unwind â†’ computeExpenseRemaining geri artar; ExpenseRequest.paidTotal / payout / BalanceLedger /
 * ClientStatement / TM47 manual-reversal akÄ±ÅŸÄ±na DOKUNMAZ (Codex-adjacent sÄ±nÄ±r: payout reversal ayrÄ± + manuel kalÄ±r).
 */
export async function writeReimbursementReversals(
  tx: Prisma.TransactionClient,
  journalWriter: AccountingJournalWriterService,
  disp: DispositionReversalTarget,
  actorUserId: string | null,
): Promise<number> {
  const applies = await tx.collectionDispositionExpenseApplication.findMany({
    where: { tenantId: disp.tenantId, collectionDispositionId: disp.id, kind: 'APPLY' },
    select: { id: true, expenseRequestId: true, collectionDispositionLineId: true, amount: true, currency: true, reimbursementScope: true },
  });
  if (applies.length === 0) return 0;
  const existing = await tx.collectionDispositionExpenseApplication.findMany({
    where: { tenantId: disp.tenantId, collectionDispositionId: disp.id, kind: 'REVERSAL' },
    select: { reversesApplicationId: true },
  });
  const reversed = new Set(existing.map((r) => r.reversesApplicationId));
  // FINAL R03 K-EK-05: bu çağrının talep başına yeniden açtığı iade tutarı.
  const reopened = new Map<string, Prisma.Decimal>();
  let count = 0;
  for (const a of applies) {
    if (reversed.has(a.id)) continue; // idempotent: bu APPLY zaten reverse edilmiÅŸ
    const expenseRequest = await tx.expenseRequest.findFirst({
      where: { id: a.expenseRequestId, tenantId: disp.tenantId, caseId: disp.caseId },
      select: { clientId: true },
    });
    if (!expenseRequest) {
      throw new ConflictException(`Expense application reversal target request missing: ${a.expenseRequestId}`);
    }
    // ROLL-001b: ClientOffsetService (APPLY/REVERSAL) ve DispositionPostingService (reimbursement APPLY,
    // ROLL-001) ile BİREBİR aynı key — computeExpenseRemaining'in TÜM yazarları (bu REVERSAL dahil) aynı
    // kilit altında serialize olur. Lock, reversal create()'den ÖNCE alınır.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${clientOffsetLockKey(disp.tenantId, expenseRequest.clientId, a.currency)}))`;
    const reversalApplication = await tx.collectionDispositionExpenseApplication.create({
      data: {
        tenantId: disp.tenantId,
        caseId: disp.caseId,
        expenseRequestId: a.expenseRequestId,
        collectionDispositionId: disp.id,
        collectionDispositionLineId: a.collectionDispositionLineId,
        kind: 'REVERSAL',
        amount: a.amount,
        currency: a.currency,
        reimbursementScope: a.reimbursementScope,
        reversesApplicationId: a.id,
        reason: 'PAYMENT_REVERSED - POSTED disposition reverse: reimbursement projection unwind (paidTotal/payout/TM47 dokunulmaz).',
        createdById: actorUserId, // kuyruktan işlenen eski iptalde null
      },
      select: {
        id: true,
        caseId: true,
        expenseRequestId: true,
        collectionDispositionId: true,
        collectionDispositionLineId: true,
        kind: true,
        amount: true,
        currency: true,
        reimbursementScope: true,
        reversesApplicationId: true,
        createdAt: true,
        createdById: true,
      },
    }) as ExpenseApplicationJournalRow;
    await writeExpenseApplicationJournal(tx, journalWriter, {
      tenantId: disp.tenantId,
      collectionId: disp.collectionId,
      clientId: expenseRequest.clientId,
      application: reversalApplication,
    });
    reopened.set(a.expenseRequestId, new Prisma.Decimal(a.amount).plus(reopened.get(a.expenseRequestId) ?? 0));
    count++;
  }
  // FINAL R03 K-EK-05: ters kayıt bitmiş kalanı yeniden açtıysa sistemin kapattığı görevler yeniden açılır (ortak kilit altında,
  // talep kimliği sırasıyla).
  const read = new ClientSettlementReadService(tx as PrismaService);
  for (const [expenseRequestId, amount] of [...reopened].sort(([x], [y]) => (x < y ? -1 : 1))) {
    const request = await tx.expenseRequest.findFirst({
      where: { id: expenseRequestId, tenantId: disp.tenantId, caseId: disp.caseId },
      select: { totalAmount: true, paidTotal: true },
    });
    if (!request) throw new ConflictException(`Expense application reversal target request missing: ${expenseRequestId}`);
    const remainingAfter = await read.computeExpenseRemaining(tx, disp.tenantId, expenseRequestId, request.totalAmount, request.paidTotal);
    await syncExpenseTasksWithRemaining(tx, disp.tenantId, {
      expenseRequestId, remainingBefore: remainingAfter.minus(amount), remainingAfter, producer: 'EXPENSE_REIMBURSEMENT_REVERSAL',
    });
  }
  return count;
}

async function writeExpenseApplicationJournal(
  tx: Prisma.TransactionClient,
  journalWriter: AccountingJournalWriterService,
  params: {
    tenantId: string;
    collectionId: string | null;
    clientId: string;
    application: ExpenseApplicationJournalRow;
  },
): Promise<void> {
  const source = expenseApplicationJournalSource(params);
  const built = buildAccountingJournal(source);
  if (!built.ok) {
    throw new ConflictException(`Expense application journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
  }

  const validated = validateJournalDraft(built.draft);
  if (!validated.ok) {
    throw new ConflictException(`Expense application journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
  }

  const write = await journalWriter.write({ draft: validated.draft }, tx);
  if (!write.ok) {
    throw new ConflictException(`Expense application journal write failed: ${write.errors.map((error) => error.code).join(', ')}`);
  }
}

function expenseApplicationJournalSource(params: {
  tenantId: string;
  collectionId: string | null;
  clientId: string;
  application: ExpenseApplicationJournalRow;
}): CollectionDispositionExpenseApplicationJournalSource {
  const createdAtIso = params.application.createdAt.toISOString();
  const sourceAction = params.application.kind === 'REVERSAL' ? 'reversal' : 'apply';
  return {
    tenantId: params.tenantId,
    sourceType: 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION',
    sourceId: params.application.id,
    sourceVersion: `${createdAtIso}:${params.application.id}:${params.application.kind}`,
    sourceAction,
    occurredAt: createdAtIso,
    effectiveDate: createdAtIso,
    actorId: params.application.createdById,
    currency: params.application.currency,
    sourceHash: null,
    metadata: {
      sourceName: 'CollectionDispositionExpenseApplication',
    },
    payload: {
      kind: params.application.kind,
      amount: params.application.amount.toString(),
      caseId: params.application.caseId,
      clientId: params.clientId,
      expenseRequestId: params.application.expenseRequestId,
      expenseApplicationId: params.application.id,
      collectionId: params.collectionId,
      collectionDispositionId: params.application.collectionDispositionId,
      collectionDispositionLineId: params.application.collectionDispositionLineId,
      reimbursementScope: params.application.reimbursementScope,
      reversesApplicationId: params.application.reversesApplicationId,
    },
  };
}
