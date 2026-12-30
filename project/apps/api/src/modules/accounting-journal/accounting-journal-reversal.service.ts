import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { lockExecutionActorRows } from '../office-approval/office-approval-execution-authority';
import { isOfficeAdminCapacity, capacityFromUser } from '../policy-engine/effective-permission-mapping';
import { PrismaService } from '../../prisma/prisma.service';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { assertClientFinanceOfRecordInTx } from '../work-scope-permission/client-finance-scope.guard';
import { assertJournalFinanceVisible, hiddenJournalReferences, isHiddenJournalReference } from './accounting-journal-case-scope';
import { buildAccountingJournal } from './accounting-journal.builder';
import { createCanonicalSourceHash } from './accounting-journal-source-hash';
import type {
  AccountingJournalReversalLinePayload,
  AccountingJournalReversalPayload,
  AccountingJournalReversalSource,
  JournalMetadata,
  JournalWriterError,
  ValidatedJournalEntryDraft,
} from './accounting-journal.types';
import { validateJournalDraft } from './accounting-journal.validators';
import { AccountingJournalWriterService } from './accounting-journal.writer';

const REVERSAL_REASON_MIN_LENGTH = 10;
const REVERSAL_SOURCE_NAME = 'accounting-journal-generic-reversal';
const REVERSAL_AUTHORIZATION_MODE = 'DIRECT_OFFICE_ADMIN_CAPABILITY';

const ORIGINAL_JOURNAL_ENTRY_SELECT = {
  id: true,
  tenantId: true,
  caseId: true,
  currency: true,
  entryType: true,
  sourceType: true,
  sourceId: true,
  sourceAction: true,
  sourceOccurredAt: true,
  postedAt: true,
  postedById: true,
  reversalOfEntryId: true,
  metadata: true,
  reversedByEntry: { select: { id: true } },
  lines: {
    orderBy: { lineNo: 'asc' as const },
    select: {
      lineNo: true,
      accountCode: true,
      direction: true,
      amount: true,
      currency: true,
      caseId: true,
      clientId: true,
      caseClientId: true,
      collectionId: true,
      dispositionLineId: true,
      payoutId: true,
      offsetId: true,
      expenseRequestId: true,
      expensePaymentId: true,
      expenseApplicationId: true,
      balanceLedgerId: true,
    },
  },
} as const;

type OriginalJournalEntry = Prisma.AccountingJournalEntryGetPayload<{
  select: typeof ORIGINAL_JOURNAL_ENTRY_SELECT;
}>;


export interface ReverseAccountingJournalEntryInput {
  reason: string;
  evidenceRef?: string | null;
}

export interface AccountingJournalReversalResult {
  status: 'CREATED' | 'REPLAYED';
  originalJournalEntryId: string;
  reversalJournalEntryId: string;
  idempotencyKey: string;
  sourceVersion: string;
  lineCount: number;
}

