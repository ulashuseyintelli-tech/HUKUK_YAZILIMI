import * as f03 from '../../common/f03-read-fields';
import { Injectable, Optional, BadRequestException, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  AccountingJournalWriterService,
  adaptClientOffsetSourceSnapshot,
  buildAccountingJournal,
  validateJournalDraft,
  type ClientOffsetSourceSnapshot,
} from '../accounting-journal';
import { isOfficeAdminCapacity, capacityFromUser } from '../policy-engine/effective-permission-mapping';
import { Capacity } from '../policy-engine/types/effective-permission.types';
import { ClientSettlementReadService } from './client-settlement-read.service';
import { CreateClientOffsetDto, ReverseClientOffsetDto, PreviewClientOffsetDto } from './dto/client-offset.dto';
import { clientOffsetLockKey } from './expense-remaining-lock';
import { payoutLockKey } from './payout-lock';
import { parseSettlementAmount } from './settlement-amount';
import { syncExpenseTasksWithRemaining } from '../expense-request/expense-task-link';
import { closeSettledExpenseApprovals } from '../expense-request/expense-settled-approvals';
import { ExpenseSendApprovalService } from '../client-notification/expense-send-approval.service';
import { lockAndAssertExecutionRole } from '../office-approval/office-approval-execution-authority';
import { actorExpenseScopeWhere } from './expense-visibility';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import { sumOpenReimbursementReservations } from './reimbursement-reservation';

const ZERO = new Prisma.Decimal(0);
const ELIGIBLE_ROLES = ['ALACAKLI', 'ORTAK_ALACAKLI'];
/** Olmayan, yabancı, iptal edilmiş ve aktörün masraf kapsamı dışındaki talep AYNI yanıtı alır (varlığı / durumu sızmaz). */
const EXPENSE_LEG_INVALID = 'expense leg geçersiz/yabancı veya CANCELLED (expenseRequestId/case/client/tenant uyuşmuyor)';

/** createOffset + previewOffset ORTAK leg seçimi (idempotencyKey/amount hariç). Cross-* doğrulaması bu alanlardan. */
interface OffsetLegSelection {
  clientId: string;
  currency: string;
  payableCaseId: string;
  payableCaseClientId: string;
  expenseCaseId: string;
  expenseRequestId: string;
}

export interface EligiblePayableBucket {
  payableCaseId: string;
  payableCaseClientId: string;
  clientId: string;
  currency: string;
  availableOutstanding: string;
  caseNumber: string;
  role: string;
}
export interface EligibleExpenseRequest {
  expenseCaseId: string;
  expenseRequestId: string;
  clientId: string;
  currency: string;
  unpaidAmount: string;
  /** Kesinleşmemiş dağıtımlara ayrılan tutar (iki ondalık). Kalandan düşülmez, mahsubu sınırlamaz; bilgidir (FINAL R03 B02-EK-1). */
  reservedForDistribution: string;
  caseNumber: string;
  requestStatus: string;
}
/** Kalanı olduğu hâlde yeni mahsuba kapalı talep ve nedeni (`blockedReason` = önizleme / uygulamadaki 409 iletisi). */
export interface OffsetBlockedExpenseRequest extends EligibleExpenseRequest {
  blockedCode: OffsetExpenseBlockCode;
  blockedReason: string;
}
export interface OffsetEligibility {
  clientId: string;
  currency: string;
  /** C-2a: actor mahsup uygulayabilir mi (isOfficeAdminCapacity). YALNIZ UX (drawer read-only); GÜVENLİK DEĞİL. */
  canApply: boolean;
  eligiblePayableBuckets: EligiblePayableBucket[];
  /** Mahsup seçicisi: yalnız mahsuba açık talepler (`offsetExpenseBlock` → null). */
  eligibleExpenseRequests: EligibleExpenseRequest[];
  /** Ödenmemiş ama mahsuba kapalı talepler; SEÇİLEMEZ, yalnız nedenini göstermek ve dağıtım bilgi listesi için. */
  offsetBlockedExpenseRequests: OffsetBlockedExpenseRequest[];
}

export type OffsetExpenseBlockCode =
  | 'OFFSET_EXPENSE_LAWYER_PAID_BLOCKED'
  | 'OFFSET_EXPENSE_LEGACY_RECEIPT_BLOCKED'
  | 'OFFSET_EXPENSE_NOT_APPROVED';

/**
 * Masraf talebi YENİ mahsuba kapalıysa nedeni, açıksa null.
 *  - K-EK-22: ödemenin reddettiği iki durum (ExpenseRequestService.recordPayment: LAWYER_PAID, RECEIVED) mahsupta da
 *    reddedilir; avukatın alacağı müvekkilin mahsubuyla karışmaz. Kalıcı engel olduğundan onay kuralından ÖNCE bildirilir.
 *  - F07 R03 K8: mahsup yalnız dağıtım onayı verilmiş masrafa uygulanır (masraf iadesindeki ölçüt: DispositionPostingService).
 * TEK kural: seçici (getEligibility), önizleme ve uygulama (validateLegs) bu işlevi kullanır; bu yüzden seçicide görünen
 * talep uygulamada başka ölçütle reddedilmez. Kayıtlı mahsuba, kalan hesabına, tekrar yanıtına ve mahsup iptaline
 * uygulanmaz. İptal edilmiş talep buraya gelmez (sorgu dışlar; bugünkü 400).
 */
export function offsetExpenseBlock(er: { status: string; expenseApprovalStatus: string }): { code: OffsetExpenseBlockCode; message: string } | null {
  if (er.status === 'LAWYER_PAID') {
    return {
      code: 'OFFSET_EXPENSE_LAWYER_PAID_BLOCKED',
      message: 'Avukatın karşıladığı masraf talebine mahsup uygulanamaz. Mahsup için başka bir masraf seçin.',
    };
  }
  if (er.status === 'RECEIVED') {
    return {
      code: 'OFFSET_EXPENSE_LEGACY_RECEIPT_BLOCKED',
      message: 'Bu masraf talebinde eski "alındı" kaydı var; mahsup uygulanamaz. Mahsup için başka bir masraf seçin.',
    };
  }
  if (er.expenseApprovalStatus !== 'APPROVED') {
    return {
      code: 'OFFSET_EXPENSE_NOT_APPROVED',
      message:
        er.expenseApprovalStatus === 'REJECTED'
          ? 'Bu masraf için dağıtım onayı reddedildi; mahsup yalnız dağıtım onayı verilmiş masrafa uygulanır. Dağıtım onayı verilmiş başka bir masraf seçin.'
          : 'Bu masrafın dağıtım kararı henüz verilmedi; mahsup yalnız dağıtım onayı verilmiş masrafa uygulanır. Önce masraf talebinin dağıtım kararını onaylatın.',
    };
  }
  return null;
}

