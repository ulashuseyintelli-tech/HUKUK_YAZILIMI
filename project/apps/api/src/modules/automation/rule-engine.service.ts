import { Injectable, Logger, Inject, Optional } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { WorkflowStage, EnforcementType } from "@prisma/client";
import { isEventConsumed } from "./event-consumption";

const NOTIFICATION_EXPIRED_ACTION = "NOTIFICATION_EXPIRED";

// Forward reference to avoid circular dependency
const deprecatedTracker: any = null;

/**
 * Bekleme kurallarının gerekçesi. Kural yalnız dosyadaki son kaydın üstünden geçen günü bilir; tebliğ gününü ve sürenin dolduğunu bilmez.
 *
 * <remarks>Çağrıldığı yerler: RuleEngine.evaluateRules(), evaluateKambiyoRules(), evaluateRentalRules().</remarks>
 */
const noRecordReason = (days: number): string => `Dosyada ${days} gündür yeni kayıt yok; ödeme emrinin tebliğ günü ve süresi kontrol edilmeli.`;

/**
 * @deprecated Bu servis CPE RuleEngine'e taşındı.
 * Yeni kod için: import { RuleEngineService } from '@/modules/policy-engine'
 * 
 * Migration: Phase 3 sonunda silinecek
 * Silme Kriteri: 7 gün ardışık 0 usage
 * @see HUKUK_YAZILIMI/project/apps/api/src/modules/policy-engine/rule-engine/
 */

export interface RuleContext {
  caseId: string;
  tenantId: string;
  currentStage: WorkflowStage;
  daysSinceLastAction: number;
  /** Son dosya hareketi; hareket yoksa dosyanın açılışı. */
  lastActionAt: Date;
  hasPayment: boolean;
  hasObjection: boolean;
  totalDebt: number;
  collectedAmount: number;
  /**
   * Official Receivable legal-balance authority sonucu. Gross Collection toplamindan
   * turetilmez. Runtime official authority baglamadigi surece UNAVAILABLE kalir ve
   * payment-derived stage/closure kararlari fail-closed no-op olur.
   */
  officialLegalBalanceState: "UNAVAILABLE" | "OUTSTANDING" | "ZERO";
  debtorAssets: any[];
}

export interface RuleResult {
  shouldTrigger: boolean;
  action: string;
  nextStage?: WorkflowStage;
  enforcementType?: EnforcementType;
  reason: string;
  priority: number;
  /** YR-3: itiraz denetlenmeden aşama değişmez; motor yalnız dosyaya uyarı yazar. */
  requiresObjectionReview?: boolean;
  /**
   * Kuralı tetikleyen OLAY (ör. süresi dolan tebligat). Verilirse motor (büro, olay, eylem) başına tek sonuç yazar
   * (owner kararı 11); verilmezse kural aşama / durum koşullarıyla çalışmaya devam eder.
   */
  eventRef?: { type: "NOTIFICATION_EXPIRY"; id: string };
}

/**
 * @deprecated Bu servis CPE RuleEngine'e taşındı.
 * Yeni kod için: import { RuleEngineService } from '@/modules/policy-engine'
 */
@Injectable()
export class RuleEngine {
  private readonly logger = new Logger(RuleEngine.name);

  constructor(private prisma: PrismaService) {
    this.logger.warn('⚠️ DEPRECATED: RuleEngine (automation) kullanılıyor. CPE RuleEngine\'e geçin.');
    
    // Track usage for removal criteria
    this.trackUsage('constructor');
  }

  private trackUsage(methodName: string): void {
    // Lazy load tracker to avoid circular dependency
    if (!deprecatedTracker) {
      try {
        const { DeprecatedUsageTrackerService } = require('../policy-engine/deprecated-usage-tracker.service');
        // Note: This won't work without DI, but the warning log is sufficient
      } catch {
        // Tracker not available, just log
      }
    }
    
    // Log for manual tracking
    this.logger.debug(`DEPRECATED_USAGE: RuleEngine (automation).${methodName}()`);
  }