@Injectable()
export class AccountingJournalReversalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly journalWriter: AccountingJournalWriterService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  async reverseEntry(
    tenantId: string,
    actorUserId: string,
    originalJournalEntryId: string,
    input: ReverseAccountingJournalEntryInput,
  ): Promise<AccountingJournalReversalResult> {
    const normalized = normalizeInput(tenantId, actorUserId, originalJournalEntryId, input);
    await this.assertOfficeAdmin(normalized.tenantId, normalized.actorUserId);
    const scope = requireCaseViewScope(this.caseViewScope);
    await this.assertOriginalVisible(scope, normalized.tenantId, normalized.actorUserId, normalized.originalJournalEntryId);

    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceOfRecordInTx(tx, normalized.tenantId, normalized.actorUserId, 'accountingJournalEntry', normalized.originalJournalEntryId); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      await lockExecutionActorRows(tx, normalized.actorUserId);
      await this.assertOfficeAdmin(normalized.tenantId, normalized.actorUserId, tx); // rütbe, kapıdan sonra düşürüldüyse burada görülür
      await assertNotExpensePayment(tx, normalized.tenantId, normalized.originalJournalEntryId);
      const txResult = await reverseAccountingJournalEntryInTransaction(
        tx,
        this.journalWriter,
        normalized.tenantId,
        normalized.actorUserId,
        normalized.originalJournalEntryId,
        { reason: normalized.reason, evidenceRef: normalized.evidenceRef },
      );

      if (txResult.status === 'CREATED') {
        await this.audit.logInTransaction(tx, {
          tenantId: normalized.tenantId,
          userId: normalized.actorUserId,
          action: 'ACCOUNTING_JOURNAL_ENTRY_REVERSED',
          entityType: 'AccountingJournalEntry',
          entityId: txResult.reversalJournalEntryId,
          metadata: {
            authorizationMode: REVERSAL_AUTHORIZATION_MODE,
            sourceName: REVERSAL_SOURCE_NAME,
            originalJournalEntryId: txResult.originalJournalEntryId,
            reversalJournalEntryId: txResult.reversalJournalEntryId,
            idempotencyKey: txResult.idempotencyKey,
            sourceVersion: txResult.sourceVersion,
            reason: normalized.reason,
            evidenceRef: normalized.evidenceRef,
            lineCount: txResult.lineCount,
            currency: txResult.originalCurrency,
          },
        });
      }

      return toPublicReversalResult(txResult);
    });
  }

  /**
   * K-EK-09: kaydın dayandığı dosyalardan biri bile aktöre görünmüyorsa kayıt YOK sayılır; ters çevrilmiş olduğu ya da
   * çevrilemeyeceği (409) de söylenmez. Var olmayan kaydın yanıtını aşağıdaki transaction okuması verir.
   */
  private async assertOriginalVisible(
    scope: CaseViewScopeService | undefined,
    tenantId: string,
    actorUserId: string,
    originalJournalEntryId: string,
  ): Promise<void> {
    const original = await this.prisma.accountingJournalEntry.findFirst({
      where: { id: originalJournalEntryId, tenantId },
      select: { caseId: true, lines: { select: { caseId: true, clientId: true, caseClientId: true } } },
    });
    if (!original) return;
    const references = [{ caseId: original.caseId, clientId: null, caseClientId: null }, ...original.lines];
    const hidden = await hiddenJournalReferences(this.prisma, scope, tenantId, actorUserId, references);
    if (hidden && references.some((reference) => isHiddenJournalReference(hidden, reference))) {
      // Soru 17 (B): uç kapısı olmayan kayda izni eksik kişide 403 verir; kapsam dışı kayıt da aynı yanıtı alır.
      await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, { office: true });
      throw originalNotFound();
    }
    await assertJournalFinanceVisible(this.prisma, tenantId, actorUserId, references);
  }

  private async assertOfficeAdmin(tenantId: string, actorUserId: string, db: Prisma.TransactionClient = this.prisma): Promise<void> {
    const user = await db.user.findFirst({
      where: { id: actorUserId, tenantId, isActive: true },
      select: {
        id: true,
        lawyer: { select: { lawyerRank: true } },
        staffMember: { select: { staffType: true } },
      },
    });

    const capacity = capacityFromUser(user);
    if (!isOfficeAdminCapacity(capacity)) {
      throw new ForbiddenException({
        code: 'ACCOUNTING_JOURNAL_REVERSAL_FORBIDDEN',
        message: 'This accounting journal reversal requires PARTNER or MANAGER office-admin capacity.',
      });
    }
  }
}

/**
 * Masraf ödemesinin fişi bu genel uçtan ters çevrilemez: tek kişi, belgesiz ve müvekkilin avansını değiştirmeden ödemeyi geri almış
 * olurdu. Tek yol belge ve ikinci kişi onayı isteyen ödeme düzeltmesidir (owner kararı 27.12.2026, soru 80). Görünürlük ve mali izin
 * denetiminden SONRA çağrılır. Caller: AccountingJournalReversalService.reverseEntry.
 */
async function assertNotExpensePayment(tx: Prisma.TransactionClient, tenantId: string, id: string): Promise<void> {
  if (await tx.accountingJournalEntry.findFirst({ where: { id, tenantId, sourceType: 'EXPENSE_PAYMENT' }, select: { id: true } })) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_EXPENSE_PAYMENT',
      message: 'Masraf ödemesinin kaydı buradan ters çevrilemez. Dosyadaki masraf talebinin "Ödeme düzeltme kaydı" bölümünden dayanak evrak ve ikinci kişinin onayıyla düzeltilir.',
    });
  }
}

