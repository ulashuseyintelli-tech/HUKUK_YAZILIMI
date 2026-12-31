import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma, type OfficeApprovalRequest } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { assertCaseBalanceExpensesVisible } from '../client-settlement/expense-visibility';
import { lockCaseOwnership, type AdvanceAccount, type CaseOwnership } from '../client-statement/client-statement-case-ownership';
import {
  ADVANCE_DIFFERENCE_ACTION_CODE, ADVANCE_DIFFERENCE_TARGET_TYPE, ADVANCE_OFFSET_SPLIT_ACTION_CODE, assertLedgerCorrectionCurrent,
  BALANCE_LEDGER_OWNER_TARGET_TYPE, ledgerCorrectionKey, ledgerCorrectionUnavailable, OFFICE_LOSS_ACTION_CODE,
  requireRequesterAuthority, type LedgerCorrectionIntent,
} from '../office-approval/ledger-correction-approval';
import { approvalRequestedMessage } from '../office-approval/office-approval-blocked-reason';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { MONEY_TEXT, type RecordBalanceDifferenceDto, type RecordOfficeLossDto, type SplitAdvanceOffsetDto } from './advance-correction.dto';
import { requireAdvanceEvidence, requireNamedEvidence } from './advance-evidence';
import { addedMovementImpact, addedMovementOthersNote, AdvanceLedgerCurrencyException, lockCaseAdvance, ownerChangeNote, type OwnerChangeImpact } from './advance-sufficiency';
import { advanceClientNames, assertAdvanceActor, correctableClient, requireDetachedPeriod } from './balance-ledger-owner';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import { readCaseAdvance } from './case-advance-reader';

export const BALANCE_DIFFERENCE_SOURCE = 'balance_difference';

interface DifferenceIntent extends LedgerCorrectionIntent {
  readonly clientId: string;
  readonly amount: string;
  readonly reason: string;
  readonly documentId: string;
}

interface OfficeLossIntent extends LedgerCorrectionIntent {
  readonly amount: string;
  readonly currency: string;
  readonly differenceBefore: string;
  readonly differenceAfter: string;
  readonly reason: string;
  readonly documentId: string;
}

interface SplitIntent extends LedgerCorrectionIntent {
  readonly balanceLedgerId: string;
  readonly closedAmount: string;
  readonly freeAmount: string;
  readonly reason: string;
  readonly documentId: string;
  readonly clientNamedInDocument: boolean;
  readonly supportingDocumentId: string | null;
}

const notSplittable = () => new ConflictException({
  code: 'ADVANCE_OFFSET_NOT_SPLITTABLE',
  message: 'Bu hareket ayrılamaz: tahsilat dağıtımından gelen avans mahsubu değil, daha önce ayrılmış ya da dağıtımın tahsilatı iptal edilmiş.',
});

/**
 * Avans defterinin belgeli, gerekçeli ve iki kişi onaylı düzeltmeleri (owner kararı 27.12.2026). Talep hiçbir mali kayıt yazmaz; onay
 * mevcut motordan (`OfficeApprovalService` → `OfficeApprovalDomainSyncService`) geçer ve kayıt karar işleminin içinde yazılır.
 *
 * Soru 64 (A): bakiye hareketlerin toplamından düşükse fark, belgenin gösterdiği müvekkile yeni bir `ADJUST` satırıyla yazılır. Eski
 * satır ve `CaseBalance.balance` DEĞİŞMEZ: satır toplamı bakiyeye eşitlenir, herkesi sınırlayan sahipsiz eksik kalkar. Fark kendiliğinden
 * bölünmez. Bakiye toplamdan yüksekse kapalıdır: kaynağı bilinmeyen para kimsenin avansına yazılmaz.
 *
 * Soru 12 (A): dağıtımın avans mahsubu "borç kapattı" / "serbest avans" diye ayrılır (`AdvanceOffsetSplit`, satır başına tek kayıt).
 * Mahsup satırı ekstrede zaten sayılıdır: yeni defter satırı yazılmaz, serbest kısım `CaseBalance.balance` tutarına bir kez eklenir.
 *
 * S33 (A), owner kararı 31.12.2026: aynı eksiği büro üstlenebilir (`OfficeLoss`). Hiçbir müvekkile hareket ya da ekstre satırı yazılmaz;
 * üstlenilen tutar `CaseBalance.balance` tutarına eklenir ve bakiye hareketlerin toplamına yaklaşır. Hiçbir fark kendiliğinden kapanmaz,
 * fazla bakiye burada da kapalıdır. Yevmiyede büro zararı hesabı yoktur: fiş kendiliğinden yazılmaz.
 */