/** C-2a non-persistent önizleme sonucu. Hesap BACKEND'de yapılır; FE yalnız render eder. */
export interface OffsetPreview {
  payableBefore: string;
  payableAfter: string;
  expenseBefore: string;
  expenseAfter: string;
  netBefore: string;
  netAfter: string;
  maxAmount: string;
  netUnchanged: boolean;
}
export interface OffsetActorProjection {
  id: string | null;
  displayName: string;
}

export interface ClientOffsetAuditEventProjection {
  action: string;
  actor: OffsetActorProjection;
  createdAt: Date;
  safeSummary: string;
}

export interface ClientOffsetDetailProjection {
  offset: {
    id: string;
    clientId: string;
    kind: string;
    amount: string;
    currency: string;
    reason: string | null;
    createdAt: Date;
    createdBy: OffsetActorProjection;
    reversesOffsetId: string | null;
    reversedByOffsetId: string | null;
  };
  sourceSummary: {
    payable: {
      caseId: string;
      caseNumber: string | null;
      caseLabel: string;
      caseClientId: string;
      role: string | null;
      label: string;
    };
    expense: {
      caseId: string;
      caseNumber: string | null;
      caseLabel: string;
      expenseRequestId: string;
      status: string | null;
      label: string;
    };
  };
  auditEvents: ClientOffsetAuditEventProjection[];
}

/**
 * TM3 Faz C C-1 — Müvekkil Mahsubu (ClientOffset) service. ADR: docs/finance/adr-client-offset-cross-ledger-settlement.md
 *
 * Mahsup = müvekkile-özgü İKİ KARŞIT brüt bakiyeyi (payable proceeds + masraf borcu) AYNI tutarda,
 * nakit-hareketsiz, IMMUTABLE event ile kapatır. Net pozisyon DEĞİŞMEZ. 1 offset = 1 payable + 1 expense + 1 amount.
 *
 * GÜVENLİK (C-1 v1 = explicit PARTNER/MANAGER): @CpeRequired/CpeRequiredGuard DORMANT olduğundan ona
 * GÜVENİLMEZ; yetki BURADA explicit enforce edilir (canonical capacity = Lawyer.lawyerRank/StaffMember.staffType
 * + isOfficeAdminCapacity). JWT geçerli olsa bile PARTNER/MANAGER değilse 403. approvalRef (confirm-gate) v1'de
 * yetki SAĞLAMAZ → authorizationMode='DIRECT_CAPABILITY'. Confirm-gate entegrasyonu ayrı faz (ertelendi).
 *
 * CBND-5 (H2) ÇİFT-KİLİT DİSİPLİNİ: createOffset()/reverseOffset() transaction'ı İKİ advisory-lock
 * alır, SABİT SIRAYLA — ÖNCE clientOffsetLockKey (expense-remaining kilidi, client-scope; DEĞİŞMEDİ,
 * DispositionPostingService/CollectionReversalService ile paylaşılır), SONRA payoutLockKey (payable
 * leg'e özgü, caseClientId-scope; ClientPayoutService.create() ile paylaşılır). Payout servisi
 * clientOffsetLockKey'i ASLA almaz — bu asimetrik sıra döngüyü (deadlock) imkânsız kılar.
 */
