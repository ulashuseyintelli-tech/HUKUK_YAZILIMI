import { recordedCommission } from '../interest-engine/orchestration/negotiable-instrument-rules';
import { withSystemCreation } from '../task/task-history';
import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, Inject, forwardRef, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { dueSyncSourceDueId } from '../case/due-canonical-overlay';
import { ExpenseRequestStatus, ExpenseGateType, Prisma, BalanceLedgerType, type Case, type ClaimItem, type Due, type OfficeApprovalRequest } from '@prisma/client';
import { rateToPercent } from '@shared/types';
import { CaseBalanceService } from '@/modules/case-balance/case-balance.service';
import { advanceClientName } from '@/modules/case-balance/balance-ledger-owner';
import { advanceImpact, advanceImpactNote, advanceInsufficient, lockCaseAdvance, type AdvanceImpact } from '@/modules/case-balance/advance-sufficiency';
import { listAdvanceEvidence, requireAdvanceEvidence } from '@/modules/case-balance/advance-evidence';
import { loadCaseOwnership } from '@/modules/client-statement/client-statement-case-ownership';
import { NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { withdrawPaymentMessage } from '@/modules/client-notification/held-client-message-withdrawal';
import { OfficeService } from '@/modules/office/office.service';
import { ClientSettlementReadService } from '@/modules/client-settlement/client-settlement-read.service';
import { sumOpenReimbursementReservations } from '../client-settlement/reimbursement-reservation';
import { WorkScopePermissionService } from '@/modules/work-scope-permission/work-scope-permission.service';
import { assertCaseExpensesVisible, assertExpenseCaseKnown, expenseCaseLinkWhere, expenseFlagScopeWhere, isExpenseViewScopeEnabled, resolveExpenseViewWhere } from './expense-view-scope';
import { assertClientFinanceVisible, isClientFinanceHidden, type FinanceSubject } from '../work-scope-permission/client-finance-scope';
import { isCaseViewScopeEnabled } from '../case/case-view-scope';
import { CaseViewScopeService } from '../case/case-view-scope.service';
import { ExpenseCalculatorService, CaseData, EXPENSE_SET_TEMPLATES, TARIFF_ITEM_MISSING } from './expense-calculator.service';
import { ExpenseNotificationService } from './expense-notification.service';
import { ExpensePaymentReversalContractService, ExpensePaymentReversalRequestKind } from './expense-payment-reversal-contract.service';
import { lockExpenseRequest } from './expense-request-lock';
import { closeExpenseTasksInTx, syncExpenseTasksWithRemaining } from './expense-task-link';
import { expenseCancelPaymentBlock, isExpenseClosedByOffsetOrReimbursement } from './expense-status-view';
import { EXPENSE_GATE_OPEN_STATUSES } from './expense-gate.service';
import { assertClientObjectScope } from '../client/client-object-scope';
import { capacityFromUser, isOfficeAdminCapacity } from '../policy-engine/effective-permission-mapping';
import { expensePaymentReversalInput } from './expense-payment-reversal-http.dto';
import { assertPaymentNotInFuture, normalizeExpensePayment, type PaymentInput } from './expense-payment-command';
import { OfficeApprovalService } from '@/modules/office-approval/office-approval.service';
import { approvalRequestedMessage } from '@/modules/office-approval/office-approval-blocked-reason';
import {
  assertLedgerCorrectionCurrent, EXPENSE_PAYMENT_CORRECTION_ACTION_CODE, EXPENSE_PAYMENT_CORRECTION_TARGET_TYPE, ledgerCorrectionKey,
  ledgerCorrectionStale, ledgerCorrectionUnavailable, requireRequesterAuthority, type LedgerCorrectionIntent,
} from '@/modules/office-approval/ledger-correction-approval';
import { ExpenseSendApprovalService } from '@/modules/client-notification/expense-send-approval.service';
import { APPROVAL_IDENTITY_UNPROVEN, approvalIdentityUnprovenMessage, findUnresolvedApprovalParties, isSameApprovalIdentity } from '@/common/approval-identity';
import { attachDistributionDecisionView } from './expense-distribution-decision-view';
export type { PaymentInput } from './expense-payment-command';
import {
  AccountingJournalWriterService,
  buildAccountingJournal,
  createCanonicalSourceHash,
  ExpensePaymentJournalSource,
  ExpenseRequestJournalSource,
  ValidatedJournalEntryDraft,
  validateJournalDraft,
  reverseAccountingJournalEntryInTransaction,
} from '@/modules/accounting-journal';

import { findExpenseCatalogEntry, resolveCanonicalExpenseCode } from './expense-item-catalog';
import { feeCaseTypeOfCase } from '@/modules/fee-engine/fee-case-type';
import { turkeyCalendarDate } from '@/common/turkey-calendar';
import { InterestEngineService } from '@/modules/interest-engine/interest-engine.service';
import { casePrincipalInterest, dueToClaimItemInput, unresolvedInterestError } from '@/modules/interest-engine/orchestration/case-principal-interest';
import { toClaimItemInput } from '@/modules/interest-engine/orchestration/claim-item-input';
import { readPolicyHoldClaimItemIds } from '@/modules/interest-engine/orchestration/claim-formation-policy-hold.reader';
import { INTEREST_RATE_UNAVAILABLE_CODE } from '@/modules/interest-engine/rates/interest-rate-unavailable';
import { InterestTypeCode } from '@/modules/interest-engine/types/domain.types';
import { incompleteSuggestionConflictBody, loadIncompleteSuggestion } from '@/modules/cost-package/cost-package-basis';
import { isOfficialTariffItem, staleOfficialItems } from '@/modules/cost-package/cost-package-official-items';
import { loadCasePrincipal, type CasePrincipal } from './case-principal';
import {
  buildExpenseEmailAcceptedOutcome,
  buildExpenseEmailNotResentOutcome,
  buildExpenseEmailNotSentResult,
  buildOpeningExpenseEmailNotSentStatus,
  describeOpeningExpenseEmailFailure,
  EXPENSE_EMAIL_ATTEMPT_ACTIONS,
  openingExpenseEmailReasonOfAuditDetails,
  OpeningExpenseEmailFailure,
  OpeningExpenseEmailReasonCode,
} from './opening-expense-email-outcome';
import {
  readOpeningBasis,
  openingInterestUnavailable,
  openingLinkUnreadable,
  OpeningExpenseAutomationStatus,
  OpeningExpenseBasisDecision,
  OpeningExpenseBasisNotCalculable,
  openingPrincipalGap,
} from './opening-expense-basis';
import { evaluateStageExpenseBasis, stageBasisUnreadable } from './stage-expense-basis';
import { DueCanonicalViewUnsafeError } from '@/modules/case/due-canonical-overlay';
import {
  checkStageExpenseIdempotencyKey,
  decideStageExpenseIdempotency,
  IDEMPOTENCY_KEY_UNSUPPORTED_FOR_OPENING,
  stageExpenseRequestFingerprint,
} from './stage-expense-idempotency';

import { EXPENSE_TARGET_MISSING, EXPENSE_TARGET_REQUIRED, loadExpenseTargetStatus, resolveExpenseTarget } from './expense-target';
import { ClosedCaseAudit, closedCaseExpenseSetNotice, EXPENSE_CLOSED_CASE_REASON_REQUIRED, requireClosedCaseReason } from './expense-closed-case';
import {
  AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE,
  AUTOMATION_EXPENSE_SET_METADATA_KEY,
  AUTOMATION_TRANSITION_NOT_FOUND,
  AutomaticExpenseSetGap,
  AutomaticExpenseSetStatus,
  AutomationExpenseSetMarker,
  readAutomationExpenseSetMarker,
} from './automatic-stage-expense-set';
import { AUTOMATION_IDEMPOTENCY_KEY_PREFIX, fingerprintDueDate, manualExpenseRequestFingerprint, packageExpenseRequestFingerprint } from './user-expense-idempotency';
import { clientOffsetLockKey } from '@/modules/client-settlement/expense-remaining-lock';
import { assertClientFinanceVisibleInTx, assertFinanceDecisionInTx, clientFinanceHiddenInTx, financeApprovers, isStaffSecondFinanceApprover, lockFinanceAuthorityInTx, staffSecondFinanceApproverId } from '../work-scope-permission/second-finance-approver';

/** Dosyanın iptal / feragat edilmemiş asıl alacak kalemleri. <remarks>Çağrıldığı yerler: createStageExpenseSet(), getAutomaticExpenseSetStatus()</remarks> */
const activePrincipalItems = <T extends { itemType: string; status: string }>(items: readonly T[]): T[] =>
  items.filter((item) => item.itemType === 'PRINCIPAL' && !['CANCELLED', 'WAIVED'].includes(item.status));

const OPENING_EXPENSE_ALREADY_CREATED = 'Bu takip için açılış masrafları zaten oluşturulmuş';

/**
 * O-7 (owner D1-A, 2026-11-04) — sunucunun KENDİ ürettiği masraf taleplerinin `createdById` değeri. Yalnız iç çağıranlar
 * yazar: CaseService.runOpeningExpenseAutomation() (dosya açılışı) ve WorkflowEngineService (aşama otomasyonu). HTTP
 * oluşturma uçları `req.user.id` geçirir; DTO'lar `createdById` almaz ve `User.id` cuid'dir → kullanıcı bu değeri seçemez.
 * Bu taleplerde talep eden kişi yoktur: kişi düzeyi öz-onay karşılaştırması uygulanmaz, onaycı yeterliliği yine şarttır.
 */
export const SYSTEM_EXPENSE_REQUESTER = 'system';

/** FINAL R03 F07 K12: talep iptali ile ödeme ters kaydı aynı yetkiyi ister ve AYNI kod + metinle reddedilir. */
const EXPENSE_CORRECTION_FORBIDDEN = {
  code: 'EXPENSE_CORRECTION_FORBIDDEN',
  message: 'Masraf talebini yalnız büro ortağı ya da yöneticisi iptal edebilir ve ödemesini ters kaydedebilir; kayıt değiştirilmedi. İşlemi bir ortaktan ya da yöneticiden isteyin.',
} as const;

/** FINAL R03 F07 K5 (ilk adım): "avukat karşıladı" talebi müvekkil avansına kredi yazar; bu ilk krediyi yalnız ortak / yönetici yazar. */
const EXPENSE_LAWYER_PAID_FORBIDDEN = {
  code: 'EXPENSE_LAWYER_PAID_FORBIDDEN',
  message: 'Avukatın karşıladığı masrafı yalnız büro ortağı ya da yöneticisi kaydedebilir; talep oluşturulmadı. Kaydı bir ortaktan ya da yöneticiden isteyin.',
} as const;

export interface ExpenseItem {
  /** Kanonik katalog kodu veya bilinen legacy alias (create anında kanonik koda çözülür). */
  type: string;
  description: string;
  amount: number;
}

export interface CreateExpenseRequestDto {
  caseId: string;
  clientId?: string;
  items: ExpenseItem[];
  dueDate?: string;
  notes?: string;
  paidByLawyer?: boolean; // Avukat kendisi karşıladı - müvekkilden tahsil edilecek
  closedCaseReason?: string; // Kapalı / arşivdeki dosyada zorunlu gerekçe (FINAL R03 K-EK-07)
}

export interface UpdateExpenseRequestDto {
  items?: ExpenseItem[];
  dueDate?: string;
  notes?: string;
  status?: ExpenseRequestStatus;
}

/**
 * Ters kaydı yazdıran ONAY. Owner kararı 27.12.2026, soru 80 (RET): avans yetse de belge, gerekçe, işlem izi ve ikinci kişi onayı her
 * durumda aranır; bu bilgi olmadan ters kayıt yazan bir yol yoktur. Ters kaydın üst verisine ve denetim izine aynen yazılır.
 */
export interface ApprovedPaymentCorrection extends AdvanceImpact {
  readonly officeApprovalRequestId: string;
  readonly approvedById: string;
  readonly documentId: string;
}

export interface ReversePaymentInput {
  reason: string;
  kind?: ExpensePaymentReversalRequestKind;
  correction: ApprovedPaymentCorrection;
}

export interface ReversePaymentResult {
  status: 'CREATED' | 'REPLAYED';
  expensePaymentReversalId: string;
  expensePaymentId: string;
  expenseRequestId: string;
  originalJournalEntryId: string;
  reversalJournalEntryId: string | null;
  originalBalanceLedgerId: string | null;
  reversalBalanceLedgerId: string | null;
  paidTotal: string | null;
  expenseRequestStatus: ExpenseRequestStatus | null;
}
type JournalableExpenseRequestRow = {
  id: string;
  caseId: string;
  clientId: string;
  totalAmount: Prisma.Decimal | Prisma.Decimal.Value;
  currency: string;
  createdAt: Date | string;
};

type JournalableExpensePaymentRow = {
  id: string;
  expenseRequestId: string;
  amount: Prisma.Decimal | Prisma.Decimal.Value;
  paymentDate: Date | string;
  method: string | null;
  reference: string | null;
  createdAt: Date | string;
};

export interface ExpenseSummary {
  totalRequested: number;
  totalPaid: number;
  /** Ortak kalan toplamı (toplam − ödenen − net mahsup − net iade); `expenseUnpaid` ile aynı hesap (K-EK-06). */
  totalPending: number;
  requestCount: number;
  paidCount: number;
  pendingCount: number;
  /** Açık ve zorunlu (BLOCKING) taleplerin ortak kalan toplamı. */
  blockingUnpaid: number;
  /** Opt-in only: same existing remaining computation, scoped to the explicitly requested currency. */
  expenseUnpaid?: string;
  expenseUnpaidCurrency?: string;
}

/** F06 R03 PR-4 — `GET /expense-requests/case/:caseId/reimbursable` 400 kodları. */
export const EXPENSE_REIMBURSABLE_CURRENCY_INVALID = 'EXPENSE_REIMBURSABLE_CURRENCY_INVALID';
export const EXPENSE_REIMBURSABLE_CASE_CLIENT_INVALID = 'EXPENSE_REIMBURSABLE_CASE_CLIENT_INVALID';

/** F06 R03 PR-4 — iade satırına bağlanabilir masraf talebi (seçici satırı). Tutarlar ondalık dizgedir. */
export interface ReimbursableExpenseCandidate {
  expenseRequestId: string;
  /** Talebin notu; yoksa aşama adı; aşamasız talepte "Manuel Masraf Talebi". */
  description: string;
  stageCode: string | null;
  clientId: string;
  clientName: string;
  currency: string;
  totalAmount: string;
  /** Yeni iade satırına bağlanabilecek en çok tutar: ortak kalan − dağıtıma ayrılan. */
  remaining: string;
  /** Ortak kalan ve kesinleşmemiş dağıtımlara ayrılan tutar; dosya satırı ve ödeme ekranındaki iki sayının aynısı (B02-EK-1). */
  commonRemaining: string;
  reservedForDistribution: string;
  createdAt: string;
}

/** Kolona kuruşu kuruşuna yazılamayan kalem ya da toplam: yuvarlanıp yazılsa talebin toplamı kalemlerinden farklı olurdu. Caller: create(). */
const itemAmountInvalid = (label: string) => new BadRequestException({
  code: 'EXPENSE_ITEM_AMOUNT_INVALID',
  message: `Masraf kalemi tutarı en fazla iki ondalık haneli ve talebin toplamı en çok 9.999.999.999.999,99 olmalıdır (${label}). Kayıt yapılmadı.`,
});

const CORRECTION_APPROVAL_REQUIRED = 'EXPENSE_PAYMENT_CORRECTION_APPROVAL_REQUIRED';
/** Ödemenin neden doğrudan düzeltilemediği: avans yetmiyorsa eski kod, yetiyorsa da belge ve ikinci kişi onayı (soru 80). */
const correctionReason = (impact: AdvanceImpact) => (advanceInsufficient(impact) ? 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE' : CORRECTION_APPROVAL_REQUIRED);

@Injectable()
export class ExpenseRequestService {
  private readonly logger = new Logger(ExpenseRequestService.name);

  constructor(
    private prisma: PrismaService,
    @Inject(forwardRef(() => CaseBalanceService))
    private caseBalanceService: CaseBalanceService,
    private expenseCalculator: ExpenseCalculatorService,
    @Inject(forwardRef(() => ExpenseNotificationService))
    private expenseNotification: ExpenseNotificationService,
    private dispatcher: NotificationDispatcherService,
    private office: OfficeService,
    @Optional()
    private readonly journalWriter: AccountingJournalWriterService = new AccountingJournalWriterService(prisma),
    @Optional()
    private readonly paymentReversalContract: ExpensePaymentReversalContractService = new ExpensePaymentReversalContractService(),
    // F02-B dilim 2: masraf liste/istatistik görünüm kapsamı (bayrak açıkken zorunlu; bkz. viewScopeWhere)
    @Optional()
    private readonly workScope?: WorkScopePermissionService,
    // O-7: dağıtım kararı için genel onaycı yüklemi (isApproverEligibleInTx). Yoksa karar fail-closed reddedilir.
    @Optional()
    private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly sendApproval?: ExpenseSendApprovalService,
    @Optional() @Inject(ClientSettlementReadService) private readonly settlementRead?: ClientSettlementReadService,
    // K-EK-01: yazma kapısının dosya kapsamı kuralı (dosya bayrağı açıkken zorunlu; bkz. caseViewScopeWhere)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Takip öncesi faiz: oran yalnız merkezî kaynaktan; servis yoksa talep oluşturulmaz (tahmini oran yok)
    @Optional() private readonly interestEngine?: InterestEngineService,
  ) {}

  async findAll(tenantId: string, params?: { caseId?: string; clientId?: string; status?: ExpenseRequestStatus }, actorUserId?: string) {
    const where: any = { tenantId };
    if (params?.caseId) where.caseId = params.caseId;
    if (params?.clientId) where.clientId = params.clientId;
    if (params?.status) where.status = params.status;
    const scope = await this.viewScopeWhere(tenantId, actorUserId);
    if (scope) where.AND = [scope];
    // Dosya kimliğiyle sorulan liste: görünmeyen dosya, olmayan dosyayla aynı boş listeyi alır.
    if (params?.caseId) where.AND = [await this.caseListScopeWhere(tenantId, actorUserId)];

    return this.prisma.expenseRequest.findMany({
      where,
      include: {
        case: { select: { id: true, fileNumber: true, executionFileNumber: true } },
        client: { select: { id: true, name: true, displayName: true, phone: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * F02-B dilim 2 (owner 29–30.10.2026, G3) — liste görünüm kapsamı.
   * Müvekkil bazında mali izin (soru 17) her durumda ayrıca süzer. Bayrak (OFFICE_EXPENSE_VIEW_SCOPE_ENABLED) KAPALI → yalnız o süzgeç.
   * AÇIK → `office.expenses.view_all` çözümü: ALLOW (DENY yoksa) → büro geneli; DENY / NONE → varsayılan kapsam
   * (dosya bağı ∪ oluşturan ∪ onaylayan; expenseViewScopeWhere). Aktör kimliği ya da izin servisi yoksa FAIL-CLOSED.
   *
   * @remarks Çağrıldığı yerler: findAll() → GET /expense-requests; readScopeWhere().
   */
  private async viewScopeWhere(tenantId: string, actorUserId?: string): Promise<Prisma.ExpenseRequestWhereInput | null> {
    return resolveExpenseViewWhere(this.prisma, this.workScope as never, tenantId, actorUserId);
  }

  /**
   * F02 P3 tarama S2 (owner kararı 09.11.2026) — masraf görünüm kapsamının OKUMA uçlarına tutarlı uygulanması için satır
   * süzgeci (listeyle aynı kural; `viewScopeWhere`). `null` → süzme yok (bayrak kapalı ya da büro geneli izin).
   * Çağıranlar: ExpenseRequestController okuma uçları (tek kayıt, dosya listesi, kuyruklar).
   */
  async readScopeWhere(tenantId: string, actorUserId?: string): Promise<Prisma.ExpenseRequestWhereInput | null> {
    return this.viewScopeWhere(tenantId, actorUserId);
  }

  /**
   * Dosya kimlikleriyle sorulan okumanın satır süzgeci: masraf bayrağı açıkken masraf kapsamı (S2: okumada o belirleyicidir), kapalıyken
   * dosya görünüm kapsamı. Görünmeyen dosya olmayan dosya gibi satırsızdır. Çağıranlar: findAll, ExpenseRequestController.getCaseBuckets.
   */
  async caseListScopeWhere(tenantId: string, actorUserId?: string): Promise<Prisma.ExpenseRequestWhereInput> {
    const caseScope = isExpenseViewScopeEnabled() ? null : await this.caseViewScopeWhere(tenantId, actorUserId);
    return { AND: [(await this.viewScopeWhere(tenantId, actorUserId)) ?? {}, caseScope ? { case: { tenantId, AND: [caseScope] } } : {}] };
  }

  /**
   * S2 — tek masraf talebi OKUMASI: kapsam dışı talep var olmayan taleple AYNI 404'ü alır (içerik üretilmeden önce).
   * Yazma işlemleri bu kapıyı KULLANMAZ: `assertRequestWritable` (FINAL R03 K-EK-01).
   */
  async assertRequestVisible(tenantId: string, id: string, actorUserId?: string): Promise<void> {
    const scope = await this.viewScopeWhere(tenantId, actorUserId);
    if (!scope) return;
    const visible = await this.prisma.expenseRequest.findFirst({ where: { id, tenantId, AND: [scope] }, select: { id: true } });
    if (!visible) throw new NotFoundException('Masraf talebi bulunamadı');
  }

  /**
   * FINAL R03 K-EK-01 (R03 §3 K-EK-09: "yazma daima dosya kapsamı + işlem yetkisi") — masrafa YAZMANIN ve dosya kimliğiyle sorulan
   * listenin dosya süzgeci. `null` → dosya görünüm bayrağı kapalı ya da büro geneli dosya izni. Kural `CaseViewScopeService`'indir;
   * servis yoksa kapalı-hata. Callers: caseListScopeWhere, requestWriteScopeWhere, assertCaseInWriteScope.
   */
  private async caseViewScopeWhere(tenantId: string, actorUserId?: string): Promise<Prisma.CaseWhereInput | null> {
    if (!isCaseViewScopeEnabled()) return null;
    if (!this.caseViewScope) {
      throw new ForbiddenException({ code: 'CASE_VIEW_SCOPE_UNRESOLVED', message: 'Dosya görünüm kapsamı çözümlenemedi' });
    }
    return this.caseViewScope.scopeWhere(tenantId, actorUserId);
  }

  /**
   * FINAL R03 K-EK-01 — masraf talebine YAZMANIN satır süzgeci: masraf görünüm kapsamı VE dosya görünüm kapsamı, her biri kendi
   * bayrağıyla. Kimse göremediği masrafa yazamaz. Dosyadan çıkarılmış talep sahibi ve dosyayı göremeyen `office.expenses.view_all` izinlisi yazamaz.
   * `null` → süzme yok (iki bayrak da kapalı ya da büro geneli izinler). Bayraklar kapalıyken sorgu yapılmaz.
   */
  private async requestWriteScopeWhere(tenantId: string, actorUserId: string): Promise<Prisma.ExpenseRequestWhereInput | null> {
    const filters: Prisma.ExpenseRequestWhereInput[] = [];
    const expense = await this.viewScopeWhere(tenantId, actorUserId);
    if (expense) filters.push(expense);
    const caseScope = await this.caseViewScopeWhere(tenantId, actorUserId);
    if (caseScope) filters.push({ case: { tenantId, AND: [caseScope] } });
    return filters.length ? { AND: filters } : null;
  }

  /**
   * Yazma işlemlerinin servis içi kapısı: kapsam dışı talep var olmayan taleple AYNI 404'ü alır, hiçbir kayıt yazılmaz.
   * Bayraklar kapalıyken ek sorgu yoktur.
   * Çağıranlar: cancel, recordPayment, assertSendActorScope; ExpenseRequestController.createOverdueTask.
   */
  async assertRequestWritable(tenantId: string, id: string, actorUserId: string): Promise<void> {
    const scope = await this.requestWriteScopeWhere(tenantId, actorUserId);
    if (!scope) return;
    const writable = await this.prisma.expenseRequest.findFirst({ where: { id, tenantId, AND: [scope] }, select: { id: true } });
    if (!writable) throw new NotFoundException('Masraf talebi bulunamadı');
  }

  /**
   * FINAL R03 K-EK-08 — `:id` taşıyan bütün YAZMA rotalarının talep kapısı: talep bu büroda ve aktörün yazma kapsamında
   * (`requestWriteScopeWhere`) olmalıdır. Var olmayan, başka büroya ait ve kapsam dışı talep AYNI 404'ü alır.
   * `assertRequestWritable`'dan farkı: varlık, bayraklar kapalıyken de denetlenir (politika kapısının var olmayan talebe
   * verdiği 403'e hiç ulaşılmaz).
   * Çağıran: ExpenseWriteScopeGuard.
   */
  async assertRequestInWriteScope(tenantId: string, id: string, actorUserId: string): Promise<void> {
    const scope = await this.requestWriteScopeWhere(tenantId, actorUserId);
    const target = await this.prisma.expenseRequest.findFirst({ where: { id, tenantId, ...(scope ? { AND: [scope] } : {}) }, select: { id: true } });
    if (!target) throw new NotFoundException('Masraf talebi bulunamadı');
  }

  /**
   * S2 — dosyanın BÜTÜN masraf taleplerinden üretilen okumalar (özet, ayrıntı, üç görünüm, finans kalemleri, açılış durumu,
   * masraf kapısı, engel nedenleri): aktör büro geneli izinli ya da dosyaya bağlı (kapsamın dosya bağı dalı) olmalı.
   * Yalnız kendi oluşturduğu / onayladığı talepleri gören aktör dosyanın bütününü görmez → var olmayan dosyayla aynı 404
   * (eksik taleplerle özet üretilmez). Bayrak kapalı → geçer (ek sorgu yok).
   */
  async assertCaseExpensesVisible(tenantId: string, caseId: unknown, actorUserId?: string): Promise<void> {
    return assertCaseExpensesVisible(this.prisma, this.workScope as never, tenantId, caseId, actorUserId);
  }

  /**
   * FINAL R03 K-EK-01 — dosyaya yeni masraf talebi açan uçların YAZMA kapısı: dosya, masraf kapsamının dosya bağı dalında
   * (`assertCaseExpensesVisible` ile aynı) ya da aktörün açtığı dosya, VE dosya görünüm kapsamında olmalıdır; her biri kendi bayrağıyla. Kapsam dışı dosya
   * var olmayan dosyayla AYNI 404'ü alır. Bayraklar kapalıyken ek sorgu yoktur.
   * Çağıran: ExpenseWriteScopeGuard.
   */
  async assertCaseInWriteScope(tenantId: string, caseId: unknown, actorUserId: string, clientId?: unknown): Promise<void> {
    const filters: Prisma.CaseWhereInput[] = [];
    if (await expenseFlagScopeWhere(this.prisma, this.workScope as never, tenantId, actorUserId)) {
      // Dosyayı AÇAN kişi ekipte olmasa da yeni talep açar: kendi talebini görür, ötekiler ve özet ona açılmaz.
      const opened: Prisma.CaseWhereInput = { tenantId, createdBy: { id: actorUserId, tenantId, isActive: true } };
      filters.push({ OR: [expenseCaseLinkWhere(tenantId, actorUserId), opened] });
    }
    const caseScope = await this.caseViewScopeWhere(tenantId, actorUserId);
    if (caseScope) filters.push(caseScope);
    if (filters.length) {
      const target = typeof caseId === 'string' && caseId
        ? await this.prisma.case.findFirst({ where: { id: caseId, tenantId, AND: filters }, select: { id: true } })
        : null;
      if (!target) throw new NotFoundException('Takip bulunamadı');
    }
    // Soru 17: talebin müvekkili seçildiyse onun, seçilmediyse dosyanın bütün müvekkillerinin mali izni aranır (tutar yanıtta döner).
    await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, this.newRequestFinanceSubject(caseId, clientId));
  }

  private newRequestFinanceSubject(caseId: unknown, clientId?: unknown): FinanceSubject {
    return typeof clientId === 'string' && clientId ? { clientIds: [clientId] } : { cases: { id: typeof caseId === 'string' ? caseId : '' } };
  }

  /**
   * Yeni talep yazan işlemin İLK işi: giriş kapısındaki mali izin, izin değişikliği kilidi altında yeniden okunur (anahtar ve dosya
   * kilitlerinden önce). `clientId` yalnız kapının da seçili müvekkile baktığı yollarda verilir. Otomasyonun ('system') mali izni yoktur, aranmaz.
   * Callers: writeUserExpenseRequest, createOpeningExpenseSet, createStageExpenseSet.
   */
  private async assertNewRequestFinanceStillVisible(tx: Prisma.TransactionClient, tenantId: string, actorUserId: string, caseId: string, clientId?: unknown): Promise<void> {
    if (actorUserId !== 'system') await assertClientFinanceVisibleInTx(tx, tenantId, actorUserId, this.newRequestFinanceSubject(caseId, clientId));
  }

  async findOne(tenantId: string, id: string) {
    const request = await this.prisma.expenseRequest.findFirst({
      where: { id, tenantId },
      include: {
        case: { 
          select: { 
            id: true, 
            fileNumber: true, 
            executionFileNumber: true,
            executionOffice: { select: { name: true } },
          } 
        },
        client: { 
          select: { 
            id: true, 
            name: true, 
            displayName: true, 
            phone: true, 
            email: true,
            bankAccounts: { where: { isPrimary: true }, take: 1 },
          } 
        },
      },
    });

    if (!request) {
      throw new NotFoundException('Masraf talebi bulunamadı');
    }

    return request;
  }

  /**
   * Bir dosyanın masraf listesi: önce dosya görünürlüğü (görünmeyen = olmayan, aynı 404), sonra mali izin. Çağıran:
   * ExpenseRequestController.findByCaseId.
   */
  async assertCaseFinanceVisible(tenantId: string, actorUserId: string, caseId: string): Promise<void> {
    await assertExpenseCaseKnown(this.prisma, this.workScope as never, tenantId, actorUserId, caseId);
    await this.assertFinanceVisible(tenantId, actorUserId, { cases: { id: caseId } });
  }

  /** Soru 17 (B): süzülmüş liste yerine ret döner. Çağıranlar: assertCaseFinanceVisible, ExpenseRequestController.getClientRequests. */
  assertFinanceVisible(tenantId: string, actorUserId: string, subject: FinanceSubject): Promise<void> {
    return assertClientFinanceVisible(this.prisma, tenantId, actorUserId, subject);
  }

  /**
   * Dosyanın masraf talepleri + her satırda SALT OKUNUR `distributionDecision` (F06 R03 PR-5): kararı verebilecek bağımsız
   * kişi sayısı, okuyanın karar verip veremeyeceği (`actorUserId`), kararı veren, karar zamanı, ret gerekçesi. Mevcut alanlar aynen kalır. Ek alan yalnız `scope` ile zaten
   * süzülmüş satırlara eklenir (kapsam genişlemez); kurallar: bkz. expense-distribution-decision-view.ts.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.findByCaseId() → GET /expense-requests/by-case/:caseId
   * </remarks>
   */
  async findByCaseId(tenantId: string, caseId: string, scope?: Prisma.ExpenseRequestWhereInput | null, actorUserId?: string) {
    // scope (F02 P3 tarama S2): verilirse liste yalnız aktörün masraf kapsamındaki talepleri taşır (GET /expense-requests ile aynı).
    const rows = await this.prisma.expenseRequest.findMany({
      where: { tenantId, caseId, ...(scope ? { AND: [scope] } : {}) },
      include: {
        client: { select: { id: true, name: true, displayName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    // Onaycı yeterliliği doğrulanamıyorsa (officeApproval yok) gerçek karar da reddeder: sayım üretilmez (null), 0 yazılmaz.
    return attachDistributionDecisionView(this.prisma, tenantId, rows, await this.distributionViewOptions(tenantId, actorUserId));
  }

  /** `distributionDecision` alanının ortak seçenekleri. Çağıranlar: findByCaseId, findPendingDistributionDecisions. */
  private async distributionViewOptions(tenantId: string, actorUserId?: string) {
    return {
      financeApprovers: await financeApprovers(this.prisma, tenantId),
      staffApproverId: await staffSecondFinanceApproverId(this.prisma, tenantId),
      systemRequesterId: SYSTEM_EXPENSE_REQUESTER,
      approverCountAvailable: !!this.officeApproval,
      actorUserId,
      // K-EK-01: karar ucu kapsam dışı onaycıya 404 verir → sayım da aynı süzgeci uygular.
      visibleTo: (approverId: string, ids: readonly string[]) => this.requestIdsVisibleTo(tenantId, approverId, ids),
    };
  }

  /**
   * FINAL R03 F06R03-S9-172 — dağıtım kararı bekleyen talepler, en eski önce. Satırlar ve `total` AYNI süzgeçten, aynı anlık görüntüden
   * okunur: büro + karar bekliyor + iptal değil + aktörün görebildiği masraf VE dosya (`requestWriteScopeWhere`). Yeni yetki vermez:
   * `canDecide` dosya ekranındakiyle aynı hesaptır, karar yine dosyada `approve` / `reject` uçlarıyla verilir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.getPendingDistributionDecisions() → GET /expense-requests/pending-distribution-decisions
   * </remarks>
   */
  async findPendingDistributionDecisions(tenantId: string, actorUserId: string, { page, limit }: { page: number; limit: number }) {
    const scope = await this.requestWriteScopeWhere(tenantId, actorUserId);
    const where: Prisma.ExpenseRequestWhereInput = {
      tenantId, expenseApprovalStatus: 'PENDING_APPROVAL', status: { not: 'CANCELLED' }, ...(scope ? { AND: [scope] } : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.expenseRequest.count({ where }),
      this.prisma.expenseRequest.findMany({
        where,
        include: {
          case: { select: { fileNumber: true, executionFileNumber: true } },
          client: { select: { name: true, displayName: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const decorated = await attachDistributionDecisionView(this.prisma, tenantId, rows, await this.distributionViewOptions(tenantId, actorUserId));
    const items = decorated.map((row) => ({
      id: row.id,
      caseId: row.caseId,
      fileNumber: row.case.fileNumber,
      executionFileNumber: row.case.executionFileNumber,
      clientName: row.client.displayName || row.client.name,
      totalAmount: row.totalAmount,
      currency: row.currency,
      createdAt: row.createdAt,
      canDecide: row.distributionDecision.canDecide,
      independentApproverCount: row.distributionDecision.independentApproverCount,
      ...(row.distributionDecision.requesterIdentityUnproven ? { requesterIdentityUnproven: true as const } : {}),
      ...(row.distributionDecision.secondFinanceApproverMissing ? { secondFinanceApproverMissing: true as const } : {}),
    }));
    return { items, total, page, limit };
  }

  /** Verilen taleplerden `userId` yazma kapsamında olanlar (`assertRequestInWriteScope` ile aynı süzgeç, toplu). */
  private async requestIdsVisibleTo(tenantId: string, userId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
    const scope = await this.requestWriteScopeWhere(tenantId, userId);
    if (!scope) return new Set(ids);
    const rows = await this.prisma.expenseRequest.findMany({ where: { id: { in: [...ids] }, tenantId, AND: [scope] }, select: { id: true } });
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Elle masraf talebi.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.create() → POST /expense-requests (istek anahtarı HTTP katmanında ZORUNLU)
   * </remarks>
   *
   * İSTEK ANAHTARI (F06 R03 PR-1): `options.idempotencyKey` verilirse aynı (büro, anahtar) + aynı içerik tekrarı yeni talep,
   * kalem, günlük ya da bakiye kredisi YAZMAZ; mevcut talep `idempotentReplay: true` ile döner. Farklı içerik ya da iptal
   * edilmiş talebin anahtarı 409. Anahtarsız iç çağrı bu korumanın dışındadır.
   */
  async create(tenantId: string, userId: string, dto: CreateExpenseRequestDto, options?: { idempotencyKey?: unknown }) {
    // Validate case exists
    const caseItem = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
    });
    if (!caseItem) {
      throw new NotFoundException('Takip bulunamadı');
    }

    // W4 (owner sözleşmesi): "Diğer" kalemi AÇIKLAMASIZ kabul edilmez — server-side guard
    // (web formu zaten istiyor; buradaki kontrol istemciden bağımsız fail-closed emniyettir.)
    // W4 D1 (owner): YENİ kayıtlar YALNIZ kanonik katalog kodlarıyla yazılır; legacy alias'lar
    // kanonik koda çözülür; bilinmeyen kod REDDEDİLİR. Manuel kalemlerde anlamlı açıklama zorunlu.
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('En az bir masraf kalemi zorunludur');
    }
    const normalizedItems = dto.items.map((item) => {
      const entry = findExpenseCatalogEntry(item.type);
      if (!entry) {
        throw new BadRequestException(`Bilinmeyen masraf kalemi kodu: ${item.type}`);
      }
      if (!(Number.isFinite(item.amount) && item.amount > 0)) {
        throw new BadRequestException(`Masraf kalemi tutarı pozitif olmalı (${entry.officeLabel})`);
      }
      if (new Prisma.Decimal(item.amount).decimalPlaces() > 2) throw itemAmountInvalid(entry.officeLabel);
      const description = (item.description ?? '').trim();
      if (!description) {
        throw new BadRequestException(`"${entry.officeLabel}" kalemi için anlamlı açıklama zorunludur`);
      }
      return { canonicalCode: entry.code, label: entry.officeLabel, description, amount: item.amount };
    });

    // Calculate total
    const exactTotal = normalizedItems.reduce((sum, item) => sum.plus(item.amount), new Prisma.Decimal(0));
    if (exactTotal.gt('9999999999999.99')) throw itemAmountInvalid('toplam');
    const totalAmount = exactTotal.toNumber();

    const expenseRequest = await this.writeUserExpenseRequest(tenantId, dto.caseId, dto.clientId, options?.idempotencyKey, userId, Boolean(dto.paidByLawyer), dto.closedCaseReason, (clientId) => manualExpenseRequestFingerprint({
      caseId: dto.caseId, clientId, items: normalizedItems,
      // Yazım `dto.paidByLawyer`'ı doğruluk değeriyle okur; özet de aynı okumayı kullanır (ikisi ayrışmasın).
      dueDate: fingerprintDueDate(dto.dueDate), paidByLawyer: Boolean(dto.paidByLawyer),
    }), async (tx, clientId, idempotency, closedCase) => {
      const created = await tx.expenseRequest.create({
        data: {
          tenantId,
          caseId: dto.caseId,
          clientId,
          ...idempotency,
          items: dto.items as any,
          totalAmount,
          dueDate: dto.dueDate ? new Date(dto.dueDate) : undefined,
          notes: dto.notes,
          status: dto.paidByLawyer ? 'LAWYER_PAID' : 'PENDING', // Avukat karşıladıysa farklı status
          createdById: userId,
        },
        include: {
          case: { select: { id: true, fileNumber: true, executionFileNumber: true } },
          client: { select: { id: true, name: true, displayName: true } },
        },
      });

      // W4: manuel talepler de KANONİK ExpenseRequestItem satırları üretir — mail/ekstre kalem
      // dökümü tek kaynaktan (requestItems) beslenir; JSON `items` geriye-uyum için aynen kalır.
      let sortOrder = 0;
      for (const item of normalizedItems) {
        await tx.expenseRequestItem.create({
          data: {
            expenseRequestId: created.id,
            itemCode: item.canonicalCode,
            label: item.label,
            description: item.description,
            suggestedAmount: item.amount,
            finalAmount: item.amount,
            sortOrder: sortOrder++,
          },
        });
      }

      // FINAL-R01 A-05: açılış / aşama setleriyle aynı denetim satırı; tekrar (idempotent replay) bu gövdeye girmez.
      await tx.expenseAuditLog.create({
        data: {
          expenseRequestId: created.id,
          action: 'CREATED',
          details: { source: 'MANUAL', itemCount: normalizedItems.length, totalAmount, ...closedCase },
          userId,
        },
      });

      await this.writeExpenseRequestRecordedJournal(tx, tenantId, userId, created as JournalableExpenseRequestRow);
      if (dto.paidByLawyer) {
        await this.caseBalanceService.credit(tenantId, dto.caseId, {
          amount: totalAmount, currency: created.currency,
          source: `expense_request:${created.id}`, sourceId: created.id,
          description: 'Avukat tarafından karşılandı - Müvekkilden tahsil edilecek',
        }, userId, { tx, currency: created.currency, kind: 'EXPENSE_REQUEST' });
      }
      return created;
    });

    return expenseRequest;
  }

  /**
   * Sahibi bekleyen giderin müvekkile aktarımında doğan masraf talebi (S33-A): elle talebin yazdıklarıyla aynı (talep, kalem, denetim,
   * yevmiye); para birimi giderinkidir. Hedef müvekkil, yetki ve belge çağıranda, AYNI işlemde denetlenmiştir. Müvekkile ileti göndermez.
   *
   * <remarks>Çağrıldığı yerler: UnownedExpenseTransferService.apply().</remarks>
   */
  async createFromUnownedExpense(tx: Prisma.TransactionClient, input: {
    tenantId: string; userId: string; caseId: string; clientId: string; amount: Prisma.Decimal; currency: string; description: string; auditDetails: Prisma.InputJsonObject;
  }): Promise<{ id: string }> {
    const { tenantId, userId, caseId, clientId, amount, currency, description, auditDetails } = input;
    const entry = findExpenseCatalogEntry('DIGER')!;
    const created = await tx.expenseRequest.create({
      data: {
        tenantId, caseId, clientId, currency, totalAmount: amount, status: 'PENDING', createdById: userId,
        items: [{ type: entry.code, description, amount: amount.toNumber() }],
        requestItems: { create: { itemCode: entry.code, label: entry.officeLabel, description, suggestedAmount: amount, finalAmount: amount, sortOrder: 0 } },
      },
    });
    await tx.expenseAuditLog.create({
      data: { expenseRequestId: created.id, action: 'CREATED', details: { source: 'UNOWNED_EXPENSE', itemCount: 1, totalAmount: amount.toNumber(), ...auditDetails }, userId },
    });
    await this.writeExpenseRequestRecordedJournal(tx, tenantId, userId, created as JournalableExpenseRequestRow);
    return created;
  }

  /**
   * Paket talebinin önerisi bugün geçerli mi? Resmî kalemin tutarı yılın tarifesinde yoksa ya da oranlı kalem bu dosyada
   * hesaplanamıyorsa (dövizli matrah, okunamayan asıl alacak) talep yazılmaz; kalemler elle girilerek (POST /expense-requests)
   * kaydedilir. İstekteki resmî kalemler paket kodu tanınmasa da pakette bulunmasa da denetlenir; pasif paket de denetlenir.
   * Pakette olmayan ve tarifeden de denetlenemeyen kalem öneri sayılmaz: 409, elle talebe yönlendirilir.
   * Öneri bugünkü tarifeyle aynı değilse (eski yılda açılmış pencere) 409; bilinçli değişiklik `finalAmount` ile yapılır.
   *
   * <remarks>Çağrıldığı yerler: ExpenseRequestService.createFromPackage() → POST /expense-requests/from-package (kayıt işlemi içinde)</remarks>
   */
  private async requireCurrentPackageSuggestion(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseItem: Prisma.CaseGetPayload<object>,
    dto: { packageCode: string; items: Array<{ itemCode: string; label: string; suggestedAmount: number }> },
  ): Promise<void> {
    const costPackage = await tx.costPackage.findFirst({
      where: { code: dto.packageCode, OR: [{ tenantId: null }, { tenantId }] },
      include: { items: true },
    });
    const packageItems = costPackage?.items ?? [];
    const extraItems = dto.items
      .filter((item) => !packageItems.some((other) => resolveCanonicalExpenseCode(other.itemCode) === resolveCanonicalExpenseCode(item.itemCode)))
      .map((item, index) => ({ itemCode: item.itemCode, label: item.label, isEditable: true, sortOrder: packageItems.length + index, calcRule: null }));
    const unverifiable = extraItems.filter((item) => !isOfficialTariffItem(item.itemCode));
    if (unverifiable.length > 0) {
      throw new ConflictException({
        code: 'COST_PACKAGE_ITEM_NOT_IN_PACKAGE',
        message: `Talep oluşturulmadı: ${unverifiable.map((item) => `${item.label} (${item.itemCode.trim()})`).join(', ')} pakette yok ve tutarı tarifeden denetlenemiyor; öneri diye kaydedilmez. Bu kalemi masraf talebine elle girin.`,
        itemCodes: unverifiable.map((item) => item.itemCode),
      });
    }
    const principal = await loadCasePrincipal(tx, caseItem);
    const incomplete = loadIncompleteSuggestion(
      caseItem, { name: costPackage?.name ?? dto.packageCode, items: [...packageItems, ...extraItems] }, this.expenseCalculator, principal,
    );
    if (incomplete) throw new ConflictException(incompleteSuggestionConflictBody(incomplete));

    const debtorCount = await tx.caseDebtor.count({ where: { caseId: caseItem.id } });
    const stale = staleOfficialItems(this.expenseCalculator, dto.items, {
      debtorCount, tebligatCount: debtorCount, principalAmount: principal.principal, feeCaseType: feeCaseTypeOfCase(caseItem),
    });
    if (stale.length > 0) {
      throw new ConflictException({
        code: 'COST_PACKAGE_SUGGESTION_STALE',
        message: `Masraf önerisi güncel değil: ${stale.map((item) => item.label).join(', ')} tutarı bugünkü tarife ve dosya bilgisiyle farklı. Talep oluşturulmadı; güncel tutarları alıp yeniden deneyin.`,
        staleItemCodes: stale.map((item) => item.itemCode),
      });
    }
  }

  /**
   * Paket bazlı masraf talebi oluştur
   * Yeni masraf otomasyon sistemi için
   */
  /**
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.createFromPackage() → POST /expense-requests/from-package (istek anahtarı HTTP katmanında ZORUNLU)
   * </remarks>
   *
   * İSTEK ANAHTARI (F06 R03 PR-1): `create` ile aynı sözleşme; parmak izi ayrıca paket kodunu taşır.
   * KALEMLER (FINAL R03 F06R03-S9-169): paket kodu, önerilen toplam ve kalem satırları talep yazımıyla aynı işlemde yazılır. Kalem
   * tutarı kuruşa yuvarlanır, toplam yuvarlanmış kalemlerin toplamıdır. Önceden açılmış paket talepleri doldurulmaz.
   */
  async createFromPackage(tenantId: string, userId: string, dto: {
    caseId: string;
    clientId?: string;
    packageCode: string;
    items: Array<{
      itemCode: string;
      label: string;
      suggestedAmount: number;
      finalAmount: number;
      wasOverridden?: boolean;
    }>;
    dueDate?: string;
    notes?: string;
    sendEmail?: boolean;
    sendSms?: boolean;
    sendWhatsapp?: boolean;
    paidByLawyer?: boolean; // Avukat kendisi karşıladı
    closedCaseReason?: string; // Kapalı / arşivdeki dosyada zorunlu gerekçe (FINAL R03 K-EK-07)
  }, options?: { idempotencyKey?: unknown }) {
    // Validate case exists
    const caseItem = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
    });
    if (!caseItem) {
      throw new NotFoundException('Takip bulunamadı');
    }

    // Boş / eksik tutar reddi: tutarı belirtilmemiş kalem 0 sayılarak kaydedilmez. Açıkça girilmiş sayı (0 dahil) bugünkü
    // kuralla aynen işlenir.
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new BadRequestException('En az bir masraf kalemi zorunludur');
    }
    for (const item of dto.items) {
      if (typeof item?.finalAmount !== 'number' || !Number.isFinite(item.finalAmount)) {
        throw new BadRequestException(
          `Masraf kalemi tutarı belirtilmemiş (${String(item?.itemCode ?? 'bilinmeyen kalem')}): eksik tutar 0 sayılmaz`,
        );
      }
    }

    for (const item of dto.items) {
      if (typeof item.suggestedAmount !== 'number' || !Number.isFinite(item.suggestedAmount)) {
        throw new BadRequestException(`Önerilen tutar belirtilmemiş (${String(item.itemCode ?? 'bilinmeyen kalem')}): eksik tutar 0 sayılmaz`);
      }
      if (typeof item.itemCode !== 'string' || !item.itemCode.trim() || typeof item.label !== 'string' || !item.label.trim()) {
        throw new BadRequestException('Masraf kaleminin kodu ve adı zorunludur');
      }
    }

    // Kalem satırları (S9-169). Katalogdaki kalem kanonik kodla ve katalog açıklamasıyla yazılır. "Diğer" gibi açıklaması serbest
    // kalemde paketteki ad, elle talepteki gibi açıklama olur (e-postada görünür); katalog dışı kalemin adı aynen kalır.
    const rowItems = dto.items.map((item, sortOrder) => {
      const entry = findExpenseCatalogEntry(item.itemCode);
      const suggestedAmount = new Prisma.Decimal(item.suggestedAmount).toDecimalPlaces(2);
      const finalAmount = new Prisma.Decimal(item.finalAmount).toDecimalPlaces(2);
      return {
        itemCode: entry?.code ?? item.itemCode.trim(),
        label: entry?.manualDescriptionRequired ? entry.officeLabel : item.label,
        description: entry ? (entry.manualDescriptionRequired ? item.label : entry.defaultClientDescription) : null,
        suggestedAmount,
        finalAmount,
        wasOverridden: !finalAmount.equals(suggestedAmount),
        sortOrder,
      };
    });
    const sumOf = (field: 'suggestedAmount' | 'finalAmount') => rowItems.reduce((sum, item) => sum.plus(item[field]), new Prisma.Decimal(0)).toNumber();
    const totalSuggested = sumOf('suggestedAmount');
    const totalAmount = sumOf('finalAmount');

    // Convert items to old format for backward compatibility
    const legacyItems = dto.items.map(item => ({
      type: item.itemCode,
      description: item.label,
      amount: item.finalAmount,
    }));

    const expenseRequest = await this.writeUserExpenseRequest(tenantId, dto.caseId, dto.clientId, options?.idempotencyKey, userId, Boolean(dto.paidByLawyer), dto.closedCaseReason, (clientId) => packageExpenseRequestFingerprint({
      caseId: dto.caseId, clientId, packageCode: dto.packageCode, items: dto.items,
      dueDate: fingerprintDueDate(dto.dueDate), paidByLawyer: Boolean(dto.paidByLawyer),
    }), async (tx, clientId, idempotency, closedCase) => {
      // Yineleme denetiminden SONRA: 31.12'de kaydedilen talebin 01.01'deki tekrarı yeni yılın tarifesine takılmaz.
      await this.requireCurrentPackageSuggestion(tx, tenantId, caseItem, dto);
      const created = await tx.expenseRequest.create({
        data: {
          tenantId,
          caseId: dto.caseId,
          clientId,
          ...idempotency,
          packageCode: dto.packageCode,
          totalSuggested,
          items: legacyItems as any,
          totalAmount,
          dueDate: dto.dueDate ? new Date(dto.dueDate) : undefined,
          notes: dto.notes,
          status: dto.paidByLawyer ? 'LAWYER_PAID' : 'PENDING', // Avukat karşıladıysa farklı status
          createdById: userId,
        },
        include: {
          case: { select: { id: true, fileNumber: true, executionFileNumber: true } },
          client: { select: { id: true, name: true, displayName: true } },
        },
      });

      for (const item of rowItems) {
        await tx.expenseRequestItem.create({ data: { expenseRequestId: created.id, ...item } });
      }

      // FINAL-R01 A-05: açılış / aşama setleriyle aynı denetim satırı; tekrar (idempotent replay) bu gövdeye girmez.
      await tx.expenseAuditLog.create({
        data: {
          expenseRequestId: created.id,
          action: 'CREATED',
          details: { source: 'PACKAGE', packageCode: dto.packageCode, itemCount: dto.items.length, totalAmount, ...closedCase },
          userId,
        },
      });

      await this.writeExpenseRequestRecordedJournal(tx, tenantId, userId, created as JournalableExpenseRequestRow);
      if (dto.paidByLawyer) {
        await this.caseBalanceService.credit(tenantId, dto.caseId, {
          amount: totalAmount, currency: created.currency,
          source: `expense_request:${created.id}`, sourceId: created.id,
          description: `Avukat tarafından karşılandı (${dto.packageCode}) - Müvekkilden tahsil edilecek`,
        }, userId, { tx, currency: created.currency, kind: 'EXPENSE_REQUEST' });
      }
      return created;
    });
    // `dto.sendEmail` bu uçta E-POSTA GÖNDERMEZ ve talebi "gönderildi" YAPMAZ (F06 R03 PR-3): gönderim, kapıları ve iç onayıyla
    // yalnız `POST /expense-requests/:id/send-email` yolundadır.

    return expenseRequest;
  }

  /**
   * Elle ve paket talebinin ortak yazım kabuğu: istek anahtarı varsa aşama yolundaki sırayı izler — anahtar başına danışma
   * kilidi → hedef çözümü (dosya kilidi) → kilit altında anahtarla yeniden okuma → parmak izi kararı → yazım → P2002'de
   * kazananı taze işlemde yeniden okuma. Kilit metni aşama yoluyla AYNIDIR: benzersiz kısıt (büro, anahtar) yollar arasında
   * ortaktır, bu yüzden aynı anahtarın elle / paket / aşama yazımları birbirini bekler.
   *
   * F07 K5 (ilk adım): `creditsAdvance` ise ("avukat karşıladı" → avansa kredi) ortak / yönetici yetkisi hedef çözümünden,
   * anahtar tekrarından ve her yazımdan ÖNCE aranır; yetkisiz aktör anahtarla başkasının talebini de okuyamaz.
   *
   * FINAL R03 K-EK-07: kapalı / arşivdeki dosyada yeni yazım gerekçe ister (`requireClosedCaseReason`); gerekçe parmak izine girmez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestService.create()
   * - ExpenseRequestService.createFromPackage()
   * </remarks>
   */
  private async writeUserExpenseRequest<T extends { id: string }>(
    tenantId: string, caseId: string, rawClientId: unknown, rawKey: unknown, actorUserId: string, creditsAdvance: boolean, rawClosedCaseReason: unknown,
    fingerprintOf: (clientId: string) => string,
    write: (
      tx: Prisma.TransactionClient, clientId: string, idempotency: { idempotencyKey?: string; requestFingerprint?: string }, closedCase: ClosedCaseAudit,
    ) => Promise<T>,
  ): Promise<T> {
    const keyCheck = checkStageExpenseIdempotencyKey(rawKey);
    if (!keyCheck.ok) throw new BadRequestException({ code: keyCheck.code, message: keyCheck.message });
    const idempotencyKey = keyCheck.key;
    const resolveTarget = async (tx: Prisma.TransactionClient): Promise<string> => {
      if (creditsAdvance) await this.requireOfficeAdminActor(tx, tenantId, actorUserId, EXPENSE_LAWYER_PAID_FORBIDDEN);
      return resolveExpenseTarget(tx, caseId, tenantId, rawClientId);
    };
    const recheckFinance = (tx: Prisma.TransactionClient) => this.assertNewRequestFinanceStillVisible(tx, tenantId, actorUserId, caseId, rawClientId);
    const closedCaseAudit = (tx: Prisma.TransactionClient) => requireClosedCaseReason(tx, tenantId, caseId, rawClosedCaseReason);
    if (!idempotencyKey) {
      return this.prisma.$transaction(async (tx) => {
        await recheckFinance(tx);
        return write(tx, await resolveTarget(tx), {}, await closedCaseAudit(tx));
      });
    }
    const include = {
      case: { select: { id: true, fileNumber: true, executionFileNumber: true } },
      client: { select: { id: true, name: true, displayName: true } },
    } as const;
    const replay = async (tx: Prisma.TransactionClient, clientId: string): Promise<T | null> => {
      const existing = await tx.expenseRequest.findFirst({ where: { tenantId, idempotencyKey }, include });
      if (!existing) return null;
      const decision = decideStageExpenseIdempotency(existing, fingerprintOf(clientId));
      if (decision.outcome !== 'REPLAY') throw new ConflictException({ code: decision.code, message: decision.message });
      this.logger.log(`Expense request replayed for idempotency key (request ${existing.id})`);
      return { ...existing, idempotentReplay: true } as unknown as T;
    };
    try {
      return await this.prisma.$transaction(async (tx) => {
        await recheckFinance(tx);
        await this.lockStageExpenseIdempotencyKey(tx, tenantId, idempotencyKey);
        const clientId = await resolveTarget(tx);
        const replayed = await replay(tx, clientId);
        if (replayed) return replayed;
        const created = await write(tx, clientId, { idempotencyKey, requestFingerprint: fingerprintOf(clientId) }, await closedCaseAudit(tx));
        return { ...created, idempotentReplay: false };
      });
    } catch (error) {
      // Danışma kilidini kullanmayan eşzamanlı bir yazıcı kazanmış olabilir: benzersiz kısıt son savunmadır.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const replayed = await this.prisma.$transaction(async (tx) => {
          await recheckFinance(tx);
          return replay(tx, await resolveTarget(tx));
        });
        if (replayed) return replayed;
      }
      throw error;
    }
  }

  /** Callers: update/cancel/recordPayment ve dağıtım kararı. (send / remind / delete / finalizeAndSend F06 R03 PR-3 ile kaldırıldı.) */
  private async findLockedRequest(tx: Prisma.TransactionClient, tenantId: string, id: string) {
    await lockExpenseRequest(tx, tenantId, id);
    const request = await tx.expenseRequest.findFirst({ where: { id, tenantId } });
    if (!request) throw new NotFoundException('Masraf talebi bulunamadı');
    return request;
  }

  /**
   * Soru 17 (B): talebin müvekkilinin mali izni işlemin başında, izin değişikliği kilidi altında yeniden okunur (`assertRequestWritable`
   * işlemden önce çalışır). İzni bu arada geri alınan kişi var olmayan taleple AYNI 404'ü alır. Ortak kalan ve talep kilitlerinden ÖNCE çağrılır.
   * Callers: recordPayment (markAsReceived dahil), cancel, reversePaymentForActor.
   */
  private async assertFinanceStillVisible(tx: Prisma.TransactionClient, tenantId: string, id: string, actorUserId: string): Promise<void> {
    const target = await tx.expenseRequest.findFirst({ where: { id, tenantId }, select: { clientId: true } });
    if (await clientFinanceHiddenInTx(tx, tenantId, actorUserId, { clientIds: [target?.clientId] })) throw new NotFoundException('Masraf talebi bulunamadı');
  }

  /**
   * F07 R03 PR-1 — "kalan" üzerinde karar veren komutların (ödeme, iptal, ödeme ters kaydı) kilit sırası: ORTAK kalan kilidi → talep satırı.
   * Ortak kilit, mahsup (ClientOffsetService), masraf iadesi (DispositionPostingService) ve iade ters kaydının
   * (CollectionReversalService) aldığı kilidin BİREBİR aynısıdır: aynı `clientOffsetLockKey` yardımcısı ve aynı
   * `pg_advisory_xact_lock(hashtext(...))` çağrısı (`hashtextextended` AYRI bir kilit üretir, burada kullanılmaz).
   * Kilit öncesi okuma yalnız kilit anahtarı girdilerini (müvekkil, para birimi) verir; karar verisi kilit altında
   * yeniden okunan satırdır. Girdiler kilitli satırla uyuşmuyorsa yanlış kilit altında karar verilmez (409).
   * Client-settlement talep satırını ortak kilitten ÖNCE kilitlemediği için ortak kilit → satır sırası döngü kurmaz.
   * Callers: recordPayment (markAsReceived dahil), cancel.
   */
  private async findRemainingLockedRequest(tx: Prisma.TransactionClient, tenantId: string, id: string) {
    const target = await this.lockSharedRemaining(tx, tenantId, id);
    if (!target) throw new NotFoundException('Masraf talebi bulunamadı');
    const request = await this.findLockedRequest(tx, tenantId, id);
    this.assertSharedRemainingTarget(target, request);
    return request;
  }

  /**
   * Ortak kalan kilidini alır ve kilit anahtarının girdilerini döner; talep yoksa kilit almadan `null` döner (yanıtı çağıran verir).
   * Callers: findRemainingLockedRequest, reversePaymentForActor, reversePaymentInTransaction.
   */
  private async lockSharedRemaining(tx: Prisma.TransactionClient, tenantId: string, id: string) {
    const target = await tx.expenseRequest.findFirst({ where: { id, tenantId }, select: { clientId: true, currency: true } });
    if (target) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${clientOffsetLockKey(tenantId, target.clientId, target.currency)}))`;
    return target;
  }

  private assertSharedRemainingTarget(target: { clientId: string; currency: string } | null, request: { clientId: string; currency: string }): void {
    if (target?.clientId !== request.clientId || target.currency !== request.currency) {
      throw new ConflictException({ code: 'EXPENSE_REMAINING_LOCK_TARGET_CHANGED', message: 'Talebin müvekkili ya da para birimi işlem sırasında değişti; işlemi yeniden deneyin' });
    }
  }

  /**
   * Vade / not güncellemesi (mali alan ve durum değiştirilemez). FINAL R03 K-EK-01: değişen her alan eski ve yeni değeriyle,
   * güncellemeyle AYNI işlemde tek denetim satırına (`UPDATED`) yazılır; değer değişmediyse denetim satırı oluşmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.update() → PUT /expense-requests/:id (kapsam: ExpenseWriteScopeGuard)
   * </remarks>
   */
  async update(tenantId: string, id: string, dto: UpdateExpenseRequestDto, actorUserId: string) {
    if (!dto || typeof dto !== 'object' || Array.isArray(dto)) throw new BadRequestException('Güncelleme girdisi geçersiz');
    return this.prisma.$transaction(async tx => {
      const existing = await this.findLockedRequest(tx, tenantId, id);
      if (dto.status != null && dto.status !== existing.status) {
        throw new ConflictException({ code: 'EXPENSE_REQUEST_LIFECYCLE_COMMAND_REQUIRED', message: 'Durum genel güncelleme ile değiştirilemez' });
      }
      if (dto.items != null) {
        if (!Array.isArray(dto.items)) throw new BadRequestException('Kalemler dizi olmalıdır');
        const options = { nonAuthoritativeMetadataKeys: [] };
        if (createCanonicalSourceHash(dto.items, options) !== createCanonicalSourceHash(existing.items, options)) {
          throw new ConflictException({ code: 'EXPENSE_REQUEST_FINANCIAL_EDIT_FORBIDDEN', message: 'Finansal kalemler genel güncelleme ile değiştirilemez' });
        }
      }
      const data: Prisma.ExpenseRequestUpdateInput = {};
      const changes: Record<string, string | null> = {};
      if (dto.dueDate !== undefined) {
        if (dto.dueDate !== null && typeof dto.dueDate !== 'string') throw new BadRequestException('Vade tarihi geçersiz');
        const dueDate = dto.dueDate ? new Date(dto.dueDate) : null;
        if (dueDate && !Number.isFinite(dueDate.getTime())) throw new BadRequestException('Vade tarihi geçersiz');
        data.dueDate = dueDate;
        const [dueDateBefore, dueDateAfter] = [existing.dueDate, dueDate].map((value) => value?.toISOString() ?? null);
        if (dueDateBefore !== dueDateAfter) Object.assign(changes, { dueDateBefore, dueDateAfter });
      }
      if (dto.notes !== undefined) {
        if (dto.notes !== null && typeof dto.notes !== 'string') throw new BadRequestException('Not metin olmalıdır');
        data.notes = dto.notes;
        if (existing.notes !== dto.notes) Object.assign(changes, { notesBefore: existing.notes, notesAfter: dto.notes });
      }
      const updated = await tx.expenseRequest.update({
        where: { id }, data,
        include: {
          case: { select: { id: true, fileNumber: true, executionFileNumber: true } },
          client: { select: { id: true, name: true, displayName: true } },
        },
      });
      if (Object.keys(changes).length > 0) {
        await tx.expenseAuditLog.create({ data: { expenseRequestId: id, action: 'UPDATED', userId: actorUserId, details: changes } });
      }
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async markAsReceived(tenantId: string, id: string, payment: PaymentInput, userId: string) {
    // Caller: ExpenseRequestController.markAsReceived. Same atomic command, key and CPE gate as payment.
    return this.recordPayment(tenantId, id, payment, userId);
  }

  async cancel(tenantId: string, id: string, reason: string, actorUserId: string) {
    // Caller: ExpenseRequestController.cancel; cannot overwrite a payment that won the row lock.
    if (typeof reason !== 'string' || !reason.trim()) throw new BadRequestException('İptal gerekçesi zorunludur');
    if (typeof actorUserId !== 'string' || !actorUserId.trim()) throw new ForbiddenException('İptal işlemi için doğrulanmış aktör gereklidir');
    const cancellationReason = reason.trim();
    // F07 R03 PR-1 (§3.12), K-EK-01: iptal yazma kapsamına bağlıdır; kapsam dışı talep var olmayan taleple aynı 404'ü alır
    // (yazım yok). Bayraklar kapalıyken ek sorgu yoktur; roller değişmez.
    await this.assertRequestWritable(tenantId, id, actorUserId);
    return this.prisma.$transaction(async tx => {
      await this.assertFinanceStillVisible(tx, tenantId, id, actorUserId);
      const existing = await this.findRemainingLockedRequest(tx, tenantId, id);
      const actor = await this.requireOfficeAdminActor(tx, tenantId, actorUserId, EXPENSE_CORRECTION_FORBIDDEN);
      // §3.3: avukatın karşıladığı talebin oluşturma kredisinin akıbeti (K5) karara bağlanana kadar iptal edilmez.
      if (existing.status === 'LAWYER_PAID') {
        throw new ConflictException({ code: 'EXPENSE_CANCEL_LAWYER_PAID_BLOCKED', message: 'Avukatın karşıladığı masraf talebi bu işlemle iptal edilemez' });
      }
      // Karar 19: ödeme görmüş talep, ödemesinin tamamı geri alınmış olsa da iptal edilmez.
      const payment = await tx.expensePayment.findFirst({ where: { expenseRequestId: existing.id }, select: { id: true } });
      const paymentBlock = expenseCancelPaymentBlock({ status: existing.status, paidTotal: new Prisma.Decimal(existing.paidTotal), hasPayment: !!payment });
      if (paymentBlock) throw new BadRequestException(paymentBlock);
      if (existing.status === 'CANCELLED') {
        if (existing.responseNotes !== cancellationReason) throw new ConflictException('İlk iptal gerekçesi değiştirilemez');
        return existing;
      }
      // §3.2: ters çevrilmemiş mahsup ya da iade uygulaması varken iptal reddedilir; otomatik ters kayıt oluşturulmaz.
      // Ters kayıtlar ayrı ve tam tutarlı satırlardır → etkin tutar = Σ APPLY − Σ REVERSAL (ortak kilit altında okunur).
      const activeOffset = await this.activeApplicationAmount(tx.clientOffset, tenantId, existing.id);
      if (activeOffset.gt(0)) {
        throw new ConflictException({ code: 'EXPENSE_CANCEL_ACTIVE_OFFSET', message: 'Talebe uygulanmış, ters çevrilmemiş mahsup var; önce mahsup ters çevrilmelidir' });
      }
      const activeReimbursement = await this.activeApplicationAmount(tx.collectionDispositionExpenseApplication, tenantId, existing.id);
      if (activeReimbursement.gt(0)) {
        throw new ConflictException({ code: 'EXPENSE_CANCEL_ACTIVE_REIMBURSEMENT', message: 'Talebe uygulanmış, ters çevrilmemiş masraf iadesi var; önce iade ters çevrilmelidir' });
      }
      // FINAL R03 B02-EK-2: kesinleşmemiş (önerilmiş / onaylanmış) dağıtım bu talebe tutar ayırmışsa önce dağıtım çözülür; aksi
      // halde onaylı dağıtım iptal edilmiş talebe kesinleştirilemez ve takılı kalırdı. Kesinleştirme aynı ortak kilidi kullanır.
      const reserved = (await sumOpenReimbursementReservations(tx, tenantId, [existing.id])).get(existing.id);
      if (reserved) {
        throw new ConflictException({
          code: 'EXPENSE_CANCEL_OPEN_DISTRIBUTION',
          message: `Kesinleşmemiş bir tahsilat dağıtımı bu talebe ${reserved.toFixed(2)} ${existing.currency} ayırmış; önce dağıtım sonuçlandırılmalıdır (onay bekliyorsa reddedilmeli ya da geri çekilmelidir)`,
        });
      }
      const cancelled = await tx.expenseRequest.update({ where: { id }, data: { status: 'CANCELLED', responseNotes: cancellationReason } });
      await tx.expenseAuditLog.create({ data: {
        expenseRequestId: existing.id, action: 'CANCELLED', userId: actor.id,
        details: { statusBefore: existing.status, statusAfter: 'CANCELLED', reason: cancellationReason },
      } });
      // F07 R03 PR-4 (§3.8): iptal, YALNIZ bu talebe bağlı açık takip / gecikme görevlerini aynı işlemde (talep satırı
      // kilidinden sonra) kapatır. Tamamlanmış, iptal edilmiş ve Kontrolde görev değişmez; sıfır satır hata değildir.
      await closeExpenseTasksInTx(tx, tenantId, existing, 'EXPENSE_CANCEL', new Date());
      // F07 K11: bekleyen ilk gönderim ve hatırlatma onayları da kapanır; Onay Kutusu'nda geçersiz talep kalmaz.
      await this.sendApproval?.closeOpenApprovals(tx, tenantId, actor.id, existing.id);
      return cancelled;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /**
   * FINAL R03 F07 K12 / K5 — büro ortağı / yöneticisi yetkisi: aktif hesap ve AYNI büroda aktif avukat kartı (PARTNER / MANAGER).
   * ADMIN rolü tek başına yetmez; personel kartı bu yetkiyi taşımaz. Yazan işlemin içinde, yazımdan önce okunur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestService.cancel() → POST /expense-requests/:id/cancel
   * - ExpenseRequestService.reversalParentForActor() → ödeme ters kaydı (POST :id/payments/:paymentId/reverse) ve seçenekleri
   * - ExpenseRequestService.writeUserExpenseRequest() → "avukat karşıladı" talebi (POST /expense-requests, /from-package)
   * </remarks>
   */
  private async requireOfficeAdminActor(
    tx: Prisma.TransactionClient, tenantId: string, actorUserId: string, refusal: { code: string; message: string },
  ) {
    // Büro ya da aktör boşsa süzgeç eksik kalır (Prisma `undefined` koşulu yok sayar) → kapalı-hata.
    if (!tenantId || !actorUserId) throw new ForbiddenException(refusal);
    const actor = await tx.user.findFirst({
      where: { id: actorUserId, tenantId, isActive: true, role: { in: ['USER', 'ADMIN'] } },
      include: { lawyer: true, staffMember: true },
    });
    const profile = actor?.lawyer ?? actor?.staffMember;
    if (!actor || !profile || profile.tenantId !== tenantId || !profile.isActive || !isOfficeAdminCapacity(capacityFromUser(actor))) {
      throw new ForbiddenException(refusal);
    }
    return actor;
  }

  /** Caller: cancel. Bir masraf talebine uygulanmış ve ters çevrilmemiş tutar (mahsup ya da iade uygulaması tablosu). */
  private async activeApplicationAmount(
    table: { aggregate(args: { _sum: { amount: true }; where: { tenantId: string; expenseRequestId: string; kind: 'APPLY' | 'REVERSAL' } }): Promise<{ _sum: { amount: Prisma.Decimal | null } }> },
    tenantId: string,
    expenseRequestId: string,
  ): Promise<Prisma.Decimal> {
    const applied = await table.aggregate({ _sum: { amount: true }, where: { tenantId, expenseRequestId, kind: 'APPLY' } });
    const reversed = await table.aggregate({ _sum: { amount: true }, where: { tenantId, expenseRequestId, kind: 'REVERSAL' } });
    return new Prisma.Decimal(applied._sum.amount ?? 0).minus(reversed._sum.amount ?? 0);
  }

  /**
   * S8-B FAZ-1b — Masraf DAĞITIM-UYGUNLUĞU onayı (collection-lifecycle status'tan AYRI eksen). PENDING_APPROVAL → APPROVED.
   * Yalnız APPROVED masraf otomatik dağıtıma (CollectionDisposition reimbursement) girer. Müvekkile gönderim (send-email)
   * ile KARIŞTIRILMAZ — bu iç dağıtım-onayı. Kurallar: bkz. decideDistribution (O-7).
   */
  async approveForDistribution(tenantId: string, id: string, userId: string) {
    return this.decideDistribution(tenantId, id, userId, 'APPROVED');
  }

  /**
   * S8-B FAZ-1b — Masraf dağıtım-onayını reddet. PENDING_APPROVAL → REJECTED. O-7: gerekçe (note) ZORUNLU (genel onay
   * motorundaki ret kuralıyla aynı); onayla aynı aktör ve durum kuralları.
   */
  async rejectForDistribution(tenantId: string, id: string, userId: string, note?: string) {
    if (typeof note !== 'string' || !note.trim()) {
      throw new BadRequestException('Reddetme gerekçesi (note) zorunludur.');
    }
    return this.decideDistribution(tenantId, id, userId, 'REJECTED', note.trim());
  }

  /**
   * O-7 — dağıtım kararı (onay / ret). Mevcut kurallar, YENİ rol / yetki modeli YOK:
   *  - karar veren = genel onaycı (OfficeApprovalService.isApproverEligible: aktif + aynı tenant + bağlı avukat + PARTNER
   *    ya da canApproveOfficeActions; personel asla). CPE `APPROVE_EXPENSE` dosya durumu kapısı olarak kalır.
   *  - talep eden ≠ karar veren, KİŞİ düzeyinde (OD-11 B; `common/approval-identity`). SYSTEM_EXPENSE_REQUESTER talebinde
   *    talep eden kişi yoktur → karşılaştırma uygulanmaz (owner D1-A), yeterlilik yine şart.
   *  - R06 / S34, B2: talep edenin ve karar verenin kişi kimliği kanıtlı olmalı (kart + tek geçerli TCKN; ayardan bağımsız).
   *    Kanıtsızsa 403, yazım yok; talep bekler. Sunucunun ürettiği talepte yalnız karar verenin kanıtı aranır.
   *  - tek transaction: satır kilidi (lockExpenseRequest) → yeniden okuma → aktör kapıları (aynı kararın tekrarında da) →
   *    iptal → durum → koşullu güncelleme (yalnız PENDING_APPROVAL) + denetim. Aynı kararın tekrarı yazım ÜRETMEZ; ters
   *    karar reddedilir; yarışı kaybeden kilit sonrası yeni durumu okur ve ikinci denetim / yazım üretmez.
   */
  private async decideDistribution(
    tenantId: string,
    id: string,
    userId: string,
    decision: 'APPROVED' | 'REJECTED',
    note?: string,
  ) {
    const officeApproval = this.officeApproval;
    if (!officeApproval) {
      throw new ForbiddenException('Onaylayıcı yeterliliği doğrulanamadı; dağıtım kararı uygulanmadı.');
    }
    const verb = decision === 'APPROVED' ? 'onaylanabilir' : 'reddedilebilir';
    return this.prisma.$transaction(async (tx) => {
      // Soru 51 (B): kilit satır kilitlerinden önce; ret açıktır.
      if (decision === 'APPROVED') await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
      const existing = await this.findLockedRequest(tx, tenantId, id);

      // S2: ikinci mali yetkili personel de karar verir; genel onaycı yüklemi genişlemez.
      if (!(await officeApproval.isApproverEligibleInTx(tx, userId, tenantId)) && !(await isStaffSecondFinanceApprover(tx, tenantId, userId))) {
        throw new ForbiddenException({
          code: 'EXPENSE_APPROVER_NOT_ELIGIBLE',
          message: 'Masraf dağıtım kararı için yetki yok (PARTNER veya yetkilendirilmiş avukat gerekir).',
        });
      }
      // Soru 17: karar izni kapıda aranır; onaycının satırı kilitliyken yinelenir (izin geri alma aynı satırı kilitler).
      await assertClientFinanceVisible(tx, tenantId, userId, { clientIds: [existing.clientId] });
      if (decision === 'APPROVED') await assertFinanceDecisionInTx(tx, tenantId, userId);
      if (existing.createdById !== SYSTEM_EXPENSE_REQUESTER && (await isSameApprovalIdentity(tx, userId, existing.createdById, tenantId))) {
        throw new BadRequestException({
          code: 'SELF_APPROVAL_FORBIDDEN',
          message: 'Kendi masraf talebinizi onaylayamaz ya da reddedemezsiniz.',
        });
      }
      if (existing.status === 'CANCELLED') {
        throw new BadRequestException('İptal edilmiş masraf talebi için dağıtım kararı verilemez');
      }
      if (existing.expenseApprovalStatus === decision) return existing; // aynı kararın tekrarı: yazım YOK
      if (existing.expenseApprovalStatus !== 'PENDING_APPROVAL') {
        throw new BadRequestException(`Yalnız PENDING_APPROVAL masraf ${verb} (durum: ${existing.expenseApprovalStatus})`);
      }
      const unproven = await findUnresolvedApprovalParties(tx, tenantId, [
        ...(existing.createdById === SYSTEM_EXPENSE_REQUESTER ? [] : [{ party: 'REQUESTER' as const, userId: existing.createdById }]),
        { party: 'APPROVER' as const, userId },
      ]);
      if (unproven.length > 0) {
        throw new ForbiddenException({ code: APPROVAL_IDENTITY_UNPROVEN, unproven, message: approvalIdentityUnprovenMessage(unproven) });
      }

      const decidedAt = new Date();
      const res = await tx.expenseRequest.updateMany({
        where: { id, tenantId, expenseApprovalStatus: 'PENDING_APPROVAL' },
        data: { expenseApprovalStatus: decision, approvedAt: decidedAt, approvedById: userId },
      });
      if (res.count !== 1) throw new ConflictException('Masraf talebi eşzamanlı değiştirildi; dağıtım kararı uygulanmadı.');
      await tx.expenseAuditLog.create({
        data: decision === 'APPROVED'
          ? { expenseRequestId: id, action: 'APPROVAL_GRANTED', details: { scope: 'DISTRIBUTION' }, userId }
          : { expenseRequestId: id, action: 'APPROVAL_REJECTED', details: { scope: 'DISTRIBUTION', note: note ?? null }, userId },
      });
      return { ...existing, expenseApprovalStatus: decision, approvedAt: decidedAt, approvedById: userId };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  // ==================== YENİ METODLAR ====================

  /**
   * Açılış masraf seti bugün oluşturulabilir mi: matrah TL mi, takip gününün tarifesi kayıtlı mı, asıl alacak kayıtlı mı? SALT OKUMA:
   * kayıt yazmaz, tutar döndürmez. Set oluşturma aynı nedenlerle reddeder; ekran ve dosya açılış yanıtı nedeni buradan söyler.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (otomatik açılış talebi denenmeden önce; sonuç yanıtta bildirilir)
   * - ExpenseRequestService.getOpeningExpenseAutomationStatus() → GET /expense-requests/case/:caseId/opening-status
   * - ExpenseRequestService.getAutomaticExpenseSetStatus() → GET /expense-requests/case/:caseId/automatic-sets
   * </remarks>
   */
  async evaluateOpeningExpenseBasisForCase(caseId: string, tenantId: string): Promise<OpeningExpenseBasisDecision> {
    const caseItem = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: { claimItems: true, dues: true },
    });

    if (!caseItem) {
      throw new NotFoundException('Takip bulunamadı');
    }

    const read = (() => {
      try {
        return readOpeningBasis(caseItem);
      } catch (error) {
        if (!(error instanceof DueCanonicalViewUnsafeError)) throw error;
        return openingLinkUnreadable(error);
      }
    })();
    if ('calculable' in read) return read;
    const { basis, principal } = read;
    if (!basis.calculable) return basis;
    const caseType = feeCaseTypeOfCase(caseItem);
    const message = this.missingTariffMessage(() => this.expenseCalculator.calculateOpeningExpenses({
      principalAmount: 0,
      caseType,
      takipTarihi: caseItem.caseDate ? turkeyCalendarDate(caseItem.caseDate) : undefined,
    }));
    if (message !== null) {
      return {
        calculable: false,
        reasonCode: TARIFF_ITEM_MISSING,
        message,
        requiredInfo: ['Takip gününün harç ve masraf tarifesi'],
        notCalculableItems: [],
        caseCurrency: 'TRY',
        basisCurrencies: ['TRY'],
        tariffCurrency: 'TRY',
      };
    }
    const gap = openingPrincipalGap(principal, caseType);
    if (gap) return gap;
    try {
      await this.openingPreInterest(tenantId, caseItem, principal);
      return basis;
    } catch (error) {
      const body = error instanceof ConflictException ? (error.getResponse() as { code?: string; message?: string }) : null;
      if (body?.code !== INTEREST_RATE_UNAVAILABLE_CODE) throw error;
      return openingInterestUnavailable(String(body.message));
    }
  }

  /**
   * Set bugün oluşturulmak istense tarife eksiği yüzünden durur muydu? Tutarı değil yalnız nedeni döner (S42: tarifesi olmayan
   * yılda masraf hesaplanmaz); başka hata yutulmaz.
   *
   * <remarks>Çağrıldığı yerler: ExpenseRequestService.evaluateOpeningExpenseBasisForCase() ve getAutomaticExpenseSetStatus()</remarks>
   */
  private missingTariffMessage(calculate: () => unknown): string | null {
    try {
      calculate();
      return null;
    } catch (error) {
      const body = error instanceof ConflictException ? (error.getResponse() as { code?: string; message?: string }) : null;
      if (body?.code !== TARIFF_ITEM_MISSING) throw error;
      return String(body.message);
    }
  }

  /**
   * Otomatik açılış masraf setinin durumu: talep var mı, yoksa otomatik hesap yapılabiliyor mu? SALT OKUMA.
   * Dövizli / karma dosyada otomatik talep oluşturulmaz; neden ve tamamlanması gereken bilgi buradan okunur.
   * Açılış talebi oluşmuş ama istenen masraf e-postası gönderilememişse (talep hâlâ PENDING) neden `openingRequestEmail`
   * alanında bildirilir; e-posta gönderildiyse ya da hiç istenmediyse alan yoktur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.getOpeningExpenseStatus() → GET /expense-requests/case/:caseId/opening-status
   * </remarks>
   */
  async getOpeningExpenseAutomationStatus(caseId: string, tenantId: string): Promise<OpeningExpenseAutomationStatus> {
    const caseItem = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });

    if (!caseItem) {
      throw new NotFoundException('Takip bulunamadı');
    }

    const [automaticCalculation, openingRequest, activeExpenseRequestCount, unsentOpeningRequest] = await Promise.all([
      this.evaluateOpeningExpenseBasisForCase(caseId, tenantId),
      this.prisma.expenseRequest.findFirst({
        where: { caseId, tenantId, stageCode: 'OPENING', status: { not: 'CANCELLED' } },
        select: { id: true },
      }),
      this.prisma.expenseRequest.count({ where: { caseId, tenantId, status: { not: 'CANCELLED' } } }),
      // Gönderilmemiş (PENDING) açılış talebinin SON e-posta denemesi; e-posta hiç istenmediyse deneme kaydı yoktur.
      this.prisma.expenseRequest.findFirst({
        where: { caseId, tenantId, stageCode: 'OPENING', status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        select: {
          auditLogs: {
            where: { action: { in: [...EXPENSE_EMAIL_ATTEMPT_ACTIONS] } },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { action: true, details: true, createdAt: true },
          },
        },
      }),
    ]);

    const expenseTarget = await loadExpenseTargetStatus(this.prisma, caseId, tenantId);
    const lastEmailAttempt = unsentOpeningRequest?.auditLogs?.[0];
    const openingRequestEmail =
      lastEmailAttempt?.action === 'EMAIL_FAILED'
        ? buildOpeningExpenseEmailNotSentStatus(
            describeOpeningExpenseEmailFailure(openingExpenseEmailReasonOfAuditDetails(lastEmailAttempt.details)),
            lastEmailAttempt.createdAt,
          )
        : undefined;

    return {
      caseId,
      clientAssigned: expenseTarget.available,
      ...(!expenseTarget.available || expenseTarget.selectionRequired ? {
        expenseTarget: { available: expenseTarget.available, selectionRequired: expenseTarget.selectionRequired, message: expenseTarget.message },
      } : {}),
      openingRequestExists: !!openingRequest,
      activeExpenseRequestCount,
      automaticCalculation,
      // Eklemeli alan: yalnız e-posta denemesi başarısız olmuş ve talep hâlâ gönderilmemişse yanıtta yer alır
      ...(openingRequestEmail ? { openingRequestEmail } : {}),
    };
  }

  /**
   * Otomatik masraf setlerinden OLUŞMAMIŞ olanlar ve nedeni (SALT OKUMA; karar okuma anındaki dosya durumundan türetilir).
   *
   * - Aşama seti: aşama geçişi satırı (`CaseLifecycle`, `metadata.automationExpenseSet`) bir set bekliyor ve o setin istek
   *   anahtarıyla kayıtlı talep yoksa eksiktir. İşaretsiz (eski) geçişler sayılmaz; iptal edilmiş talep "eksik" değildir.
   * - Açılış seti: dosyada hiç (iptal edilmemiş) masraf talebi yokken ve neden belirlenebiliyorsa (hedef / matrah) bildirilir.
   * Neden sırası: alacaklı yok → dövizli matrah ya da eksik tarife (hedef seçilse de oluşturulamaz) → hedef seçimi gerekli → dosya kapalı → beklenmeyen hata.
   * Kapalı / arşivdeki dosyada (`closedCase`) set yalnız kullanıcının gerekçesiyle oluşturulur (FINAL R03 K-EK-07).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.getAutomaticExpenseSetStatus() → GET /expense-requests/case/:caseId/automatic-sets
   * </remarks>
   */
  async getAutomaticExpenseSetStatus(caseId: string, tenantId: string): Promise<AutomaticExpenseSetStatus> {
    const caseItem = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { currency: true, type: true, proceedingType: true, caseStatus: true, isArchived: true, id: true, dues: true, claimItems: true },
    });
    if (!caseItem) {
      throw new NotFoundException('Takip bulunamadı');
    }
    const closedCaseMessage = closedCaseExpenseSetNotice(caseItem);
    const principalItems = activePrincipalItems(caseItem.claimItems);

    const [target, lifecycles, openingRequest, activeExpenseRequestCount, openingBasis] = await Promise.all([
      loadExpenseTargetStatus(this.prisma, caseId, tenantId),
      this.prisma.caseLifecycle.findMany({
        // Yalnız masraf seti işareti taşıyan geçişler (işaretsiz not / tebligat satırları sınırı tüketmesin)
        where: { caseId, case: { tenantId }, metadata: { path: [AUTOMATION_EXPENSE_SET_METADATA_KEY, 'stageCode'], not: Prisma.AnyNull } },
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: { id: true, metadata: true, createdAt: true },
      }),
      // İptal edilmiş açılış talebi de "açılış seti oluşturuldu" sayılır (iptal kullanıcı kararıdır; eksik set değildir)
      this.prisma.expenseRequest.findFirst({ where: { caseId, tenantId, stageCode: 'OPENING' }, select: { id: true } }),
      this.prisma.expenseRequest.count({ where: { caseId, tenantId, status: { not: 'CANCELLED' } } }),
      this.evaluateOpeningExpenseBasisForCase(caseId, tenantId),
    ]);

    const expected = lifecycles
      .map((row) => ({ row, marker: readAutomationExpenseSetMarker(row) }))
      .filter((entry): entry is { row: typeof lifecycles[number]; marker: AutomationExpenseSetMarker } => entry.marker !== null);
    const written = expected.length === 0 ? [] : await this.prisma.expenseRequest.findMany({
      where: { tenantId, idempotencyKey: { in: expected.map((entry) => entry.marker.idempotencyKey) } },
      select: { idempotencyKey: true },
    });
    const writtenKeys = new Set(written.map((row) => row.idempotencyKey));

    // Neden önceliği: alacaklı yok → matrah hesaplanamıyor (hedef seçilse de oluşturulamaz) → hedef seçimi gerekli → dosya kapalı → beklenmeyen hata
    const missingTarget = target.available
      ? null
      : { reasonCode: EXPENSE_TARGET_MISSING, message: 'Alacaklı ilişkisi eksik: dosyaya bağlı uygun alacaklı müvekkil yok. Önce dosyaya alacaklı müvekkil ekleyin.', creatable: false };
    const selectTarget = target.available && target.selectionRequired
      ? { reasonCode: EXPENSE_TARGET_REQUIRED, message: 'Hedef seçimi gerekli: dosyada birden fazla alacaklı var. Masrafın isteneceği müvekkili seçip seti oluşturun.', creatable: true }
      : null;
    const closedCase = closedCaseMessage
      ? { reasonCode: EXPENSE_CLOSED_CASE_REASON_REQUIRED, message: 'Kapalı ya da arşivdeki dosyada otomatik masraf seti oluşturulmaz. Masraf gerçekse gerekçesini yazıp seti buradan oluşturun.', creatable: true }
      : null;

    const gaps: AutomaticExpenseSetGap[] = [];
    if (!openingRequest && activeExpenseRequestCount === 0) {
      const openingGap = missingTarget
        ?? (openingBasis.calculable ? null : { reasonCode: openingBasis.reasonCode, message: openingBasis.message, creatable: false })
        ?? selectTarget;
      if (openingGap) {
        gaps.push({ kind: 'OPENING', stageCode: 'OPENING', stageName: EXPENSE_SET_TEMPLATES.OPENING.name, ...openingGap });
      }
    }
    for (const { row, marker } of expected) {
      if (writtenKeys.has(marker.idempotencyKey)) continue;
      const template = EXPENSE_SET_TEMPLATES[marker.stageCode as keyof typeof EXPENSE_SET_TEMPLATES];
      if (!template || template.code === 'OPENING') continue;
      const basis = evaluateStageExpenseBasis(template, {
        caseCurrency: caseItem.currency,
        basisRecordCurrencies: principalItems.map((item) => item.currency),
      });
      const unreadable = basis.calculable ? stageBasisUnreadable(template, caseItem) : null;
      const tariffMessage = this.missingTariffMessage(() => this.expenseCalculator.calculateStageExpenses(template.code, { principalAmount: 0, caseType: feeCaseTypeOfCase(caseItem) }));
      const gap = missingTarget
        ?? (basis.calculable ? null : { reasonCode: basis.reasonCode, message: basis.message, creatable: false })
        ?? (unreadable && { reasonCode: unreadable.code, message: unreadable.message, creatable: false })
        ?? (tariffMessage === null ? null : { reasonCode: TARIFF_ITEM_MISSING, message: tariffMessage, creatable: false })
        ?? selectTarget
        ?? closedCase
        ?? {
          reasonCode: AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE,
          message: 'Otomatik masraf seti beklenmeyen bir hata nedeniyle oluşturulmadı. Seti buradan oluşturabilirsiniz.',
          creatable: true,
        };
      gaps.push({ kind: 'STAGE_TRANSITION', stageCode: template.code, stageName: template.name, transitionId: row.id, occurredAt: row.createdAt, ...gap });
    }

    return {
      caseId,
      target: { available: target.available, selectionRequired: target.selectionRequired, candidates: target.candidates },
      ...(closedCaseMessage ? { closedCase: { message: closedCaseMessage } } : {}),
      gaps,
    };
  }

  /**
   * Oluşmamış otomatik aşama setini KULLANICI oluşturur: istek anahtarı kullanıcıdan alınmaz, aşama geçişi satırından
   * türetilir (otomasyonun kullandığı anahtarın aynısı) → aynı geçiş için otomasyon ve kullanıcı toplamda TEK set yazar;
   * tekrar `idempotentReplay: true` döner. Geçiş bu büronun bu dosyasına ait ve bu aşama setini bekliyor olmalıdır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.createStageExpenses() → POST /expense-requests/case/:caseId/stage/:stageCode (`automationTransitionId` ile)
   * </remarks>
   */
  async createStageExpenseSetForTransition(
    caseId: string,
    stageCode: string,
    tenantId: string,
    userId: string,
    transitionId: unknown,
    clientId?: unknown,
    closedCaseReason?: unknown,
  ) {
    const notFound = () => new NotFoundException({ code: AUTOMATION_TRANSITION_NOT_FOUND, message: 'Bu dosyada bu masraf setini bekleyen aşama geçişi bulunamadı.' });
    if (typeof transitionId !== 'string' || !transitionId.trim()) {
      throw new BadRequestException({ code: AUTOMATION_TRANSITION_NOT_FOUND, message: 'automationTransitionId metin olmalıdır' });
    }
    const lifecycle = await this.prisma.caseLifecycle.findFirst({
      where: { id: transitionId.trim(), caseId, case: { tenantId } },
      select: { id: true, metadata: true },
    });
    const marker = lifecycle ? readAutomationExpenseSetMarker(lifecycle) : null;
    if (!marker || marker.stageCode !== stageCode || stageCode === 'OPENING') {
      throw notFound();
    }
    return this.createStageExpenseSet(caseId, stageCode, tenantId, userId, { idempotencyKey: marker.idempotencyKey, clientId, closedCaseReason });
  }

  /**
   * Açılış masraf talebinin istenen e-postası GÖNDERİLEMEDİ: nedeni son e-posta denemesinin denetim kaydından çözer
   * (dosya sayfasının okuduğu kayıtla aynı) ve talep başına TEK takip görevi yazar. Görev yazımı en-iyi-çabadır:
   * yazılamazsa neden yine döner, akış bozulmaz. Talep durumunu, denetim kaydını ve e-posta gönderimini DEĞİŞTİRMEZ.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.create() → POST /cases ("Oluştur ve Masraf Maili Gönder"; e-posta denemesi başarısız olduğunda)
   * </remarks>
   */
  async recordOpeningExpenseEmailNotSent(
    tenantId: string,
    requestId: string,
    fallbackReason: OpeningExpenseEmailReasonCode = 'DELIVERY_NOT_CONFIRMED',
  ): Promise<OpeningExpenseEmailFailure> {
    const request = await this.prisma.expenseRequest.findFirst({
      where: { id: requestId, tenantId },
      select: {
        id: true,
        caseId: true,
        totalAmount: true,
        case: { select: { fileNumber: true } },
        auditLogs: {
          where: { action: { in: [...EXPENSE_EMAIL_ATTEMPT_ACTIONS] } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { action: true, details: true },
        },
      },
    });

    const lastEmailAttempt = request?.auditLogs?.[0];
    const failure = describeOpeningExpenseEmailFailure(
      lastEmailAttempt?.action === 'EMAIL_FAILED' ? openingExpenseEmailReasonOfAuditDetails(lastEmailAttempt.details) : fallbackReason,
    );
    if (!request) return failure;

    const formattedTotal = request.totalAmount
      .toNumber()
      .toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const requiredInfo = failure.requiredInfo.length > 0 ? `\n\nGereken bilgi: ${failure.requiredInfo.join('; ')}` : '';
    try {
      await this.prisma.task.create({
        data: withSystemCreation({
          tenantId,
          caseId: request.caseId,
          title: `${failure.taskTitle} - ${request.case.fileNumber}`,
          description: `${formattedTotal} TL tutarındaki açılış masraf talebi için müvekkile masraf e-postası istenmişti.\n\n${failure.message}${requiredInfo}`,
          status: 'PENDING',
          priority: 'MEDIUM',
          // Talep başına tek görev: aynı talep için ikinci kayıt benzersizlik kısıtına takılır
          dedupeKey: `EXPENSE_EMAIL_NOT_SENT:${request.id}`,
          createdById: null,
        }, 'EXPENSE_EMAIL_NOT_SENT'),
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // Bu talep için görev zaten var (ör. aynı talepte ikinci başarısız deneme) — mükerrer görev yazılmaz
        return failure;
      }
      this.logger.warn(`Masraf e-postası takip görevi yazılamadı (requestId=${requestId}): ${(error as Error)?.message ?? error}`);
    }
    return failure;
  }

  /**
   * Peşin harç matrahındaki takip öncesi faiz. Her asıl alacağın faizi takip belgesiyle aynı yerden çözülür: faiz
   * istenmeyen kalem 0, sözleşme faizi kalemde yazılı oran, değişken faiz oran tablosu (dönem içindeki değişiklik gün gün).
   * Hesaplanamayan faiz 0 sayılmaz ve başka orana düşülmez: peşin harç yanlış çıkar → 409, hiçbir kayıt yazılmaz.
   *
   * <remarks>Çağrıldığı yerler: createOpeningExpenseSet(), evaluateOpeningExpenseBasisForCase() (yalnız hesaplanabiliyor mu).</remarks>
   */
  private async openingPreInterest(tenantId: string, caseItem: Case & { claimItems: ClaimItem[]; dues: Due[] }, principal: CasePrincipal<Due>): Promise<number> {
    const dues = principal.dues.filter((due) => due.type === 'PRINCIPAL');
    if (!(principal.principal > 0) || !dues[0]?.dueDate || !caseItem.caseDate) return 0;
    const [from, to] = [new Date(dues[0].dueDate), new Date(caseItem.caseDate)];
    if (from >= to) return 0;
    // İşlemiş faiz satırları matraha tutar katmaz, yalnız faiz ayarı için okunur
    const principalItems = caseItem.claimItems.filter((item) => item.itemType === 'PRINCIPAL');
    const interestRows = { claimItems: caseItem.claimItems.filter((item) => item.itemType === 'INTEREST'), dues: caseItem.dues.filter((due) => due.type === 'INTEREST') };
    const stop = (reason: string, message: string) => new ConflictException({
      code: INTEREST_RATE_UNAVAILABLE_CODE, reason, message: `Açılış masraf talebi oluşturulmadı: ${message}`,
    });
    const holds = await readPolicyHoldClaimItemIds(this.prisma, tenantId, caseItem.id);
    const items = dues.map((due) => {
      const linked = principalItems.find((item) => due.id && dueSyncSourceDueId(item.metadata) === due.id);
      // Tutar matrahla aynı yerden (Due görünümü) gelir; faiz ayarı bağlı kalemindir
      return linked ? { ...toClaimItemInput(linked, holds), amount: Number(due.amount) } : dueToClaimItemInput(due, 'PRINCIPAL');
    });
    // İşlemiş faiz kalemi matraha tutar katmaz; asıl alacağın faiz ayarı onda yazılı olabilir (belge ve motorla aynı zincir)
    const hasClaimItems = principalItems.length + interestRows.claimItems.length > 0;
    items.push(...(hasClaimItems
      ? interestRows.claimItems.map((item) => toClaimItemInput(item, holds))
      : interestRows.dues.map((due) => dueToClaimItemInput(due, 'INTEREST'))));

    const requests = new Map<string, { principalAmount: number; interestType: InterestTypeCode; fixedRate?: number }>();
    for (const item of casePrincipalInterest(caseItem, items)) {
      if (item.kind === 'NO_INTEREST') continue;
      if (item.kind === 'UNRESOLVED' || !item.interestTypeCode) {
        const error = unresolvedInterestError(item);
        throw stop(error.reason, error.message);
      }
      const key = `${item.interestTypeCode}|${item.fixedRate ?? ''}`;
      const same = requests.get(key);
      if (same) same.principalAmount = Math.round((same.principalAmount + item.amount) * 100) / 100;
      else {
        requests.set(key, {
          principalAmount: item.amount,
          interestType: item.interestTypeCode,
          ...(item.fixedRate != null ? { fixedRate: Number(rateToPercent(item.fixedRate).toFixed(4)) } : {}),
        });
      }
    }

    let total = 0;
    for (const request of requests.values()) {
      const interest = await this.interestEngine?.previewCalculation({ tenantId, ...request, startDate: from.toISOString(), endDate: to.toISOString() });
      if (interest?.success && interest.data) total += interest.data.estimatedInterest;
      else if (interest?.error?.code !== 'INVALID_DATE_RANGE') {
        throw stop(interest?.error?.code ?? 'SERVICE_UNAVAILABLE', interest?.error?.message ?? 'Faiz hesabı şu anda yapılamıyor. Biraz sonra yeniden deneyin.');
      }
    }
    return total;
  }

  /**
   * Otomatik açılış masraf seti oluştur
   * Case oluşturulduğunda çağrılır
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.runOpeningExpenseAutomation() ← CaseService.create() → POST /cases (müvekkilli dosya; peşin harç matrahı
   *   TL ise; masraf e-postası istenmediyse arka planda, istendiyse yanıt sonucu en çok 10 sn bekler)
   * - ExpenseRequestController.createOpeningExpenses() → POST /expense-requests/case/:caseId/opening
   * - ExpenseRequestService.createStageExpenseSet() → POST /expense-requests/case/:caseId/stage/OPENING
   * </remarks>
   *
   * Kapalı / arşivdeki dosyada `closedCaseReason` zorunludur (FINAL R03 K-EK-07).
   */
  async createOpeningExpenseSet(caseId: string, tenantId: string, userId: string, clientId?: unknown, closedCaseReason?: unknown) {
    // Case ve client bilgilerini al
    const caseItem = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        claimItems: true,
        dues: true,
        debtors: true, // Borçlu sayısı için
      },
    });

    if (!caseItem) {
      throw new NotFoundException('Takip bulunamadı');
    }

    // Aynı aşama için zaten masraf talebi var mı kontrol et
    const existing = await this.prisma.expenseRequest.findFirst({
      where: { caseId, tenantId, stageCode: 'OPENING', status: { not: 'CANCELLED' } },
    });

    if (existing) {
      throw new BadRequestException(OPENING_EXPENSE_ALREADY_CREATED);
    }

    // Peşin harç TL tarifesi oranıdır: matrahı oluşturan tutarlar TL değilse hesaplanamaz (kur / matrah sözleşmesi yok).
    // Eksik tutar 0 sayılmaz ve talep tamamlanmış gibi kayda geçmez (PENDING talep muhasebe günlüğüne de yazılır,
    // UYAP kapısını kilitler) → hiçbir kayıt yazılmadan gerekçesiyle reddedilir.
    const { basis, principal } = readOpeningBasis(caseItem);
    const refuse = ({ calculable: _calculable, reasonCode, ...detail }: OpeningExpenseBasisNotCalculable) => new ConflictException({ code: reasonCode, ...detail });
    if (!basis.calculable) throw refuse(basis);

    // Asıl alacak, masraf paketiyle aynı ölçüden okunur (case-principal.ts): onaylı değer bağlı kalemdendir (owner 19.11.2026),
    // iptal / feragat edilmiş kalem girmez. Matrah okunamıyorsa peşin harç 0 yazılmaz: talep oluşmaz, neden bildirilir.
    const gap = openingPrincipalGap(principal, feeCaseTypeOfCase(caseItem));
    if (gap) throw refuse(gap);
    const asilAlacak = principal.principal;

    // Çek/Senet takiplerinde tazminat ve komisyon ekle
    const isCek = caseItem.type === 'CHECK';
    
    let tazminat = 0;
    let komisyon = 0;
    
    // S25: matraha yalnız kayıtlı çek tazminatı ve komisyon kalemleri girer; oranlar üst sınırdır, talep edilmeden eklenmez
    if (isCek) {
      const recorded = await this.prisma.claimItem.findMany({
        where: { caseId, tenantId, itemType: { in: ['CHECK_PENALTY', 'EXPENSE'] }, status: { notIn: ['CANCELLED', 'WAIVED'] } },
        select: { itemType: true, description: true, commissionBasis: true, status: true, currency: true, demandedAmount: true, amount: true },
      });
      tazminat = recorded.filter((item) => item.itemType === 'CHECK_PENALTY' && (item.currency || 'TRY') === (caseItem.currency || 'TRY')).reduce((sum, item) => sum + Number(item.demandedAmount ?? item.amount), 0);
      komisyon = recordedCommission(recorded, caseItem.currency);
    }

    // Takip öncesi faiz (vade tarihi varsa)
    const takipOncesiFaiz = await this.openingPreInterest(tenantId, caseItem, principal);

    // TAKİP TUTARI = Asıl Alacak + Tazminat + Komisyon + Takip Öncesi Faiz
    const takipTutari = asilAlacak + tazminat + komisyon + takipOncesiFaiz;

    // Borçlu sayısı
    const debtorCount = caseItem.debtors?.length || 1;

    // Harç, pul ve tebligat tarifeden okunur (S42); tarifede olmayan kalem talebi gerekçesiyle durdurur.
    const suggested = this.expenseCalculator.calculateOpeningExpenses({
      principalAmount: takipTutari,
      caseType: feeCaseTypeOfCase(caseItem),
      debtorCount,
      takipTarihi: caseItem.caseDate ? turkeyCalendarDate(caseItem.caseDate) : undefined,
    });
    const totalAmount = this.expenseCalculator.calculateTotal(suggested);
    // W4 D1: otomatik kalemler kanonik katalogtan varsayılan client-safe açıklama alır.
    const calculatedItems = suggested.map(({ itemCode, label, suggestedAmount }) => ({
      itemCode,
      label,
      suggestedAmount,
      description: findExpenseCatalogEntry(itemCode)?.defaultClientDescription ?? label,
    }));

    // Default due date: 5 iş günü sonra
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 7);

    // Transaction ile oluştur
    const result = await this.prisma.$transaction(async (tx) => {
      // Yukarıdaki "zaten oluşturulmuş" denetimi ile yazma arasında kilit yoktu: eşzamanlı iki istek (ya da dosya açılışının
      // arka plan işi ile açık istek) iki talep ve iki günlük kaydı yazıyordu. Aynı dosyanın açılış seti yazımları
      // serileştirilir; kural kilit altında yeniden denetlenir (kilit işlem bitince kendiliğinden bırakılır).
      await this.assertNewRequestFinanceStillVisible(tx, tenantId, userId, caseId); // set dosya başına tektir: bütün müvekkiller
      await this.lockOpeningExpenseSet(tx, tenantId, caseId);
      const targetClientId = await resolveExpenseTarget(tx, caseId, tenantId, clientId);
      const concurrent = await tx.expenseRequest.findFirst({
        where: { caseId, tenantId, stageCode: 'OPENING', status: { not: 'CANCELLED' } },
        select: { id: true },
      });
      if (concurrent) {
        throw new BadRequestException(OPENING_EXPENSE_ALREADY_CREATED);
      }
      const closedCase = await requireClosedCaseReason(tx, tenantId, caseId, closedCaseReason);

      // ExpenseRequest oluştur
      const expenseRequest = await tx.expenseRequest.create({
        data: {
          tenantId,
          caseId,
          clientId: targetClientId,
          packageCode: 'OPENING',
          stageCode: 'OPENING',
          gateType: 'BLOCKING',
          totalSuggested: totalAmount,
          totalAmount,
          dueDate,
          status: 'PENDING',
          createdById: userId,
          paidTotal: 0,
        },
      });

      // ExpenseRequestItem'ları oluştur
      for (let i = 0; i < calculatedItems.length; i++) {
        const item = calculatedItems[i];
        await tx.expenseRequestItem.create({
          data: {
            expenseRequestId: expenseRequest.id,
            itemCode: item.itemCode,
            label: item.label,
            description: (item as any).description ?? findExpenseCatalogEntry(item.itemCode)?.defaultClientDescription,
            suggestedAmount: item.suggestedAmount,
            finalAmount: item.suggestedAmount,
            calcParams: {},
            sortOrder: i,
          },
        });
      }

      // Audit log
      await tx.expenseAuditLog.create({
        data: {
          expenseRequestId: expenseRequest.id,
          action: 'CREATED',
          details: { stageCode: 'OPENING', itemCount: calculatedItems.length, totalAmount, ...closedCase },
          userId,
        },
      });

      await this.writeExpenseRequestRecordedJournal(tx, tenantId, userId, expenseRequest as JournalableExpenseRequestRow);
      return expenseRequest;
    });

    this.logger.log(`Opening expense set created for case ${caseId}: ${result.id}`);
    return result;
  }

  /**
   * Aynı dosyanın açılış masraf seti yazımlarını serileştirir. Yalnız AYNI anahtarı kullanan işlemler birbirini bekler;
   * kilit işlem (transaction) bitince kendiliğinden bırakılır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestService.createOpeningExpenseSet() (yazma işlemi içinde, "zaten oluşturulmuş" denetiminden önce)
   * </remarks>
   */
  private async lockOpeningExpenseSet(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<void> {
    const lockKeyText = `expense-request-opening-set:${tenantId}:${caseId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKeyText}, 0))`;
  }

  /**
   * Aşama bazlı masraf seti oluştur
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.createStageExpenses() → POST /expense-requests/case/:caseId/stage/:stageCode
   * - WorkflowEngine.updateCaseStage() → aşama değişiminde arka planda (ENFORCEMENT → RE_NOTIFICATION, SEIZURE → SEIZURE,
   *   SALE_REQUEST → SALE); o yolda hata yalnız sunucu günlüğüne yazılır
   * </remarks>
   *
   * İSTEK ANAHTARI (isteğe bağlı, owner 2026-10-03): `options.idempotencyKey` verilirse aynı (büro, anahtar, dosya, aşama, hedef)
   * tekrarı yeni talep YAZMAZ, mevcut talebi `idempotentReplay: true` ile döndürür; aynı anahtar farklı içerikle ya da iptal
   * edilmiş talebin anahtarıyla gelirse 409. Anahtarsız çağrılar bu korumanın DIŞINDADIR; iş akışı yolu anahtarı aşama
   * geçişi satırından türetir (F06 R03 PR-2).
   *
   * KAPALI DOSYA (FINAL R03 K-EK-07): kapalı / arşivdeki dosyada `options.closedCaseReason` zorunludur; iş akışı gerekçe
   * vermediği için bu dosyada set yazmaz (409), neden Finans bölümünde okunur.
   */
  async createStageExpenseSet(
    caseId: string,
    stageCode: string,
    tenantId: string,
    userId: string,
    options?: { idempotencyKey?: unknown; clientId?: unknown; closedCaseReason?: unknown },
  ) {
    const template = EXPENSE_SET_TEMPLATES[stageCode as keyof typeof EXPENSE_SET_TEMPLATES];
    if (!template) {
      throw new BadRequestException(`Geçersiz aşama kodu: ${stageCode}`);
    }

    const keyCheck = checkStageExpenseIdempotencyKey(options?.idempotencyKey);
    if (!keyCheck.ok) {
      throw new BadRequestException({ code: keyCheck.code, message: keyCheck.message });
    }
    const idempotencyKey = keyCheck.key;

    // Açılış setinin tek üreticisi createOpeningExpenseSet'tir. Aşama hesaplayıcısı açılış kalemlerini tanımaz (altı kalemin
    // beşi 0 yazılıyordu) ve bu yol açılışın "zaten oluşturulmuş" ile peşin harç matrahı denetimlerinden geçmiyordu.
    if (template.code === 'OPENING') {
      // Açılış seti kendi dosya kilidi ve "zaten oluşturulmuş" denetimiyle korunur; istek anahtarı bu uçta DESTEKLENMEZ.
      // Sessizce yok sayılırsa istemci korunduğunu sanır → açıkça reddedilir.
      if (idempotencyKey) {
        throw new BadRequestException({
          code: IDEMPOTENCY_KEY_UNSUPPORTED_FOR_OPENING,
          message: 'Açılış masraf seti idempotencyKey kabul etmez; açılış seti dosya başına tek kez oluşturulur',
        });
      }
      return this.createOpeningExpenseSet(caseId, tenantId, userId, options?.clientId, options?.closedCaseReason);
    }

    // Aşama geçişinin seti (sunucunun türettiği anahtar) geçiş başına tektir: kapıdaki gibi dosyanın bütün müvekkilleri aranır.
    const financeClientId = idempotencyKey?.startsWith(AUTOMATION_IDEMPOTENCY_KEY_PREFIX) ? undefined : options?.clientId;
    const write = async (tx: Prisma.TransactionClient) => {
      await this.assertNewRequestFinanceStillVisible(tx, tenantId, userId, caseId, financeClientId);
      if (idempotencyKey) await this.lockStageExpenseIdempotencyKey(tx, tenantId, idempotencyKey);
      const clientId = await resolveExpenseTarget(tx, caseId, tenantId, options?.clientId);
      // Case bilgilerini al
      const caseItem = await tx.case.findFirst({
        where: { id: caseId, tenantId },
        include: { claimItems: true, dues: true },
      });

      if (!caseItem) {
        throw new NotFoundException('Takip bulunamadı');
      }
      const principalItems = activePrincipalItems(caseItem.claimItems);

      const requestFingerprint = stageExpenseRequestFingerprint({ caseId, stageCode: template.code, clientId });
      if (idempotencyKey) {
        const existing = await tx.expenseRequest.findFirst({ where: { tenantId, idempotencyKey } });
        if (existing) return this.replayStageExpenseRequest(existing, requestFingerprint, { caseId, stageCode: template.code, clientId });
      }
      // Haciz harcı ve satış harcı TL tarifesi oranıdır: aşağıda toplanan anapara alacak kalemleri TL değilse hesaplanamaz
      // (kur / matrah sözleşmesi yok). Eksik tutar 0 sayılmaz ve talep tamamlanmış gibi kayda geçmez (PENDING talep muhasebe
      // günlüğüne de yazılır, UYAP kapısını kilitler) → hiçbir kayıt yazılmadan gerekçesiyle reddedilir. Oranlı kalemi
      // olmayan set (yeniden tebligat) etkilenmez.
      const basis = evaluateStageExpenseBasis(template, {
        caseCurrency: caseItem.currency,
        basisRecordCurrencies: principalItems.map((item) => item.currency),
      });
      if (!basis.calculable) {
        throw new ConflictException({
          code: basis.reasonCode,
          message: basis.message,
          stageCode: basis.stageCode,
          requiredInfo: basis.requiredInfo,
          notCalculableItems: basis.notCalculableItems,
          caseCurrency: basis.caseCurrency,
          basisCurrencies: basis.basisCurrencies,
          tariffCurrency: basis.tariffCurrency,
        });
      }
      const unreadable = stageBasisUnreadable(template, caseItem);
      if (unreadable) throw new ConflictException(unreadable);
      const closedCase = await requireClosedCaseReason(tx, tenantId, caseId, options?.closedCaseReason);

      // Anapara hesapla
      const principalAmount = principalItems.reduce(
        (sum, item) => sum + (item.amount?.toNumber() || 0),
        0
      );

      const caseData: CaseData = {
        principalAmount,
        caseType: caseItem.type || 'ILAMSIZ',
      };

      const calculatedItems = this.expenseCalculator.calculateStageExpenses(stageCode, caseData);
      const totalAmount = this.expenseCalculator.calculateTotal(calculatedItems);

      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + 7);


      const expenseRequest = await tx.expenseRequest.create({
        data: {
          tenantId,
          caseId,
          clientId,
          packageCode: stageCode,
          stageCode,
          gateType: template.gateType as ExpenseGateType,
          totalSuggested: totalAmount,
          totalAmount,
          dueDate,
          status: 'PENDING',
          createdById: userId,
          paidTotal: 0,
          ...(idempotencyKey ? { idempotencyKey, requestFingerprint } : {}),
        },
      });

      for (let i = 0; i < calculatedItems.length; i++) {
        const item = calculatedItems[i];
        await tx.expenseRequestItem.create({
          data: {
            expenseRequestId: expenseRequest.id,
            itemCode: item.itemCode,
            label: item.label,
            suggestedAmount: item.suggestedAmount,
            finalAmount: item.suggestedAmount,
            calcParams: item.calcParams as any,
            sortOrder: i,
          },
        });
      }

      await tx.expenseAuditLog.create({
        data: {
          expenseRequestId: expenseRequest.id,
          action: 'CREATED',
          details: { stageCode, itemCount: calculatedItems.length, totalAmount, ...closedCase },
          userId,
        },
      });

      await this.writeExpenseRequestRecordedJournal(tx, tenantId, userId, expenseRequest as JournalableExpenseRequestRow);
      return idempotencyKey ? { ...expenseRequest, idempotentReplay: false } : expenseRequest;

    };
    try {
      const result = await this.prisma.$transaction(write);
      this.logger.log(`Stage expense set resolved for case ${caseId}, stage ${stageCode}: ${result.id}`);
      return result;
    } catch (error) {
      // A legacy concurrent writer may not use our advisory key lock. Revalidate
      // the canonical target in a fresh transaction before replaying its winner.
      if (idempotencyKey && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return this.prisma.$transaction(async tx => {
          await this.assertNewRequestFinanceStillVisible(tx, tenantId, userId, caseId, financeClientId);
          const clientId = await resolveExpenseTarget(tx, caseId, tenantId, options?.clientId);
          const winner = await tx.expenseRequest.findFirst({ where: { tenantId, idempotencyKey } });
          if (!winner) throw error;
          return this.replayStageExpenseRequest(winner, stageExpenseRequestFingerprint({ caseId, stageCode: template.code, clientId }), { caseId, stageCode: template.code, clientId });
        });
      }
      throw error;
    }
  }

  /**
   * Aynı (büro, anahtar) ile kayıtlı talep bulunduğunda: aynı içerik → mevcut talep (tekrar), farklı içerik / iptal edilmiş
   * talep → 409. Hiçbir yazım yapmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestService.createStageExpenseSet() (kilit öncesi, kilit altı ve P2002 sonrası)
   * </remarks>
   */
  private replayStageExpenseRequest(
    existing: Prisma.ExpenseRequestGetPayload<object>, requestFingerprint: string,
    target: { caseId: string; stageCode: string; clientId: string },
  ) {
    // Old fingerprints did not bind the target. Replay is provable only when the
    // persisted case, stage AND client agree; never rewrite the historical row.
    const legacy = stageExpenseRequestFingerprint({ caseId: target.caseId, stageCode: target.stageCode });
    const provenLegacy = existing.requestFingerprint === legacy && existing.caseId === target.caseId
      && existing.stageCode === target.stageCode && existing.clientId === target.clientId;
    const decision = decideStageExpenseIdempotency(existing, provenLegacy ? legacy : requestFingerprint);
    if (decision.outcome !== 'REPLAY') {
      throw new ConflictException({ code: decision.code, message: decision.message });
    }
    this.logger.log(`Stage expense set replayed for idempotency key (request ${existing.id})`);
    return { ...existing, idempotentReplay: true };
  }

  /**
   * Aynı (büro, istek anahtarı) aşama masraf seti yazımlarını serileştirir; kilit işlem bitince kendiliğinden bırakılır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestService.createStageExpenseSet() (yazma işlemi içinde, anahtarla yeniden okumadan önce)
   * </remarks>
   */
  private async lockStageExpenseIdempotencyKey(tx: Prisma.TransactionClient, tenantId: string, idempotencyKey: string): Promise<void> {
    const lockKeyText = `expense-request-stage-key:${tenantId}:${idempotencyKey}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKeyText}, 0))`;
  }
  private async writeExpenseRequestRecordedJournal(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actorUserId: string,
    expenseRequest: JournalableExpenseRequestRow,
  ): Promise<void> {
    const draft = this.buildExpenseRequestRecordedJournalDraft(tenantId, actorUserId, expenseRequest);

    try {
      const write = await this.journalWriter.write({ draft }, tx);
      if (!write.ok) {
        throw new ConflictException(`ExpenseRequest journal write failed: ${write.errors.map((error) => error.code).join(', ')}`);
      }
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      const message = error instanceof Error ? error.message : 'unknown error';
      throw new ConflictException(`ExpenseRequest journal write failed: WRITER_EXCEPTION (${message})`);
    }
  }
  private buildExpenseRequestRecordedJournalDraft(
    tenantId: string,
    actorUserId: string,
    expenseRequest: JournalableExpenseRequestRow,
  ): ValidatedJournalEntryDraft {
    const createdAt = expenseRequest.createdAt instanceof Date ? expenseRequest.createdAt : new Date(expenseRequest.createdAt);
    const createdAtIso = createdAt.toISOString();
    const sourceVersion = `${createdAtIso}:${expenseRequest.id}:RECORDED`;
    const payload: ExpenseRequestJournalSource['payload'] = {
      kind: 'RECORDED',
      amount: new Prisma.Decimal(expenseRequest.totalAmount as Prisma.Decimal.Value).toString(),
      caseId: expenseRequest.caseId,
      clientId: expenseRequest.clientId,
      expenseRequestId: expenseRequest.id,
      cancelGuard: null,
    };
    const source: ExpenseRequestJournalSource = {
      tenantId,
      sourceType: 'EXPENSE_REQUEST',
      sourceId: expenseRequest.id,
      sourceVersion,
      sourceAction: 'recorded',
      occurredAt: createdAtIso,
      effectiveDate: createdAtIso.slice(0, 10),
      actorId: actorUserId,
      currency: expenseRequest.currency,
      sourceHash: createCanonicalSourceHash({
        tenantId,
        sourceType: 'EXPENSE_REQUEST',
        sourceId: expenseRequest.id,
        sourceAction: 'recorded',
        sourceVersion,
        occurredAt: createdAtIso,
        effectiveDate: createdAtIso.slice(0, 10),
        actorId: actorUserId,
        currency: expenseRequest.currency,
        payload,
      }),
      metadata: {
        sourceName: 'expense-request',
        status: 'RECORDED',
      },
      payload,
    };

    const built = buildAccountingJournal(source);
    if (!built.ok) {
      throw new ConflictException(`ExpenseRequest journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
    }

    const validated = validateJournalDraft(built.draft);
    if (!validated.ok) {
      throw new ConflictException(`ExpenseRequest journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
    }

    return validated.draft;
  }
  private async writeExpensePaymentRecordedJournal(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actorUserId: string,
    expenseRequest: { id: string; caseId: string; clientId: string; currency: string },
    expensePayment: JournalableExpensePaymentRow,
  ): Promise<void> {
    const draft = this.buildExpensePaymentRecordedJournalDraft(tenantId, actorUserId, expenseRequest, expensePayment);

    try {
      const write = await this.journalWriter.write({ draft }, tx);
      if (!write.ok) {
        throw new ConflictException(`ExpensePayment journal write failed: ${write.errors.map((error) => error.code).join(', ')}`);
      }
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      const message = error instanceof Error ? error.message : 'unknown error';
      throw new ConflictException(`ExpensePayment journal write failed: WRITER_EXCEPTION (${message})`);
    }
  }

  private buildExpensePaymentRecordedJournalDraft(
    tenantId: string,
    actorUserId: string,
    expenseRequest: { id: string; caseId: string; clientId: string; currency: string },
    expensePayment: JournalableExpensePaymentRow,
  ): ValidatedJournalEntryDraft {
    const createdAt = expensePayment.createdAt instanceof Date ? expensePayment.createdAt : new Date(expensePayment.createdAt);
    const paymentDate = expensePayment.paymentDate instanceof Date ? expensePayment.paymentDate : new Date(expensePayment.paymentDate);
    const createdAtIso = createdAt.toISOString();
    const paymentDateIso = paymentDate.toISOString();
    const effectiveDate = paymentDateIso.slice(0, 10);
    const sourceVersion = `${createdAtIso}:${expensePayment.id}:RECORDED`;
    const payload: ExpensePaymentJournalSource['payload'] = {
      amount: new Prisma.Decimal(expensePayment.amount as Prisma.Decimal.Value).toString(),
      caseId: expenseRequest.caseId,
      clientId: expenseRequest.clientId,
      expenseRequestId: expenseRequest.id,
      expensePaymentId: expensePayment.id,
      paymentMethod: expensePayment.method,
      reference: expensePayment.reference,
    };
    const source: ExpensePaymentJournalSource = {
      tenantId,
      sourceType: 'EXPENSE_PAYMENT',
      sourceId: expensePayment.id,
      sourceVersion,
      sourceAction: 'recorded',
      occurredAt: paymentDateIso,
      effectiveDate,
      actorId: actorUserId,
      currency: expenseRequest.currency,
      sourceHash: createCanonicalSourceHash({
        tenantId,
        sourceType: 'EXPENSE_PAYMENT',
        sourceId: expensePayment.id,
        sourceAction: 'recorded',
        sourceVersion,
        occurredAt: paymentDateIso,
        effectiveDate,
        actorId: actorUserId,
        currency: expenseRequest.currency,
        payload,
      }),
      metadata: {
        sourceName: 'expense-payment',
        status: 'RECORDED',
      },
      payload,
    };

    const built = buildAccountingJournal(source);
    if (!built.ok) {
      throw new ConflictException(`ExpensePayment journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
    }

    const validated = validateJournalDraft(built.draft);
    if (!validated.ok) {
      throw new ConflictException(`ExpensePayment journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
    }

    return validated.draft;
  }
  /**
   * FINAL R03 K-EK-02 (= F07 K9) — dosyanın avans hesabı yoksa ilk masraf ödemesi hesabı AYNI işlemde açar; ödeme geri alınırsa
   * hesap da geri alınır. Hesap talebin para biriminde ve sıfır bakiyeyle açılır; bakiyeyi yalnız ardından gelen kredi yazar.
   *
   * Hesap DOSYAYA aittir (`CaseBalance.caseId` tekil). Bu yüzden yalnız dosyanın tek uygun alacaklısı varsa ve talebin müvekkili
   * o alacaklıysa açılır. Alacaklı bağı yoksa ya da birden çok alacaklı varsa avansın kime ait olduğu belirsizdir: hesap açılmaz,
   * kredi adımı bugünkü 409'u (EXPENSE_PAYMENT_ADVANCE_MISSING) verir ve hiçbir satır yazılmaz.
   *
   * Kilit: anahtar metni, avans hesabını açan diğer yazıcılarınkiyle (CaseBalanceService.resolveCurrencyBalance) BİREBİR aynı
   * olmalıdır; aksi halde eşzamanlı ilk kayıtlar birbirini beklemez. Dosya satırı bu kilitten ÖNCE tutulur (KEY SHARE): masraf
   * oluşturma da önce dosyayı, sonra bu kilidi alır (resolveExpenseTarget → kredi); ters sıra karşılıklı kilitlenme üretirdi.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestService.recordPayment() → POST /expense-requests/:id/payment ve :id/receive
   * </remarks>
   */
  private async openAdvanceAccountForFirstPayment(
    tx: Prisma.TransactionClient, tenantId: string, request: { caseId: string; clientId: string; currency: string },
  ): Promise<boolean> {
    const { caseId, clientId, currency } = request;
    if (await tx.caseBalance.findUnique({ where: { caseId }, select: { id: true } })) return false;
    const { candidates } = await loadExpenseTargetStatus(tx, caseId, tenantId);
    if (candidates.length !== 1 || candidates[0].clientId !== clientId) return false;
    await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} AND "tenantId" = ${tenantId} FOR KEY SHARE`;
    await lockCaseAdvance(tx, tenantId, caseId);
    // Kilit beklenirken hesap başka bir işlemde açılmış olabilir → ikinci hesap yazılmaz, var olan hesap kullanılır.
    const opened = await tx.caseBalance.createMany({
      data: [{ tenantId, caseId, currency, balance: 0, lowThreshold: 500 }], skipDuplicates: true,
    });
    return opened.count === 1;
  }

  /**
   * Ödeme kaydet ve durum güncelle
   */
  async recordPayment(tenantId: string, requestId: string, payment: PaymentInput, userId: string) {
    // Callers: ExpenseRequestController.recordPayment; markAsReceived legacy alias (same CPE command).
    const command = normalizeExpensePayment(tenantId, requestId, userId, payment);
    // F07 R03 PR-1 (§3.12), K-EK-01: ödeme / alındı yazma kapsamına bağlıdır; kapsam dışı talep var olmayan taleple aynı
    // 404'ü alır (yazım yok). Bayraklar kapalıyken ek sorgu yoktur; roller değişmez.
    await this.assertRequestWritable(tenantId, requestId, userId);
    // Bu ödemeden SONRAKİ ortak kalan (işlem içinde, kilit altında hesaplanır); kısmi ödeme e-postası bunu kullanır.
    let remainingAfterPayment: Prisma.Decimal | null = null;
    const responseInclude = {
      case: { select: { id: true, fileNumber: true } },
      client: { select: { id: true, name: true } },
      payments: true,
    } as const;
    const result = await this.prisma.$transaction(async (tx) => {
      await this.assertFinanceStillVisible(tx, tenantId, requestId, userId);
      const keyLock = `expense-payment-key:${tenantId}:${command.idempotencyKey}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${keyLock}, 0))`;
      // Sıra: ödeme anahtarı → ortak kalan kilidi (mahsup / iade ile aynı) → talep satırı.
      const request = await this.findRemainingLockedRequest(tx, tenantId, requestId);
      if (request.status === 'CANCELLED') {
        throw new ConflictException({ code: 'EXPENSE_PAYMENT_PARENT_CANCELLED', message: 'İptal edilmiş talebe ödeme kaydedilemez' });
      }

      const existing = await tx.balanceLedger.findUnique({
        where: { tenantId_postingKey: { tenantId, postingKey: command.postingKey } },
        include: { caseBalance: { select: { tenantId: true, caseId: true } } },
      });
      if (existing) {
        const previousPayment = existing.sourceId ? await tx.expensePayment.findFirst({
          where: { id: existing.sourceId, expenseRequestId: requestId },
        }) : null;
        const previousAudit = previousPayment ? await tx.expenseAuditLog.findFirst({
          where: {
            expenseRequestId: requestId, action: 'PAYMENT_RECORDED',
            details: { path: ['paymentId'], equals: previousPayment.id },
          },
        }) : null;
        const details = previousAudit?.details as Record<string, unknown> | null;
        if (!previousPayment || existing.type !== 'CREDIT'
          || existing.source !== `expense_payment:${previousPayment.id}`
          || existing.caseBalance.tenantId !== tenantId || existing.caseBalance.caseId !== request.caseId
          || details?.commandFingerprint !== command.fingerprint) {
          throw new ConflictException({ code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'Aynı ödeme anahtarı farklı içerikle kullanılamaz' });
        }
        const updated = await tx.expenseRequest.findFirst({
          where: { id: requestId, tenantId }, include: responseInclude,
        });
        return { updated: updated!, request, replayed: true, paymentId: previousPayment.id };
      }
      // Tekrar bakışından SONRA: önceden yazılmış ödemenin yinelenen isteği eski kaydı döndürmeyi sürdürür.
      assertPaymentNotInFuture(command.paymentDate);

      // §3.3: avukatın karşıladığı talebe ödeme yazılmaz (avansa ikinci kredi oluşmaz); K5 kararına kadar 409.
      if (request.status === 'LAWYER_PAID') {
        throw new ConflictException({ code: 'EXPENSE_PAYMENT_LAWYER_PAID_BLOCKED', message: 'Avukatın karşıladığı masraf talebine ödeme kaydedilemez' });
      }
      // Historical receive-only rows are not silently converted or credited a second time.
      if (request.status === 'RECEIVED') {
        throw new ConflictException({ code: 'EXPENSE_PAYMENT_LEGACY_RECEIPT_REQUIRES_RECONCILIATION', message: 'Eski alındı kaydı otomatik olarak yeni ödemeye dönüştürülemez' });
      }
      const total = new Prisma.Decimal(request.totalAmount);
      const paid = new Prisma.Decimal(request.paidTotal);
      if (total.isNegative() || paid.isNegative() || paid.gt(total)
        || (request.status === 'PAID' && !paid.eq(total))
        || (request.status === 'PARTIAL' && (paid.isZero() || paid.gte(total)))) {
        throw new ConflictException({ code: 'EXPENSE_PAYMENT_STATE_INCONSISTENT', message: 'Talebin ödeme toplamı ve durumu tutarsız' });
      }
      if (typeof request.currency !== 'string' || request.currency.length === 0) {
        throw new ConflictException({ code: 'EXPENSE_PAYMENT_CURRENCY_MISSING', message: 'Talep para birimi açıkça belirtilmelidir' });
      }
      // §3.1: tavan ortak kalan hesabıdır (toplam − ödenen − net mahsup − net iade), ortak kilit altında okunur.
      // Mahsup ya da iadeyle kapanmış talepte kalan sıfırdır → her yeni ödeme aynı 400 ile reddedilir.
      const remaining = await (this.settlementRead ?? new ClientSettlementReadService(this.prisma))
        .computeExpenseRemaining(tx, tenantId, request.id, total, paid);
      const newPaid = paid.plus(command.amount);
      if (command.amount.gt(remaining) || newPaid.gt(total)) {
        const shown = remaining.isNegative() ? new Prisma.Decimal(0) : remaining;
        // B02-EK-1: dağıtıma ayrılan tutar tavanı değiştirmez; kullanıcı ekranda gördüğü iki sayıyı ret metninde de görür.
        const reserved = (await sumOpenReimbursementReservations(tx, tenantId, [request.id])).get(request.id);
        const reservedText = reserved?.gt(0) ? ` (kesinleşmemiş dağıtıma ayrılan: ${reserved.toFixed(2)} ${request.currency})` : '';
        throw new BadRequestException(`Ödeme tutarı kalan tutarı aşıyor. Kalan: ${shown.toFixed(2)} ${request.currency}${reservedText}`);
      }
      remainingAfterPayment = remaining.minus(command.amount);
      // Statü kuralı değişmedi: PAID yalnız DOĞRUDAN ödenen toplam = talep toplamı iken (mahsup / iade nakit ödemeye eklenmez).
      const newStatus: ExpenseRequestStatus = newPaid.eq(total) ? 'PAID' : 'PARTIAL';
      const createdPayment = await tx.expensePayment.create({
        data: {
          expenseRequestId: requestId, amount: command.amount, paymentDate: command.paymentDate,
          method: command.method, reference: command.reference, notes: command.notes,
          matchedBy: command.matchedBy, matchedById: userId,
        },
      });
      await this.writeExpensePaymentRecordedJournal(tx, tenantId, userId, request, {
        id: createdPayment.id, expenseRequestId: requestId,
        amount: createdPayment.amount ?? command.amount,
        paymentDate: createdPayment.paymentDate ?? command.paymentDate,
        method: createdPayment.method ?? command.method,
        reference: createdPayment.reference ?? command.reference,
        createdAt: createdPayment.createdAt ?? command.paymentDate,
      });
      const advanceAccountOpened = await this.openAdvanceAccountForFirstPayment(tx, tenantId, request);
      await this.caseBalanceService.credit(tenantId, request.caseId, {
        amount: command.amount.toNumber(), currency: request.currency, source: `expense_payment:${createdPayment.id}`,
        sourceId: createdPayment.id, description: `Masraf ödemesi - ${command.reference || 'Manuel'}`,
      }, userId, { tx, currency: request.currency, postingKey: command.postingKey });
      const updated = await tx.expenseRequest.update({
        where: { id: requestId },
        data: {
          paidTotal: newPaid.toNumber(), status: newStatus,
          paidAt: newStatus === 'PAID' ? new Date() : undefined,
          paidAmount: newStatus === 'PAID' ? total.toNumber() : undefined,
          respondedAt: new Date(),
          ...(command.receiptProvided ? { receiptDocId: command.receiptDocId } : {}),
        },
        include: responseInclude,
      });
      await tx.expenseAuditLog.create({
        data: {
          expenseRequestId: requestId, action: 'PAYMENT_RECORDED', userId,
          details: {
            amount: command.amount.toNumber(), method: command.method, reference: command.reference,
            newPaidTotal: newPaid.toNumber(), newStatus, paymentId: createdPayment.id,
            idempotencyKey: command.idempotencyKey, commandFingerprint: command.fingerprint,
            ...(advanceAccountOpened ? { advanceAccountOpened } : {}),
          },
        },
      });
      // F07 R03 PR-4 (§3.8): kalanı bitiren ödeme, YALNIZ bu talebe bağlı açık takip / gecikme görevlerini kapatır (talep satırı
      // kilidinden sonra, aynı işlemde). Ölçü ortak kalandır, kayıtlı durum değil (B02-EK-3 / K-EK-05): kalanın bir bölümü mahsup
      // ya da iadeyle kapandıysa durum PARTIAL kalır, görev yine kapanır.
      // Kapsam denetimi ile kapanış AYRIDIR: `taskId` bağı başka büro ya da dosyayı
      // gösteriyorsa ödeme 409 ile geri alınır (satır kilitlenerek okunur); doğru kapsamdaki görev önceden kapanmış, iptal
      // edilmiş ya da Kontrolde ise ödeme geçer ve görev değişmez — koşullu yazımın sıfır satır etkilemesi hata değildir.
      if (remainingAfterPayment.lte(0)) {
        await closeExpenseTasksInTx(tx, tenantId, { id: requestId, caseId: request.caseId, taskId: updated.taskId },
          'EXPENSE_PAYMENT', new Date());
        // F07 K11: kalanı biten talebin bekleyen gönderim onayları da kapanır.
        await this.sendApproval?.closeOpenApprovals(tx, tenantId, userId, requestId);
      }
      return { updated, request, replayed: false, paymentId: createdPayment.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    // Provider delivery remains best-effort after commit; replay never dispatches again.
    if (!result.replayed) {
      await this.notifyPayment(tenantId, userId, result.request.clientId, result.request.caseId,
        result.updated.status, command.amount.toNumber(), Number(result.updated.paidTotal),
        Number(result.request.totalAmount), result.paymentId, result.request.currency, remainingAfterPayment);
      this.logger.log(`Payment recorded for expense ${requestId}: ${command.amount.toFixed(2)} ${result.request.currency}`);
    }
    return { ...result.updated, idempotentReplay: result.replayed };
  }


  /** Actor-facing correction reader only. No financial mutation or broader payment-history access. */
  async getPaymentReversalOptions(tenantId: string, requestId: string, actorUserId: string) {
    return this.prisma.$transaction(async tx => {
      const parent = await this.reversalParentForActor(tx, tenantId, requestId, actorUserId);
      const payments = await tx.expensePayment.findMany({ where: { expenseRequestId: parent.id }, orderBy: [{ paymentDate: 'asc' }, { id: 'asc' }] });
      const options = [];
      let correctable = false;
      for (const payment of payments) {
        let completedAt: string | null = null, blockedReason: string | null = null, impact: AdvanceImpact | null = null;
        try {
          const source = await this.publicReversalSource(tx, parent, payment);
          if (source.reversal) completedAt = source.reversal.completedAt!.toISOString();
          else if (parent.status === 'CANCELLED') blockedReason = 'EXPENSE_PAYMENT_PARENT_CANCELLED_BLOCKED';
          else {
            impact = await this.reversalImpact(tx, parent, payment, source.balance);
            blockedReason = correctionReason(impact);
          }
        } catch (error) {
          if (!(error instanceof ConflictException)) throw error;
          blockedReason = 'EXPENSE_PAYMENT_REVERSAL_SOURCE_INCONSISTENT';
        }
        options.push({ expensePaymentId: payment.id, originalAmount: payment.amount.toFixed(2), currency: parent.currency,
          paymentDate: payment.paymentDate.toISOString(), completedAt, eligible: false, blockedReason,
          // Hiçbir ödeme doğrudan düzeltilemez; avans yetse de belge ve ikinci kişi onayı aranır (owner kararı 27.12.2026, soru 80).
          ...(impact ? { correction: await this.shownImpact(tx, parent, impact, actorUserId) } : {}) });
        correctable ||= !!impact;
      }
      return { expenseRequestId: parent.id, caseId: parent.caseId, payments: options,
        ...(correctable ? { documents: await listAdvanceEvidence(tx, { tenantId, caseId: parent.caseId, userId: actorUserId, clientIds: [parent.clientId] }) } : {}) };
    });
  }

  /**
   * HTTP correction: authorization precedes replay; every check shares the same transaction. Bu yol ters kayıt YAZMAZ: avans
   * yetse de belge ister ve ikinci kişinin onayına gönderir (owner kararı 27.12.2026, soru 80; R06b A1).
   */
  async reversePaymentForActor(tenantId: string, requestId: string, paymentId: string, reason: string, actorUserId: string, documentId?: string) {
    const input = expensePaymentReversalInput({ reason, ...(documentId === undefined ? {} : { documentId }) });
    return this.prisma.$transaction(async tx => {
      await this.assertFinanceStillVisible(tx, tenantId, requestId, actorUserId);
      const target = await this.lockReversalTarget(tx, tenantId, requestId, paymentId, actorUserId);
      const { parent, payment, reversal, impact } = target;
      if (reversal) return this.publicReversalResult(reversal, 'REPLAYED');
      const { note } = await this.shownImpact(tx, parent, impact, actorUserId);
      if (input.documentId === undefined) {
        throw new ConflictException({
          code: correctionReason(impact),
          message: `Bu ödeme kaydı doğrudan düzeltilemez; kayıt yapılmadı. ${note} Ödeme gerçekten hatalı kaydedildiyse dayanak evrakı seçip düzeltmeyi ikinci kişinin onayına gönderin.`,
        });
      }
      if (!this.officeApproval) throw ledgerCorrectionUnavailable();
      const intent = await this.paymentCorrectionIntent(tx, tenantId, target, impact, { reason: input.reason, documentId: input.documentId }, actorUserId);
      const request = await this.officeApproval.createPendingRequestInTransaction({
        tenantId, actionCode: EXPENSE_PAYMENT_CORRECTION_ACTION_CODE, targetType: EXPENSE_PAYMENT_CORRECTION_TARGET_TYPE, targetRef: payment.id,
        requesterUserId: actorUserId, savedIntent: intent, reason: input.reason,
        idempotencyKey: ledgerCorrectionKey(EXPENSE_PAYMENT_CORRECTION_ACTION_CODE, payment.id, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, expensePaymentId: payment.id, expenseRequestId: parent.id,
        originalAmount: payment.amount.toFixed(2), currency: parent.currency, message: `${approvalRequestedMessage(request)} ${note}` };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /**
   * Onaylanan düzeltme: talep edenin yetkisi, kapsamı, evrak ve tutarlar karar işleminde yeniden okunur; talepten sonra değişen
   * hiçbir şey yazılmaz. Dosya bakiyesi yalnız bu yolda eksiye düşebilir (K-2). Caller: ExpensePaymentCorrectionApprovalHandler.
   */
  async applyApprovedPaymentCorrection(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as { expenseRequestId?: unknown; reason?: unknown; documentId?: unknown };
    if (typeof saved?.expenseRequestId !== 'string' || typeof saved.reason !== 'string' || typeof saved.documentId !== 'string') throw ledgerCorrectionStale();
    const { expenseRequestId } = saved;
    await requireRequesterAuthority(() => this.reversalParentForActor(tx, req.tenantId, expenseRequestId, req.requesterUserId));
    const target = await this.lockReversalTarget(tx, req.tenantId, expenseRequestId, req.targetRef, req.requesterUserId);
    if (target.reversal) throw ledgerCorrectionStale();
    const intent = await this.paymentCorrectionIntent(tx, req.tenantId, target, target.impact, { reason: saved.reason, documentId: saved.documentId }, req.requesterUserId);
    assertLedgerCorrectionCurrent(req, intent);
    await this.reversePaymentInTransaction(tx, req.tenantId, target.payment.id, {
      reason: saved.reason,
      correction: { officeApprovalRequestId: req.id, approvedById: req.approverUserId!, documentId: saved.documentId, ...target.impact },
    }, req.requesterUserId);
    const completed = await this.publicReversalSource(tx, target.parent, target.payment);
    if (!completed.reversal) throw new ConflictException({ code: 'EXPENSE_PAYMENT_REVERSAL_SOURCE_INCONSISTENT' });
    await withdrawPaymentMessage(tx, req.tenantId, target.payment.id);
  }

  /** Düzeltmenin kilitleri ve denetimleri; talep ve onay AYNI yoldan geçer. `reversal` doluysa düzeltme zaten yazılmıştır. */
  private async lockReversalTarget(tx: Prisma.TransactionClient, tenantId: string, requestId: string, paymentId: string, actorUserId: string) {
    // Sıra: ortak kalan kilidi (mahsup / iade / ödeme ile aynı) → talep satırı (K-EK-05: ters kayıt da kalana göre görev açar).
    const lockTarget = await this.lockSharedRemaining(tx, tenantId, requestId);
    await lockExpenseRequest(tx, tenantId, requestId);
    const parent = await this.reversalParentForActor(tx, tenantId, requestId, actorUserId);
    this.assertSharedRemainingTarget(lockTarget, parent);
    const payment = await tx.expensePayment.findFirst({ where: { id: paymentId, expenseRequestId: parent.id } });
    if (!payment) throw new NotFoundException('Masraf ödemesi bulunamadı');
    const source = await this.publicReversalSource(tx, parent, payment);
    if (source.reversal) return { parent, payment, reversal: source.reversal, impact: null };
    if (parent.status === 'CANCELLED') throw new ConflictException({ code: 'EXPENSE_PAYMENT_PARENT_CANCELLED_BLOCKED' });
    // Dosyanın avans kilidi, hesap satırından ÖNCE (ters sıra gider yoluyla ölü kilit kurar): geri alma müvekkilin avansını azaltır,
    // eş zamanlı gider müvekkil toplamını bundan önce okuyup sonra yazamaz (karar 20).
    await lockCaseAdvance(tx, tenantId, parent.caseId);
    // All new corrections sharing this account serialize, including different expense parents.
    // NO KEY UPDATE: dağıtım, hesaba bağlı avans hareketini ortak kilitten ÖNCE yazar (satırda KEY SHARE); FOR UPDATE onunla
    // çakışır ve iki komut birbirini beklerdi (40P01). Bakiye güncellemesi zaten bu kipte kilitler.
    await tx.$queryRaw`SELECT "id" FROM "CaseBalance" WHERE "id" = ${source.balance.id}
      AND "tenantId" = ${tenantId} AND "caseId" = ${parent.caseId} FOR NO KEY UPDATE`;
    const locked = await tx.caseBalance.findFirst({ where: { id: source.balance.id, tenantId, caseId: parent.caseId } });
    if (!locked || locked.currency !== source.credit.currency) throw new ConflictException({ code: 'EXPENSE_PAYMENT_REVERSAL_SOURCE_INCONSISTENT' });
    return { parent, payment, reversal: null, impact: await this.reversalImpact(tx, parent, payment, locked) };
  }

  /** Ters kaydın müvekkilin kullanılabilir avansına etkisi. Hesap gider sınırıyla aynıdır (karar 20, soru 11-B). */
  private async reversalImpact(tx: Prisma.TransactionClient, parent: Prisma.ExpenseRequestGetPayload<{}>, payment: Prisma.ExpensePaymentGetPayload<{}>,
    account: Prisma.CaseBalanceGetPayload<{}>) {
    const ownership = await loadCaseOwnership(tx, { tenantId: parent.tenantId, caseId: parent.caseId, caseBalanceId: account.id });
    return advanceImpact(ownership, parent.clientId, account, payment.amount);
  }

  /** Kişiye gösterilen etki. Dosya bakiyesinin durumu yalnız dosyanın bütün müvekkillerine mali izni olana yazılır; onay kaydı tamdır. */
  private async shownImpact(tx: Prisma.TransactionClient, parent: Prisma.ExpenseRequestGetPayload<{}>, impact: AdvanceImpact, actorUserId: string) {
    const { fileNegative, ...own } = impact;
    const shown = (await isClientFinanceHidden(tx, parent.tenantId, actorUserId, { cases: { id: parent.caseId } })) ? own : { ...own, fileNegative };
    return { ...shown, note: advanceImpactNote(shown, parent.currency) };
  }

  private async paymentCorrectionIntent(tx: Prisma.TransactionClient, tenantId: string,
    { parent, payment }: { parent: Prisma.ExpenseRequestGetPayload<{}>; payment: Prisma.ExpensePaymentGetPayload<{}> },
    impact: AdvanceImpact, input: { reason: string; documentId: string }, userId: string): Promise<LedgerCorrectionIntent> {
    const document = await requireAdvanceEvidence(tx, { tenantId, caseId: parent.caseId, userId, clientIds: [parent.clientId] }, input.documentId);
    const client = await tx.client.findFirst({ where: { id: parent.clientId, tenantId }, select: { displayName: true, companyName: true, name: true, firstName: true, lastName: true } });
    return {
      version: 'EXPENSE_PAYMENT_CORRECTION_V1', caseId: parent.caseId, expenseRequestId: parent.id, expensePaymentId: payment.id, clientId: parent.clientId,
      amount: payment.amount.toFixed(2), currency: parent.currency, paymentDate: payment.paymentDate.toISOString(), ...impact,
      reason: input.reason, documentId: document.id,
      display: { clientName: advanceClientName(client), documentTitle: document.title },
    };
  }

  private publicReversalResult(row: Prisma.ExpensePaymentReversalGetPayload<{}>, status: 'REPLAYED') {
    // Replay metadata contains historical parent totals, never a current financial balance.
    return { status, expensePaymentReversalId: row.id, expensePaymentId: row.expensePaymentId,
      expenseRequestId: row.expenseRequestId, originalAmount: row.amount.toFixed(2), currency: row.currency,
      completedAt: row.completedAt!.toISOString() };
  }

  private async reversalParentForActor(tx: Prisma.TransactionClient, tenantId: string, requestId: string, actorUserId: string) {
    await this.requireOfficeAdminActor(tx, tenantId, actorUserId, EXPENSE_CORRECTION_FORBIDDEN);
    const scope = await resolveExpenseViewWhere(tx, this.workScope as never, tenantId, actorUserId);
    const parent = await tx.expenseRequest.findFirst({ where: { id: requestId, tenantId, ...(scope ? { AND: [scope] } : {}) } });
    if (!parent) throw new NotFoundException('Masraf talebi bulunamadı');
    await assertClientObjectScope(tx, tenantId, actorUserId, parent.clientId, parent.caseId);
    return parent;
  }

  /** Require the original complete bridge; ambiguous/partial legacy rows are not repaired here. */
  private async publicReversalSource(tx: Prisma.TransactionClient, parent: Prisma.ExpenseRequestGetPayload<{}>, payment: Prisma.ExpensePaymentGetPayload<{}>) {
    const fail = () => { throw new ConflictException({ code: 'EXPENSE_PAYMENT_REVERSAL_SOURCE_INCONSISTENT' }); };
    if (!parent.currency?.trim() || parent.currency !== parent.currency.trim() || payment.expenseRequestId !== parent.id || payment.amount.lte(0)) fail();
    const journals = await tx.accountingJournalEntry.findMany({ where: { tenantId: parent.tenantId, sourceType: 'EXPENSE_PAYMENT', sourceId: payment.id,
      sourceAction: 'recorded', entryType: 'EXPENSE_PAYMENT_RECORDED' }, include: { lines: true, reversedByEntry: { include: { lines: true } } }, take: 2 });
    const credits = await tx.balanceLedger.findMany({ where: { tenantId: parent.tenantId, source: `expense_payment:${payment.id}`, sourceId: payment.id, type: 'CREDIT' }, take: 2 });
    if (journals.length !== 1 || credits.length !== 1) fail();
    const journal = journals[0], credit = credits[0];
    const balance = await tx.caseBalance.findFirst({ where: { id: credit.caseBalanceId, tenantId: parent.tenantId, caseId: parent.caseId } });
    if (!balance || balance.currency !== parent.currency || credit.currency !== parent.currency || !credit.amount.eq(payment.amount)
      || journal.caseId !== parent.caseId || journal.currency !== parent.currency || journal.reversalOfEntryId) fail();
    const expected = this.buildExpensePaymentRecordedJournalDraft(parent.tenantId, payment.matchedById ?? '', parent, payment);
    const coordinates = ['lineNo', 'accountCode', 'direction', 'currency', 'tenantId', 'caseId', 'clientId', 'caseClientId', 'collectionId',
      'dispositionLineId', 'payoutId', 'offsetId', 'expenseRequestId', 'expensePaymentId', 'expenseApplicationId', 'balanceLedgerId'] as const;
    if (journal.lines.length !== expected.lines.length || expected.lines.some(want => !journal.lines.some(got =>
      coordinates.every(key => (got[key] ?? null) === (want[key] ?? null)) && got.amount.eq(want.amount)))) fail();
    const reversals = await tx.expensePaymentReversal.findMany({ where: { tenantId: parent.tenantId, expensePaymentId: payment.id, kind: 'REVERSAL' }, take: 2 });
    const debits = await tx.balanceLedger.findMany({ where: { tenantId: parent.tenantId, source: `expense_payment:${payment.id}:reversal`, sourceId: payment.id }, take: 2 });
    if (reversals.length > 1) fail();
    const reversal = reversals[0] ?? null;
    if (!reversal) { if (journal.reversedByEntry || debits.length) fail(); }
    else {
      const mirror = journal.reversedByEntry, debit = debits[0];
      if (reversal.status !== 'COMPLETED' || !reversal.completedAt || reversal.expenseRequestId !== parent.id || reversal.originalJournalEntryId !== journal.id
        || reversal.originalBalanceLedgerId !== credit.id || reversal.reversalJournalEntryId !== mirror?.id || reversal.reversalBalanceLedgerId !== debit?.id
        || reversal.currency !== parent.currency || !reversal.amount.eq(payment.amount) || !mirror || debits.length !== 1 || debit.type !== 'DEBIT'
        || debit.caseBalanceId !== credit.caseBalanceId || debit.currency !== credit.currency || !debit.amount.eq(payment.amount.negated())
        || mirror.tenantId !== parent.tenantId || mirror.caseId !== parent.caseId || mirror.currency !== parent.currency
        || mirror.entryType !== 'ACCOUNTING_JOURNAL_REVERSAL' || mirror.sourceId !== journal.id || mirror.sourceType !== 'ACCOUNTING_JOURNAL_ENTRY'
        || mirror.sourceAction !== 'reversal' || mirror.lines.length !== journal.lines.length
        || journal.lines.some(original => !mirror.lines.some(line => coordinates.every(key => key === 'direction'
          ? line.direction === (original.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT') : (line[key] ?? null) === (original[key] ?? null)) && line.amount.eq(original.amount)))) fail();
      const audits = await tx.expenseAuditLog.findMany({ where: { expenseRequestId: parent.id, action: 'PAYMENT_REVERSED',
        details: { path: ['expensePaymentReversalId'], equals: reversal.id } }, take: 2 });
      const auditDetails = audits.length === 1 && isJsonObject(audits[0].details) ? audits[0].details as Record<string, unknown> : null;
      if (!auditDetails || auditDetails.expensePaymentId !== payment.id || auditDetails.originalJournalEntryId !== journal.id
        || auditDetails.reversalJournalEntryId !== mirror?.id || auditDetails.originalBalanceLedgerId !== credit.id
        || auditDetails.reversalBalanceLedgerId !== debit?.id) fail();
    }
    return { journal, credit, balance: balance!, reversal };
  }

  /**
   * Ters kaydı yazan TEK gövde. Onay bilgisi (`input.correction`) zorunludur; eski iç giriş `reversePayment` onaysız yazabildiği için
   * kaldırıldı (soru 80). Caller: applyApprovedPaymentCorrection.
   */
  private async reversePaymentInTransaction(
    tx: Prisma.TransactionClient, tenantId: string, expensePaymentId: string, input: ReversePaymentInput,
    userId: string,
  ): Promise<ReversePaymentResult> {
    if ((input.kind ?? 'REVERSAL') === 'REFUND') {
      throw new ConflictException({
        code: 'EXPENSE_PAYMENT_REFUND_POLICY_MISSING',
        message: 'ExpensePayment refund policy is not mapped by the reversal runtime.',
      });
    }
    const correction = input.correction as ApprovedPaymentCorrection | undefined;
    if (!correction?.officeApprovalRequestId || !correction.documentId || !correction.approvedById || correction.approvedById === userId) {
      throw new ConflictException({ code: CORRECTION_APPROVAL_REQUIRED, message: 'Ödeme düzeltmesi belge ve ikinci kişinin onayı olmadan yazılamaz.' });
    }
    const existingReversal = await tx.expensePaymentReversal.findFirst({
      where: { tenantId, expensePaymentId, kind: 'REVERSAL' },
    });
    if (existingReversal) {
      return toExpensePaymentReversalResult(existingReversal, 'REPLAYED');
    }

    const payment = await tx.expensePayment.findFirst({
      where: { id: expensePaymentId, expenseRequest: { is: { tenantId } } },
      include: { expenseRequest: true },
    });
    if (!payment) {
      throw new NotFoundException({
        code: 'EXPENSE_PAYMENT_REVERSAL_PAYMENT_NOT_FOUND',
        message: 'ExpensePayment not found for tenant.',
      });
    }

    // recordPayment and reversal both change paidTotal; use the fresh parent after the same shared + row locks.
    const lockTarget = await this.lockSharedRemaining(tx, tenantId, payment.expenseRequestId);
    await lockExpenseRequest(tx, tenantId, payment.expenseRequestId);
    const racedReversal = await tx.expensePaymentReversal.findFirst({
      where: { tenantId, expensePaymentId, kind: 'REVERSAL' },
    });
    if (racedReversal) return toExpensePaymentReversalResult(racedReversal, 'REPLAYED');
    const parent = await tx.expenseRequest.findFirst({ where: { id: payment.expenseRequestId, tenantId } });
    if (!parent) throw new NotFoundException('Masraf talebi bulunamadı');
    this.assertSharedRemainingTarget(lockTarget, parent);
    if (parent.status === 'CANCELLED') {
      throw new ConflictException({
        code: 'EXPENSE_PAYMENT_PARENT_CANCELLED_BLOCKED',
        message: 'ExpensePayment reversal for a CANCELLED parent ExpenseRequest is not mapped.',
        expensePaymentId: payment.id,
        expenseRequestId: parent.id,
      });
    }

    const originalJournal = await tx.accountingJournalEntry.findFirst({
      where: {
        tenantId,
        sourceType: 'EXPENSE_PAYMENT',
        sourceId: payment.id,
        sourceAction: 'recorded',
        entryType: 'EXPENSE_PAYMENT_RECORDED',
      },
      select: { id: true },
    });
    if (!originalJournal) {
      throw new ConflictException({
        code: 'EXPENSE_PAYMENT_REVERSAL_ORIGINAL_JOURNAL_MISSING',
        message: 'ExpensePayment recorded journal entry is required before reversal.',
        expensePaymentId: payment.id,
        expenseRequestId: parent.id,
      });
    }

    const originalBalanceLedger = await tx.balanceLedger.findFirst({
      where: {
        tenantId,
        source: `expense_payment:${payment.id}`,
        sourceId: payment.id,
        type: BalanceLedgerType.CREDIT,
      },
      select: { id: true, caseBalanceId: true, amount: true, currency: true },
    });

    const contract = this.paymentReversalContract.buildContract({
      tenantId,
      expensePaymentId: payment.id,
      expenseRequestId: parent.id,
      originalJournalEntryId: originalJournal.id,
      originalBalanceLedgerId: originalBalanceLedger?.id ?? null,
      amount: payment.amount.toString(),
      currency: parent.currency,
      parentPaidTotal: parent.paidTotal.toString(),
      reason: input.reason,
      requestedById: userId,
      requestKind: 'REVERSAL',
    });
    const paidAfter = new Prisma.Decimal(contract.parentAfterReversal.paidTotal);
    const nextStatus = recomputeExpenseRequestStatusAfterPaymentReversal(parent, paidAfter);
    const remainingBefore = await (this.settlementRead ?? new ClientSettlementReadService(this.prisma))
      .computeExpenseRemaining(tx, tenantId, parent.id, new Prisma.Decimal(parent.totalAmount), new Prisma.Decimal(parent.paidTotal));

    const pendingReversal = await tx.expensePaymentReversal.create({
      data: {
        tenantId: contract.tenantId,
        expensePaymentId: contract.expensePaymentId,
        expenseRequestId: contract.expenseRequestId,
        kind: contract.kind,
        status: contract.initialStatus,
        amount: contract.amount,
        currency: contract.currency,
        originalJournalEntryId: contract.originalJournalEntryId,
        originalBalanceLedgerId: contract.originalBalanceLedgerId,
        idempotencyKey: contract.idempotencyKey,
        reason: contract.reason,
        requestedById: contract.requestedById,
        requestedAt: new Date(contract.requestedAtIso),
        metadata: {
          sourceName: 'expense-payment-reversal-runtime',
          parentPaidTotalBefore: parent.paidTotal.toString(),
          parentPaidTotalAfter: contract.parentAfterReversal.paidTotal,
          expenseRequestStatusBefore: parent.status,
          expenseRequestStatusAfter: nextStatus,
          correction: { ...correction },
        },
      },
    });

    const journalReversal = await reverseAccountingJournalEntryInTransaction(
      tx,
      this.journalWriter,
      tenantId,
      userId,
      originalJournal.id,
      { reason: contract.reason, evidenceRef: correction.documentId },
    );
    if (journalReversal.status !== 'CREATED') {
      throw new ConflictException({ code: 'EXPENSE_PAYMENT_REVERSAL_SOURCE_INCONSISTENT' });
    }

    const ledgerReversal = originalBalanceLedger
      ? await this.caseBalanceService.reverseExpensePaymentCreditInTransaction(
          tx,
          tenantId,
          parent.caseId,
          {
            expensePaymentId: payment.id,
            originalBalanceLedgerId: originalBalanceLedger.id,
            caseBalanceId: originalBalanceLedger.caseBalanceId,
            amount: contract.amount,
            currency: originalBalanceLedger.currency ?? contract.currency,
            description: `Masraf odeme reversal - ${payment.reference ?? 'Manuel'}`,
          },
          userId,
        )
      : null;

    const updateData: Prisma.ExpenseRequestUpdateInput = {
      paidTotal: paidAfter,
      status: nextStatus,
    };
    if (nextStatus !== 'PAID') {
      updateData.paidAt = null;
      updateData.paidAmount = null;
    }

    await tx.expenseRequest.update({
      where: { id: parent.id },
      data: updateData,
    });

    const completedReversal = await tx.expensePaymentReversal.update({
      where: { id: pendingReversal.id },
      data: {
        status: 'COMPLETED',
        reversalJournalEntryId: journalReversal.reversalJournalEntryId,
        reversalBalanceLedgerId: ledgerReversal?.ledgerId ?? null,
        completedAt: new Date(),
        metadata: {
          sourceName: 'expense-payment-reversal-runtime',
          originalJournalEntryId: originalJournal.id,
          reversalJournalEntryId: journalReversal.reversalJournalEntryId,
          originalBalanceLedgerId: originalBalanceLedger?.id ?? null,
          reversalBalanceLedgerId: ledgerReversal?.ledgerId ?? null,
          parentPaidTotalBefore: parent.paidTotal.toString(),
          parentPaidTotalAfter: contract.parentAfterReversal.paidTotal,
          expenseRequestStatusBefore: parent.status,
          expenseRequestStatusAfter: nextStatus,
          journalStatus: journalReversal.status,
          correction: { ...correction },
        },
      },
    });

    await tx.expenseAuditLog.create({
      data: {
        expenseRequestId: parent.id,
        action: 'PAYMENT_REVERSED',
        details: {
          expensePaymentId: payment.id,
          expensePaymentReversalId: completedReversal.id,
          originalJournalEntryId: originalJournal.id,
          reversalJournalEntryId: journalReversal.reversalJournalEntryId,
          originalBalanceLedgerId: originalBalanceLedger?.id ?? null,
          reversalBalanceLedgerId: ledgerReversal?.ledgerId ?? null,
          paidTotalBefore: parent.paidTotal.toString(),
          paidTotalAfter: contract.parentAfterReversal.paidTotal,
          statusBefore: parent.status,
          statusAfter: nextStatus,
          correction: { ...correction },
        },
        userId,
      },
    });
    // K-EK-05: bitmiş kalan ters kayıtla yeniden doğduysa sistemin kapattığı görevler aynı işlemde yeniden açılır.
    await syncExpenseTasksWithRemaining(tx, tenantId, {
      expenseRequestId: parent.id, remainingBefore, remainingAfter: remainingBefore.plus(payment.amount), producer: 'EXPENSE_PAYMENT_REVERSAL',
    });

    return toExpensePaymentReversalResult(
      completedReversal,
      'CREATED',
      contract.parentAfterReversal.paidTotal,
      nextStatus,
    );

  }

  /**
   * Ödeme bildirimi maili — BEST-EFFORT. Token derleme + dispatch tamamen try/catch içinde:
   * mail (veya okuma) başarısız olsa bile commit'li ödeme DEĞİŞMEZ, throw etmez.
   * Yalnız PAID → PAYMENT_RECEIVED ve PARTIAL → PARTIAL_PAYMENT_BALANCE (m35-4).
   * refId = ExpensePayment.id → her ödeme ayrı mail olayı (m35-1).
   */
  private async notifyPayment(
    tenantId: string,
    userId: string,
    clientId: string,
    caseId: string,
    newStatus: ExpenseRequestStatus,
    paymentAmount: number,
    newPaidTotal: number,
    totalAmount: number,
    paymentId: string | null,
    currency: string,
    // F07 R03 PR-1: ödeme işleminde kilit altında hesaplanan ortak kalan (mahsup ve iade düşülmüş). Kısmi ödeme e-postasının
    // "kalan" tutarı YALNIZ budur; verilmezse eski `toplam − ödenen` hesabına DÜŞÜLMEZ (nihai kapanış B02), e-posta gitmez.
    canonicalRemaining?: Prisma.Decimal | null,
  ): Promise<void> {
    if (newStatus !== 'PAID' && newStatus !== 'PARTIAL') return; // yalnız PAID/PARTIAL
    if (!paymentId) return;
    if (newStatus === 'PARTIAL' && !canonicalRemaining) {
      // Mahsup / iadeyi görmeyen bir "kalan" müvekkile yazılmaz. Ödeme kaydı commit edilmiştir ve değişmez.
      this.logger.warn(`EXPENSE_PAYMENT_EMAIL_REMAINING_UNAVAILABLE: ödeme kaydı korundu; ortak kalan verilmediği için kısmi ödeme e-postası gönderilmedi (payment=${paymentId})`);
      return;
    }
    // Existing PAYMENT_RECEIVED/PARTIAL_PAYMENT_BALANCE system templates label amounts as TL.
    // A committed non-TRY payment must not trigger that incorrect financial statement.
    if (currency !== 'TRY') {
      this.logger.warn('EXPENSE_PAYMENT_EMAIL_CURRENCY_UNSUPPORTED: ödeme kaydı korundu; TRY dışı ödeme için mevcut TL şablonu kullanılmadı');
      return;
    }

    try {
      const [client, kase, office] = await Promise.all([
        this.prisma.client.findFirst({
          where: { id: clientId, tenantId },
          select: { displayName: true, name: true, firstName: true, lastName: true },
        }),
        this.prisma.case.findFirst({
          where: { id: caseId, tenantId },
          select: { fileNumber: true, executionFileNumber: true },
        }),
        this.office.getOfficeIdentity(tenantId),
      ]);

      const tokens: Record<string, string> = {
        clientName: client?.displayName || client?.name || [client?.firstName, client?.lastName].filter(Boolean).join(' ') || 'Müvekkil',
        caseFileNumber: kase?.fileNumber ?? '',
        executionFileNumber: kase?.executionFileNumber ?? '',
        totalAmount: totalAmount.toFixed(2),
        currency,
        officeName: office?.name ?? '',
      };

      const templateCode = newStatus === 'PAID' ? 'PAYMENT_RECEIVED' : 'PARTIAL_PAYMENT_BALANCE';
      if (newStatus === 'PARTIAL') {
        tokens.paidAmount = paymentAmount.toFixed(2); // bu ödeme (m35-2)
        tokens.remainingAmount = canonicalRemaining!.toFixed(2); // yukarıda zorunlu kılındı (eski hesap yedeği yok)
        // B02-EK-3 / K-EK-05: kalanı mahsup / iade ile biten talepte "kalan 0" gerekçesiyle yazılır. Alan her kısmi ödemede vardır
        // (kalan varken boş metin): şablon `Kalan Tutar: {{remainingAmount}} TL{{settlementClause}}` ile kullanır.
        const total = new Prisma.Decimal(totalAmount), paidTotal = new Prisma.Decimal(newPaidTotal);
        tokens.settlementClause = isExpenseClosedByOffsetOrReimbursement({ status: newStatus, totalAmount: total, paidTotal, remaining: canonicalRemaining! })
          ? ` (${total.minus(paidTotal).toFixed(2)} TL mahsup / iade ile kapandı)` : '';
      }

      await this.dispatcher.dispatch(tenantId, userId, {
        clientId,
        caseId,
        templateCode,
        type: 'PAYMENT_INFO',
        tokens,
        refType: 'ExpensePayment',
        refId: paymentId,
      });
    } catch (e: any) {
      this.logger.warn(`Ödeme maili tetiklenemedi (${newStatus}, payment=${paymentId}): ${e.message}`);
    }
  }

  /**
   * Masraf talebi e-postası gönder (NotificationService kullanarak)
   */
  async sendExpenseEmail(tenantId: string, requestId: string, userId: string) {
    return this.expenseNotification.sendExpenseRequest(tenantId, requestId, userId);
  }

  /**
   * F07 R03 PR-3 — gönderim ve hatırlatma komutlarının ÖN kapısı: aktör ve görünüm kapsamı, diğer bütün kapılardan
   * (ödeme hesabı, kalem, şablon, alıcı, iç onay) ÖNCE doğrulanır. Kapsam dışı kullanıcı var olmayan taleple AYNI 404'ü
   * alır; hiçbir denetim kaydı (`EMAIL_FAILED` dahil), onay satırı ya da neden üretilmez.
   * - Görünüm kapsamı: `assertRequestWritable` (bayraklar kapalıyken ek sorgu yok).
   * - Aktör kapsamı: 3a iç onay kapısının kullandığı müvekkil / dosya nesne kapsamı (`assertClientObjectScope`; dosyaya
   *   bağlı avukat ya da görüntüleme yetkili personel). Kural burada YENİDEN tanımlanmaz, aynı yüklem öne alınır; roller
   *   değişmez. Etkin USER / ADMIN olmayan hesap mevcut 403'ü alır.
   * Dosya açılış otomasyonu bu kapıyı KULLANMAZ (o yol `sendExpenseEmail` çağırır; kapsamı onay kapısında denetlenir).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.sendExpenseEmail() → POST /expense-requests/:id/send-email
   * - ExpenseRequestController.sendReminder() → POST /expense-requests/:id/send-reminder
   * </remarks>
   */
  async assertSendActorScope(tenantId: string, requestId: string, actorUserId: string): Promise<void> {
    await this.assertRequestWritable(tenantId, requestId, actorUserId);
    const request = await this.prisma.expenseRequest.findFirst({ where: { id: requestId, tenantId }, select: { clientId: true, caseId: true } });
    if (!request) throw new NotFoundException('Masraf talebi bulunamadı');
    try {
      await assertClientObjectScope(this.prisma, tenantId, actorUserId, request.clientId, request.caseId);
    } catch (error) {
      // Kapsam dışı müvekkil / dosya: talebin varlığı açıklanmaz.
      if (error instanceof NotFoundException) throw new NotFoundException('Masraf talebi bulunamadı');
      throw error;
    }
  }

  /**
   * Masraf talebi penceresinin gönderim denemesi: gerçek gönderim (`sendExpenseRequest`) + sonucun mevcut sonuç
   * sözleşmesiyle adlandırılması. Başarıda sağlayıcı KABULÜ bildirilir (alıcıya teslim doğrulanmaz); başarısızlıkta neden son
   * e-posta denemesinin denetim kaydından çözülür (dosya açılış sonucuyla aynı eşleme) ve yeniden denenebilirlik bildirilir.
   * Talep durumunu ve gönderim kurallarını DEĞİŞTİRMEZ; yeniden deneme aynı talep üzerinden aynı uçla yapılır (ikinci talep yok).
   * F07 R03 PR-3 (§3.6): çağrı önceden gönderilmiş kayda denk geldiyse (`newlySent: false`) yeni kabul bildirilmez;
   * `EMAIL_ALREADY_SENT` + "Yeniden gönderilmedi" döner (`success` alanı #3103 sözleşmesi gereği `true` kalır).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.sendExpenseEmail() → POST /expense-requests/:id/send-email
   * </remarks>
   */
  async sendExpenseEmailWithOutcome(tenantId: string, requestId: string, userId: string) {
    const result = await this.expenseNotification.sendExpenseRequest(tenantId, requestId, userId);
    if ('approvalRequired' in result && result.approvalRequired) return result;
    if (result.success === true) {
      const notResent = 'newlySent' in result && result.newlySent === false;
      return { ...result, ...(notResent ? buildExpenseEmailNotResentOutcome() : buildExpenseEmailAcceptedOutcome()) };
    }

    const request = await this.prisma.expenseRequest.findFirst({
      where: { id: requestId, tenantId },
      select: {
        auditLogs: {
          where: { action: { in: [...EXPENSE_EMAIL_ATTEMPT_ACTIONS] } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { action: true, details: true },
        },
      },
    });
    const last = request?.auditLogs?.[0];
    const failure = describeOpeningExpenseEmailFailure(
      last?.action === 'EMAIL_FAILED' ? openingExpenseEmailReasonOfAuditDetails(last.details) : 'DELIVERY_NOT_CONFIRMED',
    );
    return { ...result, ...buildExpenseEmailNotSentResult(failure) };
  }

  /**
   * Dosya için masraf özeti getir
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.getExpenseSummary() → GET /expense-requests/case/:caseId/summary.
   * </remarks>
   */
  async getExpenseSummaryForCase(tenantId: string, caseId: string, clientId?: string, remainingCurrency?: string): Promise<ExpenseSummary> {
    if (remainingCurrency !== undefined) {
      if (typeof remainingCurrency !== 'string' || !/^[A-Z]{3}$/.test(remainingCurrency) || typeof clientId !== 'string' || !clientId.trim()) {
        throw new BadRequestException('Kalan masraf okuması için müvekkil ve açık para birimi zorunludur.');
      }
      if (!this.settlementRead) throw new ServiceUnavailableException('Kalan masraf hesabı kullanılamıyor.');
    }
    // TM3 Faz7-V: opsiyonel clientId → seçili müvekkile filtreli özet (çoklu-alacaklı dosyada
    // dosya-geneli yerine müvekkil-bazlı "talep/tahsil edilen masraf"). Salt-okuma; varsayılan
    // davranış (clientId yok) dosya-geneli kalır → mevcut çağıranlar etkilenmez.
    const requests = await this.prisma.expenseRequest.findMany({
      where: { tenantId, caseId, status: { not: 'CANCELLED' }, ...(clientId ? { clientId } : {}) },
    });

    const summary: ExpenseSummary = {
      totalRequested: 0,
      totalPaid: 0,
      totalPending: 0,
      requestCount: requests.length,
      paidCount: 0,
      pendingCount: 0,
      blockingUnpaid: 0,
    };

    // K-EK-06: bekleyen toplamlar talep satırı, iade seçicisi ve mahsupla AYNI ortak kalandandır; her talep bir kez okunur.
    const settlement = this.settlementRead ?? new ClientSettlementReadService(this.prisma);
    let pending = new Prisma.Decimal(0);
    let blocking = new Prisma.Decimal(0);
    let unpaid = new Prisma.Decimal(0);
    for (const req of requests) {
      const remaining = await settlement.computeExpenseRemaining(this.prisma, tenantId, req.id, req.totalAmount, req.paidTotal);

      summary.totalRequested += req.totalAmount.toNumber();
      summary.totalPaid += req.paidTotal.toNumber();
      pending = pending.plus(remaining);
      if (req.currency === remainingCurrency) unpaid = unpaid.plus(remaining);

      if (req.status === 'PAID') {
        summary.paidCount++;
      } else if ((EXPENSE_GATE_OPEN_STATUSES as readonly string[]).includes(req.status)) {
        summary.pendingCount++;
        if (req.gateType === 'BLOCKING') blocking = blocking.plus(remaining);
      }
    }
    summary.totalPending = pending.toNumber();
    summary.blockingUnpaid = blocking.toNumber();

    if (remainingCurrency !== undefined) {
      summary.expenseUnpaid = unpaid.toString();
      summary.expenseUnpaidCurrency = remainingCurrency;
    }
    return summary;
  }

  /**
   * F06 R03 PR-4 — dağıtım kararındaki masraf iadesi satırına bağlanabilecek masraf talepleri (sunucu taraflı seçici; salt okuma).
   * Yalnız şu şartların HEPSİNİ sağlayan talepler döner: aynı büro, aynı dosya, iptal değil, dağıtım için onaylı (APPROVED),
   * para birimi = `currency`, kalan > 0 ve (`caseClientId` verildiyse) talebin müvekkili o dosya alacaklısının müvekkili.
   * Kalan, post() ile AYNI hesaptır (ClientSettlementReadService.computeExpenseRemaining). İstemci süzgeç uydurmaz.
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.getReimbursableExpenses() → GET /expense-requests/case/:caseId/reimbursable.
   * </remarks>
   */
  async listReimbursableExpensesForCase(tenantId: string, caseId: string, currency: unknown, caseClientId?: unknown): Promise<ReimbursableExpenseCandidate[]> {
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
      throw new BadRequestException({ code: EXPENSE_REIMBURSABLE_CURRENCY_INVALID, message: 'Para birimi (currency) üç harfli ISO kodu olmalıdır.' });
    }
    let clientId: string | undefined;
    if (caseClientId !== undefined) {
      const creditor = typeof caseClientId === 'string' && caseClientId.trim()
        ? await this.prisma.caseClient.findFirst({
            where: { id: caseClientId, caseId, role: { in: ['ALACAKLI', 'ORTAK_ALACAKLI'] }, client: { tenantId } },
            select: { clientId: true },
          })
        : null;
      if (!creditor) {
        throw new BadRequestException({ code: EXPENSE_REIMBURSABLE_CASE_CLIENT_INVALID, message: 'Alacaklı (caseClientId) bu dosyaya ait değil ya da alacaklı rolünde değil.' });
      }
      clientId = creditor.clientId;
    }
    if (!this.settlementRead) throw new ServiceUnavailableException('Kalan masraf hesabı kullanılamıyor.');

    const requests = await this.prisma.expenseRequest.findMany({
      where: { tenantId, caseId, status: { not: 'CANCELLED' }, expenseApprovalStatus: 'APPROVED', currency, ...(clientId ? { clientId } : {}) },
      select: {
        id: true, notes: true, stageCode: true, clientId: true, currency: true, totalAmount: true, paidTotal: true, createdAt: true,
        client: { select: { name: true, displayName: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 200,
    });

    // Post edilmemiş açık dağıtımların (önerilmiş / onaylanmış) aynı talebe ayırdığı tutar da kalandan düşülür:
    // seçici, öneri doğrulamasının kabul edeceği tutarı gösterir.
    const reservedByExpense = await sumOpenReimbursementReservations(this.prisma, tenantId, requests.map((request) => request.id));
    const candidates: ReimbursableExpenseCandidate[] = [];
    for (const request of requests) {
      const actualRemaining = await this.settlementRead.computeExpenseRemaining(this.prisma, tenantId, request.id, request.totalAmount, request.paidTotal);
      const reserved = reservedByExpense.get(request.id) ?? new Prisma.Decimal(0);
      const remaining = actualRemaining.minus(reserved);
      if (!remaining.gt(0)) continue;
      const stageName = request.stageCode
        ? (EXPENSE_SET_TEMPLATES as Record<string, { name: string } | undefined>)[request.stageCode]?.name ?? request.stageCode
        : 'Manuel Masraf Talebi';
      candidates.push({
        expenseRequestId: request.id,
        description: request.notes?.trim() || stageName,
        stageCode: request.stageCode,
        clientId: request.clientId,
        clientName: request.client?.displayName || request.client?.name || '',
        currency: request.currency,
        totalAmount: request.totalAmount.toString(),
        remaining: remaining.toString(),
        commonRemaining: actualRemaining.toFixed(2),
        reservedForDistribution: reserved.toFixed(2),
        createdAt: request.createdAt.toISOString(),
      });
    }
    return candidates;
  }

  /**
   * Dosya için tüm masraf taleplerini detaylı getir
   */
  async getExpenseRequestsWithDetails(tenantId: string, caseId: string) {
    return this.prisma.expenseRequest.findMany({
      where: { tenantId, caseId },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        payments: { orderBy: { paymentDate: 'desc' } },
        client: { select: { id: true, name: true, displayName: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}

function recomputeExpenseRequestStatusAfterPaymentReversal(
  request: { totalAmount: Prisma.Decimal | Prisma.Decimal.Value; reminderCount?: number | null; lastReminderAt?: Date | null; sentAt?: Date | null },
  paidAfter: Prisma.Decimal,
): ExpenseRequestStatus {
  const totalAmount = new Prisma.Decimal(request.totalAmount as Prisma.Decimal.Value);
  if (paidAfter.gte(totalAmount)) return 'PAID';
  if (paidAfter.gt(0)) return 'PARTIAL';
  if ((request.reminderCount ?? 0) > 0 || request.lastReminderAt) return 'REMINDED';
  if (request.sentAt) return 'SENT';
  return 'PENDING';
}

function toExpensePaymentReversalResult(
  row: {
    id: string;
    expensePaymentId: string;
    expenseRequestId: string;
    originalJournalEntryId: string;
    reversalJournalEntryId: string | null;
    originalBalanceLedgerId: string | null;
    reversalBalanceLedgerId: string | null;
    metadata?: Prisma.JsonValue | null;
  },
  status: 'CREATED' | 'REPLAYED',
  paidTotal?: string | null,
  expenseRequestStatus?: ExpenseRequestStatus | null,
): ReversePaymentResult {
  const metadata = isJsonObject(row.metadata) ? (row.metadata as Record<string, unknown>) : {};
  const metadataPaidTotal = typeof metadata.parentPaidTotalAfter === 'string' ? metadata.parentPaidTotalAfter : null;
  const metadataStatus = isExpenseRequestStatus(metadata.expenseRequestStatusAfter) ? metadata.expenseRequestStatusAfter : null;

  return {
    status,
    expensePaymentReversalId: row.id,
    expensePaymentId: row.expensePaymentId,
    expenseRequestId: row.expenseRequestId,
    originalJournalEntryId: row.originalJournalEntryId,
    reversalJournalEntryId: row.reversalJournalEntryId ?? null,
    originalBalanceLedgerId: row.originalBalanceLedgerId ?? null,
    reversalBalanceLedgerId: row.reversalBalanceLedgerId ?? null,
    paidTotal: paidTotal ?? metadataPaidTotal,
    expenseRequestStatus: expenseRequestStatus ?? metadataStatus,
  };
}

function isJsonObject(value: Prisma.JsonValue | null | undefined): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isExpenseRequestStatus(value: unknown): value is ExpenseRequestStatus {
  return typeof value === 'string' && ['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'RECEIVED', 'PAID', 'LAWYER_PAID', 'OVERDUE', 'CANCELLED'].includes(value);
}