@Injectable()
export class AdvanceCorrectionService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly domainSync?: OfficeApprovalDomainSyncService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  onModuleInit(): void {
    this.domainSync?.registerLedgerCorrectionHandler(ADVANCE_DIFFERENCE_ACTION_CODE, (tx, req) => this.applyDifference(tx, req));
    this.domainSync?.registerLedgerCorrectionHandler(OFFICE_LOSS_ACTION_CODE, (tx, req) => this.applyOfficeLoss(tx, req));
    this.domainSync?.registerLedgerCorrectionHandler(ADVANCE_OFFSET_SPLIT_ACTION_CODE, (tx, req) => this.applySplit(tx, req));
  }

  /** Kayıt yazmaz, talep açmaz. Caller: CaseBalanceController.previewDifference. */
  async previewDifference(tenantId: string, caseId: string, clientId: unknown, amount: unknown, userId: string) {
    if (limited) throw readOnlyRefusal();
    await assertAdvanceActor(this.prisma, tenantId, userId);
    const { impact, names, othersNote, account } = await this.difference(this.prisma, tenantId, caseId, clientId, amount);
    return {
      currency: account.currency, clients: [{ ...impact, name: names.get(impact.clientId)! }], ...(othersNote ? { othersNote } : {}),
      note: [ownerChangeNote([impact], names, account.currency), othersNote].filter(Boolean).join(' '),
    };
  }

  /** Caller: CaseBalanceController.requestDifference → POST /cases/:caseId/balance/difference. */
  async requestDifference(tenantId: string, caseId: string, dto: RecordBalanceDifferenceDto, userId: string) {
    if (limited) throw readOnlyRefusal();
    if (!this.officeApproval) throw ledgerCorrectionUnavailable();
    const officeApproval = this.officeApproval;
    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      const { intent, account, note } = await this.prepareDifference(tx, tenantId, caseId, dto, userId);
      const request = await officeApproval.createPendingRequestInTransaction({
        tenantId, actionCode: ADVANCE_DIFFERENCE_ACTION_CODE, targetType: ADVANCE_DIFFERENCE_TARGET_TYPE, targetRef: account.id, requesterUserId: userId,
        savedIntent: intent, reason: dto.reason, idempotencyKey: ledgerCorrectionKey(ADVANCE_DIFFERENCE_ACTION_CODE, account.id, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, message: `${note} ${approvalRequestedMessage(request)}` };
    });
  }

  private async applyDifference(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as DifferenceIntent;
    const { tenantId, requesterUserId: userId } = req;
    await this.requireRequester(tx, tenantId, userId, saved.caseId);
    const { intent, account, createdAt } = await this.prepareDifference(tx, tenantId, saved.caseId, {
      clientId: saved.clientId, amount: saved.amount, reason: saved.reason, documentRef: saved.documentId,
    }, userId);
    assertLedgerCorrectionCurrent(req, intent);
    if (account.id !== req.targetRef) throw ledgerCorrectionUnavailable();
    const row = await tx.balanceLedger.create({
      data: {
        tenantId, caseBalanceId: account.id, type: 'ADJUST', amount: new Prisma.Decimal(intent.amount).negated(), currency: account.currency,
        source: BALANCE_DIFFERENCE_SOURCE, postingKey: `balance-difference|${req.id}`, description: 'Avans bakiyesi farkının belgeli düzeltmesi',
        createdById: userId, createdAt,
        owners: { create: { clientId: intent.clientId, basis: 'DOCUMENTED', reason: intent.reason, documentRef: intent.documentId, createdById: userId, createdAt } },
      },
    });
    await this.audit.logInTransaction(tx, {
      tenantId, userId, action: 'ADVANCE_BALANCE_DIFFERENCE_RECORDED', entityType: 'BalanceLedger', entityId: row.id,
      description: 'Hareketlerle açıklanamayan avans bakiyesi farkı belgeyle kaydedildi',
      metadata: {
        caseId: intent.caseId, clientId: intent.clientId, amount: intent.amount, currency: account.currency, differenceBefore: intent.differenceBefore as string,
        reason: intent.reason, documentRef: intent.documentId, impact: intent.impact as Prisma.InputJsonValue, officeApprovalRequestId: req.id, approvedById: req.approverUserId,
      } as Prisma.InputJsonObject,
    });
  }

  /** Farkın kilitleri ve denetimleri; talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. */
  private async prepareDifference(tx: Prisma.TransactionClient, tenantId: string, caseId: string, dto: RecordBalanceDifferenceDto, userId: string) {
    await assertAdvanceActor(tx, tenantId, userId);
    // Sıra sahip atamasıyla aynıdır: dosyanın sahip kilidi → avans kilidi → hesap satırı (load).
    const createdAt = await lockCaseOwnership(tx, tenantId, caseId);
    await lockCaseAdvance(tx, tenantId, caseId);
    const { account, before, amount, clientId, detached, impact, names, othersNote } = await this.difference(tx, tenantId, caseId, dto.clientId, dto.amount);
    if (detached) requireDetachedPeriod(dto.reason);
    const document = await requireAdvanceEvidence(tx, { tenantId, caseId, userId, clientIds: [clientId] }, dto.documentRef);
    const intent: DifferenceIntent = {
      version: 'ADVANCE_BALANCE_DIFFERENCE_V1', caseId, clientId, detached, amount: amount.toFixed(2), currency: account.currency,
      differenceBefore: before.toFixed(2), differenceAfter: before.plus(amount).toFixed(2), impact: [impact], reason: dto.reason, documentId: document.id,
      display: { clientName: names.get(clientId)!, documentTitle: document.title },
    };
    return { intent, account, createdAt, note: [ownerChangeNote([impact], names, account.currency), othersNote].filter(Boolean).join(' ') };
  }

  /** Bugünkü fark, düzeltilebilir tutar ve seçilen müvekkile etkisi; yalnız okur. */
  private async difference(db: Prisma.TransactionClient, tenantId: string, caseId: string, selected: unknown, text: unknown) {
    const { account, ownership } = await this.load(db, tenantId, caseId);
    const { clientId, detached } = correctableClient(ownership, selected);
    const { before, amount } = this.shortfall(ownership, account, text);
    const impact: OwnerChangeImpact = addedMovementImpact(ownership, clientId, amount.negated(), account);
    const names = await advanceClientNames(db, tenantId, [clientId]);
    return { account, before, amount, clientId, detached, impact, names, othersNote: addedMovementOthersNote(ownership, clientId, amount.negated(), account) };
  }

  /** Düzeltilebilir eksik ve istenen tutar. Callers: difference() (müvekkile yazılan fark), prepareOfficeLoss() (büronun üstlendiği fark). */
  private shortfall(ownership: CaseOwnership, account: AdvanceAccount, text: unknown): { before: Prisma.Decimal; amount: Prisma.Decimal } {
    const before = ownership.balanceDifference(account);
    if (!before) {
      throw new AdvanceLedgerCurrencyException({
        code: 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT',
        message: 'Eski bir avans hareketinin para birimi hesabınkinden farklı; bakiye farkı hesaplanamadı ve düzeltme yapılamadı.',
      });
    }
    if (before.isZero()) {
      throw new ConflictException({ code: 'ADVANCE_DIFFERENCE_NONE', message: 'Dosyanın avans bakiyesi kayıtlı hareketlerin toplamına eşit; düzeltilecek fark yok.' });
    }
    if (before.gt(0)) {
      throw new ConflictException({
        code: 'ADVANCE_DIFFERENCE_SURPLUS',
        message: 'Dosyanın avans bakiyesi kayıtlı hareketlerin toplamından yüksek. Kaynağı bilinmeyen fazla tutar hiçbir müvekkilin avansına yazılamaz; önce eksik avans kaydını belgesiyle bulun.',
      });
    }
    const amount = typeof text === 'string' && MONEY_TEXT.test(text) ? new Prisma.Decimal(text) : null;
    if (!amount || amount.lte(0) || amount.gt(before.abs())) {
      throw new BadRequestException({ code: 'ADVANCE_DIFFERENCE_AMOUNT_INVALID', message: 'Düzeltme tutarı sıfırdan büyük olmalı ve bugünkü farkı aşmamalıdır. Kayıt yapılmadı.' });
    }
    return { before, amount };
  }

  /** Caller: CaseBalanceController.requestOfficeLoss → POST /cases/:caseId/balance/office-loss. */
  async requestOfficeLoss(tenantId: string, caseId: string, dto: RecordOfficeLossDto, userId: string) {
    if (limited) throw readOnlyRefusal();
    if (!this.officeApproval) throw ledgerCorrectionUnavailable();
    const officeApproval = this.officeApproval;
    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } });
      const { intent, account } = await this.prepareOfficeLoss(tx, tenantId, caseId, dto, userId);
      const request = await officeApproval.createPendingRequestInTransaction({
        tenantId, actionCode: OFFICE_LOSS_ACTION_CODE, targetType: ADVANCE_DIFFERENCE_TARGET_TYPE, targetRef: account.id, requesterUserId: userId,
        savedIntent: intent, reason: dto.reason, idempotencyKey: ledgerCorrectionKey(OFFICE_LOSS_ACTION_CODE, account.id, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, message: approvalRequestedMessage(request) };
    });
  }

  private async applyOfficeLoss(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as OfficeLossIntent;
    const { tenantId, requesterUserId: userId } = req;
    await this.requireRequester(tx, tenantId, userId, saved.caseId);
    const { intent, account, createdAt } = await this.prepareOfficeLoss(tx, tenantId, saved.caseId, {
      amount: saved.amount, reason: saved.reason, documentRef: saved.documentId,
    }, userId);
    assertLedgerCorrectionCurrent(req, intent);
    if (account.id !== req.targetRef) throw ledgerCorrectionUnavailable();
    const loss = await tx.officeLoss.create({
      data: {
        tenantId, caseId: intent.caseId, amount: intent.amount, currency: intent.currency, differenceBefore: intent.differenceBefore, reason: intent.reason,
        documentRef: intent.documentId, approvalRequestId: req.id, createdById: userId, approvedById: req.approverUserId!, createdAt,
      },
    });
    await tx.caseBalance.update({ where: { id: account.id }, data: { balance: { increment: new Prisma.Decimal(intent.amount) } } });
    await this.audit.logInTransaction(tx, {
      tenantId, userId, action: 'OFFICE_LOSS_RECORDED', entityType: 'OfficeLoss', entityId: loss.id,
      description: 'Hareketlerle açıklanamayan avans eksiği büro zararı olarak kaydedildi',
      metadata: {
        caseId: intent.caseId, amount: intent.amount, currency: intent.currency, differenceBefore: intent.differenceBefore, differenceAfter: intent.differenceAfter,
        reason: intent.reason, documentRef: intent.documentId, officeApprovalRequestId: req.id, approvedById: req.approverUserId,
      },
    });
  }

  /** Büro zararının kilitleri ve denetimleri; talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. */
  private async prepareOfficeLoss(tx: Prisma.TransactionClient, tenantId: string, caseId: string, dto: RecordOfficeLossDto, userId: string) {
    await assertAdvanceActor(tx, tenantId, userId);
    const createdAt = await lockCaseOwnership(tx, tenantId, caseId);
    await lockCaseAdvance(tx, tenantId, caseId);
    const { account, ownership } = await this.load(tx, tenantId, caseId);
    const { before, amount } = this.shortfall(ownership, account, dto.amount);
    const document = await requireAdvanceEvidence(tx, { tenantId, caseId, userId }, dto.documentRef);
    const intent: OfficeLossIntent = {
      version: 'OFFICE_LOSS_V1', caseId, amount: amount.toFixed(2), currency: account.currency, differenceBefore: before.toFixed(2),
      differenceAfter: before.plus(amount).toFixed(2), reason: dto.reason, documentId: document.id, display: { documentTitle: document.title },
    };
    return { intent, account, createdAt };
  }

  /** Kayıt yazmaz, talep açmaz. Caller: CaseBalanceController.previewOffsetSplit. */
  async previewOffsetSplit(tenantId: string, caseId: string, ledgerId: string, freeAmount: unknown, userId: string) {
    if (limited) throw readOnlyRefusal();
    await assertAdvanceActor(this.prisma, tenantId, userId);
    const { account, ownership, movement, clientId } = await this.offset(this.prisma, tenantId, caseId, ledgerId);
    const free = typeof freeAmount === 'string' && MONEY_TEXT.test(freeAmount) ? new Prisma.Decimal(freeAmount) : null;
    if (!free || free.gt(movement.amount)) throw this.splitTotalInvalid();
    const { impact, names } = await this.freeImpact(this.prisma, tenantId, ownership, clientId, free, account);
    return { currency: account.currency, clients: [{ ...impact, name: names.get(clientId)! }], note: ownerChangeNote([impact], names, account.currency) };
  }

  /** Caller: CaseBalanceController.requestOffsetSplit → POST /cases/:caseId/balance/ledger/:ledgerId/offset-split. */
  async requestOffsetSplit(tenantId: string, caseId: string, ledgerId: string, dto: SplitAdvanceOffsetDto, userId: string) {
    if (limited) throw readOnlyRefusal();
    if (!this.officeApproval) throw ledgerCorrectionUnavailable();
    const officeApproval = this.officeApproval;
    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      const { intent, note } = await this.prepareSplit(tx, tenantId, caseId, ledgerId, dto, userId);
      const request = await officeApproval.createPendingRequestInTransaction({
        tenantId, actionCode: ADVANCE_OFFSET_SPLIT_ACTION_CODE, targetType: BALANCE_LEDGER_OWNER_TARGET_TYPE, targetRef: ledgerId, requesterUserId: userId,
        savedIntent: intent, reason: dto.reason, idempotencyKey: ledgerCorrectionKey(ADVANCE_OFFSET_SPLIT_ACTION_CODE, ledgerId, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, message: `${note} ${approvalRequestedMessage(request)}` };
    });
  }

  private async applySplit(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as SplitIntent;
    const { tenantId, targetRef: ledgerId, requesterUserId: userId } = req;
    await this.requireRequester(tx, tenantId, userId, saved.caseId);
    const { intent, account, createdAt } = await this.prepareSplit(tx, tenantId, saved.caseId, ledgerId, {
      closedAmount: saved.closedAmount, freeAmount: saved.freeAmount, reason: saved.reason, documentRef: saved.documentId,
      clientNamedInDocument: saved.clientNamedInDocument, supportingDocumentRef: saved.supportingDocumentId ?? undefined,
    }, userId);
    assertLedgerCorrectionCurrent(req, intent);
    const split = await tx.advanceOffsetSplit.create({
      data: {
        tenantId, balanceLedgerId: ledgerId, closedAmount: intent.closedAmount, freeAmount: intent.freeAmount, reason: intent.reason, documentRef: intent.documentId,
        clientNamedInDocument: intent.clientNamedInDocument, supportingDocumentRef: intent.supportingDocumentId, approvalRequestId: req.id,
        createdById: userId, approvedById: req.approverUserId!, createdAt,
      },
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw notSplittable();
      throw error;
    });
    await tx.caseBalance.update({ where: { id: account.id }, data: { balance: { increment: new Prisma.Decimal(intent.freeAmount) } } });
    await this.audit.logInTransaction(tx, {
      tenantId, userId, action: 'ADVANCE_OFFSET_SPLIT_RECORDED', entityType: 'AdvanceOffsetSplit', entityId: split.id,
      description: 'Tahsilat dağıtımındaki avans mahsubu belgeyle ayrıldı',
      metadata: {
        caseId: intent.caseId, balanceLedgerId: ledgerId, clientId: intent.clientId as string, closedAmount: intent.closedAmount, freeAmount: intent.freeAmount,
        currency: account.currency, reason: intent.reason, documentRef: intent.documentId, clientNamedInDocument: intent.clientNamedInDocument,
        supportingDocumentRef: intent.supportingDocumentId, impact: intent.impact as Prisma.InputJsonValue, officeApprovalRequestId: req.id, approvedById: req.approverUserId,
      } as Prisma.InputJsonObject,
    });
  }

  /** Ayrımın kilitleri ve denetimleri; talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. */
  private async prepareSplit(tx: Prisma.TransactionClient, tenantId: string, caseId: string, ledgerId: string, dto: SplitAdvanceOffsetDto, userId: string) {
    await assertAdvanceActor(tx, tenantId, userId);
    const createdAt = await lockCaseOwnership(tx, tenantId, caseId);
    await lockCaseAdvance(tx, tenantId, caseId);
    const { account, ownership, movement, clientId, detached } = await this.offset(tx, tenantId, caseId, ledgerId);
    const closed = new Prisma.Decimal(dto.closedAmount);
    const free = new Prisma.Decimal(dto.freeAmount);
    if (!closed.plus(free).eq(movement.amount)) throw this.splitTotalInvalid();
    if (detached) requireDetachedPeriod(dto.reason);
    const { document, supporting } = await requireNamedEvidence(tx, { tenantId, caseId, userId, clientIds: [clientId] }, dto);
    const { impact, names } = await this.freeImpact(tx, tenantId, ownership, clientId, free, account);
    const intent: SplitIntent = {
      version: 'ADVANCE_OFFSET_SPLIT_V1', caseId, balanceLedgerId: ledgerId, clientId, detached, amount: movement.amount.toFixed(2), closedAmount: closed.toFixed(2),
      freeAmount: free.toFixed(2), currency: account.currency, movementDate: movement.createdAt.toISOString(), impact: [impact], reason: dto.reason, documentId: document.id,
      clientNamedInDocument: dto.clientNamedInDocument === true, supportingDocumentId: supporting?.id ?? null,
      display: { clientName: names.get(clientId)!, documentTitle: document.title, supportingDocumentTitle: supporting?.title ?? null },
    };
    return { intent, account, createdAt, note: ownerChangeNote([impact], names, account.currency) };
  }

  private splitTotalInvalid() {
    return new BadRequestException({ code: 'ADVANCE_OFFSET_SPLIT_TOTAL_INVALID', message: '"Borç kapattı" ve "serbest avans" tutarlarının toplamı mahsup tutarına eşit olmalıdır. Kayıt yapılmadı.' });
  }

  /** Serbest kısım hem müvekkilin avansına hem hesap bakiyesine girer; öteki müvekkillerin avansı değişmez. */
  private async freeImpact(db: Prisma.TransactionClient, tenantId: string, ownership: CaseOwnership, clientId: string, free: Prisma.Decimal, account: AdvanceAccount) {
    const impact = addedMovementImpact(ownership, clientId, free, account, { ...account, balance: new Prisma.Decimal(account.balance).plus(free) });
    return { impact, names: await advanceClientNames(db, tenantId, [clientId]) };
  }

  /** Ayrılabilir mahsup ve müvekkili; yalnız okur. */
  private async offset(db: Prisma.TransactionClient, tenantId: string, caseId: string, ledgerId: string) {
    const { account, ownership } = await this.load(db, tenantId, caseId);
    const movement = await db.balanceLedger.findFirst({ where: { id: ledgerId, tenantId, caseBalanceId: account.id }, select: { amount: true, currency: true, createdAt: true } });
    const owner = ownership.ledger.find((row) => row.id === ledgerId);
    if (!movement || !owner) throw new NotFoundException('Avans hareketi bulunamadı');
    if (!ownership.dispositionOffsetIds.has(ledgerId) || ownership.offsetSplits.has(ledgerId) || ownership.voidedOffsetIds.has(ledgerId)) throw notSplittable();
    if (!owner.clientId) {
      throw new ConflictException({ code: 'ADVANCE_OFFSET_OWNER_REQUIRED', message: 'Mahsubun hangi müvekkile ait olduğu belirlenmemiş. Önce "Müvekkili belirle" ile belgeleyin, sonra ayırın.' });
    }
    if (movement.currency !== account.currency) {
      throw new AdvanceLedgerCurrencyException({ code: 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT', message: 'Mahsubun para birimi avans hesabınınkinden farklı; ayrılamadı.' });
    }
    return { account, ownership, movement, clientId: owner.clientId, detached: !ownership.linkedClientIds.has(owner.clientId) };
  }

  /** Onay anında talep edenin yetkisi, dosya ve masraf kapsamı yeniden aranır (sahip atamasıyla aynı kapı). */
  private requireRequester(tx: Prisma.TransactionClient, tenantId: string, userId: string, caseId: string): Promise<void> {
    return requireRequesterAuthority(async () => {
      await assertAdvanceActor(tx, tenantId, userId);
      await requireCaseViewScope(this.caseViewScope)?.assertCaseVisible(tenantId, userId, caseId);
      await assertCaseBalanceExpensesVisible(tx, this.caseViewScope, tenantId, userId, caseId);
    });
  }

  private async load(db: Prisma.TransactionClient, tenantId: string, caseId: string) {
    const { account, ownership } = await readCaseAdvance(db, { tenantId, caseId, lock: db !== this.prisma });
    if (!ownership || !account) throw new NotFoundException('Dosyanın avans hesabı bulunamadı');
    return { account, ownership };
  }
}