export interface AccountingJournalReversalInTransactionResult extends AccountingJournalReversalResult {
  originalCurrency: string;
}

export async function reverseAccountingJournalEntryInTransaction(
  tx: Prisma.TransactionClient,
  journalWriter: AccountingJournalWriterService,
  tenantId: string,
  actorUserId: string,
  originalJournalEntryId: string,
  input: ReverseAccountingJournalEntryInput,
): Promise<AccountingJournalReversalInTransactionResult> {
  const normalized = normalizeInput(tenantId, actorUserId, originalJournalEntryId, input);
  const original = await tx.accountingJournalEntry.findFirst({
    where: { id: normalized.originalJournalEntryId, tenantId: normalized.tenantId },
    select: ORIGINAL_JOURNAL_ENTRY_SELECT,
  });

  if (!original) throw originalNotFound();

  assertReversibleSnapshot(original);

  const source = buildReversalSource(original, normalized.actorUserId, normalized.reason, normalized.evidenceRef);
  const draft = validateBuiltDraft(buildAccountingJournal(source));
  const writeResult = await journalWriter.write({ draft }, tx);

  if (!writeResult.ok) {
    throw writerFailureToException(writeResult.errors);
  }

  return {
    status: writeResult.output.status,
    originalJournalEntryId: original.id,
    reversalJournalEntryId: writeResult.output.journalEntryId,
    idempotencyKey: writeResult.output.idempotencyKey,
    sourceVersion: writeResult.output.sourceVersion,
    lineCount: writeResult.output.lineCount,
    originalCurrency: original.currency,
  };
}

function originalNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'ACCOUNTING_JOURNAL_REVERSAL_ORIGINAL_NOT_FOUND',
    message: 'Accounting journal entry not found.',
  });
}

function toPublicReversalResult(result: AccountingJournalReversalInTransactionResult): AccountingJournalReversalResult {
  return {
    status: result.status,
    originalJournalEntryId: result.originalJournalEntryId,
    reversalJournalEntryId: result.reversalJournalEntryId,
    idempotencyKey: result.idempotencyKey,
    sourceVersion: result.sourceVersion,
    lineCount: result.lineCount,
  };
}

interface NormalizedReverseInput {
  tenantId: string;
  actorUserId: string;
  originalJournalEntryId: string;
  reason: string;
  evidenceRef: string | null;
}

function normalizeInput(
  tenantId: string,
  actorUserId: string,
  originalJournalEntryId: string,
  input: ReverseAccountingJournalEntryInput,
): NormalizedReverseInput {
  const normalizedTenantId = requireTrimmed(tenantId, 'tenantId');
  const normalizedActorUserId = requireTrimmed(actorUserId, 'actorUserId');
  const normalizedOriginalId = requireTrimmed(originalJournalEntryId, 'originalJournalEntryId');
  const reason = requireTrimmed(input?.reason, 'reason');

  if (reason.length < REVERSAL_REASON_MIN_LENGTH) {
    throw new BadRequestException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_REASON_REQUIRED',
      message: `Reversal reason must be at least ${REVERSAL_REASON_MIN_LENGTH} characters.`,
    });
  }

  return {
    tenantId: normalizedTenantId,
    actorUserId: normalizedActorUserId,
    originalJournalEntryId: normalizedOriginalId,
    reason,
    evidenceRef: normalizeOptionalString(input?.evidenceRef),
  };
}

function requireTrimmed(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_INVALID_INPUT',
      message: `${field} is required.`,
    });
  }

  return value.trim();
}

function normalizeOptionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function assertReversibleSnapshot(original: OriginalJournalEntry): void {
  if (original.entryType === 'ACCOUNTING_JOURNAL_REVERSAL' || original.reversalOfEntryId) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_ORIGINAL_NOT_REVERSIBLE',
      message: 'Accounting journal reversal entries cannot be reversed again.',
    });
  }

  if (original.lines.length === 0) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_ORIGINAL_HAS_NO_LINES',
      message: 'Accounting journal entries without lines cannot be reversed.',
    });
  }
}