@Injectable()
export class ClientOffsetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly readService: ClientSettlementReadService,
    private readonly journalWriter: AccountingJournalWriterService = new AccountingJournalWriterService(prisma),
    // K-EK-22: masraf görünüm kapsamının çözücüsü (ödeme ile aynı). Bayrak açıkken yoksa istek 403 ile kapanır.
    @Optional() private readonly workScope?: WorkScopePermissionService,
    // F07 K11: kalanı mahsupla biten talebin bekleyen gönderim onayları aynı işlemde kapanır.
    @Optional() private readonly sendApproval?: ExpenseSendApprovalService,
  ) {}

  // ==================== authorization (explicit; dormant decorator'a güvenilmez) ====================

  /**
   * C-1 v1 hard gate: actor PARTNER/MANAGER (office-admin) DEĞİLSE 403. apply+reverse+cross-case+same-case HEPSİ
   * bu gate'e tabi. Canonical capacity okuması (EffectivePermissionResolver.readCapacity ile aynı mantık;
   * resolve() observe-only/enforce-etmez olduğu için BURADA enforce edilir).
   */
  /** Canonical capacity okuması (Lawyer.lawyerRank ?? StaffMember.staffType ?? UNKNOWN). EffectivePermissionResolver ile aynı. */
  private async readActorCapacity(
    actorUserId: string,
    // B10: yürütme transaction'ı kilit ALTINDA kendi client'ıyla okur. Verilmezse eskisi gibi.
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<Capacity> {
    const user = await db.user.findUnique({
      where: { id: actorUserId },
      include: { lawyer: { select: { lawyerRank: true } }, staffMember: { select: { staffType: true } } },
    });
    return capacityFromUser(user);
  }

  /**
   * C-2a: capability'nin read-only sonucu (canApply UX flag kaynağı). GÜVENLİK DEĞİL — gerçek enforcement
   * assertOfficeAdmin'de. canApply=true spoof'lansa bile createOffset/reverseOffset yine assertOfficeAdmin'den geçer.
   */
  private async isActorOfficeAdmin(actorUserId: string, db: Prisma.TransactionClient = this.prisma): Promise<boolean> {
    return isOfficeAdminCapacity(await this.readActorCapacity(actorUserId, db));
  }

  /**
   * C-1 v1 hard gate: actor PARTNER/MANAGER (office-admin) DEĞİLSE 403. apply+reverse+cross-case+same-case HEPSİ
   * bu gate'e tabi. resolve() observe-only/enforce-etmez olduğu için yetki BURADA explicit enforce edilir.
   */
  private async assertOfficeAdmin(
    actorUserId: string,
    action: 'CLIENT_OFFSET_APPLY' | 'CLIENT_OFFSET_REVERSE',
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    if (!(await this.isActorOfficeAdmin(actorUserId, db))) {
      throw new ForbiddenException({
        code: 'CLIENT_OFFSET_FORBIDDEN',
        message: `Mahsup işlemi için PARTNER/MANAGER (office-admin) yetkisi gerekir (${action})`,
        requiredCapability: action,
      });
    }
  }

  // ==================== masraf görünüm kapsamı (K-EK-22: ödemeyle aynı kural) ====================

  private expenseScopeWhere(tenantId: string, actorUserId?: string): Promise<Prisma.ExpenseRequestWhereInput | null> {
    return actorExpenseScopeWhere(this.prisma, this.workScope, tenantId, actorUserId);
  }

  /** Bayrak açıkken yalnız aktörün masraf kapsamındaki talep için true (olmayan talep de false). */
  private async isExpenseVisible(tenantId: string, actorUserId: string | undefined, expenseRequestId: string): Promise<boolean> {
    const scope = await this.expenseScopeWhere(tenantId, actorUserId);
    if (!scope) return true;
    return !!(await this.prisma.expenseRequest.findFirst({ where: { id: expenseRequestId, tenantId, AND: [scope] }, select: { id: true } }));
  }

  // ==================== eligibility ====================

  /**
   * Mahsup için uygun payable bucket'lar + ödenmemiş ExpenseRequest'ler. OTOMATİK EŞLEME YOK — yalnız
   * iki liste + max bilgisi (kullanıcı manuel seçer). Same tenant/client/currency; availableOutstanding>0 / unpaid>0.
   * Masraf listesi uygulamayla AYNI süzgeçten geçer (`offsetExpenseBlock`); kapalı talepler nedenleriyle ayrı alandadır.
   * İki liste de yalnız aktörün masraf kapsamındaki talepleri taşır.
   * <remarks>ClientOffsetController.eligibility() → GET /client-offsets/client/:clientId/eligibility</remarks>
   */
  async getEligibility(tenantId: string, actorUserId: string, clientId: string, currency = 'TRY'): Promise<OffsetEligibility> {
    const canApply = await this.isActorOfficeAdmin(actorUserId); // C-2a UX flag (güvenlik DEĞİL)
    const ccRows = await this.prisma.caseClient.findMany({
      where: { clientId, role: { in: ELIGIBLE_ROLES }, client: { tenantId } },
      select: { id: true, caseId: true, role: true, case: { select: { fileNumber: true } } },
    });

    const eligiblePayableBuckets: EligiblePayableBucket[] = [];
    for (const cc of ccRows) {
      // computeOutstanding ZATEN offset terimlerini içerir (extension) → kalan uygun payable.
      const available = await this.readService.computeOutstanding(this.prisma, tenantId, cc.caseId, cc.id, currency);
      if (available.gt(ZERO)) {
        eligiblePayableBuckets.push({
          payableCaseId: cc.caseId,
          payableCaseClientId: cc.id,
          clientId,
          currency,
          availableOutstanding: available.toString(),
          caseNumber: cc.case?.fileNumber ?? '',
          role: cc.role,
        });
      }
    }

    const scope = await this.expenseScopeWhere(tenantId, actorUserId);
    const ers = await this.prisma.expenseRequest.findMany({
      where: { tenantId, clientId, status: { not: 'CANCELLED' }, ...(scope ? { AND: [scope] } : {}) },
      select: { id: true, caseId: true, totalAmount: true, paidTotal: true, currency: true, status: true, expenseApprovalStatus: true, case: { select: { fileNumber: true } } },
    });
    const reserved = await sumOpenReimbursementReservations(this.prisma, tenantId, ers.map((e) => e.id));
    const eligibleExpenseRequests: EligibleExpenseRequest[] = [];
    const offsetBlockedExpenseRequests: OffsetBlockedExpenseRequest[] = [];
    for (const e of ers) {
      if ((e.currency ?? 'TRY') !== currency) continue;
      const unpaid = await this.readService.computeExpenseRemaining(this.prisma, tenantId, e.id, e.totalAmount, e.paidTotal);
      if (unpaid.gt(ZERO)) {
        const row: EligibleExpenseRequest = {
          expenseCaseId: e.caseId,
          expenseRequestId: e.id,
          clientId,
          currency,
          unpaidAmount: unpaid.toString(),
          reservedForDistribution: (reserved.get(e.id) ?? ZERO).toFixed(2),
          caseNumber: e.case?.fileNumber ?? '',
          requestStatus: e.status,
        };
        const block = offsetExpenseBlock(e);
        if (block) offsetBlockedExpenseRequests.push({ ...row, blockedCode: block.code, blockedReason: block.message });
        else eligibleExpenseRequests.push(row);
      }
    }

    return { clientId, currency, canApply, eligiblePayableBuckets, eligibleExpenseRequests, offsetBlockedExpenseRequests };
  }

  /**
   * Leg sahipliği + same tenant/client/currency doğrula (createOffset + previewOffset ORTAK; duplicate logic yok).
   * Cross-tenant/client/currency YASAK. expense leg total/paid döner (availability için).
   * Masraf ayağı mahsuba kapalıysa (`offsetExpenseBlock`) ayrı kodla 409: önizlemede, kilit öncesi erken rette ve kilit
   * altındaki karar okumasında AYNI kural; sahiplik / para birimi retleri (400) önce gelir (talep durumu sızmaz).
   */
  private async validateLegs(
    db: Prisma.TransactionClient,
    tenantId: string,
    dto: OffsetLegSelection,
  ): Promise<{ totalAmount: Prisma.Decimal; paidTotal: Prisma.Decimal }> {
    const cc = await db.caseClient.findFirst({
      where: { id: dto.payableCaseClientId, caseId: dto.payableCaseId, clientId: dto.clientId, role: { in: ELIGIBLE_ROLES }, client: { tenantId } },
      select: { id: true },
    });
    if (!cc) throw new BadRequestException('payable leg geçersiz/yabancı (caseClientId/case/client/tenant/rol uyuşmuyor)');
    const er = await db.expenseRequest.findFirst({
      where: { id: dto.expenseRequestId, caseId: dto.expenseCaseId, clientId: dto.clientId, tenantId, status: { not: 'CANCELLED' } },
      select: { totalAmount: true, paidTotal: true, currency: true, status: true, expenseApprovalStatus: true },
    });
    if (!er) throw new BadRequestException(EXPENSE_LEG_INVALID);
    if ((er.currency ?? 'TRY') !== dto.currency) throw new BadRequestException('Cross-currency mahsup yasak (expense leg currency uyuşmuyor)');
    const block = offsetExpenseBlock(er);
    if (block) throw new ConflictException(block);
    return { totalAmount: er.totalAmount, paidTotal: er.paidTotal };
  }

  /**
   * payableAvailable / expenseUnpaid / max — createOffset re-validate + previewOffset ORTAK canonical hesap reuse.
   * payableAvailable = computeOutstanding (−ΣAPPLY+ΣREVERSAL dahil); expenseUnpaid = computeExpenseRequestUnpaid.
   */
  private async computeAvailability(
    db: Prisma.TransactionClient,
    tenantId: string,
    dto: OffsetLegSelection,
    er: { totalAmount: Prisma.Decimal; paidTotal: Prisma.Decimal },
  ): Promise<{ payableAvailable: Prisma.Decimal; expenseUnpaid: Prisma.Decimal; max: Prisma.Decimal }> {
    const payableAvailable = await this.readService.computeOutstanding(db, tenantId, dto.payableCaseId, dto.payableCaseClientId, dto.currency);
    const expenseUnpaid = await this.readService.computeExpenseRemaining(db, tenantId, dto.expenseRequestId, er.totalAmount, er.paidTotal);
    const max = payableAvailable.lt(expenseUnpaid) ? payableAvailable : expenseUnpaid;
    return { payableAvailable, expenseUnpaid, max };
  }

  // ==================== preview (C-2a, non-persistent) ====================

  /**
   * Non-persistent mahsup önizlemesi (D3+D4). MUTATE/CREATE/AUDIT/IDEMPOTENCY/LOCK YOK. JWT-only read
   * (apply yetkisi GEREKMEZ — eligibility gibi; gerçek apply yine PARTNER/MANAGER). createOffset ile AYNI
   * validateLegs + computeAvailability (duplicate business logic yok). amount>max → OFFSET_EXCEEDS_AVAILABLE.
   * HESAP BACKEND'de: after=before−amount · net=payable−expense · netUnchanged. FE yalnız RENDER eder (D3).
   * <remarks>ClientOffsetController.preview() → POST /client-offsets/preview</remarks>
   */
  async previewOffset(tenantId: string, actorUserId: string, dto: PreviewClientOffsetDto): Promise<OffsetPreview> {
    const amount = this.parsePositiveAmount(dto.amount);
    if (!(await this.isExpenseVisible(tenantId, actorUserId, dto.expenseRequestId))) throw new BadRequestException(EXPENSE_LEG_INVALID);
    const er = await this.validateLegs(this.prisma, tenantId, dto);
    const { payableAvailable, expenseUnpaid, max } = await this.computeAvailability(this.prisma, tenantId, dto, er);
    if (amount.gt(max)) {
      throw new BadRequestException({
        code: 'OFFSET_EXCEEDS_AVAILABLE',
        message: `Mahsup tutarı uygun bakiyeyi aşıyor (amount=${amount}, payableAvailable=${payableAvailable}, expenseUnpaid=${expenseUnpaid})`,
      });
    }
    const payableBefore = payableAvailable;
    const expenseBefore = expenseUnpaid;
    const payableAfter = payableBefore.minus(amount);
    const expenseAfter = expenseBefore.minus(amount);
    const netBefore = payableBefore.minus(expenseBefore);
    const netAfter = payableAfter.minus(expenseAfter);
    return {
      payableBefore: payableBefore.toString(),
      payableAfter: payableAfter.toString(),
      expenseBefore: expenseBefore.toString(),
      expenseAfter: expenseAfter.toString(),
      netBefore: netBefore.toString(),
      netAfter: netAfter.toString(),
      maxAmount: max.toString(),
      netUnchanged: netBefore.equals(netAfter),
    };
  }

  // ==================== create (APPLY) ====================

  /**
   * Mahsup uygula (kind=APPLY). PARTNER/MANAGER-only. tx içinde re-validate (advisory-lock altında yeniden hesap;
   * approval anındaki hesap BAYAT olabilir). amount <= min(payableOutstanding, expenseUnpaid). Idempotent.
   * ACCT-1B: ClientOffset source row ve AccountingJournalEntry aynı transaction içinde fail-closed yazılır.
   * <remarks>ClientOffsetController.create() → POST /client-offsets</remarks>
   */
  async createOffset(tenantId: string, actorUserId: string, dto: CreateClientOffsetDto) {
    await this.assertOfficeAdmin(actorUserId, 'CLIENT_OFFSET_APPLY');
    const amount = this.parsePositiveAmount(dto.amount);
    // Ödemedeki sıra: masraf kapsamı tekrar yanıtından da ÖNCE aranır.
    if (!(await this.isExpenseVisible(tenantId, actorUserId, dto.expenseRequestId))) throw new BadRequestException(EXPENSE_LEG_INVALID);

    // Idempotency fast-path (lock öncesi). Gerçek replay → dünya değişse bile validasyondan ÖNCE aynı yanıt.
    const pre = await this.prisma.clientOffset.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: dto.idempotencyKey } },
      select: this.idemSelect(),
    });
    if (pre) return this.replayOrConflict(pre, { tenantId, dto, amount, kind: 'APPLY', reversesOffsetId: null });

    // Leg sahipliği + same tenant/client/currency (cross-tenant/client/currency YASAK). previewOffset ile ORTAK.
    // Kilit ÖNCESİ yalnız erken rettir (geçersiz istek kilit almadan düşer); karar verisi DEĞİLDİR — aşağıda ortak
    // kilit altında yeniden okunur.
    await this.validateLegs(this.prisma, tenantId, dto);

    // Yalıtım düzeyi AÇIKÇA READ COMMITTED: ortak kilit altındaki yeniden okuma, kilidi bırakan işlemin commit'ini görmek
    // zorundadır. REPEATABLE READ'de anlık görüntü işlemin ilk sorgusunda (kilit beklemesinden ÖNCE) alınır ve kilit
    // altındaki okuma bayat kalır. Bağlantının / veritabanının varsayılanına bırakılmaz; ödeme ve iptal de aynı düzeyi
    // sabitler (ExpenseRequestService.recordPayment / cancel).
    const created = await this.prisma.$transaction(async (tx) => {
      // Soru 17 (B): mali izin kilit altında yeniden okunur; hesap satırı kilidinden ÖNCE (izin uçlarıyla aynı sıra).
      await assertClientFinanceVisibleInTx(tx, tenantId, actorUserId, { clientIds: [dto.clientId] });
      // B4+B10: yetkili kontrol (kilit + VIEWER reddi + office-admin) tx başında, ilk yazmadan ÖNCE.
      await lockAndAssertExecutionRole(tx, actorUserId);
      await this.assertOfficeAdmin(actorUserId, 'CLIENT_OFFSET_APPLY', tx);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${this.lockKey(tenantId, dto.clientId, dto.currency)}))`;
      // CBND-5 (H2): payable leg için AYRICA payout kilidi — ClientPayoutService.create() ile aynı
      // caseClientId'nin outstanding'ini tüketen eşzamanlı işlemleri serialize eder. Sıra SABİT (bu
      // kilitten SONRA); payout tarafı üstteki client-offset kilidini asla almaz.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${payoutLockKey(tenantId, dto.payableCaseId, dto.payableCaseClientId, dto.currency)}))`;

      const dup = await tx.clientOffset.findUnique({
        where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: dto.idempotencyKey } },
        select: this.idemSelect(),
      });
      if (dup) return this.replayOrConflict(dup, { tenantId, dto, amount, kind: 'APPLY', reversesOffsetId: null });

      // RE-VALIDATE (lock altında; bayat-approval reddi). computeOutstanding offset terimlerini içerir. previewOffset ile ORTAK.
      // Masraf ayağı (durum + toplam + ödenen) ortak kilit ALTINDA yeniden okunur: ödeme ve iptal aynı kilidi tutarak
      // yazar (ExpenseRequestService.findRemainingLockedRequest), bu yüzden kilit öncesi okunan satır bayat olabilir.
      // Bayat satırla hesap, ödenmiş talebe ikinci kez mahsup (kalan < 0) ya da iptal edilmiş talebe mahsup yazardı.
      // Talep satırı burada KİLİTLENMEZ (yalnız okunur). Kalan bittiyse satırı ve görevleri en sondaki görev adımı kilitler;
      // sıra ödeme ve iptalle aynıdır: ortak kilit → talep satırı → görevler.
      const er = await this.validateLegs(tx, tenantId, dto);
      const { payableAvailable, expenseUnpaid, max } = await this.computeAvailability(tx, tenantId, dto, er);
      if (amount.gt(max)) {
        throw new BadRequestException({
          code: 'OFFSET_EXCEEDS_AVAILABLE',
          message: `Mahsup tutarı uygun bakiyeyi aşıyor (amount=${amount}, payableAvailable=${payableAvailable}, expenseUnpaid=${expenseUnpaid})`,
        });
      }

      const offset = await tx.clientOffset.create({
        data: {
          tenantId,
          clientId: dto.clientId,
          amount,
          currency: dto.currency,
          kind: 'APPLY',
          payableCaseId: dto.payableCaseId,
          payableCaseClientId: dto.payableCaseClientId,
          expenseCaseId: dto.expenseCaseId,
          expenseRequestId: dto.expenseRequestId,
          idempotencyKey: dto.idempotencyKey,
          approvalRef: null, // v1: confirm-gate yok → DIRECT_CAPABILITY
          createdById: actorUserId,
          reversesOffsetId: null,
        },
        select: { id: true, createdAt: true },
      });

      await this.writeClientOffsetJournal(tx, {
        tenantId,
        actorUserId,
        offset: {
          id: offset.id,
          kind: 'APPLY',
          amount,
          currency: dto.currency,
          clientId: dto.clientId,
          payableCaseId: dto.payableCaseId,
          payableCaseClientId: dto.payableCaseClientId,
          expenseCaseId: dto.expenseCaseId,
          expenseRequestId: dto.expenseRequestId,
          reversesOffsetId: null,
          createdAt: offset.createdAt,
        },
      });

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_OFFSET_CREATED',
        entityType: 'ClientOffset',
        entityId: offset.id,
        userId: actorUserId,
        description: `Müvekkil mahsubu uygulandı (${amount} ${dto.currency})`,
        metadata: {
          authorizationMode: 'DIRECT_CAPABILITY',
          clientId: dto.clientId,
          amount: amount.toString(),
          currency: dto.currency,
          payableCaseId: dto.payableCaseId,
          payableCaseClientId: dto.payableCaseClientId,
          expenseCaseId: dto.expenseCaseId,
          expenseRequestId: dto.expenseRequestId,
        },
      });

      // FINAL R03 K-EK-05: mahsup kalanı bitirdiyse talebin açık görevleri kapanır (talep "ödendi" yazılmaz).
      await syncExpenseTasksWithRemaining(tx, tenantId, {
        expenseRequestId: dto.expenseRequestId,
        remainingBefore: expenseUnpaid,
        remainingAfter: expenseUnpaid.minus(amount),
        producer: 'EXPENSE_OFFSET',
      });
      await closeSettledExpenseApprovals(tx, this.sendApproval, tenantId, actorUserId, dto.expenseRequestId, expenseUnpaid.minus(amount));

      return { created: true as const, offsetId: offset.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return created;
  }

  // ==================== reverse (REVERSAL) ====================

  /**
   * Mahsup iptali (kind=REVERSAL). PARTNER/MANAGER-only + reason≥10. Orijinal APPLY UPDATE EDİLMEZ; AYRI immutable
   * kayıt (aynı amount/currency/legs, reversesOffsetId=orijinal). Double-reversal yasak (@@unique + explicit kontrol).
   * ACCT-1B: reversal ClientOffset source row ve AccountingJournalEntry aynı transaction içinde fail-closed yazılır.
   * <remarks>ClientOffsetController.reverse() → POST /client-offsets/:offsetId/reverse</remarks>
   */
  async reverseOffset(tenantId: string, actorUserId: string, offsetId: string, dto: ReverseClientOffsetDto) {
    await this.assertOfficeAdmin(actorUserId, 'CLIENT_OFFSET_REVERSE');
    const reason = (dto.reason ?? '').trim();
    if (reason.length < 10) throw new BadRequestException('Mahsup iptali gerekçesi en az 10 karakter olmalı');

    const original = await this.prisma.clientOffset.findFirst({
      where: { id: offsetId, tenantId },
      select: { id: true, kind: true, clientId: true, amount: true, currency: true, payableCaseId: true, payableCaseClientId: true, expenseCaseId: true, expenseRequestId: true },
    });
    // Masraf kapsamı dışındaki mahsup, olmayan mahsupla aynı yanıtı alır (tekrar yanıtından önce).
    if (!original || !(await this.isExpenseVisible(tenantId, actorUserId, original.expenseRequestId))) throw new NotFoundException('Mahsup kaydı bulunamadı');
    if (original.kind !== 'APPLY') throw new BadRequestException('Yalnız APPLY mahsubu reverse edilebilir (REVERSAL reverse edilemez)');

    // Idempotency fast-path.
    const pre = await this.prisma.clientOffset.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: dto.idempotencyKey } },
      select: this.idemSelect(),
    });
    if (pre) {
      return this.replayOrConflict(pre, {
        tenantId,
        dto: { clientId: original.clientId, currency: original.currency, payableCaseId: original.payableCaseId, payableCaseClientId: original.payableCaseClientId, expenseCaseId: original.expenseCaseId, expenseRequestId: original.expenseRequestId },
        amount: original.amount,
        kind: 'REVERSAL',
        reversesOffsetId: original.id,
      });
    }

    // Yalıtım düzeyi AÇIKÇA READ COMMITTED (createOffset ile aynı gerekçe): kilit altındaki çift ters kayıt denetimi,
    // kilidi bırakan işlemin commit'ini görmek zorundadır; bayat anlık görüntüyle istek iş kuralı reddi (409) yerine
    // veritabanı tekillik hatasıyla düşerdi.
    const created = await this.prisma.$transaction(async (tx) => {
      // Soru 17 (B): mali izin kilit altında yeniden okunur; hesap satırı kilidinden ÖNCE (izin uçlarıyla aynı sıra).
      await assertClientFinanceVisibleInTx(tx, tenantId, actorUserId, { clientIds: [original.clientId] });
      // B4+B10: yetkili kontrol (kilit + VIEWER reddi + office-admin) tx başında, ilk yazmadan ÖNCE.
      await lockAndAssertExecutionRole(tx, actorUserId);
      await this.assertOfficeAdmin(actorUserId, 'CLIENT_OFFSET_REVERSE', tx);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${this.lockKey(tenantId, original.clientId, original.currency)}))`;
      // CBND-5 (H2): REVERSAL da payable outstanding'i etkiler (credit +, computeOutstanding'e Σ REVERSAL
      // terimiyle girer) — createOffset ile AYNI disiplin: client-offset kilidinden SONRA payout kilidi.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${payoutLockKey(tenantId, original.payableCaseId, original.payableCaseClientId, original.currency)}))`;

      // double-reversal guard (explicit; ayrıca @@unique[tenantId,reversesOffsetId] DB seviyesinde).
      const already = await tx.clientOffset.findFirst({ where: { tenantId, kind: 'REVERSAL', reversesOffsetId: original.id }, select: { id: true } });
      if (already) throw new ConflictException({ code: 'OFFSET_ALREADY_REVERSED', message: 'Bu mahsup zaten iptal edilmiş (double-reversal yasak)' });

      const dup = await tx.clientOffset.findUnique({
        where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: dto.idempotencyKey } },
        select: this.idemSelect(),
      });
      if (dup) {
        return this.replayOrConflict(dup, {
          tenantId,
          dto: { clientId: original.clientId, currency: original.currency, payableCaseId: original.payableCaseId, payableCaseClientId: original.payableCaseClientId, expenseCaseId: original.expenseCaseId, expenseRequestId: original.expenseRequestId },
          amount: original.amount,
          kind: 'REVERSAL',
          reversesOffsetId: original.id,
        });
      }

      const reversal = await tx.clientOffset.create({
        data: {
          tenantId,
          clientId: original.clientId,
          amount: original.amount, // AYNI tutar
          currency: original.currency,
          kind: 'REVERSAL',
          payableCaseId: original.payableCaseId,
          payableCaseClientId: original.payableCaseClientId,
          expenseCaseId: original.expenseCaseId,
          expenseRequestId: original.expenseRequestId,
          idempotencyKey: dto.idempotencyKey,
          approvalRef: null,
          createdById: actorUserId,
          reason,
          reversesOffsetId: original.id,
        },
        select: { id: true, createdAt: true },
      });

      await this.writeClientOffsetJournal(tx, {
        tenantId,
        actorUserId,
        offset: {
          id: reversal.id,
          kind: 'REVERSAL',
          amount: original.amount,
          currency: original.currency,
          clientId: original.clientId,
          payableCaseId: original.payableCaseId,
          payableCaseClientId: original.payableCaseClientId,
          expenseCaseId: original.expenseCaseId,
          expenseRequestId: original.expenseRequestId,
          reversesOffsetId: original.id,
          createdAt: reversal.createdAt,

        },
      });

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_OFFSET_REVERSED',
        entityType: 'ClientOffset',
        entityId: reversal.id,
        userId: actorUserId,
        description: `Müvekkil mahsubu iptal edildi (orijinal ${original.id})`,
        metadata: {
          authorizationMode: 'DIRECT_CAPABILITY',
          reversesOffsetId: original.id,
          clientId: original.clientId,
          amount: original.amount.toString(),
          currency: original.currency,
          payableCaseId: original.payableCaseId,
          payableCaseClientId: original.payableCaseClientId,
          expenseCaseId: original.expenseCaseId,
          expenseRequestId: original.expenseRequestId,
          reason,
        },
      });

      // FINAL R03 K-EK-05: ters kayıt bitmiş kalanı yeniden açtıysa sistemin kapattığı görevler yeniden açılır.
      const expense = await tx.expenseRequest.findFirst({
        where: { id: original.expenseRequestId, tenantId }, select: { totalAmount: true, paidTotal: true },
      });
      if (!expense) throw new NotFoundException('Mahsup kaydı bulunamadı');
      const remainingAfter = await this.readService.computeExpenseRemaining(tx, tenantId, original.expenseRequestId, expense.totalAmount, expense.paidTotal);
      await syncExpenseTasksWithRemaining(tx, tenantId, {
        expenseRequestId: original.expenseRequestId,
        remainingBefore: remainingAfter.minus(original.amount),
        remainingAfter,
        producer: 'EXPENSE_OFFSET_REVERSAL',
      });

      return { created: true as const, offsetId: reversal.id, reversesOffsetId: original.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return created;
  }

  // ==================== list ====================

  /**
   * Müvekkilin mahsupları (APPLY+REVERSAL). tenant+client scope; yalnız aktörün masraf kapsamındaki taleplerin satırları
   * (ayrıntı ve iptal ile aynı süzgeç; ilişki tanımlı olmadığından ayrı sorgu). <remarks>GET /client-offsets/client/:clientId</remarks>
   */
  async listOffsets(tenantId: string, clientId: string, filters: { currency?: string; kind?: 'APPLY' | 'REVERSAL' } = {}, actorUserId?: string) {
    const scope = await this.expenseScopeWhere(tenantId, actorUserId);
    const rows = await this.prisma.clientOffset.findMany({
      ...(f03.limited ? { select: f03.clientOffset } : {}),
      where: { tenantId, clientId, ...(filters.currency ? { currency: filters.currency } : {}), ...(filters.kind ? { kind: filters.kind } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    if (!scope) return rows;
    const visible = await this.prisma.expenseRequest.findMany({
      where: { tenantId, id: { in: rows.map((r) => r.expenseRequestId) }, AND: [scope] },
      select: { id: true },
    });
    const visibleIds = new Set(visible.map((e) => e.id));
    return rows.filter((r) => visibleIds.has(r.expenseRequestId));
  }


  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ClientOffsetController.detail() → GET /client-offsets/:offsetId/detail (read-only offset source/audit projection)
  /// </remarks>
  async getOffsetDetail(tenantId: string, offsetId: string, actorUserId?: string): Promise<ClientOffsetDetailProjection> {
    const offset = await this.prisma.clientOffset.findFirst({
      where: { id: offsetId, tenantId },
      select: {
        id: true,
        clientId: true,
        amount: true,
        currency: true,
        kind: true,
        payableCaseId: true,
        payableCaseClientId: true,
        expenseCaseId: true,
        expenseRequestId: true,
        createdById: true,
        reason: !f03.limited,
        reversesOffsetId: true,
        createdAt: true,
      },
    });
    if (!offset || !(await this.isExpenseVisible(tenantId, actorUserId, offset.expenseRequestId))) throw new NotFoundException('Mahsup kaydı bulunamadı');

    const [
      createdBy,
      payableCase,
      expenseCase,
      payableCaseClient,
      expenseRequest,
      reversedBy,
      auditRows,
    ] = await Promise.all([
      this.prisma.user.findFirst({
        where: { id: offset.createdById, tenantId },
        select: { id: true, name: true, surname: true },
      }),
      this.prisma.case.findFirst({
        where: { id: offset.payableCaseId, tenantId },
        select: { id: true, fileNumber: true, executionFileNumber: true },
      }),
      this.prisma.case.findFirst({
        where: { id: offset.expenseCaseId, tenantId },
        select: { id: true, fileNumber: true, executionFileNumber: true },
      }),
      this.prisma.caseClient.findFirst({
        where: {
          id: offset.payableCaseClientId,
          caseId: offset.payableCaseId,
          clientId: offset.clientId,
          case: { tenantId },
          client: { tenantId },
        },
        select: { id: true, role: true },
      }),
      this.prisma.expenseRequest.findFirst({
        where: {
          id: offset.expenseRequestId,
          tenantId,
          clientId: offset.clientId,
          caseId: offset.expenseCaseId,
        },
        select: {
          id: true,
          status: true,
          packageCode: true,
          stageCode: true,
          requestItems: {
            orderBy: { sortOrder: 'asc' },
            take: 1,
            select: { label: true },
          },
        },
      }),
      offset.kind === 'APPLY'
        ? this.prisma.clientOffset.findFirst({
            where: { tenantId, kind: 'REVERSAL', reversesOffsetId: offset.id },
            select: { id: true },
          })
        : Promise.resolve(null),
      this.prisma.auditLog.findMany({
        where: { tenantId, entityType: 'ClientOffset', entityId: offset.id },
        orderBy: { createdAt: 'desc' },
        select: {
          action: true,
          userId: true,
          userName: true,
          description: true,
          createdAt: true,
        },
      }),
    ]);

    const auditUserIds = Array.from(
      new Set(auditRows.map((row) => row.userId).filter((id): id is string => !!id)),
    );
    const auditUsers = auditUserIds.length
      ? await this.prisma.user.findMany({
          where: { tenantId, id: { in: auditUserIds } },
          select: { id: true, name: true, surname: true },
        })
      : [];
    const auditUserMap = new Map(auditUsers.map((user) => [user.id, user]));

    const payableCaseLabel = this.caseLabel(payableCase, offset.payableCaseId);
    const expenseCaseLabel = this.caseLabel(expenseCase, offset.expenseCaseId);
    const expenseFirstItemLabel = expenseRequest?.requestItems?.[0]?.label ?? null;
    const expenseLabel =
      expenseFirstItemLabel ??
      expenseRequest?.packageCode ??
      expenseRequest?.stageCode ??
      `Masraf talebi ${this.shortId(offset.expenseRequestId)}`;

    return {
      offset: {
        id: offset.id,
        clientId: offset.clientId,
        kind: offset.kind,
        amount: offset.amount.toString(),
        currency: offset.currency,
        reason: f03.limited ? null : offset.reason,
        createdAt: offset.createdAt,
        createdBy: {
          id: offset.createdById,
          displayName: this.userDisplay(createdBy, null, offset.createdById),
        },
        reversesOffsetId: offset.reversesOffsetId,
        reversedByOffsetId: reversedBy?.id ?? null,
      },
      sourceSummary: {
        payable: {
          caseId: offset.payableCaseId,
          caseNumber: payableCase?.fileNumber ?? null,
          caseLabel: payableCaseLabel,
          caseClientId: offset.payableCaseClientId,
          role: payableCaseClient?.role ?? null,
          label: `${payableCaseLabel} · ${payableCaseClient?.role ?? 'payable'}`,
        },
        expense: {
          caseId: offset.expenseCaseId,
          caseNumber: expenseCase?.fileNumber ?? null,
          caseLabel: expenseCaseLabel,
          expenseRequestId: offset.expenseRequestId,
          status: expenseRequest?.status ?? null,
          label: `${expenseCaseLabel} · ${expenseLabel}`,
        },
      },
      auditEvents: auditRows.map((row) => ({
        action: row.action,
        actor: {
          id: row.userId ?? null,
          displayName: this.userDisplay(row.userId ? auditUserMap.get(row.userId) : null, row.userName, row.userId ?? null),
        },
        createdAt: row.createdAt,
        safeSummary: this.offsetAuditSummary(row.action, row.description),
      })),
    };
  }

  // ==================== helpers ====================

  private caseLabel(row: { fileNumber: string | null; executionFileNumber?: string | null } | null, fallbackId: string): string {
    return row?.fileNumber || row?.executionFileNumber || `Dosya ${this.shortId(fallbackId)}`;
  }

  private userDisplay(
    row: { name?: string | null; surname?: string | null } | null | undefined,
    fallbackName: string | null | undefined,
    fallbackId: string | null | undefined,
  ): string {
    const fullName = [row?.name, row?.surname].filter(Boolean).join(' ').trim();
    if (fullName) return fullName;
    if (fallbackName?.trim()) return fallbackName.trim();
    return fallbackId ? `Kullanıcı ${this.shortId(fallbackId)}` : 'Bilinmeyen kullanıcı';
  }

  private shortId(value: string): string {
    return value.slice(0, 8);
  }

  private offsetAuditSummary(action: string, description: string | null): string {
    if (description?.trim()) return description.trim();
    if (action === 'CLIENT_OFFSET_CREATED') return 'Müvekkil mahsubu uygulandı';
    if (action === 'CLIENT_OFFSET_REVERSED') return 'Müvekkil mahsubu iptal edildi';
    return action;
  }

  /// <remarks>
  /// �a�r�ld��� yerler:
  /// - ClientOffsetService.createOffset() -> POST /client-offsets (APPLY source row journal write)
  /// - ClientOffsetService.reverseOffset() -> POST /client-offsets/:offsetId/reverse (REVERSAL source row journal write)
  /// </remarks>
  private async writeClientOffsetJournal(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      actorUserId: string;
      offset: {
        id: string;
        kind: 'APPLY' | 'REVERSAL';
        amount: Prisma.Decimal;
        currency: string;
        clientId: string;
        payableCaseId: string;
        payableCaseClientId: string;
        expenseCaseId: string;
        expenseRequestId: string;
        reversesOffsetId: string | null;
        createdAt: Date;
      };
    },
  ): Promise<void> {
    const sourceVersion = this.clientOffsetJournalSourceVersion(params.offset.id, params.offset.createdAt);
    const snapshot: ClientOffsetSourceSnapshot = {
      identity: {
        tenantId: params.tenantId,
        sourceType: 'CLIENT_OFFSET',
        sourceId: params.offset.id,
        sourceAction: params.offset.kind === 'APPLY' ? 'apply' : 'reversal',
        sourceVersion,
      },
      tenantId: params.tenantId,
      occurredAt: params.offset.createdAt,
      effectiveDate: params.offset.createdAt,
      actorId: params.actorUserId,
      currency: params.offset.currency,
      metadata: {
        authorizationMode: 'DIRECT_CAPABILITY',
      },
      payload: {
        id: params.offset.id,
        kind: params.offset.kind,
        amount: params.offset.amount,
        clientId: params.offset.clientId,
        payableCaseId: params.offset.payableCaseId,
        payableCaseClientId: params.offset.payableCaseClientId,
        expenseCaseId: params.offset.expenseCaseId,
        expenseRequestId: params.offset.expenseRequestId,
        reversesOffsetId: params.offset.reversesOffsetId,
      },
    };

    const adapted = adaptClientOffsetSourceSnapshot(snapshot);
    if (!adapted.ok) {
      throw new ConflictException(`ClientOffset journal source adapter failed: ${adapted.errors.map((error) => error.code).join(', ')}`);
    }

    const built = buildAccountingJournal(adapted.source);
    if (!built.ok) {
      throw new ConflictException(`ClientOffset journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
    }

    const validated = validateJournalDraft(built.draft);
    if (!validated.ok) {
      throw new ConflictException(`ClientOffset journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
    }

    const write = await this.journalWriter.write({ draft: validated.draft }, tx);
    if (!write.ok) {
      throw new ConflictException(`ClientOffset journal write failed: ${write.errors.map((error) => error.code).join(', ')}`);
    }
  }

  private clientOffsetJournalSourceVersion(offsetId: string, createdAt: Date): string {
    return `${createdAt.toISOString()}:${offsetId}`;
  }
  // ROLL-001: DispositionPostingService (reimbursement APPLY) AYNI key'i üretir (expense-remaining-lock.ts) —
  // cross-service advisory-lock serialize için iki servis de BİREBİR aynı string'i üretmeli.
  private lockKey(tenantId: string, clientId: string, currency: string): string {
    return clientOffsetLockKey(tenantId, clientId, currency);
  }

  private parsePositiveAmount(raw: string): Prisma.Decimal {
    return parseSettlementAmount(raw, 'OFFSET_AMOUNT_INVALID');
  }

  private idemSelect() {
    return { id: true, clientId: true, currency: true, payableCaseId: true, payableCaseClientId: true, expenseCaseId: true, expenseRequestId: true, amount: true, kind: true, reversesOffsetId: true } as const;
  }

  /** Aynı idempotencyKey + AYNI payload → replay (mevcut). Farklı payload → 409 IDEMPOTENCY_KEY_CONFLICT. */
  private replayOrConflict(
    existing: { id: string; clientId: string; currency: string; payableCaseId: string; payableCaseClientId: string; expenseCaseId: string; expenseRequestId: string; amount: Prisma.Decimal; kind: string; reversesOffsetId: string | null },
    candidate: { tenantId: string; dto: { clientId: string; currency: string; payableCaseId: string; payableCaseClientId: string; expenseCaseId: string; expenseRequestId: string }; amount: Prisma.Decimal; kind: 'APPLY' | 'REVERSAL'; reversesOffsetId: string | null },
  ) {
    const same =
      existing.clientId === candidate.dto.clientId &&
      existing.currency === candidate.dto.currency &&
      existing.payableCaseId === candidate.dto.payableCaseId &&
      existing.payableCaseClientId === candidate.dto.payableCaseClientId &&
      existing.expenseCaseId === candidate.dto.expenseCaseId &&
      existing.expenseRequestId === candidate.dto.expenseRequestId &&
      existing.amount.equals(candidate.amount) &&
      existing.kind === candidate.kind &&
      (existing.reversesOffsetId ?? null) === (candidate.reversesOffsetId ?? null);
    if (!same) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        message: 'Aynı idempotencyKey farklı payload ile kullanıldı',
      });
    }
    return { created: false as const, offsetId: existing.id, idempotentReplay: true as const };
  }
}
