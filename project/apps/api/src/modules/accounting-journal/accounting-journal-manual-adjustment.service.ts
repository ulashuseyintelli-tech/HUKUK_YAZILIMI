import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type { OfficeApprovalRequest, Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { listAdvanceEvidence } from '../case-balance/advance-evidence';
import { advanceClientNames } from '../case-balance/balance-ledger-owner';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import {
  assertLedgerCorrectionCurrent, JOURNAL_ENTRY_REVERSAL_ACTION_CODE, ledgerCorrectionKey, ledgerCorrectionUnavailable, MANUAL_JOURNAL_ENTRY_ACTION_CODE,
  MANUAL_JOURNAL_ENTRY_TARGET_TYPE, requireRequesterAuthority,
} from '../office-approval/ledger-correction-approval';
import { ledgerEffectHiddenFrom } from '../office-approval/ledger-correction-visibility';
import { approvalRequestedMessage } from '../office-approval/office-approval-blocked-reason';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { lockExecutionActorRows } from '../office-approval/office-approval-execution-authority';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { isOfficeAdminCapacity, capacityFromUser } from '../policy-engine/effective-permission-mapping';
import { PrismaService } from '../../prisma/prisma.service';
import { assertJournalFinanceVisible, type HiddenJournalReferences, hiddenJournalReferences, isHiddenJournalReference, journalFinanceSubject } from './accounting-journal-case-scope';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import { JOURNAL_APPROVAL_AUTHORIZATION_MODE, type JournalCorrectionIntent, journalDisplay, journalLineLabels, requireJournalEvidence } from './accounting-journal-correction';
import type { JournalApprovalRequestedResult } from './accounting-journal-reversal.service';
import { buildAccountingJournal } from './accounting-journal.builder';
import { createCanonicalSourceHash } from './accounting-journal-source-hash';
import type {
  AccountingAccountCode,
  AccountingJournalDirection,
  JournalMetadata,
  JournalWriterError,
  ManualAdjustmentJournalLinePayload,
  ManualAdjustmentJournalPayload,
  ManualAdjustmentJournalSource,
  ValidatedJournalEntryDraft,
} from './accounting-journal.types';
import { validateJournalDraft } from './accounting-journal.validators';
import { AccountingJournalWriterService } from './accounting-journal.writer';

const REASON_MIN_LENGTH = 10;

/**
 * Manual adjustments have no upstream financial entity, so the journal source identity is
 * derived entirely from the caller-supplied idempotency key. sourceVersion is a fixed tag
 * (NOT wall-clock derived) so that replaying the same idempotency key produces the same
 * idempotency key + sourceHash and the writer can replay/reject deterministically. Content
 * changes are detected via sourceHash (which is derived from the payload), not sourceVersion.
 */
const MANUAL_ADJUSTMENT_SOURCE_ACTION = 'manual-adjustment' as const;
const MANUAL_ADJUSTMENT_SOURCE_VERSION = 'manual-adjustment:v1';

export interface ManualAdjustmentLineInput {
  accountCode: AccountingAccountCode;
  direction: AccountingJournalDirection;
  amount: string;
  caseId?: string | null;
  clientId?: string | null;
  caseClientId?: string | null;
}

export interface CreateManualAdjustmentJournalEntryInput {
  idempotencyKey: string;
  sourceName: string;
  reason: string;
  /** Dayanak evrakın dosyası ve kimliği. */
  caseId: string;
  evidenceRef: string;
  amount: string;
  currency: string;
  lines: ManualAdjustmentLineInput[];
}

interface ManualJournalIntent extends JournalCorrectionIntent {
  readonly idempotencyKey: string;
  readonly sourceName: string;
}

export interface ManualJournalRow {
  id: string;
  currency: string;
  postedAt: Date;
  reason: string | null;
  /** Belge ve ikinci kişi onayı aranmadan yazılmış eski kayıtta null; eski kayıt değiştirilmez. */
  documentTitle: string | null;
  secondPersonApproved: boolean;
  reversed: boolean;
  reversalPending: boolean;
  lines: { accountCode: string; direction: string; amount: string; label: string | null }[];
}

const alreadyRecorded = () => new ConflictException({
  code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_ALREADY_RECORDED', message: 'Bu fiş daha önce kaydedildi. İkinci kayıt yapılmadı.',
});

@Injectable()
export class AccountingJournalManualAdjustmentService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly journalWriter: AccountingJournalWriterService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly domainSync?: OfficeApprovalDomainSyncService,
  ) {}

  onModuleInit(): void {
    this.domainSync?.registerLedgerCorrectionHandler(MANUAL_JOURNAL_ENTRY_ACTION_CODE, (tx, req) => this.apply(tx, req));
  }

  /// <remarks>
  /// Cagrildigi yerler:
  /// - AccountingJournalManualAdjustmentController.createManualAdjustment() -> POST /accounting-journal/entries/manual-adjustments (JWT-only HTTP boundary; service enforces PARTNER/MANAGER office-admin gate).
  /// - Owner karari S16-A: yalniz TALEP acar; yevmiye fisi yazilmaz ve mizana girmez. Fisi ikinci kisinin onayi yazar (apply).
  /// </remarks>
  async createManualAdjustment(
    tenantId: string,
    actorUserId: string,
    input: CreateManualAdjustmentJournalEntryInput,
  ): Promise<JournalApprovalRequestedResult> {
    const normalized = normalizeInput(tenantId, actorUserId, input);
    await this.assertOfficeAdmin(normalized.tenantId, normalized.actorUserId);
    // K-EK-09: satırlardan birinin dosyası aktöre görünmüyorsa o kimlik kiracıda YOKMUŞ gibi reddedilir (aynı sıra, aynı gövde).
    const scope = requireCaseViewScope(this.caseViewScope);
    await this.assertLinesVisible(this.prisma, scope, normalized);

    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, normalized.tenantId, normalized.actorUserId, journalFinanceSubject(normalized.lines)); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      await lockExecutionActorRows(tx, normalized.actorUserId);
      await this.assertOfficeAdmin(normalized.tenantId, normalized.actorUserId, tx); // rütbe, kapıdan sonra düşürüldüyse burada görülür
      const { intent } = await this.prepare(tx, scope, normalized);
      if (!this.officeApproval) throw ledgerCorrectionUnavailable();
      const request = await this.officeApproval.createPendingRequestInTransaction({
        tenantId: normalized.tenantId, actionCode: MANUAL_JOURNAL_ENTRY_ACTION_CODE, targetType: MANUAL_JOURNAL_ENTRY_TARGET_TYPE, targetRef: normalized.idempotencyKey,
        requesterUserId: normalized.actorUserId, savedIntent: intent, reason: normalized.reason,
        idempotencyKey: ledgerCorrectionKey(MANUAL_JOURNAL_ENTRY_ACTION_CODE, normalized.idempotencyKey, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, message: approvalRequestedMessage(request) };
    });
  }

  /** İkinci kişinin kararı: talepteki denetimler yinelenir, fiş karar işleminde yazılır. Fırlatırsa karar da geri alınır. */
  private async apply(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as ManualJournalIntent;
    if (saved.idempotencyKey !== req.targetRef) throw ledgerCorrectionUnavailable();
    const normalized = normalizeInput(req.tenantId, req.requesterUserId, { ...saved, evidenceRef: saved.documentId, lines: [...saved.lines] });
    const { tenantId, actorUserId: userId } = normalized;
    const scope = requireCaseViewScope(this.caseViewScope);
    await requireRequesterAuthority(async () => {
      await this.assertOfficeAdmin(tenantId, userId, tx);
      await this.assertLinesVisible(tx, scope, normalized);
    });
    const { intent } = await this.prepare(tx, scope, normalized);
    assertLedgerCorrectionCurrent(req, intent);
    const approval = { authorizationMode: JOURNAL_APPROVAL_AUTHORIZATION_MODE, evidenceCaseId: saved.caseId, officeApprovalRequestId: req.id, approvedById: req.approverUserId };
    const draft = validateBuiltDraft(buildAccountingJournal(buildManualAdjustmentSource(normalized, approval)));
    const writeResult = await this.journalWriter.write({ draft }, tx);
    if (!writeResult.ok) throw writerFailureToException(writeResult.errors);
    if (writeResult.output.status !== 'CREATED') throw alreadyRecorded(); // eşzamanlı ikinci onay
    await this.audit.logInTransaction(tx, {
      tenantId,
      userId,
      action: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_RECORDED',
      entityType: 'AccountingJournalEntry',
      entityId: writeResult.output.journalEntryId,
      metadata: {
        ...approval,
        sourceName: normalized.sourceName,
        journalEntryId: writeResult.output.journalEntryId,
        idempotencyKey: writeResult.output.idempotencyKey,
        sourceVersion: writeResult.output.sourceVersion,
        reason: normalized.reason,
        evidenceRef: normalized.evidenceRef,
        amount: normalized.amount,
        currency: normalized.currency,
        lineCount: writeResult.output.lineCount,
      },
    });
  }

  /** Talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. Görünürlük ve mali izin denetiminden SONRA çağrılır. */
  private async prepare(tx: Prisma.TransactionClient, scope: CaseViewScopeService | undefined, normalized: NormalizedManualAdjustmentInput): Promise<{ intent: ManualJournalIntent }> {
    const { tenantId, actorUserId: userId, idempotencyKey, caseId, evidenceRef, lines, amount, currency, reason, sourceName } = normalized;
    validateBuiltDraft(buildAccountingJournal(buildManualAdjustmentSource(normalized))); // dengesiz ya da bozuk fiş talep de olamaz
    const recorded = await tx.accountingJournalEntry.findFirst({
      where: { tenantId, sourceType: 'ACCOUNTING_JOURNAL_ENTRY', sourceAction: MANUAL_ADJUSTMENT_SOURCE_ACTION, sourceId: idempotencyKey }, select: { id: true },
    });
    if (recorded) throw alreadyRecorded();
    const document = await requireJournalEvidence(tx, scope, { tenantId, userId, caseId, evidenceRef }, lines);
    return {
      intent: {
        version: 'MANUAL_JOURNAL_ENTRY_V1', caseId, idempotencyKey, sourceName, amount, currency, reason, documentId: document.id, lines,
        display: await journalDisplay(tx, tenantId, document.title, lines),
      },
    };
  }

  /**
   * Dosyanın elle fişleri ve bekleyen talepleri. Satırlarından biri kişinin görmediği dosyaya ya da mali iznini taşımadığı müvekkile
   * dayanan fiş ve talep hiç sayılmaz. Çağrıldığı yer: AccountingJournalManualAdjustmentController.listForCase.
   */
  async listForCase(tenantId: string, caseId: string, userId: string) {
    const scope = requireCaseViewScope(this.caseViewScope);
    const canRequest = await this.isOfficeAdmin(tenantId, userId);
    const documents = await listAdvanceEvidence(this.prisma, { tenantId, caseId, userId });
    const titles = new Map(documents.map((row) => [row.id, row.title]));
    const links = await this.prisma.caseClient.findMany({ where: { caseId, case: { tenantId } }, select: { id: true, clientId: true }, orderBy: { id: 'asc' } });
    const names = links.length ? await advanceClientNames(this.prisma, tenantId, links.map((link) => link.clientId)) : new Map<string, string>();
    const pending: OfficeApprovalRequest[] = [];
    for (const req of await this.prisma.officeApprovalRequest.findMany({
      where: {
        tenantId, status: 'PENDING_APPROVAL', actionCode: { in: [MANUAL_JOURNAL_ENTRY_ACTION_CODE, JOURNAL_ENTRY_REVERSAL_ACTION_CODE] },
        savedIntent: { path: ['caseId'], equals: caseId },
      },
    })) {
      if (!(await ledgerEffectHiddenFrom(this.prisma, scope, req, userId))) pending.push(req);
    }
    const waiting = new Set(pending.map((req) => req.targetRef));
    const entries = await this.prisma.accountingJournalEntry.findMany({
      where: {
        tenantId, sourceType: 'ACCOUNTING_JOURNAL_ENTRY', sourceAction: MANUAL_ADJUSTMENT_SOURCE_ACTION,
        OR: [{ caseId }, { lines: { some: { caseId } } }, { lines: { some: { caseClientId: { in: links.map((link) => link.id) } } } }, { metadata: { path: ['evidenceCaseId'], equals: caseId } }],
      },
      orderBy: [{ postedAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true, currency: true, postedAt: true, metadata: true, reversedByEntry: { select: { id: true } },
        lines: { orderBy: { lineNo: 'asc' }, select: { accountCode: true, direction: true, amount: true, caseId: true, clientId: true, caseClientId: true } },
      },
    });
    const rows: ManualJournalRow[] = [];
    for (const entry of entries) {
      const hidden = await hiddenJournalReferences(this.prisma, scope, tenantId, userId, entry.lines);
      if (hidden && entry.lines.some((line) => isHiddenJournalReference(hidden, line))) continue;
      if (await isClientFinanceHidden(this.prisma, tenantId, userId, journalFinanceSubject(entry.lines))) continue;
      const labels = await journalLineLabels(this.prisma, tenantId, entry.lines);
      const metadata = (entry.metadata ?? {}) as Record<string, unknown>;
      rows.push({
        id: entry.id, currency: entry.currency, postedAt: entry.postedAt, reason: typeof metadata.reason === 'string' ? metadata.reason : null,
        documentTitle: typeof metadata.officeApprovalRequestId === 'string' ? titles.get(String(metadata.evidenceRef)) ?? 'Evrak artık görüntülenemiyor' : null,
        secondPersonApproved: typeof metadata.officeApprovalRequestId === 'string',
        reversed: !!entry.reversedByEntry, reversalPending: waiting.has(entry.id),
        lines: entry.lines.map((line, index) => ({ accountCode: line.accountCode, direction: line.direction, amount: line.amount.toFixed(2), label: labels[index] })),
      });
    }
    return {
      canRequest,
      pendingEntries: pending.filter((req) => req.actionCode === MANUAL_JOURNAL_ENTRY_ACTION_CODE).length,
      ...(canRequest ? {
        documents: documents.map(({ id, title, createdAt }) => ({ id, title, createdAt })),
        parties: links.map((link) => ({ caseClientId: link.id, clientId: link.clientId, name: names.get(link.clientId) ?? 'Müvekkil' })),
      } : {}),
      rows,
    };
  }

  private async assertLinesVisible(db: Prisma.TransactionClient, scope: CaseViewScopeService | undefined, normalized: NormalizedManualAdjustmentInput): Promise<void> {
    const hidden = await hiddenJournalReferences(db, scope, normalized.tenantId, normalized.actorUserId, normalized.lines);
    await this.assertLineReferencesInTenant(normalized.tenantId, normalized.lines, hidden, db);
    await assertJournalFinanceVisible(db, normalized.tenantId, normalized.actorUserId, normalized.lines);
  }

  private async isOfficeAdmin(tenantId: string, actorUserId: string, db: Prisma.TransactionClient = this.prisma): Promise<boolean> {
    const user = await db.user.findFirst({
      where: { id: actorUserId, tenantId, isActive: true },
      select: {
        id: true,
        lawyer: { select: { lawyerRank: true } },
        staffMember: { select: { staffType: true } },
      },
    });
    return isOfficeAdminCapacity(capacityFromUser(user));
  }

  private async assertOfficeAdmin(tenantId: string, actorUserId: string, db: Prisma.TransactionClient = this.prisma): Promise<void> {
    if (!(await this.isOfficeAdmin(tenantId, actorUserId, db))) {
      throw new ForbiddenException({
        code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_FORBIDDEN',
        message: 'This manual accounting journal adjustment requires PARTNER or MANAGER office-admin capacity.',
      });
    }
  }

  /**
   * Manual adjustment lines carry free-form caseId/clientId/caseClientId (no upstream DB-loaded
   * source entity to inherit tenant scoping from, unlike every other journal source type). Reject
   * any reference that does not resolve inside the actor's own tenant before a draft is ever built.
   * Mirrors this repo's established tenant-ownership checks: case/client -> NotFoundException
   * (case.service.ts, client.service.ts), caseClient -> BadRequestException (case-fee-agreement.service.ts).
   */
  private async assertLineReferencesInTenant(
    tenantId: string,
    lines: NormalizedManualAdjustmentLine[],
    hidden: HiddenJournalReferences | null,
    db: Prisma.TransactionClient,
  ): Promise<void> {
    const caseIds = distinctNonNull(lines.map((line) => line.caseId));
    const clientIds = distinctNonNull(lines.map((line) => line.clientId));
    const caseClientIds = distinctNonNull(lines.map((line) => line.caseClientId));

    const [ownedCases, ownedClients, ownedCaseClients] = await Promise.all([
      caseIds.length
        ? db.case.findMany({ where: { id: { in: caseIds }, tenantId }, select: { id: true } })
        : Promise.resolve([]),
      clientIds.length
        ? db.client.findMany({ where: { id: { in: clientIds }, tenantId }, select: { id: true } })
        : Promise.resolve([]),
      caseClientIds.length
        ? db.caseClient.findMany({ where: { id: { in: caseClientIds }, client: { tenantId } }, select: { id: true } })
        : Promise.resolve([]),
    ]);

    if (findMissing(caseIds, ownedCases, hidden?.caseIds)) {
      throw new NotFoundException({
        code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_CASE_NOT_FOUND',
        message: 'Manual adjustment line references a case that does not exist in this tenant.',
      });
    }

    if (findMissing(clientIds, ownedClients, hidden?.clientIds)) {
      throw new NotFoundException({
        code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_CLIENT_NOT_FOUND',
        message: 'Manual adjustment line references a client that does not exist in this tenant.',
      });
    }

    if (findMissing(caseClientIds, ownedCaseClients, hidden?.caseClientIds)) {
      throw new BadRequestException({
        code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_CASE_CLIENT_INVALID',
        message: 'Manual adjustment line references a caseClientId that is invalid or foreign to this tenant.',
      });
    }
  }
}