  // Ana kural değerlendirme fonksiyonu
  async evaluateRules(context: RuleContext): Promise<RuleResult[]> {
    const results: RuleResult[] = [];

    // Kural 1: Dosyada 10 gündür yeni kayıt ve kayıtlı itiraz yok → itiraz denetimi uyarısı (aşama değişmez)
    if (
      context.currentStage === WorkflowStage.WAITING_RESPONSE &&
      context.daysSinceLastAction >= 10 &&
      !context.hasObjection &&
      !context.hasPayment
    ) {
      results.push({
        shouldTrigger: true,
        action: "REQUEST_ENFORCEMENT",
        requiresObjectionReview: true,
        reason: noRecordReason(10),
        priority: 1,
      });
    }

    // Kural 2: Haciz aşamasında → Banka sorgulama
    if (
      context.currentStage === WorkflowStage.ENFORCEMENT &&
      context.daysSinceLastAction >= 1
    ) {
      results.push({
        shouldTrigger: true,
        action: "BANK_INQUIRY",
        enforcementType: EnforcementType.BANK_INQUIRY,
        reason: "Haciz aşamasında banka sorgulama yapılmalı",
        priority: 2,
      });
    }

    // Kural 3: Banka sorgulaması yapıldı, bakiye var → Banka haczi
    // Bu kural daha sonra banka cevabına göre tetiklenecek

    // Kural 4: Kısmi ödeme geldi → Kalan borç için devam
    if (
      context.hasPayment &&
      context.officialLegalBalanceState === "OUTSTANDING" &&
      context.currentStage !== WorkflowStage.PARTIAL_PAYMENT
    ) {
      results.push({
        shouldTrigger: true,
        action: "UPDATE_STAGE",
        nextStage: WorkflowStage.PARTIAL_PAYMENT,
        reason: "Kısmi ödeme alındı, kalan borç için takip devam edecek",
        priority: 3,
      });
    }

    // Kural 5: Tam ödeme → Dosya kapanışı
    if (
      context.hasPayment &&
      context.officialLegalBalanceState === "ZERO"
    ) {
      results.push({
        shouldTrigger: true,
        action: "CLOSE_CASE",
        nextStage: WorkflowStage.FULL_PAYMENT,
        reason: "Tam ödeme alındı, dosya kapatılacak",
        priority: 0,
      });
    }

    // Kural 6: Haciz sonucu varlık bulundu → Satış talebi
    if (
      context.currentStage === WorkflowStage.SEIZURE &&
      context.debtorAssets.length > 0 &&
      context.daysSinceLastAction >= 7
    ) {
      results.push({
        shouldTrigger: true,
        action: "SALE_REQUEST",
        nextStage: WorkflowStage.SALE_REQUEST,
        enforcementType: EnforcementType.SALE_REQUEST,
        reason: "Hacizli varlık mevcut, satış talebi yapılmalı",
        priority: 2,
      });
    }

    // Önceliğe göre sırala
    return results.sort((a, b) => a.priority - b.priority);
  }

  // Tebligat süresi kontrolü — her süresi dolmuş tebligat OLAYI eylem başına bir kez işlenir (owner kararı 11):
  // bu eylem için tüketilmiş olanlar atlanır, sıradaki tüketilmemiş en eski olay döner (işleme başına bir olay).
  async checkNotificationExpiry(caseId: string): Promise<RuleResult | null> {
    const notifications = await this.prisma.notificationQueue.findMany({
      where: {
        caseId,
        type: "PAYMENT_ORDER",
        status: "DELIVERED",
        expiresAt: { lte: new Date() },
      },
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
    });

    const notification = notifications.find(
      (n) => !isEventConsumed(n.metadata, NOTIFICATION_EXPIRED_ACTION),
    );

    if (notification) {
      return {
        shouldTrigger: true,
        action: NOTIFICATION_EXPIRED_ACTION,
        requiresObjectionReview: true,
        reason: "Ödeme emri süresi doldu.",
        priority: 1,
        eventRef: { type: "NOTIFICATION_EXPIRY", id: notification.id },
      };
    }

    return null;
  }

  // Kambiyo takibi için özel kurallar
  async evaluateKambiyoRules(context: RuleContext): Promise<RuleResult[]> {
    const results: RuleResult[] = [];

    // Kambiyo takibinde 10 gün yerine 5 gün
    if (
      context.currentStage === WorkflowStage.WAITING_RESPONSE &&
      context.daysSinceLastAction >= 5 &&
      !context.hasObjection
    ) {
      results.push({
        shouldTrigger: true,
        action: "REQUEST_ENFORCEMENT",
        requiresObjectionReview: true,
        reason: noRecordReason(5),
        priority: 1,
      });
    }

    return results;
  }

  // Kira takibi için özel kurallar
  async evaluateRentalRules(context: RuleContext): Promise<RuleResult[]> {
    const results: RuleResult[] = [];

    // Kira takibinde 30 gün ödeme süresi
    if (
      context.currentStage === WorkflowStage.WAITING_RESPONSE &&
      context.daysSinceLastAction >= 30 &&
      !context.hasPayment
    ) {
      results.push({
        shouldTrigger: true,
        action: "EVICTION_REQUEST",
        requiresObjectionReview: true, // tebliğ ve ödeme süresi bilinmeden tahliye önerilmez; avukata denetim uyarısı yazılır
        reason: noRecordReason(30),
        priority: 1,
      });
    }

    return results;
  }
}