function buildReversalSource(
  original: OriginalJournalEntry,
  actorUserId: string,
  reason: string,
  evidenceRef: string | null,
): AccountingJournalReversalSource {
  const sourceVersion = `${normalizeDate(original.postedAt)}:${original.id}:reversal`;
  const occurredAt = new Date().toISOString();
  const payload: AccountingJournalReversalPayload = {
    originalJournalEntryId: original.id,
    originalEntryType: original.entryType,
    originalCaseId: original.caseId,
    originalCurrency: original.currency,
    originalSourceType: original.sourceType,
    originalSourceId: original.sourceId,
    originalSourceAction: original.sourceAction,
    originalSourceVersion: readMetadataString(original.metadata, 'sourceVersion'),
    originalLines: original.lines.map(toReversalLinePayload),
  };

  const metadata: JournalMetadata = {
    authorizationMode: REVERSAL_AUTHORIZATION_MODE,
    sourceName: REVERSAL_SOURCE_NAME,
    originalJournalEntryId: original.id,
    reason,
    evidenceRef,
  };

  const sourceHash = createCanonicalSourceHash({
    tenantId: original.tenantId,
    sourceType: 'ACCOUNTING_JOURNAL_ENTRY',
    sourceId: original.id,
    sourceAction: 'reversal',
    sourceVersion,
    actorId: actorUserId,
    currency: original.currency,
    payload,
    reason,
    evidenceRef,
  });

  return {
    tenantId: original.tenantId,
    sourceType: 'ACCOUNTING_JOURNAL_ENTRY',
    sourceId: original.id,
    sourceVersion,
    sourceAction: 'reversal',
    occurredAt,
    effectiveDate: occurredAt.slice(0, 10),
    actorId: actorUserId,
    currency: original.currency,
    sourceHash,
    metadata,
    payload,
  };
}

function validateBuiltDraft(draftResult: ReturnType<typeof buildAccountingJournal>): ValidatedJournalEntryDraft {
  if (!draftResult.ok) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_DRAFT_INVALID',
      message: 'Accounting journal reversal draft could not be built.',
      errors: draftResult.errors,
    });
  }

  const validation = validateJournalDraft(draftResult.draft);
  if (!validation.ok) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_DRAFT_INVALID',
      message: 'Accounting journal reversal draft could not be validated.',
      errors: validation.errors,
    });
  }

  return validation.draft;
}

function toReversalLinePayload(line: OriginalJournalEntry['lines'][number]): AccountingJournalReversalLinePayload {
  return {
    lineNo: line.lineNo,
    accountCode: line.accountCode,
    direction: line.direction,
    amount: line.amount.toFixed(2),
    currency: line.currency,
    caseId: line.caseId,
    clientId: line.clientId,
    caseClientId: line.caseClientId,
    collectionId: line.collectionId,
    dispositionLineId: line.dispositionLineId,
    payoutId: line.payoutId,
    offsetId: line.offsetId,
    expenseRequestId: line.expenseRequestId,
    expensePaymentId: line.expensePaymentId,
    expenseApplicationId: line.expenseApplicationId,
    balanceLedgerId: line.balanceLedgerId,
  };
}


function normalizeDate(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_INVALID_ORIGINAL_TIMESTAMP',
      message: 'Original accounting journal postedAt is invalid.',
    });
  }

  return date.toISOString();
}

function readMetadataString(metadata: Prisma.JsonValue | null, key: string): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;

  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function writerFailureToException(errors: ReadonlyArray<JournalWriterError>): Error {
  const first = errors[0];
  const code = first?.code ?? 'ACCOUNTING_JOURNAL_REVERSAL_WRITE_FAILED';
  const message = first?.message ?? 'Accounting journal reversal could not be written.';

  if (code === 'REVERSAL_ORIGINAL_NOT_FOUND') {
    return new NotFoundException({ code, message, errors });
  }

  if (code === 'TENANT_MISMATCH') {
    return new ForbiddenException({ code, message, errors });
  }

  return new ConflictException({ code, message, errors });
}