function distinctNonNull(values: ReadonlyArray<string | null>): string[] {
  return Array.from(new Set(values.filter((value): value is string => value !== null)));
}

function findMissing(
  ids: ReadonlyArray<string>,
  found: ReadonlyArray<{ id: string }>,
  hidden?: ReadonlySet<string>,
): string | undefined {
  const foundIds = new Set(found.map((row) => row.id));
  return ids.find((id) => !foundIds.has(id) || hidden?.has(id));
}

interface NormalizedManualAdjustmentLine {
  accountCode: AccountingAccountCode;
  direction: AccountingJournalDirection;
  amount: string;
  caseId: string | null;
  clientId: string | null;
  caseClientId: string | null;
}

interface NormalizedManualAdjustmentInput {
  tenantId: string;
  actorUserId: string;
  idempotencyKey: string;
  sourceName: string;
  reason: string;
  caseId: string;
  evidenceRef: string;
  amount: string;
  currency: string;
  lines: NormalizedManualAdjustmentLine[];
}

function normalizeInput(
  tenantId: string,
  actorUserId: string,
  input: CreateManualAdjustmentJournalEntryInput,
): NormalizedManualAdjustmentInput {
  const normalizedTenantId = requireTrimmed(tenantId, 'tenantId');
  const normalizedActorUserId = requireTrimmed(actorUserId, 'actorUserId');
  const idempotencyKey = requireTrimmed(input?.idempotencyKey, 'idempotencyKey');
  const sourceName = requireTrimmed(input?.sourceName, 'sourceName');
  const reason = requireTrimmed(input?.reason, 'reason');
  const amount = requireTrimmed(input?.amount, 'amount');
  const currency = requireTrimmed(input?.currency, 'currency');

  if (reason.length < REASON_MIN_LENGTH) {
    throw new BadRequestException({
      code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_REASON_REQUIRED',
      message: `Manual adjustment reason must be at least ${REASON_MIN_LENGTH} characters.`,
    });
  }

  if (!Array.isArray(input?.lines) || input.lines.length === 0) {
    throw new BadRequestException({
      code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_LINES_REQUIRED',
      message: 'Manual adjustment requires at least two balanced lines.',
    });
  }

  return {
    tenantId: normalizedTenantId,
    actorUserId: normalizedActorUserId,
    idempotencyKey,
    sourceName,
    reason,
    caseId: requireTrimmed(input?.caseId, 'caseId'),
    evidenceRef: requireTrimmed(input?.evidenceRef, 'evidenceRef'),
    amount,
    currency,
    lines: input.lines.map(normalizeLine),
  };
}

