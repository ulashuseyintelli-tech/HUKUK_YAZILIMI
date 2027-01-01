import { DueCanonicalViewUnsafeError } from '@/modules/case/due-canonical-overlay';
import { ConflictException, Injectable, NotFoundException, BadRequestException, Logger, Inject, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { advanceLimits, sharedAdvanceCeiling } from '../case-balance/advance-sufficiency';
import { clientSelectionRequired } from '../case-balance/balance-ledger-owner';
import { readCaseAdvance } from '../case-balance/case-advance-reader';
import { formatTrAmount } from '../client-statement/client-statement-pdf.document';
import { PrismaService } from '@/prisma/prisma.service';
import { CostPackageService } from '@/modules/cost-package/cost-package.service';
import { COST_PACKAGE_PRINCIPAL_BASIS_UNDECIDED, COST_PACKAGE_PRINCIPAL_CONFLICT, COST_PACKAGE_PRINCIPAL_MISSING, COST_PACKAGE_TARIFF_MISSING } from '@/modules/cost-package/cost-package-basis';
import { ExpenseGateService } from '@/modules/expense-request/expense-gate.service';
import type { OpeningExpenseNotDetermined, OpeningExpenseRequirement } from '@/modules/expense-request/opening-expense-requirement';
import { CasePolicyEngine } from '@/modules/policy-engine/case-policy-engine.service';
import { ActionCode } from '@/modules/policy-engine/types/action-code.enum';
import { CaseViewScopeService } from '@/modules/case/case-view-scope.service';
import { CASE_EXPENSE_TOTALS_HIDDEN_NOTICE, caseExpenseTotalsHidden } from '@/modules/client-settlement/expense-visibility';

export interface TriggerStageParams {
  eventCode: string;
  params?: {
    estimatedAmount?: number;
    tebligatCount?: number;
    debtorCount?: number;
    notes?: string;
  };
}

export interface TriggerStageResult {
  action: 'OPEN_EXPENSE_MODAL' | 'READY' | 'OFFER_DEBIT_OR_REQUEST' | 'DEBIT_FROM_BALANCE' | 'SUGGEST_ONLY' | 'BLOCKED';
  expenseRequestId?: string;
  caseStatus?: string;
  debitedAmount?: number;
  newBalance?: number;
  suggestion?: {
    title: string;
    description: string;
    packageCode?: string;
  };
  blockReason?: string;
  /** CPE decision trace ID for audit */
  cpeTraceId?: string;
  /** Açılış masrafı belirlenmediği için engellendiyse: neden, gereken bilgi ve düzeltme yolu (tutar YOKTUR). */
  openingExpense?: OpeningExpenseNotDetermined;
}

/** UYAP gönderim hazırlığı olayı: açılış masrafı şartına bağlı tek olay (paket UYAP_PRE). */
const UYAP_SEND_PREPARE_EVENT = 'EVT_UYAP_SEND_CLICKED';

/** Hazırlık yalnız masrafı denetler: gönderim yapmaz, gönderim yetkisi bildirmez. */
const PREPARED_TITLE = 'Masraf kontrolü tamamlandı';
const PREPARE_SCOPE_NOTE = 'Bu sonuç UYAP gönderimi yapmaz; gönderim yetkisi ayrıca denetlenir.';
const SHARED_CASE_PAYER_NOTICE =
  'Dosyada birden çok müvekkil var; bu masrafı hangi müvekkilin ödeyeceği belirlenmediği için masraf avansı yeterli sayılmadı. ' +
  'Müvekkillerin kullanılabilir avansını dosyanın avans hareketlerinden kontrol edin.';
const NO_CLIENT_PAYER_NOTICE =
  'Bu dosyaya bağlı müvekkil bulunmuyor; masrafı kimin ödeyeceği belirlenemediği için masraf avansı yeterli sayılmadı. Önce dosyanın müvekkilini belirleyin.';

/** Politika motorunun dosya kapalı / arşivde kapıları (masraf kapısından ÖNCE değerlendirilir; gerekçeleri açılış masrafı gerekçesiyle değiştirilmez). */
const CLOSED_OR_ARCHIVED_GATES: ReadonlySet<string> = new Set(['CASE_CLOSED', 'CASE_ARCHIVED']);

/**
 * CPE Adapter Interface
 * @deprecated Use CasePolicyEngine directly instead
 */
export interface CpeAdapter {
  getNextActions(caseId: string, context?: any): Promise<Array<{
    actionCode: string;
    priority: number;
    reason: string;
    deadline?: Date;
  }>>;
  canPerformAction(caseId: string, actionCode: string, context?: any): Promise<{
    allowed: boolean;
    code?: string;
    reason?: string;
  }>;
}

/**
 * Event code → ActionCode mapping
 */
const EVENT_TO_ACTION_MAP: Record<string, ActionCode> = {
  'EVT_UYAP_SEND_CLICKED': ActionCode.UYAP_SEND,
  'EVT_TEBLIGAT_SEND': ActionCode.SEND_NOTIFICATION,
  'EVT_HACIZ_TRIGGER': ActionCode.TRIGGER_HACIZ,
  'EVT_EXPENSE_REQUEST': ActionCode.REQUEST_EXPENSE,
  'EVT_EXPENSE_APPROVE': ActionCode.APPROVE_EXPENSE,
  'EVT_PAYMENT_RECORD': ActionCode.RECORD_PAYMENT,
  'EVT_CASE_CLOSE': ActionCode.CLOSE_CASE,
};

@Injectable()
export class StageTriggerService {
  private readonly logger = new Logger(StageTriggerService.name);

  /**
   * @deprecated Use CasePolicyEngine directly
   */
  private cpeAdapter?: CpeAdapter;
  private useCpe = true; // Feature flag - artık varsayılan olarak açık

  constructor(
    private prisma: PrismaService,
    private costPackageService: CostPackageService,
    private expenseGateService: ExpenseGateService,
    @Optional() @Inject(CasePolicyEngine) private casePolicyEngine?: CasePolicyEngine,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {
    if (this.casePolicyEngine) {
      this.logger.log('StageTriggerService: CasePolicyEngine entegrasyonu aktif');
    } else {
      this.logger.warn('StageTriggerService: CasePolicyEngine inject edilemedi, fallback moda geçiliyor');
      this.useCpe = false;
    }
  }

  /**
   * @deprecated Use CasePolicyEngine directly
   * CPE Adapter'ı set et (opsiyonel)
   */
  setCpeAdapter(adapter: CpeAdapter, enabled: boolean = true): void {
    this.logger.warn('setCpeAdapter is deprecated. Use CasePolicyEngine injection instead.');
    this.cpeAdapter = adapter;
    this.useCpe = enabled;
  }

  /**
   * CPE'den sonraki aksiyonları al
   * getNextActions kullanarak öneriler sunar
   */
  async getRecommendedActions(
    tenantId: string,
    caseId: string,
  ): Promise<TriggerStageResult> {
    // CasePolicyEngine varsa onu kullan
    if (this.casePolicyEngine) {
      try {
        const recommendations = await this.casePolicyEngine.getNextActions(tenantId, caseId);
        
        if (recommendations.length === 0) {
          return {
            action: 'SUGGEST_ONLY',
            suggestion: {
              title: 'Bekleyen işlem yok',
              description: 'Şu an için önerilen bir aksiyon bulunmuyor.',
            },
          };
        }

        const topRecommendation = recommendations[0];
        
        // ActionCode'a göre UI action'a map et
        const actionMap: Record<string, TriggerStageResult['action']> = {
          [ActionCode.UYAP_SEND]: 'READY',
          [ActionCode.SEND_NOTIFICATION]: 'READY',
          [ActionCode.TRIGGER_HACIZ]: 'READY',
          [ActionCode.REQUEST_EXPENSE]: 'OPEN_EXPENSE_MODAL',
          [ActionCode.APPROVE_EXPENSE]: 'OPEN_EXPENSE_MODAL',
          [ActionCode.RECORD_PAYMENT]: 'READY',
        };

        return {
          action: actionMap[topRecommendation.actionCode] || 'SUGGEST_ONLY',
          suggestion: {
            title: `Önerilen: ${topRecommendation.actionCode}`,
            description: topRecommendation.reason,
          },
        };
      } catch (error) {
        this.logger.error('CPE getNextActions hatası:', error);
        // Fallback to legacy behavior
      }
    }

    // Legacy fallback (deprecated adapter)
    if (!this.useCpe || !this.cpeAdapter) {
      return {
        action: 'SUGGEST_ONLY',
        suggestion: {
          title: 'CPE aktif değil',
          description: 'Öneri sistemi için CPE etkinleştirilmeli.',
        },
      };
    }

    const recommendations = await this.cpeAdapter.getNextActions(caseId);
    
    if (recommendations.length === 0) {
      return {
        action: 'SUGGEST_ONLY',
        suggestion: {
          title: 'Bekleyen işlem yok',
          description: 'Şu an için önerilen bir aksiyon bulunmuyor.',
        },
      };
    }

    const topRecommendation = recommendations[0];
    
    // ActionCode'a göre UI action'a map et
    const actionMap: Record<string, TriggerStageResult['action']> = {
      'UYAP_SEND': 'READY',
      'SEND_NOTIFICATION': 'READY',
      'TRIGGER_HACIZ': 'READY',
      'REQUEST_EXPENSE': 'OPEN_EXPENSE_MODAL',
      'APPROVE_EXPENSE': 'OPEN_EXPENSE_MODAL',
    };

    return {
      action: actionMap[topRecommendation.actionCode] || 'SUGGEST_ONLY',
      suggestion: {
        title: `Önerilen: ${topRecommendation.actionCode}`,
        description: topRecommendation.reason,
      },
    };
  }

  /**
   * Stage event tetikle
   * CPE gate kontrolü ile
   */
  async triggerStage(
    tenantId: string,
    caseId: string,
    params: TriggerStageParams,
    userId: string,
  ): Promise<TriggerStageResult> {
    const { eventCode, params: eventParams } = params;

    // Case'i kontrol et
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        debtors: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        client: true,
      },
    });

    if (!caseData) {
      throw new NotFoundException('Takip bulunamadı');
    }

    // Açılış masrafı şartı (yalnız UYAP gönderim hazırlığı): tutarı BELİRLENEMEMİŞ açılış masrafı "sağlandı" sayılmaz.
    // Salt okuma — ret yolunda masraf, muhasebe ya da bakiye kaydı yazılmaz.
    const openingRequirement: OpeningExpenseRequirement | undefined =
      eventCode === UYAP_SEND_PREPARE_EVENT ? await this.expenseGateService.getOpeningExpenseRequirement(tenantId, caseId) : undefined;
    const openingExpenseBlock = openingRequirement?.status === 'NOT_DETERMINED' ? this.buildOpeningExpenseBlock(openingRequirement) : undefined;

    // Event code'u ActionCode'a çevir
    const actionCode = EVENT_TO_ACTION_MAP[eventCode];

    // CPE gate kontrolü (varsa)
    if (this.casePolicyEngine && actionCode) {
      try {
        // Büro ve kullanıcı bağlamı SUNUCU-OTORİTER taşınır (JWT'den gelen `tenantId` / `userId`; istemci gövdesinden DEĞİL).
        // Bağlam eksikken masraf blok olgusu ve vekalet olguları fail-closed hesaplanır: hazırlık her dosyada, dosyanın
        // gerçek durumundan bağımsız olarak "Ödenmemiş masraf talebi var" ile reddediliyordu (ödenmiş, talepsiz ve
        // NON_BLOCKING dosyada da). UyapService.sendPaymentOrder ile AYNI bağlam alanları.
        const decision = await this.casePolicyEngine.canPerformAction(tenantId, caseId, actionCode, {
          userId,
          debtorId: eventParams?.debtorCount ? undefined : caseData.debtors[0]?.id,
          tenantId,
          authenticatedUserId: userId,
          evaluatedAt: new Date(),
        });

        if (!decision.allowed) {
          this.logger.warn(`CPE blocked action ${actionCode} for case ${caseId}: ${decision.reason}`);
          // Açılış masrafı belirlenmemiş dosyada (dövizli / karma) gerçek neden, gereken bilgi ve düzeltme yolu döner;
          // politika motorunun masraf kapısı sırasında (kapalı / arşiv kapılarından SONRA, UYAP ve vekalet kapılarından ÖNCE).
          // Dosya kapalı / arşivde gerekçesi aynen korunur.
          if (openingExpenseBlock && !CLOSED_OR_ARCHIVED_GATES.has(decision.blockedBy?.gateCode ?? '')) {
            return { ...openingExpenseBlock, cpeTraceId: decision.traceId };
          }
          return {
            action: 'BLOCKED',
            blockReason: decision.reason,
            cpeTraceId: decision.traceId,
            suggestion: {
              title: 'İşlem engellenmiş',
              description: decision.reason,
            },
          };
        }

        // Soft warnings varsa logla
        if (decision.warnings && decision.warnings.length > 0) {
          this.logger.warn(`CPE warnings for ${actionCode}:`, decision.warnings);
        }
      } catch (error) {
        this.logger.error('CPE canPerformAction hatası:', error);
        // Fail-open: CPE hatası durumunda devam et ama logla
      }
    }

    // Politika motoru izin verse de (ya da değerlendiremese de) belirlenmemiş açılış masrafı sağlanmış sayılmaz
    if (openingExpenseBlock) {
      return openingExpenseBlock;
    }

    // Event koduna göre işlem yap
    if (eventCode === UYAP_SEND_PREPARE_EVENT) {
      return this.handleUyapPrepare(tenantId, caseId, caseData, eventParams, userId, openingRequirement);
    }

    // Diğer eventler için basit öneri dön
    return {
      action: 'SUGGEST_ONLY',
      suggestion: {
        title: 'İşlem önerisi',
        description: 'Bu işlem için masraf gerekebilir.',
      },
    };
  }

  /** Açılış masrafı belirlenmediği için ret: gerçek neden + gereken bilgi + düzeltmenin mevcut geçerli yolu (tutar yok). */
  private buildOpeningExpenseBlock(requirement: OpeningExpenseNotDetermined): TriggerStageResult {
    return {
      action: 'BLOCKED',
      blockReason: `UYAP'a gönderim hazırlığı yapılamaz. ${requirement.message} ${requirement.completionPath}`,
      openingExpense: requirement,
      suggestion: {
        title: 'Açılış masrafı belirlenmedi',
        description: `Gereken bilgi: ${requirement.requiredInfo.join('; ')}`,
      },
    };
  }

  private notReady(title: string, reason: string): TriggerStageResult {
    return { action: 'BLOCKED', blockReason: reason, suggestion: { title, description: reason } };
  }

  /**
   * UYAP'a gönderim hazırlığı
   */
  private async handleUyapPrepare(
    tenantId: string,
    caseId: string,
    caseData: any,
    eventParams: any,
    userId: string,
    openingRequirement?: OpeningExpenseRequirement,
  ): Promise<TriggerStageResult> {
    const packageCode = 'UYAP_PRE';
    // Y-78: karar aynı kalır; dosyanın bütün masraflarını göremeyen kişiye talep adedi, toplam ve bakiye yerine neden yazılır.
    const totalsHidden = () => caseExpenseTotalsHidden(this.prisma, this.caseViewScope, tenantId, userId, caseId);

    // Masraf kapısı (mevcut ratifiye kural: gate_type=BLOCKING talep karşılanmadıkça UYAP işlemi yapılamaz; NON_BLOCKING engel
    // olmaz — expense-request-system gereksinim 4, ExpenseGateService; durum uçları ile AYNI karar). Politika motoru bağlamı
    // doğru taşınınca bu kapı artık yalnız GERÇEK ödenmemiş talepte reddeder; ödenmiş, talepsiz ve NON_BLOCKING dosyada
    // reddetmez. Ret gerekçesi durum ucunun gerekçesiyle AYNIDIR (tutar dahil).
    const gate = await this.expenseGateService.checkGateForCase(tenantId, caseId);
    if (gate.isBlocked) {
      // Açılış masrafı belirlenmediği için kilitliyse nedeni ve düzeltme yolu (tutarsız) korunur.
      const message = (await totalsHidden())
        ? `${gate.openingExpense ? `${gate.openingExpense.message} ${gate.openingExpense.completionPath}` : 'Ödenmemiş masraf talebi olduğu için UYAP işlemi yapılamaz.'} ${CASE_EXPENSE_TOTALS_HIDDEN_NOTICE}`
        : gate.message;
      return {
        action: 'BLOCKED',
        blockReason: message,
        suggestion: {
          title: 'Masraf karşılanmadı',
          description: message || 'Ödenmemiş masraf talebi var.',
        },
      };
    }

    // Bakiye ile sahiplik tek görüntüden (M-1): arada yazılan avans ya da ödeme yanlış "yetersiz" / "yeterli" kararı doğurmaz.
    const { account, ownership } = await readCaseAdvance(this.prisma, { tenantId, caseId });
    // A3 (talimat tercihi 26.12.2026): "hazır" yalnız masrafı ödeyecek TEK müvekkil belli ise denir. Birden çok ödeyenin payını veren
    // kayıt yoktur; dosya toplamının ya da bir müvekkilin avansının yetmesi ötekinin payını karşılamaz.
    const [payer] = ownership?.linkedClientIds ?? [];
    const shared = !!ownership && clientSelectionRequired(ownership);
    const payerNotice = shared ? SHARED_CASE_PAYER_NOTICE : payer === undefined ? NO_CLIENT_PAYER_NOTICE : null;
    const payerUnknown = () => this.notReady('Masrafı ödeyecek müvekkil belirsiz', payerNotice!);

    // Dövizli / karma dosyada ve peşin harç matrahı belirlenmemiş borçta paket toplamı HESAPLANAMAZ: bakiye bu toplamla
    // karşılaştırılmaz. Peşin harç bir talepte tutarıyla kayıtlıysa şart mevcut masraf kapısıdır — talep karşılanmış olmalı.
    if (openingRequirement?.status === 'RATE_ITEMS_RECORDED') {
      if (payerNotice) return payerUnknown();
      return {
        action: 'READY',
        caseStatus: 'READY_FOR_UYAP',
        suggestion: {
          title: PREPARED_TITLE,
          description: `Kayıtlı açılış masrafı karşılandı. ${PREPARE_SCOPE_NOTE}`,
          packageCode,
        },
      };
    }

    // Masraf hesapla. Yılın tarifesi eksikse gerekli avans bilinmez: eksik toplamla karşılaştırılmaz, hazır denmez.
    const computed = await this.costPackageService.computeExpenseRequest(tenantId, {
      caseId,
      packageCode,
      debtorCount: eventParams?.debtorCount || caseData.debtors?.length || 1,
      tebligatCount: eventParams?.tebligatCount || caseData.debtors?.length || 1,
    }).catch((error: unknown) => {
      const body = error instanceof ConflictException ? (error.getResponse() as { code?: string; message?: string; tariffReason?: string }) : null;
      if (body?.code === COST_PACKAGE_PRINCIPAL_MISSING) return { principalMissing: true as const };
      if (body?.code === COST_PACKAGE_PRINCIPAL_BASIS_UNDECIDED || body?.code === COST_PACKAGE_PRINCIPAL_CONFLICT) return { principalGap: String(body.message) };
      if (error instanceof DueCanonicalViewUnsafeError) return { unsafeRecords: String(body?.message) };
      if (body?.code !== COST_PACKAGE_TARIFF_MISSING) throw error;
      return { tariffReason: body.tariffReason };
    });
    if ('principalMissing' in computed) {
      return this.notReady(
        'Asıl alacak tutarı eksik',
        "UYAP'a gönderim hazırlığı yapılamaz: dosyada asıl alacak tutarı kayıtlı değil. Peşin harç hesaplanamadığı için avans yeterli sayılmadı. Önce asıl alacak tutarını kaydedin.",
      );
    }
    if ('principalGap' in computed) {
      return this.notReady(
        'Peşin harç matrahı belirlenmedi',
        `UYAP'a gönderim hazırlığı yapılamaz: ${computed.principalGap} Avans yeterli sayılmadı; "Peşin Harç" kalemini içeren talep elle girilerek oluşturulup karşılandığında (ödeme alındı ya da avukat karşıladı) bu engel kalkar.`,
      );
    }
    if ('unsafeRecords' in computed) {
      return this.notReady('Alacak kayıtları uyuşmuyor', `UYAP'a gönderim hazırlığı yapılamaz: ${computed.unsafeRecords} Peşin harç hesaplanamadığı için avans yeterli sayılmadı.`);
    }
    if ('tariffReason' in computed) {
      return this.notReady(
        'Masraf tarifesi eksik',
        `UYAP'a gönderim hazırlığı yapılamaz: ${computed.tariffReason}. Gerekli masraf hesaplanamadığı için avans yeterli sayılmadı. Büronun mali yetkilisi yılın tarifesini onaylamalıdır.`,
      );
    }

    // Avans kaydı yoksa (okuma artık satır oluşturmaz) kullanılabilir avans yoktur → karşılaştırma ve mesaj bugünkü sıfır bakiyeyle aynı.
    const required = new Prisma.Decimal(computed.totalSuggested);
    if (account && account.currency !== 'TRY' && required.gt(0)) {
      return this.notReady('Avansın para birimi farklı', `Masraf avansı hesabı ${account.currency}; TL masrafla karşılaştırılamadığı için avans yeterli sayılmadı.`);
    }
    // Gider yazımıyla aynı hesap (soru 11-B). Ortak dosyada toplam yalnız "hiçbiri mi yetmiyor" sorusunu yanıtlar; hesaplanamıyorsa
    // "yetmiyor" da denmez, ödeyen belirsiz kalır.
    const ceiling = account && shared ? sharedAdvanceCeiling(ownership, account) ?? required : null;
    const limits = account && !payerNotice ? advanceLimits(ownership, payer, account) : null;
    const availableAdvance = ceiling ?? limits?.available ?? new Prisma.Decimal(account?.balance ?? 0);
    // MESAJ yokluğu "0 TL" diye (gerçek sıfır bakiye gibi) YAZMAZ — owner kararı 5: yokluk sahte sıfır kaydı gibi üretilmez.
    const availableAdvanceText = account ? `${formatTrAmount(availableAdvance)} TL` : 'avans kaydı yok';

    const hidden = await totalsHidden();
    // Ortak dosyada "yetmiyor" da öteki müvekkillerin avansını anlatır: tamamını göremeyen kişi her tutarda aynı nedeni alır (soru 11-B, 17-B).
    if (hidden && shared && required.gt(0)) return payerUnknown();

    // Bakiye yeterliyse hazır
    if (availableAdvance.gte(required)) {
      if (payerNotice && required.gt(0)) return payerUnknown();
      return {
        action: 'READY',
        caseStatus: 'READY_FOR_UYAP',
        suggestion: {
          title: PREPARED_TITLE,
          description: hidden
            ? `Masraf avansı yönünden engel yok. ${PREPARE_SCOPE_NOTE} ${CASE_EXPENSE_TOTALS_HIDDEN_NOTICE}`
            : required.lte(0)
              ? `Gerekli avans tutarı yok. ${PREPARE_SCOPE_NOTE}`
              : `Masraf avansı yeterli (${availableAdvanceText}). ${PREPARE_SCOPE_NOTE}`,
          packageCode,
        },
      };
    }

    // Bakiye yetersiz, modal aç
    return {
      action: 'OPEN_EXPENSE_MODAL',
      blockReason: hidden
        ? `Yetersiz bakiye. ${CASE_EXPENSE_TOTALS_HIDDEN_NOTICE}`
        : `Yetersiz bakiye. Gerekli: ${formatTrAmount(computed.totalSuggested)} TL${shared ? '. Dosyada birden çok müvekkil olduğu için dosya toplamı gösterilmiyor.' : `, Mevcut: ${availableAdvanceText}`}`,
      suggestion: {
        title: `${computed.packageName} için masraf gerekiyor`,
        description: `Toplam: ${formatTrAmount(computed.totalSuggested)} TL`,
        packageCode,
      },
    };
  }

  /**
   * UYAP'a gönderim hazırlığı - public endpoint
   */
  async prepareForUyap(tenantId: string, caseId: string, userId: string): Promise<TriggerStageResult> {
    return this.triggerStage(tenantId, caseId, {
      eventCode: 'EVT_UYAP_SEND_CLICKED',
    }, userId);
  }
}
