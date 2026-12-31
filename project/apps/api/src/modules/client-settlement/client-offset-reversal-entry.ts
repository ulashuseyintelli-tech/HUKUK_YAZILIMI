import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  AccountingJournalWriterService,
  adaptClientOffsetSourceSnapshot,
  buildAccountingJournal,
  validateJournalDraft,
  type ClientOffsetSourceSnapshot,
} from '../accounting-journal';
import type { AuditService } from '../audit/audit.service';
import { syncExpenseTasksWithRemaining } from '../expense-request/expense-task-link';
import type { ClientSettlementReadService } from './client-settlement-read.service';

/** Geri alınacak mahsubun (APPLY) bacakları. */
export interface AppliedOffset {
  readonly id: string;
  readonly clientId: string;
  readonly amount: Prisma.Decimal;
  readonly currency: string;
  readonly payableCaseId: string;
  readonly payableCaseClientId: string;
  readonly expenseCaseId: string;
  readonly expenseRequestId: string;
}

export interface OffsetReversalDeps {
  readonly journalWriter: AccountingJournalWriterService;
  readonly audit: Pick<AuditService, 'logInTransaction'>;
  readonly read: Pick<ClientSettlementReadService, 'computeExpenseRemaining'>;
}

/**
 * Mahsubun ters kaydı: `REVERSAL` satırı, yevmiye fişi, denetim kaydı ve masraf görevlerinin yeniden açılması. Ortak masraf kilidini ve
 * ödeme kilidini çağıran tutar; mahsubun daha önce geri alınmadığına çağıran kilit ALTINDA bakar.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientOffsetService.reverseOffset() → POST /client-offsets/:offsetId/reverse
 * - reverseUnfundedOffsets() → tahsilat iptali; dayandığı para geri gidince mahsup da geri alınır
 * </remarks>
 */
export async function writeClientOffsetReversal(
  tx: Prisma.TransactionClient,
  deps: OffsetReversalDeps,
  input: { tenantId: string; actorUserId: string; original: AppliedOffset; idempotencyKey: string; reason: string; authorizationMode: string; metadata?: Record<string, string> },
): Promise<string> {
  const { tenantId, actorUserId, original, reason } = input;
  const legs = {
    clientId: original.clientId,
    currency: original.currency,
    payableCaseId: original.payableCaseId,
    payableCaseClientId: original.payableCaseClientId,
    expenseCaseId: original.expenseCaseId,
    expenseRequestId: original.expenseRequestId,
  };
  const reversal = await tx.clientOffset.create({
    data: {
      ...legs, tenantId, kind: 'REVERSAL', amount: original.amount, // AYNI tutar
      idempotencyKey: input.idempotencyKey, approvalRef: null, createdById: actorUserId, reason, reversesOffsetId: original.id,
    },
    select: { id: true, createdAt: true },
  });

  await writeClientOffsetJournal(tx, deps.journalWriter, {
    tenantId,
    actorUserId,
    offset: { ...legs, id: reversal.id, kind: 'REVERSAL', amount: original.amount, reversesOffsetId: original.id, createdAt: reversal.createdAt },
  });

  await deps.audit.logInTransaction(tx, {
    tenantId,
    action: 'CLIENT_OFFSET_REVERSED',
    entityType: 'ClientOffset',
    entityId: reversal.id,
    userId: actorUserId,
    description: `Müvekkil mahsubu iptal edildi (orijinal ${original.id})`,
    metadata: { authorizationMode: input.authorizationMode, reversesOffsetId: original.id, ...legs, amount: original.amount.toString(), reason, ...input.metadata },
  });

  // FINAL R03 K-EK-05: ters kayıt bitmiş kalanı yeniden açtıysa sistemin kapattığı görevler yeniden açılır.
  const expense = await tx.expenseRequest.findFirst({
    where: { id: original.expenseRequestId, tenantId }, select: { totalAmount: true, paidTotal: true },
  });
  if (!expense) throw new NotFoundException('Mahsup kaydı bulunamadı');
  const remainingAfter = await deps.read.computeExpenseRemaining(tx, tenantId, original.expenseRequestId, expense.totalAmount, expense.paidTotal);
  await syncExpenseTasksWithRemaining(tx, tenantId, {
    expenseRequestId: original.expenseRequestId,
    remainingBefore: remainingAfter.minus(original.amount),
    remainingAfter,
    producer: 'EXPENSE_OFFSET_REVERSAL',
  });
  return reversal.id;
}

/** <remarks>Çağrıldığı yerler: ClientOffsetService.createOffset() (APPLY), writeClientOffsetReversal() (REVERSAL).</remarks> */
export async function writeClientOffsetJournal(
  tx: Prisma.TransactionClient,
  journalWriter: AccountingJournalWriterService,
  params: {
    tenantId: string;
    actorUserId: string;
    offset: AppliedOffset & { readonly kind: 'APPLY' | 'REVERSAL'; readonly reversesOffsetId: string | null; readonly createdAt: Date };
  },
): Promise<void> {
  const { tenantId, actorUserId, offset } = params;
  const snapshot: ClientOffsetSourceSnapshot = {
    identity: {
      tenantId,
      sourceType: 'CLIENT_OFFSET',
      sourceId: offset.id,
      sourceAction: offset.kind === 'APPLY' ? 'apply' : 'reversal',
      sourceVersion: `${offset.createdAt.toISOString()}:${offset.id}`,
    },
    tenantId,
    occurredAt: offset.createdAt,
    effectiveDate: offset.createdAt,
    actorId: actorUserId,
    currency: offset.currency,
    metadata: { authorizationMode: 'DIRECT_CAPABILITY' },
    payload: {
      id: offset.id,
      kind: offset.kind,
      amount: offset.amount,
      clientId: offset.clientId,
      payableCaseId: offset.payableCaseId,
      payableCaseClientId: offset.payableCaseClientId,
      expenseCaseId: offset.expenseCaseId,
      expenseRequestId: offset.expenseRequestId,
      reversesOffsetId: offset.reversesOffsetId,
    },
  };
  const codes = (errors: readonly { code: string }[]) => errors.map((error) => error.code).join(', ');
  const adapted = adaptClientOffsetSourceSnapshot(snapshot);
  if (!adapted.ok) throw new ConflictException(`ClientOffset journal source adapter failed: ${codes(adapted.errors)}`);
  const built = buildAccountingJournal(adapted.source);
  if (!built.ok) throw new ConflictException(`ClientOffset journal mapping failed: ${codes(built.errors)}`);
  const validated = validateJournalDraft(built.draft);
  if (!validated.ok) throw new ConflictException(`ClientOffset journal validation failed: ${codes(validated.errors)}`);
  const write = await journalWriter.write({ draft: validated.draft }, tx);
  if (!write.ok) throw new ConflictException(`ClientOffset journal write failed: ${codes(write.errors)}`);
}