function normalizeLine(line: ManualAdjustmentLineInput): NormalizedManualAdjustmentLine {
  return {
    accountCode: line.accountCode,
    direction: line.direction,
    amount: requireTrimmed(line?.amount, 'line.amount'),
    caseId: normalizeOptionalString(line?.caseId),
    clientId: normalizeOptionalString(line?.clientId),
    caseClientId: normalizeOptionalString(line?.caseClientId),
  };
}

function buildManualAdjustmentSource(normalized: NormalizedManualAdjustmentInput, approval: JournalMetadata = {}): ManualAdjustmentJournalSource {
  const occurredAt = new Date().toISOString();
  const payload: ManualAdjustmentJournalPayload = {
    amount: normalized.amount,
    reason: normalized.reason,
    evidenceRef: normalized.evidenceRef,
    lines: normalized.lines.map(toLinePayload),
  };

  const metadata: JournalMetadata = {
    ...approval,
    sourceName: normalized.sourceName,
    reason: normalized.reason,
    evidenceRef: normalized.evidenceRef,
  };

  // sourceHash is derived from the authoritative content only (payload + identity). occurredAt
  // and the non-authoritative sourceName are excluded so replays of the same key + same payload
  // hash identically, while any content change produces a mismatch the writer rejects.
  const sourceHash = createCanonicalSourceHash({
    tenantId: normalized.tenantId,
    sourceType: 'ACCOUNTING_JOURNAL_ENTRY',
    sourceId: normalized.idempotencyKey,
    sourceAction: MANUAL_ADJUSTMENT_SOURCE_ACTION,
    sourceVersion: MANUAL_ADJUSTMENT_SOURCE_VERSION,
    actorId: normalized.actorUserId,
    currency: normalized.currency,
    payload,
  });

  return {
    tenantId: normalized.tenantId,
    sourceType: 'ACCOUNTING_JOURNAL_ENTRY',
    sourceId: normalized.idempotencyKey,
    sourceVersion: MANUAL_ADJUSTMENT_SOURCE_VERSION,
    sourceAction: MANUAL_ADJUSTMENT_SOURCE_ACTION,
    occurredAt,
    effectiveDate: occurredAt.slice(0, 10),
    actorId: normalized.actorUserId,
    currency: normalized.currency,
    sourceHash,
    metadata,
    payload,
  };
}

