import { serviceTermsOf } from "../debtor/service-term";
import { isThirdPartyNotice } from "../debtor/tebligat-debtor-link";
import { Injectable, Logger, Optional, Inject, forwardRef, NotFoundException, BadRequestException, ConflictException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { lockCaseOrderForChange, writeCaseInOrder } from "@/common/case-task-order";
import {
  Prisma,
  WorkflowStage,
  TriggerType,
  EnforcementType,
  EnforcementStatus,
  DecisionType,
  CaseDebtorLifecycleStatus,
} from "@prisma/client";
import { RuleEngine, RuleContext, RuleResult } from "./rule-engine.service";
import { ExpenseRequestService } from "../expense-request/expense-request.service";
import { CasePolicyEngine } from "../policy-engine/case-policy-engine.service";
import { ActionCode } from "../policy-engine/types/action-code.enum";
import { LegalPeriodCalculationService } from "../legal-deadline/legal-period-calculation.service";
import { DEBT_SIDE_LEDGER, sumConfirmedCollections, sumConfirmedInCaseCurrency } from "../../common/collection-confirmed.util";
import { needsObjectionReview, OBJECTION_REVIEW_STAGE_MESSAGE, recordObjectionReview, recordObjectionReviewInTx } from "./objection-review";
import { claimNotificationEvent, eventIdempotencyKey } from "./event-consumption";
import { automationExpenseSetMetadata, stageTransitionIdempotencyKey } from "../expense-request/automatic-stage-expense-set";

// Workflow stage to expense stage code mapping
const STAGE_TO_EXPENSE_CODE: Partial<Record<WorkflowStage, string>> = {
  [WorkflowStage.ENFORCEMENT]: 'RE_NOTIFICATION', // Kesinleşme sonrası yeniden tebligat gerekebilir
  [WorkflowStage.SEIZURE]: 'SEIZURE', // Haciz aşaması
  [WorkflowStage.SALE_REQUEST]: 'SALE', // Satış aşaması
};

// Rule action to ActionCode mapping for CPE gate checks
const ACTION_TO_CPE_CODE: Record<string, ActionCode> = {
  'REQUEST_ENFORCEMENT': ActionCode.TRIGGER_HACIZ,
  'BANK_INQUIRY': ActionCode.UYAP_SEND,
  'SALE_REQUEST': ActionCode.UYAP_SEND,
  'EVICTION_REQUEST': ActionCode.UYAP_SEND,
  'CLOSE_CASE': ActionCode.CLOSE_CASE,
};

/**
 * Aşama masraf seti reddi KESİN (tekrar denemekle değişmeyen iş kuralı reddi) mi? Yalnız kimliği AÇIKÇA bilinen sınıflar kesindir:
 * - `BadRequestException` / `NotFoundException`: geçersiz aşama kodu, geçersiz istek anahtarı, müvekkil atanmamış, dosya bulunamadı;
 * - YAPISAL `code` taşıyan `ConflictException`: matrah hesaplanamıyor (dövizli dosya), istek anahtarı çakışması / iptal edilmiş talep.
 * Tanınmayan HER hata GEÇİCİ sayılır (olay sahiplenilmez). Özellikle `code` taşımayan `ConflictException`: masraf servisi muhasebe günlüğü
 * adımındaki HER hatayı (Prisma zaman aşımı, bağlantı kopması dahil) düz iletiyle `ConflictException`'a sarar — sınıfı tek başına kesinlik
 * kanıtı DEĞİLDİR; ileti metnine bakılmaz (kırılgan), yapısal `code` yokluğu "geçici" demektir.
 */
function isDefiniteExpenseSetRejection(err: unknown): boolean {
  if (err instanceof BadRequestException || err instanceof NotFoundException) return true;
  if (err instanceof ConflictException) {
    const response = err.getResponse();
    return typeof response === "object" && response !== null && typeof (response as { code?: unknown }).code === "string";
  }
  return false;
}

// PR-EA-4: guarded write-path input contract. tenantId zorunlu (üst çağrı zincirinden taşınır,
// caseId'den yeniden tahmin edilmez); caseDebtorId yalnız çağıran zaten belirli bir CaseDebtor
// biliyorsa verilir — otomatik seçim/tahmin YASAK, verilmezse null-compatible create'e düşer.
export interface CreateEnforcementActionInput {
  tenantId: string;
  caseId: string;
  type: EnforcementType;
  caseDebtorId?: string | null;
}

/**
 * Workflow Engine - Otomatik iş akışı motoru
 * 
 * CPE Entegrasyonu:
 * - Tüm otomatik aksiyonlar CPE gate kontrolünden geçer
 * - HIGH risk aksiyonlar için CPE onayı zorunludur
 * - CPE kararları DecisionLog'a kaydedilir
 * 
 * @see ARCHITECTURE.md
 */
/** Dosyanın otomatik işlem sayacı. @remarks Çağrıldığı yerler: WorkflowEngine.executeRule(), updateCaseStage(). */
const countedAutoAction = () => ({ autoActionsCount: { increment: 1 }, lastAutoActionAt: new Date() });

@Injectable()
export class WorkflowEngine {
  private readonly logger = new Logger(WorkflowEngine.name);

  constructor(
    private prisma: PrismaService,
    private ruleEngine: RuleEngine,
    private expenseRequestService: ExpenseRequestService,
    @Optional() @Inject(forwardRef(() => CasePolicyEngine))
    private casePolicyEngine?: CasePolicyEngine,
    @Optional()
    private legalPeriodCalculationService?: LegalPeriodCalculationService,
  ) {
    if (this.casePolicyEngine) {
      this.logger.log('WorkflowEngine: CasePolicyEngine entegrasyonu aktif');
    } else {
      this.logger.warn('WorkflowEngine: CasePolicyEngine inject edilemedi, fallback moda geçiliyor');
    }
  }

  // Dosya için bağlam oluştur (OD-3 tenant guard: caseId yalnız verilen tenantId altında aranır,
  // cross-tenant erişim generic NotFoundException ile reddedilir — enumeration yok, PR-EA-4 emsali).
  async buildContext(caseId: string, tenantId: string): Promise<RuleContext> {
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        collections: { include: { ledgerEntries: DEBT_SIDE_LEDGER } },
        debtors: {
          include: {
            debtor: {
              include: { assets: true },
            },
          },
        },
        lifecycleEvents: {
          orderBy: { createdAt: "desc" },
          take: 1,
        },
        // İtiraz SON kayıtta değil bütün geçmişte aranır (YR-3).
        _count: { select: { lifecycleEvents: { where: { stage: WorkflowStage.OBJECTION } } } },
        enforcementActions: {
          where: { status: EnforcementStatus.COMPLETED },
        },
      },
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const lastEvent = caseData.lifecycleEvents[0];
    const daysSinceLastAction = lastEvent
      ? Math.floor(
          (Date.now() - lastEvent.createdAt.getTime()) / (1000 * 60 * 60 * 24)
        )
      : 0;

    const totalDebt = Number(caseData.principalAmount || 0);
    // RCV-COL-CONSUMER-AUTO-01: receipt lifecycle fact'i ile legal balance authority
    // ayridir. Yalniz CONFIRMED Collection "payment exists" kanitidir; gross receipt
    // toplami FULL_PAYMENT/CLOSE_CASE otoritesi olamaz. Official Receivable legal
    // balance runtime'a baglanana kadar payment-derived rule'lar fail-closed no-op olur.
    const hasPayment = sumConfirmedCollections(caseData.collections) > 0;
    // Tutar yalnız dosyanın para birimindedir; karışık para birimi bilinmiyor (0) sayılır, ödemenin varlığı ayrıca bildirilir
    const collectedAmount = sumConfirmedInCaseCurrency(caseData.collections, caseData.currency) ?? 0;

    const debtorAssets = caseData.debtors.flatMap((cd) => cd.debtor.assets);

    // İtiraz kontrolü
    const hasObjection = caseData._count.lifecycleEvents > 0;

    return {
      caseId,
      tenantId: caseData.tenantId,
      currentStage: caseData.workflowStage,
      daysSinceLastAction,
      lastActionAt: lastEvent?.createdAt ?? caseData.createdAt,
      hasPayment,
      hasObjection,
      totalDebt,
      collectedAmount,
      officialLegalBalanceState: "UNAVAILABLE",
      debtorAssets,
    };
  }

  /**
   * Callers: AutomationService.processPendingCases / notification-expiry cron (isolated per-case failures),
   * and AutomationService.processCaseManually (propagates errors to the HTTP caller).
   * Rule policy/no-op decisions and already committed side effects are unchanged; no automatic retry.
   */
  async processCase(caseId: string, tenantId: string, options?: { propagateErrors: boolean }): Promise<void> {
    try {
      const context = await this.buildContext(caseId, tenantId);
      const caseData = await this.prisma.case.findFirst({
        where: { id: caseId, tenantId },
        include: {
          formType: true,
          // LRV-03B / DBP-P2-BP-01 all-passive guard'ı için lifecycle dağılımı; ayrı yeni sorgu
          // açmamak adına mevcut caseData sorgusuna eklenir (owner: "duplicate query üretme").
          debtors: { select: { lifecycleStatus: true } },
        },
      });

      if (!caseData || !caseData.isAutoMode) {
        return; // Otomatik mod kapalıysa işleme
      }

      // LRV-03B / DBP-P2-BP-01 (owner OPTION A, 2026-07-17): Dosyadaki TÜM CaseDebtor kayıtları
      // PASSIVE ise case-seviyesi otomasyon fail-closed durur (kontrollü no-op) — hiçbir rule
      // değerlendirilmez, stage değişmez, EnforcementAction yazılmaz, notification/side-effect
      // üretilmez. "Tüm borçlular pasif" ile "borçlu ilişkisi kaydı yok" AYNI durum DEĞİLDİR:
      // debtorless case (length === 0) AS-IS devam eder. Bu guard yeni hukuki istisna (estate/
      // tereke) ÜRETMEZ; yalnız mevcut lifecycle verisini okur. En az bir ACTIVE varsa devam edilir.
      if (
        caseData.debtors.length > 0 &&
        caseData.debtors.every(
          (caseDebtor) =>
            caseDebtor.lifecycleStatus === CaseDebtorLifecycleStatus.PASSIVE,
        )
      ) {
        return; // Tüm dosya borçluları pasif — otomasyon çalıştırılmaz (kontrollü no-op)
      }

      // Form tipine göre özel kuralları değerlendir
      let rules: RuleResult[] = [];

      if (caseData.formType?.isKambiyo) {
        rules = await this.ruleEngine.evaluateKambiyoRules(context);
      } else if (caseData.formType?.isRental) {
        rules = await this.ruleEngine.evaluateRentalRules(context);
      } else {
        rules = await this.ruleEngine.evaluateRules(context);
      }

      // Tebligat süresi kontrolü
      const notificationRule =
        await this.ruleEngine.checkNotificationExpiry(caseId);
      if (notificationRule) {
        rules.push(notificationRule);
      }

      // Tetiklenmesi gereken kuralları uygula
      for (const rule of rules.filter((r) => r.shouldTrigger)) {
        await this.executeRule(caseId, rule, context);
      }
    } catch (error) {
      this.logger.error(`Error processing case ${caseId}:`, error);
      if (options?.propagateErrors) throw error;
    }
  }

  // Kuralı uygula
  private async executeRule(
    caseId: string,
    rule: RuleResult,
    context: RuleContext
  ): Promise<void> {
    this.logger.log(`Executing rule for case ${caseId}: ${rule.action}`);

    // YR-3: aşama değişmediği için politika kapısından önce; olay kuralı uyarıyı kendi işleminde yazar.
    if (rule.requiresObjectionReview && !rule.eventRef) {
      await recordObjectionReview(this.prisma, { caseId, since: context.lastActionAt, trigger: rule.reason });
      return;
    }

    // CPE Gate kontrolü (varsa)
    const cpeActionCode = ACTION_TO_CPE_CODE[rule.action];
    let cpeTraceId: string | undefined;
    
    if (this.casePolicyEngine && cpeActionCode) {
      try {
        // DEBTOR-CPE-TENANT-HARDENING-P1-I01: `context.tenantId`, buildContext() icindeki
        // tenant-scoped Case sorgusundan (`where: { id: caseId, tenantId }`) turer —
        // istemci kontrolunde DEGILDIR, canonical tenant otoritesidir.
        const decision = await this.casePolicyEngine.canPerformAction(
          context.tenantId,
          caseId,
          cpeActionCode,
          { source: 'AUTOMATION' },
        );

        cpeTraceId = decision.traceId;

        if (!decision.allowed) {
          this.logger.warn(`CPE blocked automation action ${rule.action} for case ${caseId}: ${decision.reason}`);
          
          // Karar logu oluştur (engellendi)
          await this.prisma.decisionLog.create({
            data: {
              caseId,
              decisionType: DecisionType.NEXT_ACTION,
              decision: `BLOCKED: ${rule.action}`,
              reasoning: `CPE engelledi: ${decision.reason}`,
              inputData: { ...context, cpeTraceId, cpeCode: decision.code } as any,
              isAutomatic: true,
            },
          });
          
          return; // Aksiyonu uygulama
        }

        // Soft warnings varsa logla
        if (decision.warnings && decision.warnings.length > 0) {
          this.logger.warn(`CPE warnings for automation ${rule.action}:`, decision.warnings);
        }
      } catch (error) {
        this.logger.error('CPE kontrolü başarısız:', error);
        // Fail-open for LOW risk, fail-closed for HIGH risk
        const isHighRisk = ['REQUEST_ENFORCEMENT', 'SALE_REQUEST'].includes(rule.action);
        if (isHighRisk) {
          this.logger.error(`HIGH risk action ${rule.action} blocked due to CPE error`);
          return;
        }
        // LOW risk: devam et ama logla
      }
    }

    // Olay kuralı (tebligat süresi doldu): (büro, tebligat, eylem) başına TEK sonuç — işaret + yan etkiler tek transaction'da
    // (owner kararı 11). Bu olay kuralı politika motoruna EŞLENMEMİŞTİR (ACTION_TO_CPE_CODE'da yok): yukarıdaki kapı bloğu bu olay
    // için atlanır; CPE'ye eşlenen bir olay kuralı eklenirse kapı aynen çalışır, olay yolu yalnız yan etkilerin yazımını devralır.
    if (rule.eventRef) {
      await this.applyEventRule(caseId, rule, context, rule.eventRef, cpeTraceId);
      return;
    }

    // Karar logu oluştur
    await this.prisma.decisionLog.create({
      data: {
        caseId,
        decisionType: this.mapActionToDecisionType(rule.action),
        decision: rule.action,
        reasoning: rule.reason,
        inputData: { ...context, cpeTraceId } as any,
        isAutomatic: true,
      },
    });

    // Aşama değişikliği
    const counted = rule.nextStage
      ? await this.updateCaseStage(caseId, context.tenantId, rule.nextStage, rule.reason, TriggerType.AUTO, true)
      : false;

    // İcra işlemi oluştur
    if (rule.enforcementType) {
      // context.tenantId, buildContext() içinde caseId ile aynı Case sorgusundan gelir — burada
      // yeniden tahmin edilmez, güvenilir üst boundary'den (RuleContext) taşınır (PR-EA-4).
      // Bu zincirde henüz hiçbir rule/context belirli bir CaseDebtor taşımıyor (RuleContext'te
      // debtor-kimliği alanı yok, yalnız debtorAssets flatten listesi) — caseDebtorId bilinçli
      // olarak verilmez, guarded write-path null-compatible create'e düşer (PR-EA-4 D-otomatik-seçim-yok).
      await this.createEnforcementAction({
        tenantId: context.tenantId,
        caseId,
        type: rule.enforcementType,
      });
    }

    // Otomatik işlem sayacını güncelle (aşama değiştiyse sayaç geçişle aynı işlemde yazılmıştır)
    if (!counted) {
      await writeCaseInOrder(this.prisma, [caseId], this.prisma.case.update({ where: { id: caseId }, data: countedAutoAction() }));
    }
  }

  /**
   * Olay kuralının yan etkilerini ATOMİK ve tek sefer yazar (owner kararı 11, 2026-10-05).
   *
   * Sıra bilinçlidir:
   * 1) Masraf seti, olaya bağlı SABİT istek anahtarıyla (`automation:<eylem>:<tebligatId>`) işaretten ÖNCE yazılır: işaret yazıldıysa
   *    set vardır; set yazılıp işaret yazılamadıysa (süreç öldü) yeniden denemede aynı anahtar mevcut seti döndürür — ikinci set yok.
   * 2) Tek transaction: olayı sahiplen (koşullu UPDATE) → karar kaydı → aşama değişikliği + yaşam döngüsü kaydı → sayaç. Hepsi birlikte
   *    kalıcı olur ya da hiçbiri; sahiplenemeyen çağrı (eşzamanlı kazanan var) HİÇBİR yan etki yazmaz.
   *
   * Olay kuralları `enforcementType` taşımaz (NOTIFICATION_EXPIRED yalnız aşama değiştirir); taşıyan bir olay kuralı eklenirse icra
   * işlemi de bu transaction'a alınmalıdır — aşağıdaki kontrol bunu sessizce atlamak yerine reddeder.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - WorkflowEngine.executeRule() → `rule.eventRef` taşıyan kurallar (RuleEngine.checkNotificationExpiry)
   * </remarks>
   */
  private async applyEventRule(
    caseId: string,
    rule: RuleResult,
    context: RuleContext,
    eventRef: NonNullable<RuleResult['eventRef']>,
    cpeTraceId: string | undefined,
  ): Promise<void> {
    if (rule.enforcementType) {
      throw new BadRequestException('Olay kuralı icra işlemi taşıyamaz (aynı transaction\'a alınmamış)');
    }
    const tenantId = context.tenantId;

    const expenseStageCode = rule.nextStage ? STAGE_TO_EXPENSE_CODE[rule.nextStage] : undefined;
    if (expenseStageCode) {
      const mayProceed = await this.ensureEventExpenseSet(caseId, tenantId, expenseStageCode, rule.action, eventRef.id);
      if (!mayProceed) {
        return; // geçici hata: olay SAHİPLENİLMEDİ, sonraki işlemede yeniden denenir
      }
    }

    const consumed = await this.prisma.$transaction(async (tx) => {
      await lockCaseOrderForChange(tx, [caseId]);
      const claimed = await claimNotificationEvent(tx, {
        tenantId,
        caseId,
        notificationId: eventRef.id,
        action: rule.action,
      });
      if (!claimed) {
        return false;
      }

      await tx.decisionLog.create({
        data: {
          caseId,
          decisionType: this.mapActionToDecisionType(rule.action),
          decision: rule.action,
          reasoning: rule.reason,
          inputData: { ...context, cpeTraceId, eventRef } as any,
          isAutomatic: true,
        },
      });

      if (rule.requiresObjectionReview) {
        await recordObjectionReviewInTx(tx, { caseId, since: context.lastActionAt, trigger: rule.reason, withDecision: false });
      }
      if (rule.nextStage) {
        // Geçiş satırı beklenen masraf setini ve olayın istek anahtarını taşır (set yazılamadıysa Finans bölümünde görünür).
        await this.applyStageChangeInTx(tx, caseId, tenantId, rule.nextStage, rule.reason,
          expenseStageCode ? { stageCode: expenseStageCode, idempotencyKey: eventIdempotencyKey(rule.action, eventRef.id) } : undefined);
      }

      await tx.case.update({
        where: { id: caseId },
        data: {
          autoActionsCount: { increment: 1 },
          lastAutoActionAt: new Date(),
        },
      });
      return true;
    });

    if (!consumed) {
      this.logger.log(`Olay zaten tüketilmiş (case ${caseId}, ${rule.action}, ${eventRef.type} ${eventRef.id}); yan etki yazılmadı`);
    }
  }

  /**
   * Olaya bağlı aşama masraf setini sabit istek anahtarıyla yazar. Dönüş: `true` = devam edilebilir (set var ya da yazılamayacağı
   * KESİN: `isDefiniteExpenseSetRejection` — eski davranış gibi aşama değişikliği engellenmez); `false` = tanınmayan / geçici hata →
   * olay sahiplenilmez, sonraki işlemede yeniden denenir. SINIR: "sonraki işleme" olay DELIVERED + süresi dolmuş kaldığı sürece
   * gelir; saatlik tebligat denetimi tebligatı EXPIRED yaptığında olay kural için kaybolur (AutomationService.checkNotificationExpiries).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - WorkflowEngine.applyEventRule()
   * </remarks>
   */
  private async ensureEventExpenseSet(
    caseId: string,
    tenantId: string,
    expenseStageCode: string,
    action: string,
    notificationId: string,
  ): Promise<boolean> {
    try {
      await this.expenseRequestService.createStageExpenseSet(caseId, expenseStageCode, tenantId, 'system', {
        idempotencyKey: eventIdempotencyKey(action, notificationId),
      });
      return true;
    } catch (err) {
      if (isDefiniteExpenseSetRejection(err)) {
        // Kesin (tekrar denemekle değişmeyen) iş kuralı reddi: eski davranış gibi günlüğe yazılır, aşama değişikliği engellenmez.
        this.logger.warn(`Otomatik masraf seti yazılamadı (${expenseStageCode}): ${(err as Error).message}`);
        return true;
      }
      this.logger.error(`Otomatik masraf seti geçici hatayla yazılamadı (${expenseStageCode}); olay yeniden denenecek:`, err);
      return false;
    }
  }

  // Aşama değişikliği — çağıranın transaction'ında (tenant boundary: caseId yalnız verilen tenantId altında aranır).
  // Masraf seti burada YAZILMAZ: olay yolunda anahtarlı olarak işaretten önce yazılır (applyEventRule).
  private async applyStageChangeInTx(
    tx: Prisma.TransactionClient,
    caseId: string,
    tenantId: string,
    newStage: WorkflowStage,
    reason: string,
    expenseSet?: { stageCode: string; idempotencyKey: string },
  ): Promise<void> {
    if (needsObjectionReview(newStage)) throw new ConflictException(OBJECTION_REVIEW_STAGE_MESSAGE);
    const caseRow = await tx.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!caseRow) {
      throw new NotFoundException("Dosya bulunamadı");
    }
    await tx.case.update({ where: { id: caseId }, data: { workflowStage: newStage } });
    await tx.caseLifecycle.create({
      data: {
        caseId,
        stage: newStage,
        action: `Aşama değişikliği: ${newStage}`,
        description: reason,
        triggeredBy: TriggerType.AUTO,
        ...(expenseSet ? { metadata: automationExpenseSetMetadata(expenseSet.stageCode, expenseSet.idempotencyKey) as Prisma.InputJsonValue } : {}),
      },
    });
  }

  // Dosya aşamasını güncelle (tenant boundary: caseId yalnız verilen tenantId altında aranır,
  // cross-tenant erişim generic NotFoundException ile reddedilir — mutation gerçekleşmez).
  // `countAutoAction`: otomatik işlem sayacı geçişle AYNI işlemde yazılır (R06i S18, EK-E23). Dönüş: aşama değişti mi.
  /// <remarks>Çağrıldığı yerler: WorkflowEngine.executeRule(); testler.</remarks>
  async updateCaseStage(
    caseId: string,
    tenantId: string,
    newStage: WorkflowStage,
    reason: string,
    triggerType: TriggerType = TriggerType.AUTO,
    countAutoAction = false,
  ): Promise<boolean> {
    if (needsObjectionReview(newStage)) throw new ConflictException(OBJECTION_REVIEW_STAGE_MESSAGE);
    // Get case data for tenant info
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { tenantId: true },
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    // Aşama masraf seti bekleyen geçiş, beklenen seti kendi satırında taşır; setin istek anahtarı bu satırın kimliğinden türetilir.
    const expenseStageCode = STAGE_TO_EXPENSE_CODE[newStage];
    // Geçiş KOŞULLU yazılır: dosya zaten bu aşamadaysa (eşzamanlı ikinci işleme / yeniden deneme) yeni geçiş satırı ve yeni
    // masraf seti YOKTUR — anahtar geçiş satırına bağlı olduğundan, aynı geçişin iki satırı iki set demektir.
    const lifecycle = await this.prisma.$transaction(async (tx) => {
      await lockCaseOrderForChange(tx, [caseId]);
      const moved = await tx.case.updateMany({
        where: { id: caseId, tenantId, workflowStage: { not: newStage } },
        data: { workflowStage: newStage },
      });
      if (moved.count === 0) {
        return null;
      }
      if (countAutoAction) await tx.case.update({ where: { id: caseId }, data: countedAutoAction() });
      return tx.caseLifecycle.create({
        data: {
          caseId,
          stage: newStage,
          action: `Aşama değişikliği: ${newStage}`,
          description: reason,
          triggeredBy: triggerType,
          ...(expenseStageCode ? { metadata: automationExpenseSetMetadata(expenseStageCode) as Prisma.InputJsonValue } : {}),
        },
      });
    }, { maxWait: 10_000, timeout: 10_000 }); // toplu işlemede havuz beklemesi: önceki dizi biçimli işlemle aynı tolerans
    if (!lifecycle) {
      this.logger.log(`Case ${caseId} already at stage ${newStage}; no transition written`);
      return false;
    }

    this.logger.log(`Case ${caseId} stage updated to ${newStage}`);

    // Aşama değişikliğinde otomatik masraf seti oluştur (arka planda)
    // İstek anahtarı AYNI transaction'da yazılan geçiş satırının kimliğine bağlıdır: aynı geçiş için tek set (yeniden deneme
    // ya da kullanıcının Finans bölümünden tamamlaması ikinci talep yazmaz). Hedefi otomasyon SEÇMEZ: çok alacaklı /
    // alacaklısız dosyada set yazılmaz, neden Finans bölümünde okunur.
    if (expenseStageCode && caseData?.tenantId) {
      this.expenseRequestService
        .createStageExpenseSet(caseId, expenseStageCode, caseData.tenantId, 'system', {
          idempotencyKey: stageTransitionIdempotencyKey(lifecycle.id),
        })
        .then(() => {
          this.logger.log(`Otomatik ${expenseStageCode} masrafları oluşturuldu: ${caseId}`);
        })
        .catch((err) => {
          // Zaten varsa veya başka hata olursa sessizce devam et
          this.logger.warn(`Otomatik masraf seti oluşturulamadı (${expenseStageCode}): ${err.message}`);
        });
    }
    return true;
  }

  // RFA-007: aynı caseId+type için AÇIK (terminal olmayan) sayılan statüler. Bunlardan biri varsa
  // yeni action AÇILMAZ → cron tekrarlarında aynı açık aksiyon yığılmaz. Terminal statüler
  // (COMPLETED/FAILED/CANCELLED) yeni action'a izin verir (retry / ileride meşru tekrar).
  private static readonly OPEN_ENFORCEMENT_STATUSES: EnforcementStatus[] = [
    EnforcementStatus.PENDING,
    EnforcementStatus.REQUESTED,
    EnforcementStatus.IN_PROGRESS,
    EnforcementStatus.PARTIAL,
  ];

  // İcra işlemi oluştur (PR-EA-4: guarded write-path — tenantId zorunlu, caseDebtorId verildiyse doğrulanır)
  async createEnforcementAction(
    input: CreateEnforcementActionInput
  ): Promise<void> {
    const { tenantId, caseId, type, caseDebtorId = null } = input;

    await this.prisma.$transaction(async (tx) => {
      // Composite Case doğrulaması — yalnız Case.findUnique({id}) KULLANILMAZ (OD-3 emsali tekrarlanmaz).
      // Cross-tenant/mevcut-olmayan Case aynı generic mesajla reddedilir (enumeration yok).
      const caseRow = await tx.case.findFirst({
        where: { id: caseId, tenantId },
        select: { id: true },
      });
      if (!caseRow) {
        throw new NotFoundException("Dosya bulunamadı");
      }

      // caseDebtorId verildiyse: aynı Case'e ait olduğu VE lifecycle'ının ACTIVE olduğu doğrulanır
      // (LRV-03A / DBP-P2-SEC-P03A — DBP-07 §11 "Passivation Guard Is Universal" invariant'ının bu
      // yazım yoluna uygulanması; CaseDebtorLifecycleGuardService'in 15+ başka write-path'te
      // uyguladığı AYNI invariant). Bugün caseDebtorId hiçbir üretici tarafından verilmediği için
      // (yalnız executeRule() çağırır ve her zaman omit eder) bu kontrol mevcut davranışı
      // DEĞİŞTİRMEZ; ileride caseDebtorId veren bir çağıran eklendiğinde sessiz bug'ı engeller.
      // Tenant bağı zaten doğrulanmış caseId üzerinden transitive olarak sağlanır.
      if (caseDebtorId) {
        const caseDebtorRow = await tx.caseDebtor.findFirst({
          where: { id: caseDebtorId, caseId },
          select: { id: true, lifecycleStatus: true },
        });
        if (!caseDebtorRow) {
          throw new NotFoundException("Borçlu bulunamadı veya bu dosyaya ait değil");
        }
        if (caseDebtorRow.lifecycleStatus === CaseDebtorLifecycleStatus.PASSIVE) {
          throw new BadRequestException("Pasif dosya borçlusu yeni operasyon hedefi olamaz.");
        }
      }

      // RFA-007: status-bazlı duplicate guard (unique constraint DEĞİL — meşru tekrarı kırmaz).
      // Açık aynı tenantId+caseId+type action varsa idempotent no-op. @@unique bilinçli YOK.
      // Mevcut guard dosya-seviyesidir (caseDebtorId'ye göre ayrışmaz — bkz. PR-EA-4 §3.5 sınırlaması,
      // final raporda belgelenir); bu davranış PR-EA-4 kapsamında GENİŞLETİLMEDİ, yalnız tenant-scoped edildi.
      const open = await tx.enforcementAction.findFirst({
        where: { tenantId, caseId, type, status: { in: WorkflowEngine.OPEN_ENFORCEMENT_STATUSES } },
      });
      if (open) {
        this.logger.log(`Açık ${type} enforcement action zaten var (case ${caseId}), yeni açılmadı`);
        return;
      }

      await tx.enforcementAction.create({
        data: {
          tenantId,
          caseId,
          caseDebtorId,
          type,
          status: EnforcementStatus.PENDING,
          requestDate: new Date(),
        },
      });

      this.logger.log(`Enforcement action created for case ${caseId}: ${type}`);
    });
  }

  // Sonraki işlem zamanını hesapla (tenant boundary: caseId yalnız verilen tenantId altında
  // aranır; cross-tenant/bulunmayan Case generic NotFoundException ile reddedilir — enumeration
  // yok, buildContext/createEnforcementAction emsali).
  async calculateNextActionTime(caseId: string, tenantId: string): Promise<Date | null> {
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        notifications: {
          where: { status: "DELIVERED" },
          orderBy: { deliveredAt: "desc" },
          take: 1,
        },
      },
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const lastNotification = caseData.notifications[0];

    switch (caseData.workflowStage) {
      case WorkflowStage.PAYMENT_ORDER:
      case WorkflowStage.WAITING_RESPONSE: {
        const fromNotice = await this.nextActionFromNotices(tenantId, caseId);
        if (fromNotice !== undefined) return fromNotice;
        const canonicalDate = await this.computeCanonicalNextActionTime(tenantId, caseId);
        if (canonicalDate) {
          return canonicalDate;
        }
        // Legacy fallback — tebligattan 10 gün sonra. MPB-028(a) PR-5 owner kararı:
        // flag kapalı, servis inject edilmemiş, Tebligat yok veya kanonik motor UNRESOLVED
        // dönerse NotificationQueue yalnız legacy fallback olarak bu davranışı korur.
        if (lastNotification?.deliveredAt) {
          const nextDate = new Date(lastNotification.deliveredAt);
          nextDate.setDate(nextDate.getDate() + 10);
          return nextDate;
        }
        break;
      }

      case WorkflowStage.ENFORCEMENT:
        // 1 gün sonra banka sorgulama
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        return tomorrow;

      case WorkflowStage.SEIZURE:
        // 7 gün sonra satış talebi
        const weekLater = new Date();
        weekLater.setDate(weekLater.getDate() + 7);
        return weekLater;
    }

    return null;
  }

  /**
   * Tebliğ edilmiş evrakı olan dosyada zaman evraktan okunur (owner kararı 27.12.2026, soru 27 ve 71): bütün borçluların süresi belliyse en
   * geç biten, biri bile belirsizse null; "tebliğden 10 gün sonra" gibi bir tahmin yazılmaz. Tebliğ yoksa undefined.
   */
  private async nextActionFromNotices(tenantId: string, caseId: string): Promise<Date | null | undefined> {
    if (!this.legalPeriodCalculationService) return undefined;
    const cards = await this.prisma.caseDebtor.findMany({
      where: { caseId, case: { tenantId }, lifecycleStatus: "ACTIVE" },
      select: { id: true, caseId: true, serviceStatus: true, deliveredAt: true },
    });
    const terms = [...(await serviceTermsOf(this.prisma, this.legalPeriodCalculationService, tenantId, caseId, cards)).values()];
    if (!terms.length) return undefined;
    if (terms.some((term) => term.status !== "OK")) return null;
    const ends = await Promise.all(terms.map((term) => this.legalPeriodCalculationService!.computeCanonicalLegalPeriod({ tenantId, tebligatId: term.tebligatId!, caseId })));
    return ends.reduce<Date | null>((latest, end) => (end.status !== "RESOLVED" || !latest ? null : end.nextActionEligibleDate > latest ? end.nextActionEligibleDate : latest), new Date(0));
  }

  private isLegalTimeCutoverEnabled(): boolean {
    return process.env.LEGAL_TIME_CUTOVER === "true";
  }

  /**
   * MPB-028(a) PR-5 (owner GO-IMPLEMENT, 2026-07-14 — "PR-5 yalnız calculateNextActionTime
   * kapsamında, NotificationQueue yalnız legacy fallback"). Flag açıkken bu case için en son
   * Tebligat kaydı üzerinden kanonik LegalPeriodCalculationService'i (PR-3C) çağırır. Tebligat
   * bulunamazsa, kanonik kural UNRESOLVED dönerse veya flag kapalı/servis inject edilmemişse
   * null döner — çağıran (calculateNextActionTime) bu durumda legacy NotificationQueue
   * formülüne düşer (owner kararı: "NotificationQueue yalnız legacy fallback olarak
   * kalacaktır"). `NotificationService.getPaymentDeadline` (gerçek consumer'ı yok),
   * `RuleEngine.checkNotificationExpiry`, Scheduler'ın otomatik ENFORCEMENT geçişi ve MTS
   * bu PR'ın kapsamı DIŞINDADIR (ayrı canonicalization workstream, owner kararıyla
   * dokunulmaz).
   */
  private async computeCanonicalNextActionTime(tenantId: string, caseId: string): Promise<Date | null> {
    if (!this.isLegalTimeCutoverEnabled() || !this.legalPeriodCalculationService) {
      return null;
    }

    const tebligat = await this.prisma.tebligat.findFirst({
      where: { tenantId, caseId },
      orderBy: { createdAt: "desc" },
    });
    // 89 ihbarnamesinin üçüncü kişiye tebliği borçlunun süresini başlatmaz (R06g T6).
    if (!tebligat || isThirdPartyNotice(tebligat.tebligatType)) {
      return null;
    }

    const result = await this.legalPeriodCalculationService.computeCanonicalLegalPeriod({
      tenantId,
      tebligatId: tebligat.id,
      caseId,
    });

    return result.status === "RESOLVED" ? result.nextActionEligibleDate : null;
  }

  private mapActionToDecisionType(action: string): DecisionType {
    const mapping: Record<string, DecisionType> = {
      REQUEST_ENFORCEMENT: DecisionType.NEXT_ACTION,
      BANK_INQUIRY: DecisionType.ENFORCEMENT_TYPE,
      UPDATE_STAGE: DecisionType.NEXT_ACTION,
      CLOSE_CASE: DecisionType.CASE_CLOSURE,
      SALE_REQUEST: DecisionType.ENFORCEMENT_TYPE,
      NOTIFICATION_EXPIRED: DecisionType.NEXT_ACTION,
      EVICTION_REQUEST: DecisionType.NEXT_ACTION,
    };
    return mapping[action] || DecisionType.NEXT_ACTION;
  }
}
