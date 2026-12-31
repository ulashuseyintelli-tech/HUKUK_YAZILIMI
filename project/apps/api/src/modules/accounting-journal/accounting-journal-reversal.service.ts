import { ConflictException, ForbiddenException, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { type OfficeApprovalRequest, Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import {
  assertLedgerCorrectionCurrent, JOURNAL_ENTRY_REVERSAL_ACTION_CODE, JOURNAL_ENTRY_REVERSAL_TARGET_TYPE, ledgerCorrectionKey, ledgerCorrectionUnavailable,
  requireRequesterAuthority,
} from '../office-approval/ledger-correction-approval';
import { approvalRequestedMessage } from '../office-approval/office-approval-blocked-reason';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { lockExecutionActorRows } from '../office-approval/office-approval-execution-authority';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { isOfficeAdminCapacity, capacityFromUser } from '../policy-engine/effective-permission-mapping';
import { PrismaService } from '../../prisma/prisma.service';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { assertClientFinanceOfRecordInTx } from '../work-scope-permission/client-finance-scope.guard';
import { assertJournalFinanceVisible, hiddenJournalReferences, isHiddenJournalReference } from './accounting-journal-case-scope';
import { JOURNAL_APPROVAL_AUTHORIZATION_MODE, type JournalCorrectionIntent, journalDisplay, requireJournalEvidence } from './accounting-journal-correction';
import {
  assertReversibleSnapshot, type NormalizedReverseInput, normalizeReverseInput, ORIGINAL_JOURNAL_ENTRY_SELECT, originalNotFound, type OriginalJournalEntry,
  reverseAccountingJournalEntryInTransaction,
} from './accounting-journal-reversal-entry';
import { AccountingJournalWriterService } from './accounting-journal.writer';

export interface RequestJournalReversalInput {
  reason: string;
  /** Dayanak evrakın dosyası ve kimliği. */
  caseId: string;
  evidenceRef: string;
}

export interface JournalApprovalRequestedResult {
  status: 'PENDING_APPROVAL';
  officeApprovalRequestId: string;
  message: string;
}

interface JournalReversalIntent extends JournalCorrectionIntent {
  readonly journalEntryId: string;
}

/**
 * Genel ters kayıt (owner kararı S16-A, 31.12.2026): yalnız ELLE yazılmış, daha önce terslenmemiş fiş; belge ve ikinci kişinin onayıyla.
 * Bir işlemden doğan fiş (tahsilat, dağıtım, ödeme, mahsup, masraf) burada reddedilir: tek başına terslenen fiş, işlemin kendi iptaliyle
 * birlikte kasayı ikinci kez oynatırdı. Kaynağın kendi iptali `accounting-journal-reversal-entry.ts` yolunu kullanır ve etkilenmez.
 */
@Injectable()
export class AccountingJournalReversalService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly journalWriter: AccountingJournalWriterService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly domainSync?: OfficeApprovalDomainSyncService,
  ) {}

  onModuleInit(): void {
    this.domainSync?.registerLedgerCorrectionHandler(JOURNAL_ENTRY_REVERSAL_ACTION_CODE, (tx, req) => this.apply(tx, req));
  }

  /** Ters kayıt TALEBİ; yevmiye yazmaz. Çağrıldığı yer: AccountingJournalReversalController.reverseEntry. */
  async reverseEntry(tenantId: string, actorUserId: string, originalJournalEntryId: string, input: RequestJournalReversalInput): Promise<JournalApprovalRequestedResult> {
    const normalized = normalizeReverseInput(tenantId, actorUserId, originalJournalEntryId, input);
    await this.assertOfficeAdmin(normalized.tenantId, normalized.actorUserId);
    const scope = requireCaseViewScope(this.caseViewScope);
    await this.assertOriginalVisible(scope, normalized.tenantId, normalized.actorUserId, normalized.originalJournalEntryId);

    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceOfRecordInTx(tx, normalized.tenantId, normalized.actorUserId, 'accountingJournalEntry', normalized.originalJournalEntryId); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      await lockExecutionActorRows(tx, normalized.actorUserId);
      await this.assertOfficeAdmin(normalized.tenantId, normalized.actorUserId, tx); // rütbe, kapıdan sonra düşürüldüyse burada görülür
      const intent = await this.prepare(tx, scope, normalized, input.caseId);
      if (!this.officeApproval) throw ledgerCorrectionUnavailable();
      const targetRef = normalized.originalJournalEntryId;
      const request = await this.officeApproval.createPendingRequestInTransaction({
        tenantId: normalized.tenantId, actionCode: JOURNAL_ENTRY_REVERSAL_ACTION_CODE, targetType: JOURNAL_ENTRY_REVERSAL_TARGET_TYPE, targetRef,
        requesterUserId: normalized.actorUserId, savedIntent: intent, reason: normalized.reason,
        idempotencyKey: ledgerCorrectionKey(JOURNAL_ENTRY_REVERSAL_ACTION_CODE, targetRef, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, message: approvalRequestedMessage(request) };
    });
  }

  /** İkinci kişinin kararı: talepteki denetimler yinelenir, ters fiş karar işleminde yazılır. Fırlatırsa karar da geri alınır. */
  private async apply(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as JournalReversalIntent;
    const { tenantId, requesterUserId: userId } = req;
    if (saved.journalEntryId !== req.targetRef) throw ledgerCorrectionUnavailable();
    const scope = requireCaseViewScope(this.caseViewScope);
    await requireRequesterAuthority(async () => {
      await this.assertOfficeAdmin(tenantId, userId, tx);
      await this.assertOriginalVisible(scope, tenantId, userId, saved.journalEntryId, tx);
    });
    const normalized = normalizeReverseInput(tenantId, userId, saved.journalEntryId, { reason: saved.reason, evidenceRef: saved.documentId });
    assertLedgerCorrectionCurrent(req, await this.prepare(tx, scope, normalized, saved.caseId));
    const approval = { authorizationMode: JOURNAL_APPROVAL_AUTHORIZATION_MODE, evidenceCaseId: saved.caseId, officeApprovalRequestId: req.id, approvedById: req.approverUserId };
    const written = await reverseAccountingJournalEntryInTransaction(tx, this.journalWriter, tenantId, userId, saved.journalEntryId, {
      reason: saved.reason, evidenceRef: saved.documentId, approval,
    });
    if (written.status !== 'CREATED') throw alreadyReversed(); // eşzamanlı ikinci onay
    await this.audit.logInTransaction(tx, {
      tenantId, userId, action: 'ACCOUNTING_JOURNAL_ENTRY_REVERSED', entityType: 'AccountingJournalEntry', entityId: written.reversalJournalEntryId,
      metadata: {
        ...approval, sourceName: 'accounting-journal-generic-reversal', originalJournalEntryId: written.originalJournalEntryId,
        reversalJournalEntryId: written.reversalJournalEntryId, idempotencyKey: written.idempotencyKey, sourceVersion: written.sourceVersion,
        reason: saved.reason, evidenceRef: saved.documentId, lineCount: written.lineCount, currency: written.originalCurrency,
      },
    });
  }

  /** Talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. Görünürlük ve mali izin denetiminden SONRA çağrılır. */
  private async prepare(tx: Prisma.TransactionClient, scope: CaseViewScopeService | undefined, input: NormalizedReverseInput, caseId: string): Promise<JournalReversalIntent> {
    const { tenantId, actorUserId: userId, originalJournalEntryId: journalEntryId, reason } = input;
    const original = await tx.accountingJournalEntry.findFirst({ where: { id: journalEntryId, tenantId }, select: ORIGINAL_JOURNAL_ENTRY_SELECT });
    if (!original) throw originalNotFound();
    assertManualEntry(original);
    assertReversibleSnapshot(original);
    if (original.reversedByEntry) throw alreadyReversed();
    const document = await requireJournalEvidence(tx, scope, { tenantId, userId, caseId, evidenceRef: input.evidenceRef ?? '' }, original.lines);
    const lines = original.lines.map((line) => ({
      accountCode: line.accountCode, direction: line.direction === 'DEBIT' ? ('CREDIT' as const) : ('DEBIT' as const), amount: line.amount.toFixed(2),
      caseId: line.caseId, clientId: line.clientId, caseClientId: line.caseClientId,
    }));
    const amount = original.lines.filter((line) => line.direction === 'DEBIT').reduce((sum, line) => sum.plus(line.amount), new Prisma.Decimal(0));
    return {
      version: 'JOURNAL_ENTRY_REVERSAL_V1', caseId, journalEntryId, amount: amount.toFixed(2), currency: original.currency, reason, documentId: document.id, lines,
      display: await journalDisplay(tx, tenantId, document.title, lines),
    };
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
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const original = await db.accountingJournalEntry.findFirst({
      where: { id: originalJournalEntryId, tenantId },
      select: { caseId: true, lines: { select: { caseId: true, clientId: true, caseClientId: true } } },
    });
    if (!original) return;
    const references = [{ caseId: original.caseId, clientId: null, caseClientId: null }, ...original.lines];
    const hidden = await hiddenJournalReferences(db, scope, tenantId, actorUserId, references);
    if (hidden && references.some((reference) => isHiddenJournalReference(hidden, reference))) {
      // Soru 17 (B): uç kapısı olmayan kayda izni eksik kişide 403 verir; kapsam dışı kayıt da aynı yanıtı alır.
      await assertClientFinanceVisible(db, tenantId, actorUserId, { office: true });
      throw originalNotFound();
    }
    await assertJournalFinanceVisible(db, tenantId, actorUserId, references);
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

const COLLECTION_SOURCES: ReadonlySet<string> = new Set(['COLLECTION', 'COLLECTION_DISPOSITION_LINE', 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION']);

/** Kaynağı olan fiş tek başına terslenmez. Masraf ödemesinin kodu ve iletisi owner kararı 27.12.2026 (soru 80) gereği ayrıdır. */
function assertManualEntry(original: OriginalJournalEntry): void {
  if (original.sourceType === 'ACCOUNTING_JOURNAL_ENTRY') return;
  if (original.sourceType === 'EXPENSE_PAYMENT') {
    throw new ConflictException({
      code: 'ACCOUNTING_JOURNAL_REVERSAL_EXPENSE_PAYMENT',
      message: 'Masraf ödemesinin kaydı buradan ters çevrilemez. Dosyadaki masraf talebinin "Ödeme düzeltme kaydı" bölümünden dayanak evrak ve ikinci kişinin onayıyla düzeltilir.',
    });
  }
  throw new ConflictException({
    code: 'ACCOUNTING_JOURNAL_REVERSAL_SOURCE_OWNED',
    message: COLLECTION_SOURCES.has(original.sourceType)
      ? 'Tahsilat ve dağıtım fişi buradan ters çevrilemez; tahsilat iptal edildiğinde fişleri kendiliğinden kapanır. Kayıt yapılmadı.'
      : 'Bu fiş bir işlemden doğdu; yalnız fişi ters çevirmek işlemle muhasebeyi birbirinden ayırır. Düzeltme işlemin kendisi üzerinden yapılmalıdır. Kayıt yapılmadı.',
  });
}

const alreadyReversed = () => new ConflictException({
  code: 'ACCOUNTING_JOURNAL_REVERSAL_ALREADY_REVERSED', message: 'Bu fiş daha önce ters çevrildi. İkinci ters kayıt yapılmadı.',
});