function toLinePayload(line: NormalizedManualAdjustmentLine): ManualAdjustmentJournalLinePayload {
  return {
    accountCode: line.accountCode,
    direction: line.direction,
    amount: line.amount,
    caseId: line.caseId,
    clientId: line.clientId,
    caseClientId: line.caseClientId,
  };
}

function validateBuiltDraft(draftResult: ReturnType<typeof buildAccountingJournal>): ValidatedJournalEntryDraft {
  if (!draftResult.ok) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_DRAFT_INVALID',
      message: 'Manual accounting journal adjustment draft could not be built.',
      errors: draftResult.errors,
    });
  }

  const validation = validateJournalDraft(draftResult.draft);
  if (!validation.ok) {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_DRAFT_INVALID',
      message: 'Manual accounting journal adjustment draft could not be validated.',
      errors: validation.errors,
    });
  }

  return validation.draft;
}

function requireTrimmed(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException({
      code: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_INVALID_INPUT',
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

function writerFailureToException(errors: ReadonlyArray<JournalWriterError>): Error {
  const first = errors[0];
  const code = first?.code ?? 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_WRITE_FAILED';
  const message = first?.message ?? 'Manual accounting journal adjustment could not be written.';

  if (code === 'TENANT_MISMATCH') {
    return new ForbiddenException({ code, message, errors });
  }

  return new ConflictException({ code, message, errors });
}
