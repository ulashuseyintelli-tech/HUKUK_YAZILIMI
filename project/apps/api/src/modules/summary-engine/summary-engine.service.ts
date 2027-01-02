import { convertedDebtOf, isViewable, itemShareOf, viewItemsInDebt, type ConvertedDebt } from '../interest-engine/orchestration/converted-debt';
import { GoneException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { Decimal } from '@prisma/client/runtime/library';
import { Prisma } from '@prisma/client';

// TBK 100 Allocator - TEK KAYNAK
import { 
  TBK100AllocatorService, 
  DebtState, 
  DEFAULT_ANCILLARY_PRIORITY,
} from '../interest-engine/allocation/tbk100-allocator.service';
import { AncillaryType } from '../interest-engine/types/domain.types';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { assessAccruedInterestCoverage, hasUnsettledReversal, type AccruedInterestCoverage } from '../interest-engine/orchestration/accrued-interest-coverage';
import { caseAllocationVerified } from '../interest-engine/orchestration/collection-split-check';
import { planLedgerDebtShares, type AllocationDirective, type DebtOrderHold } from '../interest-engine/orchestration/ledger-debt-shares';
import { turkeyCalendarDate, turkeyToday } from '../../common/turkey-calendar';
// G4a: sınıflandırma TEK OTORİTE (ikinci kopya yok). mapItemTypeToAncillary + masraf/fer'i kuralı buradan.
import { mapItemTypeToAncillary as classifierMapAncillary, isCostItemType } from '../interest-engine/classification/claim-item-classifier';
import { ClaimItemService } from '../claim-item/claim-item.service';
import { debtUnavailableReason, readCaseDebt, UNVERIFIED_SPLIT_REASON, type ReportOtherCurrency } from '../report/report-interest';
import { isItemLiableForDebtor, PayerLiabilityScopeError, scopeItemsToPayer } from '../claim-item/payer-liability-scope';
import { buildCapacityViewItems, fromKurus, toKurus } from '../claim-liability/claim-liability.domain';
import {
  assertLiabilityReconciledAfterWriteInTx,
  resolveCaseLiabilityAllocationScope,
} from '../claim-liability/claim-liability.reader';
import {
  assertWriteTimeAllocationComparison,
  buildAllocationComparisonContext,
  classifyAllocationComparison,
  reconcileLedgerAllocationWithCollectedAmountInTx,
  type AllocationComparisonResult,
} from './allocation-drift-baseline';

// ============================================================
// TYPES
// ============================================================

interface SummaryRules {
  version: number;
  engine: string;
  policies: {
    use_demanded_amount_for_summary: boolean;
    use_collected_amount_for_balance: boolean;
    /** @deprecated Use TBK100AllocatorService instead - this field is ignored */
    allocation_order: string[];
    bad_check_compensation: {
      default_on: boolean;
      rate: number;
      base_item_type: string;
    };
    default_currency: string;
  };
  buckets: Record<string, {
    label: string;
    include_types: string[];
    color?: string;
  }>;
  summary_sections: SummarySection[];
  computed_fields: ComputedField[];
  ledger_allocation: {
    enabled: boolean;
    on_payment: {
      entryType: string;
      /** @deprecated Use TBK100AllocatorService instead */
      apply_order_policy: string;
      allocate_to: Record<string, string[]>;
    };
  };
  alternative_collection_fee_scenarios: {
    enabled: boolean;
    rates: Array<{ rate: number; label: string }>;
    base_key: string;
    output_label: string;
  };
  case_type_rules: Record<string, any>;
}

interface SummarySection {
  section_key: string;
  section_label: string;
  section_color?: string;
  is_subtotal?: boolean;
  is_total?: boolean;
  lines: SummaryLine[];
}

interface SummaryLine {
  key: string;
  label: string;
  amount: AmountFormula;
  bold?: boolean;
  highlight?: boolean;
  hide_if_zero?: boolean;
  show_if_nonzero?: boolean;
  show_original?: boolean;
  note?: string;
  color?: string;
  size?: string;
  italic?: boolean;
  auto_generate_if_missing?: any;
  fallback_virtual_calc?: any;
}

interface AmountFormula {
  sum_bucket?: string;
  sum_of_keys?: string[];
  sum_items_by_label_contains?: string[];
  sum_items_by_type?: string[];
  sum_all_items?: { field: string };
  subtract?: { left: string; right: string };
  field?: string;
}

interface ComputedField {
  name: string;
  formula: string;
  min?: number;
  format?: string;
}

/** Hesaplama sonucu. null tutar: hesap motoru hesabı durdurdu (0 değildir); neden `unavailableReason`da. */
export interface SummaryResult {
  caseId: string;
  asOfDate: Date;
  currency: string;
  sections: SectionResult[];
  totals: {
    takipTutari: number | null;
    icraMasraflari: number;
    vekaletUcreti: number;
    takipSonrasiFaiz: number | null;
    toplamBorc: number | null;
    toplamTahsilat: number;
    sonBorc: number | null;
  };
  unavailableReason?: string;
  /** Dosya para birimi dışındaki borçlar (borç raporuyla aynı); satırlara ve toplamlara katılmaz. */
  otherCurrencies?: ReportOtherCurrency[];
  alternativeScenarios: Array<{
    rate: number;
    label: string;
    amount: number | null;
  }>;
  items: ClaimItemSummary[];
}

export interface SectionResult {
  key: string;
  label: string;
  color?: string;
  isSubtotal?: boolean;
  isTotal?: boolean;
  lines: LineResult[];
  sectionTotal: number | null;
}

export interface LineResult {
  key: string;
  label: string;
  amount: number | null;
  originalAmount?: number;
  collectedAmount?: number;
  remainingAmount?: number;
  bold?: boolean;
  highlight?: boolean;
  note?: string;
  color?: string;
  size?: string;
  italic?: boolean;
  hidden?: boolean;
}

export interface ClaimItemSummary {
  id: string;
  itemType: string;
  label: string;
  originalAmount: number;
  demandedAmount: number;
  collectedAmount: number;
  remainingAmount: number;
  bucket: string;
  status: string;
}

export type LedgerAllocationDiagnosticCode =
  | 'EXCLUDED_OUTSTANDING'
  | 'LEGACY_ALLOCATOR_ACTIVE';

export interface LedgerAllocationDiagnostic {
  code: LedgerAllocationDiagnosticCode;
  reason: string;
  claimItemId?: string;
  itemType?: string;
  amount: number;
  message: string;
}

export interface AllocationAuthorityEvidence {
  allocatorMode: 'NONE' | 'TBK100' | 'LEGACY';
  runtimePersisted: AllocationComparisonResult | null;
  ledgerCollectedAmount: AllocationComparisonResult | null;
}

interface LedgerAllocationComputation {
  allocations: Array<{ claimItemId: string; amount: number; allocationOrder: number }>;
  diagnostics: LedgerAllocationDiagnostic[];
  excludedOutstanding: number;
}

/** Yazımdan önce hesaplanan dağıtım planı (ledger / kalem yazımı YOK). */
type AllocationPlan =
  | { noItems: true }
  | {
      noItems: false;
      caseRecord: { currency?: string | null };
      /** S52-A: alacak TL'ye çevrildiyse borç ve kalemlerin iki görünümü; dağıtım tutarları borcun para birimindedir. */
      converted: { debt: ConvertedDebt; items: readonly any[]; viewed: readonly any[] } | null;
      liabilityScope: Awaited<ReturnType<typeof resolveCaseLiabilityAllocationScope>>;
      allocations: Array<{ claimItemId: string; amount: number; allocationOrder: number }>;
      diagnostics: LedgerAllocationDiagnostic[];
      excludedOutstanding: number;
      allocatorMode: AllocationAuthorityEvidence['allocatorMode'];
      /** S22-A: borçların sırası kurulamadı; ödeme mahsup edilmez, bekletilir. */
      orderHold: DebtOrderHold | null;
      directive: AllocationDirective | null;
    };

type AllocationPlanOptions = {
  onBehalfDebtorId?: string | null;
  onBehalfCaseDebtorId?: string | null;
  /** Ödeme günü; borçların o günkü faizi ve muacceliyeti buna göre okunur. */
  entryDate?: Date;
  collectionId?: string;
  designatedClaimItemId?: string | null;
};

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// ============================================================
// SERVICE
// ============================================================

@Injectable()
export class SummaryEngineService implements OnModuleInit {
  private readonly logger = new Logger(SummaryEngineService.name);
  private rules: SummaryRules | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly tbk100Allocator?: TBK100AllocatorService,
    @Optional() private readonly claimItemService?: ClaimItemService,
    // Dosyanın faizi ve kalan borcu; yoksa özet tutar yerine neden yazar.
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {}

  async onModuleInit() {
    await this.loadRules();
    
    // TBK 100 allocator uyarısı
    if (!this.tbk100Allocator) {
      this.logger.warn(
        '⚠️ TBK100AllocatorService not injected. recordPayment will use legacy allocation. ' +
        'Add InterestEngineModule to imports for correct TBK 100 allocation.'
      );
    }
  }

  /**
   * YAML kurallarını yükle
   */
  private async loadRules(): Promise<void> {
    try {
      const rulesPath = path.join(__dirname, '../../config/summary-engine-rules.yaml');
      const fileContent = fs.readFileSync(rulesPath, 'utf8');
      this.rules = yaml.load(fileContent) as SummaryRules;
      this.logger.log(`✅ Summary Engine kuralları yüklendi (v${this.rules.version})`);
    } catch (error) {
      this.logger.error('Summary Engine kuralları yüklenemedi:', error);
      // Varsayılan kurallar
      this.rules = this.getDefaultRules();
    }
  }

  /**
   * Varsayılan kurallar
   */
  private getDefaultRules(): SummaryRules {
    return {
      version: 1,
      engine: 'enforcement_accounting_summary',
      policies: {
        use_demanded_amount_for_summary: true,
        use_collected_amount_for_balance: true,
        allocation_order: ['EXPENSE', 'YARGILAMA_GIDERI', 'FEE', 'ATTORNEY_FEE', 'PRE_INTEREST', 'POST_INTEREST', 'PRINCIPAL', 'PENALTY', 'OTHER'],
        bad_check_compensation: { default_on: true, rate: 0.10, base_item_type: 'PRINCIPAL' },
        default_currency: 'TRY',
      },
      buckets: {
        principal_bucket: { label: 'Asıl Alacak', include_types: ['PRINCIPAL'] },
        penalty_bucket: { label: 'Tazminat', include_types: ['PENALTY', 'CHECK_PENALTY'] },
        fees_bucket: { label: 'Harçlar', include_types: ['FEE', 'STAMP'] },
        expenses_bucket: { label: 'Masraflar', include_types: ['EXPENSE', 'POSTAGE', 'YARGILAMA_GIDERI'] },
        attorney_fee_bucket: { label: 'Vekalet Ücreti', include_types: ['ATTORNEY_FEE'] },
      },
      summary_sections: [],
      computed_fields: [],
      ledger_allocation: {
        enabled: true,
        on_payment: {
          entryType: 'PAYMENT',
          apply_order_policy: 'policies.allocation_order',
          allocate_to: {},
        },
      },
      alternative_collection_fee_scenarios: {
        enabled: true,
        rates: [
          { rate: 0, label: 'Tahsil Harcı Yok' },
          { rate: 0.0227, label: '%2,27' },
          { rate: 0.0455, label: '%4,55' },
          { rate: 0.0910, label: '%9,10' },
          { rate: 0.1138, label: '%11,38' },
        ],
        base_key: 'final_balance_line',
        output_label: 'Tahsil Harcı Oranlarına Göre Son Borç',
      },
      case_type_rules: {},
    };
  }

  /**
   * Dosya için hesap özeti hesapla. Faiz, toplam ve kalan borç satırları borç raporuyla aynı hesaptan (hesap motoru)
   * gelir; motor durduysa bu satırlar null, nedeni `unavailableReason`dur.
   *
   * <remarks>Çağrıldığı yerler: SummaryEngineController.getCaseSummary() → GET /summary-engine/case/:caseId</remarks>
   */
  async calculateSummary(tenantId: string, caseId: string, asOfDate?: Date): Promise<SummaryResult> {
    const day = asOfDate?.toISOString().slice(0, 10) ?? turkeyToday();
    const record = await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { currency: true } });
    const { interest, others } = await readCaseDebt(this.caseBalance, tenantId, caseId, record?.currency || 'TRY', day);
    // YR-4 (soru 19-A): ayrımı doğrulanamayan mahsuptan kalan borç kesin değer olarak dönmez (borç raporu ve kapakla aynı)
    const verified = await this.caseAllocationVerified(tenantId, caseId);
    const unavailableReason = debtUnavailableReason(interest) ?? (verified ? undefined : UNVERIFIED_SPLIT_REASON);
    const summary = await this.buildSummary(tenantId, caseId, asOfDate, {
      pre_interest_line: interest.available ? Math.round((interest.total - interest.sinceFiling) * 100) / 100 : null,
      post_filing_interest_line: interest.available ? interest.sinceFiling : null,
      total_gross_debt_line: interest.available ? interest.totals?.totalClaim ?? null : null,
      final_balance_line: verified && interest.available ? interest.totals?.remainingDebt ?? null : null,
    }, true);
    const otherCurrencies = verified ? others : others.map((row) => ({ ...row, remainingDebt: null, reason: row.reason ?? UNVERIFIED_SPLIT_REASON }));
    return { ...summary, otherCurrencies, ...(unavailableReason ? { unavailableReason } : {}) };
  }

  /**
   * Yalnız kayıtlı kalem tutarlarından kurulan eski özet (işleyen faiz yok). Kullanıcıya gösterilmez.
   *
   * <remarks>Çağrıldığı yerler: BalanceShadowCompareService.compare() → eski özet ile motorun karşılaştırması</remarks>
   */
  async calculateStoredSummary(tenantId: string, caseId: string, asOfDate?: Date): Promise<SummaryResult> {
    return this.buildSummary(tenantId, caseId, asOfDate, {});
  }

  /** `fromEngine`: değeri kalem formülünden değil hesap motorundan gelen satırlar. */
  private async buildSummary(
    tenantId: string,
    caseId: string,
    asOfDate: Date | undefined,
    fromEngine: Readonly<Record<string, number | null>>,
    caseCurrencyOnly = false,
  ): Promise<SummaryResult> {
    const effectiveDate = asOfDate || new Date();

    // Dosya ve alacak kalemlerini getir
    const caseRecord = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        claimItems: {
          where: { status: 'ACTIVE' },
          orderBy: { sortOrder: 'asc' },
        },
        ledgerEntries: {
          where: { status: 'CONFIRMED' },
          include: { allocations: true },
        },
      },
    });

    if (!caseRecord) {
      throw new Error('Dosya bulunamadı');
    }

    const currency = caseRecord.currency || 'TRY';
    const items = (caseRecord.claimItems || []).filter((item) => !caseCurrencyOnly || (item.currency || currency) === currency);

    // Kalemleri özet formatına dönüştür
    const itemSummaries: ClaimItemSummary[] = items.map(item => {
      const originalAmount = this.amountOrLegacy(item.originalAmount, item.amount);
      const demandedAmount = this.amountOrLegacy(item.demandedAmount, item.amount);
      const collectedAmount = this.toNumber(item.collectedAmount) || 0;
      
      return {
        id: item.id,
        itemType: item.itemType,
        label: item.label || item.description || item.itemType,
        originalAmount,
        demandedAmount,
        collectedAmount,
        remainingAmount: Math.max(0, demandedAmount - collectedAmount),
        bucket: item.bucket || this.getBucketForType(item.itemType),
        status: item.status,
      };
    });

    // Satırları hesapla
    const lineResults: Record<string, number | null> = {};
    const sections: SectionResult[] = [];

    if (this.rules?.summary_sections) {
      for (const section of this.rules.summary_sections) {
        const sectionResult: SectionResult = {
          key: section.section_key,
          label: section.section_label,
          color: section.section_color,
          isSubtotal: section.is_subtotal,
          isTotal: section.is_total,
          lines: [],
          sectionTotal: 0,
        };

        for (const line of section.lines) {
          const amount = line.key in fromEngine ? fromEngine[line.key] : this.calculateLineAmount(line.amount, itemSummaries, lineResults);
          lineResults[line.key] = amount;

          const lineResult: LineResult = {
            key: line.key,
            label: line.label,
            amount,
            bold: line.bold,
            highlight: line.highlight,
            note: line.note,
            color: line.color,
            size: line.size,
            italic: line.italic,
            hidden: (line.hide_if_zero && amount === 0) || (line.show_if_nonzero && amount === 0),
          };

          // Orijinal tutar göster
          if (line.show_original) {
            const originalTotal = itemSummaries
              .filter(i => this.isInBucket(i.itemType, line.amount.sum_bucket))
              .reduce((sum, i) => sum + i.originalAmount, 0);
            lineResult.originalAmount = originalTotal;
          }

          sectionResult.lines.push(lineResult);
          if (!lineResult.hidden) {
            sectionResult.sectionTotal = sectionResult.sectionTotal === null || amount === null ? null : sectionResult.sectionTotal + amount;
          }
        }

        // Kendi toplam satırını taşıyan bölümde satırlar yeniden toplanmaz (borç + tahsilat + kalan bir tutar değildir)
        const last = section.lines[section.lines.length - 1];
        if (last?.amount.sum_of_keys || last?.amount.subtract) sectionResult.sectionTotal = lineResults[last.key];
        sections.push(sectionResult);
      }
    }

    // Toplamları hesapla
    const takipTutari = lineResults['takip_tutari_line'] === null ? null : lineResults['takip_tutari_line'] || 0;
    const icraMasraflari = lineResults['icra_masraflari_total'] || 0;
    const vekaletUcreti = lineResults['attorney_fee_line'] || 0;
    const engineOr = (key: string, stored: () => number): number | null => (key in fromEngine ? fromEngine[key] : lineResults[key] || stored());
    const takipSonrasiFaiz = engineOr('post_filing_interest_line', () => 0);
    const toplamBorc = engineOr('total_gross_debt_line', () => (takipTutari ?? 0) + icraMasraflari + vekaletUcreti + (takipSonrasiFaiz ?? 0));
    const toplamTahsilat = lineResults['total_collected_line'] || itemSummaries.reduce((sum, i) => sum + i.collectedAmount, 0);
    const sonBorc = engineOr('final_balance_line', () => Math.max(0, (toplamBorc ?? 0) - toplamTahsilat));

    // Alternatif senaryolar
    const alternativeScenarios = this.rules?.alternative_collection_fee_scenarios?.enabled
      ? this.rules.alternative_collection_fee_scenarios.rates.map(r => ({
          rate: r.rate,
          label: r.label,
          amount: sonBorc === null ? null : sonBorc + (sonBorc * r.rate),
        }))
      : [];

    return {
      caseId,
      asOfDate: effectiveDate,
      currency,
      sections,
      totals: {
        takipTutari,
        icraMasraflari,
        vekaletUcreti,
        takipSonrasiFaiz,
        toplamBorc,
        toplamTahsilat,
        sonBorc,
      },
      alternativeScenarios,
      items: itemSummaries,
    };
  }

  /**
   * Satır tutarını hesapla
   */
  private calculateLineAmount(
    formula: AmountFormula,
    items: ClaimItemSummary[],
    previousResults: Record<string, number | null>,
  ): number | null {
    const field = formula.field || 'demandedAmount';

    // Bucket toplamı
    if (formula.sum_bucket) {
      return items
        .filter(i => this.isInBucket(i.itemType, formula.sum_bucket))
        .reduce((sum, i) => sum + (i[field as keyof ClaimItemSummary] as number || 0), 0);
    }

    // Önceki satırların toplamı
    if (formula.sum_of_keys) {
      if (formula.sum_of_keys.some((key) => previousResults[key] === null)) return null;
      return formula.sum_of_keys.reduce((sum, key) => sum + (previousResults[key] || 0), 0);
    }

    // Label içeren kalemlerin toplamı
    if (formula.sum_items_by_label_contains) {
      return items
        .filter(i => formula.sum_items_by_label_contains!.some(
          label => i.label.toLowerCase().includes(label.toLowerCase())
        ))
        .reduce((sum, i) => sum + (i[field as keyof ClaimItemSummary] as number || 0), 0);
    }

    // Tip bazlı toplam
    if (formula.sum_items_by_type) {
      return items
        .filter(i => formula.sum_items_by_type!.includes(i.itemType))
        .reduce((sum, i) => sum + (i[field as keyof ClaimItemSummary] as number || 0), 0);
    }

    // Tüm kalemlerin toplamı
    if (formula.sum_all_items) {
      const sumField = formula.sum_all_items.field || 'demandedAmount';
      return items.reduce((sum, i) => sum + (i[sumField as keyof ClaimItemSummary] as number || 0), 0);
    }

    // Çıkarma
    if (formula.subtract) {
      const left = previousResults[formula.subtract.left] || 0;
      const right = previousResults[formula.subtract.right] || 0;
      return Math.max(0, left - right);
    }

    return 0;
  }

  /**
   * Kalem türü bucket'a ait mi?
   */
  private isInBucket(itemType: string, bucketKey?: string): boolean {
    if (!bucketKey || !this.rules?.buckets[bucketKey]) return false;
    return this.rules.buckets[bucketKey].include_types.includes(itemType);
  }

  /**
   * Kalem türü için bucket bul
   */
  private getBucketForType(itemType: string): string {
    if (!this.rules?.buckets) return 'other';
    
    for (const [bucketKey, bucket] of Object.entries(this.rules.buckets)) {
      if (bucket.include_types.includes(itemType)) {
        return bucketKey;
      }
    }
    return 'other';
  }

  /**
   * Decimal'i number'a çevir
   */
  private toNumber(value: Decimal | number | null | undefined): number {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') return value;
    return Number(value);
  }

  private amountOrLegacy(
    canonical: Decimal | number | null | undefined,
    legacy: Decimal | number | null | undefined,
  ): number {
    return this.toNumber(canonical ?? legacy);
  }

  /**
   * ClaimItem tipini AncillaryType'a map et
   */
  private mapItemTypeToAncillary(itemType: string): AncillaryType | null {
    // G4a: eşleme TEK OTORİTE = interest-engine/classification/claim-item-classifier (delege).
    // Mantık (doc-27/PR-AO-3) oraya BİREBİR taşındı; burada davranış değişmez.
    return classifierMapAncillary(itemType);
  }

  /**
   * @deprecated Standalone ödeme yazım yolu COL/OD-04 uyarınca kapatılmıştır.
   * Tahsilat ve allocation yalnız canonical CollectionService transaction'ında yapılır.
   */
  async recordPayment(
    _tenantId: string,
    _caseId: string,
    _amount: number,
    _options: {
      entryDate?: Date;
      description?: string;
      referenceNo?: string;
      sourceType?: string;
      collectionId?: string;
      correlationId?: string;
      commandId?: string;
    } = {},
  ): Promise<never> {
    throw new GoneException({
      error: 'SECONDARY_ALLOCATION_PATH_CLOSED',
      message:
        'Standalone Summary Engine payment writes are closed; use the canonical Collection endpoint.',
    });
  }

  /**
   * YR-4 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): ödeme gününe kadar işlemiş faiz alacak kalemlerinde karşılanıyor mu?
   * Faiz motoru bağlı değilse ya da hesap yapılamıyorsa karşılanmamış sayılır (mahsup bekletilir). Yalnız okur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - SummaryEngineService.allocatePaymentToLedgerInTx() → defter yazımından önce
   * - CasePaymentPreviewService.preview() → ödeme önizlemesi
   * </remarks>
   */
  async assessAccruedInterestCoverage(
    db: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    paymentDate: Date,
    excludeCollectionId?: string,
  ): Promise<AccruedInterestCoverage> {
    return assessAccruedInterestCoverage(this.caseBalance, db, { tenantId, caseId, day: turkeyCalendarDate(paymentDate), excludeCollectionId });
  }

  /**
   * Bu ödeme dağıtım planı yüzünden bekletilir mi: eski ters kaydının kalem satırı eksik bir kaleme düşüyor (M-3) ya da borçların sırası
   * kurulamıyor (S22-A). Kayıt yolundaki planın aynısıyla sorulur. Yalnız okur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CasePaymentPreviewService.preview() → ödeme önizlemesi
   * </remarks>
   */
  async paymentPlanHold(
    db: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    amount: number,
    options: AllocationPlanOptions = {},
  ): Promise<DebtOrderHold | 'REVERSAL_ALLOCATION_MISSING' | null> {
    if (!this.rules?.ledger_allocation?.enabled) return null;
    const plan = await this.computeAllocationPlan(db, tenantId, caseId, amount, options);
    if (plan.noItems) return null;
    if (plan.orderHold) return plan.orderHold;
    return (await hasUnsettledReversal(db, { tenantId, caseId }, plan.allocations.map((allocation) => allocation.claimItemId))) ? 'REVERSAL_ALLOCATION_MISSING' : null;
  }

  /**
   * YR-4: dosyada kayıtlı mahsubun anapara / faiz ayrımı ölçülen faizle uyuşuyor mu? Uyuşmuyorsa ya da ölçülemiyorsa bu ayrımdan
   * türeyen tutarlar kesin gösterilmez. Yalnız okur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CollectionService.allocationVerified() → dosya borç raporu, kapak hesabı, borçlu bakiyesi
   * - calculateSummary() → GET /summary-engine/case/:caseId
   * </remarks>
   */
  async caseAllocationVerified(tenantId: string, caseId: string): Promise<boolean> {
    return caseAllocationVerified(this.prisma, this.caseBalance, { tenantId, caseId });
  }

  /**
   * G3a — Tahsilatı KANONİK ledger'a (LedgerEntry + LedgerAllocation) dağıtır.
   * tx-AWARE: çağıranın transaction'ında çalışır (kendi $transaction'ını AÇMAZ),
   * böylece Collection create ile aynı atomik işleme girer.
   *
   * S5(i): case'te ACTIVE ClaimItem YOKSA hiçbir yazma YAPILMAZ → { allocated:false,
   * reason:'NO_CLAIM_ITEMS' } döner (çağıran intake'i korur + diagnostic loglar).
   * P-0 sıra notu: dağıtım sırası TBK100Allocator'ın mevcut uyguladığı sıradır;
   * P-0 düzeltmesi ayrı gate (PR-AO).
   *
   * <remarks>
   * Production çağrı yeri:
   * - CollectionService.create() → POST /collections (G3a forward write, aynı tx ve COL-LOCK-001 altında)
   * - CollectionService.completeHeldAllocation() → POST /cases/:id/collections/:collectionId/allocation/complete
   * </remarks>
   */
  async allocatePaymentToLedgerInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    amount: number,
    options: {
      entryDate?: Date;
      description?: string;
      referenceNo?: string;
      sourceType?: string;
      collectionId?: string;
      correlationId?: string;
      commandId?: string;
      causationId?: string;
      producer?: string;
      /**
       * K3-L: HESABINA ödeme yapılan borçlu (Debtor.id; gönderen kişi DEĞİL). Dosyada yalnız bazı borçlulara bağlı
       * kalem varsa mahsup yalnız bu borçlunun sorumlu olduğu kalemlere yapılır; belirsizse hata (çağıran — tahsilat
       * yolu — mahsubu önceden bekletir, bu yol savunma katmanıdır).
       */
      onBehalfDebtorId?: string | null;
      /**
       * Seçimlik sorumluluk: HESABINA ödeme yapılan dosya borçlusu (CaseDebtor.id). Dosyada etkin sorumluluk seçimi
       * varsa mahsup kapsamı ve borçlu kapasitesi (pay / tavan) bu kimlikle çözülür; seçim yoksa kullanılmaz.
       */
      onBehalfCaseDebtorId?: string | null;
      /**
       * Seçimlik sorumluluk — dar istisna: borçlunun kapasitesini aşan tutar borçlu atıflı fazla ödeme olarak
       * ayrılabilir mi (kaynak haciz / icra dairesi DEĞİL). false iken aşan ödeme mahsup EDİLMEZ; çağıran tahsilatın
       * tamamını bekletir (eski yola düşülmez, sorumluluk sınırı aşılmaz).
       */
      liabilityExcessAllowed?: boolean;
      /**
       * Borçlu belirtilmiş ya da haciz / icra dairesi kaynaklı ödeme (PaymentDesignation / COL/OD-19 açık): paylı /
       * tutarla sınırlı seçim bağı YOKSA mahsup edilemeyen kalan tutar kalıcı bir fazla ödeme ya da bekletme kaydına
       * ALINAMAZ. true iken kalan tutar varsa defter YAZILMADAN durulur ({ allocated:false, reason:'UNRECONCILED_REMAINDER' });
       * çağıran işlemi geri alır (elle girilen ödeme) ya da tahsilatın tamamını bekletir (dış kaynaklı gerçek tahsilat).
       * Yazım öncesi karardır: kısmi PAYMENT / mahsup bırakılmaz. Varsayılan false → mevcut davranış.
       */
      refuseUnreconcilableRemainder?: boolean;
      /** TBK 101: borçlunun geçerli bildiriminin ya da makbuzun gösterdiği asıl alacak kalemi. */
      designatedClaimItemId?: string | null;
    } = {},
  ): Promise<{
    allocated: boolean;
    reason?: 'NO_CLAIM_ITEMS' | 'LEDGER_DISABLED' | 'LIABILITY_LIMIT_EXCEEDED' | 'UNRECONCILED_REMAINDER' | 'ACCRUED_INTEREST_NOT_COVERED';
    ledgerEntry: any | null;
    allocations: any[];
    diagnostics: LedgerAllocationDiagnostic[];
    excludedOutstanding: number;
    unsafeForOverpayment: boolean;
    authorityEvidence: AllocationAuthorityEvidence;
    /** Seçimlik sorumluluk bağlamı (dosyada etkin seçim varsa). */
    liability?: {
      /** Etkin paylı / tutarla sınırlı kalem var ve ödeme bir borçlu hesabına: dar istisna + eksiksiz uzlaştırma. */
      shareOrCapBound: boolean;
      plannedAllocatedAmount: number;
      excessAmount: number;
    };
    /** reason = 'UNRECONCILED_REMAINDER': mevcut kurallarla mahsup edilebilen tutar ve kalıcı kaydı olmayan kalan tutar. */
    unreconciled?: {
      plannedAllocatedAmount: number;
      excessAmount: number;
    };
    /** reason = 'ACCRUED_INTEREST_NOT_COVERED': ölçümün sonucu. */
    accruedInterest?: AccruedInterestCoverage;
  }> {
    // YR-4: işlemiş faiz karşılanmadan yapılan mahsup faizi anaparaya ya da fazla ödemeye yazar. Defter kapalı ya da kalem
    // yokken de önce bu sorulur: çağıran, durdurulan ödemede gölge dağıtımı da yazmaz.
    const accruedInterest = await this.assessAccruedInterestCoverage(tx, tenantId, caseId, options.entryDate ?? new Date(), options.collectionId);
    const heldFor = (coverage: AccruedInterestCoverage) => ({
      allocated: false,
      reason: 'ACCRUED_INTEREST_NOT_COVERED' as const,
      ledgerEntry: null,
      allocations: [],
      diagnostics: [],
      excludedOutstanding: 0,
      unsafeForOverpayment: false,
      authorityEvidence: { allocatorMode: 'NONE' as const, runtimePersisted: null, ledgerCollectedAmount: null },
      accruedInterest: coverage,
    });
    if (!accruedInterest.covered) return heldFor(accruedInterest);
    if (!this.rules?.ledger_allocation?.enabled) {
      return {
        allocated: false,
        reason: 'LEDGER_DISABLED',
        ledgerEntry: null,
        allocations: [],
        diagnostics: [],
        excludedOutstanding: 0,
        unsafeForOverpayment: false,
        authorityEvidence: {
          allocatorMode: 'NONE',
          runtimePersisted: null,
          ledgerCollectedAmount: null,
        },
      };
    }

    // Dosya, aktif kalemler, sorumluluk kapsamı ve dağıtım planı — yazımdan ÖNCE, çağıranın tx'i ile. Önizleme
    // (`planPaymentAllocation`) AYNI planı kullanır: ikinci bir kapasite hesabı yoktur.
    const plan = await this.computeAllocationPlan(tx, tenantId, caseId, amount, options);
    if (plan.noItems) {
      // S5(i): mahsup edilecek kalem yok → ledger YAZMA, diagnostic döndür.
      return {
        allocated: false,
        reason: 'NO_CLAIM_ITEMS',
        ledgerEntry: null,
        allocations: [],
        diagnostics: [],
        excludedOutstanding: 0,
        unsafeForOverpayment: false,
        authorityEvidence: {
          allocatorMode: 'NONE',
          runtimePersisted: null,
          ledgerCollectedAmount: null,
        },
      };
    }
    const { caseRecord, liabilityScope, allocations, diagnostics, excludedOutstanding, allocatorMode } = plan;
    const debtCurrency = plan.converted ? 'TRY' : caseRecord.currency || 'TRY';
    if (plan.orderHold) return heldFor({ ...accruedInterest, covered: false, reason: plan.orderHold });
    // M-3: ödemenin düşeceği kalemde eski ters kaydın satırı eksikse yazım sonrası denetim 500 verirdi; tahsilat bekletilir.
    if (await hasUnsettledReversal(tx, { tenantId, caseId }, allocations.map((allocation) => allocation.claimItemId))) {
      return heldFor({ ...accruedInterest, covered: false, reason: 'REVERSAL_ALLOCATION_MISSING' });
    }

    // Seçimlik sorumluluk — yazımdan ÖNCE: paylı / tutarla sınırlı dosyada borçlunun kapasitesini aşan tutar ya borçlu
    // atıflı fazla ödeme olarak ayrılabilmeli ya da ödeme HİÇ mahsup edilmemelidir. Ayrılamıyorsa (haciz / icra dairesi
    // kaynağı ya da dağıtıcının dışladığı borç) defter yazılmaz; çağıran tahsilatın tamamını bekletir.
    let liabilityOutcome: { shareOrCapBound: boolean; plannedAllocatedAmount: number; excessAmount: number } | undefined;
    if (liabilityScope) {
      const plannedKurus = allocations.reduce((sum, allocation) => sum + toKurus(allocation.amount), 0n);
      const excessKurus = toKurus(amount) - plannedKurus;
      liabilityOutcome = {
        shareOrCapBound: liabilityScope.scope.shareOrCapBound,
        plannedAllocatedAmount: fromKurus(plannedKurus),
        excessAmount: fromKurus(excessKurus > 0n ? excessKurus : 0n),
      };
      if (
        liabilityScope.scope.shareOrCapBound &&
        excessKurus > 0n &&
        (options.liabilityExcessAllowed !== true || excludedOutstanding > 0)
      ) {
        return {
          allocated: false,
          reason: 'LIABILITY_LIMIT_EXCEEDED',
          ledgerEntry: null,
          allocations: [],
          diagnostics,
          excludedOutstanding,
          unsafeForOverpayment: excludedOutstanding > 0,
          authorityEvidence: { allocatorMode, runtimePersisted: null, ledgerCollectedAmount: null },
          liability: liabilityOutcome,
        };
      }
    }

    // Seçim bağı (paylı / tutarla sınırlı + borçlu hesabı) OLMAYAN dosyada kalan tutar kalıcı bir fazla ödeme ya da
    // bekletme kaydına alınamıyorsa (borçlu belirtilmiş / haciz - icra dairesi kaynağı; PaymentDesignation, COL/OD-19 açık)
    // defter YAZILMADAN durulur. Eski yol önce PAYMENT + kısmi mahsup yazıp kalan tutarı yalnız tanı olayıyla bırakıyordu
    // (tahsilat ≠ mahsup + fazla ödeme + bekletilen). Çağıran: elle girilen ödemeyi reddeder, dış kaynaklı gerçek
    // tahsilatı bekletir.
    if (options.refuseUnreconcilableRemainder === true && !liabilityScope?.scope.shareOrCapBound) {
      const plannedKurus = allocations.reduce((sum, allocation) => sum + toKurus(allocation.amount), 0n);
      const excessKurus = toKurus(amount) - plannedKurus;
      if (excessKurus > 0n) {
        return {
          allocated: false,
          reason: 'UNRECONCILED_REMAINDER',
          ledgerEntry: null,
          allocations: [],
          diagnostics,
          excludedOutstanding,
          unsafeForOverpayment: excludedOutstanding > 0,
          authorityEvidence: { allocatorMode, runtimePersisted: null, ledgerCollectedAmount: null },
          unreconciled: { plannedAllocatedAmount: fromKurus(plannedKurus), excessAmount: fromKurus(excessKurus) },
        };
      }
    }

    const rows = this.toItemRows(plan);
    const ledgerEntry = await tx.ledgerEntry.create({
      data: {
        tenantId,
        caseId,
        entryType: 'PAYMENT',
        amount,
        currency: debtCurrency,
        entryDate: options.entryDate || new Date(),
        description: options.description,
        referenceNo: options.referenceNo,
        sourceType: options.sourceType,
        collectionId: options.collectionId,
        status: 'CONFIRMED',
        metadata: {
          ...(options.correlationId ? { correlationId: options.correlationId } : {}),
          ...(options.commandId ? { commandId: options.commandId } : {}),
          ...(options.causationId ? { causationId: options.causationId } : {}),
          ...(options.producer ? { producer: options.producer } : {}),
          ...(plan.directive ? { allocationDirective: plan.directive as unknown as Prisma.InputJsonValue } : {}),
        },
        allocations: {
          create: rows.map((a) => ({
            claimItemId: a.claimItemId,
            amount: a.amount,
            ...(a.debtAmount === undefined ? {} : { debtAmount: a.debtAmount }),
            allocationOrder: a.allocationOrder,
          })),
        },
      },
      include: { allocations: true },
    });

    const frozenInputId = options.commandId || ledgerEntry.id;
    const comparisonContext = buildAllocationComparisonContext({
      tenantId,
      caseId,
      currency: ledgerEntry.currency || debtCurrency,
      frozenInputId,
    });
    const runtimePersisted = classifyAllocationComparison({
      canonical: rows.map((allocation) => ({
        key: `${allocation.allocationOrder}:${allocation.claimItemId}`,
        amount: allocation.amount,
      })),
      candidate: (ledgerEntry.allocations || []).map((allocation: any) => ({
        key: `${allocation.allocationOrder}:${allocation.claimItemId}`,
        amount: allocation.amount,
      })),
      canonicalContext: comparisonContext,
      candidateContext: comparisonContext,
    });
    assertWriteTimeAllocationComparison(
      'RUNTIME_ALLOCATION_TO_PERSISTED_LEDGER_ALLOCATION',
      runtimePersisted,
    );

    // ClaimItem'ların collectedAmount'larını güncelle
    for (const allocation of rows) {
      await tx.claimItem.update({
        where: { id: allocation.claimItemId },
        data: {
          collectedAmount: {
            increment: allocation.amount,
          },
        },
      });
    }

    const ledgerCollectedAmount = await reconcileLedgerAllocationWithCollectedAmountInTx(
      tx,
      {
        tenantId,
        caseId,
        currency: ledgerEntry.currency || debtCurrency,
        frozenInputId,
        claimItemIds: allocations.map((allocation) => allocation.claimItemId),
        failClosedBoundary: 'LEDGER_ALLOCATION_TO_CLAIM_ITEM_COLLECTED_AMOUNT',
      },
    );

    // Seçimlik sorumluluk — yazım anı denetimi: dokunulan paylı / tutarla sınırlı kalemler hâlâ uzlaşıyor mu? Bu defter
    // kaydının atfı (bekletilen mahsubun tamamlanmasında henüz bekletme kaydına yazılmadı) açıkça verilir.
    if (liabilityScope) {
      await assertLiabilityReconciledAfterWriteInTx(tx, {
        tenantId,
        caseId,
        claimItemIds: allocations.map((allocation) => allocation.claimItemId),
        override: options.collectionId
          ? { collectionId: options.collectionId, caseDebtorId: options.onBehalfCaseDebtorId ?? null }
          : null,
      });
    }

    return {
      allocated: true,
      ledgerEntry,
      allocations: ledgerEntry.allocations,
      diagnostics,
      excludedOutstanding,
      unsafeForOverpayment: excludedOutstanding > 0,
      authorityEvidence: {
        allocatorMode,
        runtimePersisted,
        ledgerCollectedAmount,
      },
      ...(liabilityOutcome ? { liability: liabilityOutcome } : {}),
    };
  }

  /**
   * Dağıtımın defter satırları. S52-A: çevrilmiş alacakta satır, borçtan düşen TL'nin (`debtAmount`) yanında kalemin kendi para
   * birimindeki karşılığını (`amount`) taşır; öteki dosyalarda plan aynen yazılır.
   *
   * <remarks>Çağrıldığı yerler: allocatePaymentToLedgerInTx().</remarks>
   */
  private toItemRows(plan: Extract<AllocationPlan, { noItems: false }>): Array<{ claimItemId: string; amount: number; debtAmount?: number; allocationOrder: number }> {
    const { converted } = plan;
    if (!converted) return plan.allocations;
    return plan.allocations.map((allocation) => {
      const [item, viewed] = [converted.items, converted.viewed].map((list) => list.find((candidate) => candidate.id === allocation.claimItemId));
      const debtAmount = fromKurus(toKurus(allocation.amount)); // dağıtıcının kayan nokta artığı kuruşa indirilir
      return { ...allocation, amount: itemShareOf(converted.debt, item, viewed, debtAmount), debtAmount };
    });
  }

  /**
   * Dağıtım PLANI (SALT OKUMA): dosya + etkin kalemler + sorumluluk kapsamı + TBK 100 dağıtımı. Ledger / kalem
   * yazımı YOKTUR. `allocatePaymentToLedgerInTx` yazımdan önce bu planı kullanır; `planPaymentAllocation` (önizleme)
   * AYNI plan üzerinden çalışır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - SummaryEngineService.allocatePaymentToLedgerInTx() → yazımdan önce plan
   * - SummaryEngineService.planPaymentAllocation() → önizleme
   * </remarks>
   */
  private async computeAllocationPlan(
    db: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    amount: number,
    options: AllocationPlanOptions,
  ): Promise<AllocationPlan> {
    // Dosya ve aktif kalemleri getir (çağıranın bağlantısı ile)
    const caseRecord = await db.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        claimItems: {
          where: { status: 'ACTIVE' },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    if (!caseRecord) {
      throw new Error('Dosya bulunamadı');
    }

    if (caseRecord.claimItems.length === 0) return { noItems: true };
    // S52-A: TL'ye çevrilmiş alacakta borç, sıra ve kapasite TL üzerinden kurulur
    const debt = convertedDebtOf(caseRecord);
    const allocatorMode: AllocationAuthorityEvidence['allocatorMode'] = this.tbk100Allocator ? 'TBK100' : 'LEGACY';
    if (debt && !isViewable(debt, caseRecord.claimItems)) {
      return {
        noItems: false, caseRecord, converted: null, liabilityScope: null, allocations: [], diagnostics: [], excludedOutstanding: 0, allocatorMode,
        orderHold: 'DEBT_ORDER_NOT_COMPUTABLE', directive: null,
      };
    }
    // Aynı sıradaki kalemler kimliğe göre dizilir: motor kayıtlı faizleri aynı sırayla kapatır
    caseRecord.claimItems.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const items = debt ? await viewItemsInDebt(db, { tenantId, caseId }, debt, caseRecord.claimItems) : caseRecord.claimItems;
    const converted = debt ? { debt, items: caseRecord.claimItems, viewed: items } : null;

    // Seçimlik sorumluluk: dosyada etkin seçim varsa kapsam ve kapasite seçim kaydından çözülür; yoksa (null) mevcut
    // K3-L kuralı AYNEN uygulanır (hesabına ödeme yapılan borçluya göre kapsam; kısıtlı kalem yoksa girdi aynen).
    const liabilityScope = await resolveCaseLiabilityAllocationScope(db, {
      tenantId,
      caseId,
      activeItems: items,
      onBehalfCaseDebtorId: options.onBehalfCaseDebtorId ?? null,
      inDebtCurrency: debt !== null,
    });
    let payerScopedItems: typeof items;
    if (!liabilityScope) {
      payerScopedItems = scopeItemsToPayer(items, options.onBehalfDebtorId);
    } else {
      // Savunma katmanı: tahsilat yolu mahsubu önceden bekletir; buraya bekletme nedeniyle gelinmemelidir.
      if (liabilityScope.scope.holdReason) throw new PayerLiabilityScopeError(liabilityScope.scope.holdReason);
      // "Kalan = borçlunun kapasitesi" görünümü; dağıtıcı ve sıra (masraf → fer'i → faiz → anapara) DEĞİŞMEZ.
      payerScopedItems = buildCapacityViewItems(items, liabilityScope.scope.capacityByItem) as unknown as typeof items;
    }

    let allocations: Array<{ claimItemId: string; amount: number; allocationOrder: number }> = [];
    let diagnostics: LedgerAllocationDiagnostic[] = [];
    let excludedOutstanding = 0;
    let orderHold: Extract<AllocationPlan, { noItems: false }>['orderHold'] = null;
    let directive: AllocationDirective | null = null;
    // TBK 100 Allocator varsa kullan (TEK KAYNAK). Sıra = allocator'ın mevcut hâli (PR-AO ayrı).
    if (this.tbk100Allocator) {
      const computation = this.allocateBornFeesFirst(payerScopedItems, amount, turkeyCalendarDate(options.entryDate ?? new Date()));
      allocations = computation.allocations;
      diagnostics = computation.diagnostics;
      excludedOutstanding = computation.excludedOutstanding;
      const ordered = await this.orderByDebt(db, { tenantId, caseId }, items, payerScopedItems, amount, allocations, options);
      if (typeof ordered === 'string') orderHold = ordered;
      else if (ordered) ({ allocations, directive } = ordered);
      if (!orderHold) directive = this.withFeeLimits(directive, items, payerScopedItems, liabilityScope ? await this.debtorOfCaseDebtor(db, caseId, options.onBehalfCaseDebtorId) : options.onBehalfDebtorId);
    } else {
      // Legacy fallback (deprecated)
      this.logger.warn('⚠️ Using legacy allocation order. Inject TBK100AllocatorService for correct TBK 100.');
      allocations = this.allocateLegacy(payerScopedItems, amount);
      diagnostics.push({
        code: 'LEGACY_ALLOCATOR_ACTIVE',
        reason: 'LEGACY_ALLOCATOR_FALLBACK',
        amount,
        message: 'Legacy allocation fallback is active; allocator disposition remains deferred under DA-4.',
      });
    }

    return { noItems: false, caseRecord, converted, liabilityScope, allocations, diagnostics, excludedOutstanding, allocatorMode, orderHold, directive };
  }

  /**
   * Günü ödeme gününden sonra olan masraf ve fer'i o ödemeyle kapanmaz; motor da aynı kuralı uygular (`bornOn`). Ödemeden artan olursa
   * bu kalemlere yazılır.
   *
   * <remarks>Çağrıldığı yerler: computeAllocationPlan().</remarks>
   */
  private allocateBornFeesFirst(items: any[], amount: number, paymentDay: string): LedgerAllocationComputation {
    const isLater = (item: any): boolean => this.isFeeBornAfter(item, paymentDay);
    const later = items.filter(isLater);
    const first = this.allocateWithTBK100(later.length > 0 ? items.filter((item) => !isLater(item)) : items, amount);
    const left = toKurus(amount) - first.allocations.reduce((sum, row) => sum + toKurus(row.amount), 0n);
    if (later.length === 0 || left <= 0n) return first;
    const rest = this.allocateWithTBK100(later, fromKurus(left));
    return {
      ...first,
      allocations: [...first.allocations, ...rest.allocations].map((row, index) => ({ ...row, allocationOrder: index + 1 })),
      diagnostics: [...first.diagnostics, ...rest.diagnostics],
      excludedOutstanding: roundMoney(first.excludedOutstanding + rest.excludedOutstanding),
    };
  }

  private isFeeBornAfter(item: any, paymentDay: string): boolean {
    if (['PRINCIPAL', 'INTEREST', 'PRE_INTEREST', 'POST_INTEREST'].includes(item.itemType)) return false;
    if (String(item.itemType).startsWith('TAX_') && !['COST', 'ANCILLARY'].includes(item.metadata?.taxParentCategory)) return false;
    const day = item.issueDate ?? item.dueDate;
    return day instanceof Date && turkeyCalendarDate(day) > paymentDay;
  }

  private async debtorOfCaseDebtor(db: Prisma.TransactionClient, caseId: string, caseDebtorId?: string | null): Promise<string | null> {
    return caseDebtorId ? (await db.caseDebtor.findFirst({ where: { id: caseDebtorId, caseId }, select: { debtorId: true } }))?.debtorId ?? null : null;
  }

  /**
   * Ödeyenin sorumlu olmadığı (ya da payı / tavanı sınırlı) kalemleri yönergeye yazar: motor aynı ödemeyi o kalemlere
   * sayarsa ödenmiş asıl alacağa faiz işletirdi. Sınır yoksa yönerge değişmez.
   *
   * <remarks>Çağrıldığı yerler: computeAllocationPlan().</remarks>
   */
  private withFeeLimits(directive: AllocationDirective | null, allItems: readonly any[], scopedItems: readonly any[], payerDebtorId?: string | null): AllocationDirective | null {
    const remainingOf = (item: any): bigint => {
      const left = toKurus(this.amountOrLegacy(item.demandedAmount, item.amount)) - toKurus(this.toNumber(item.collectedAmount) || 0);
      return left > 0n ? left : 0n;
    };
    const scoped = new Map(scopedItems.map((item) => [item.id, remainingOf(item)]));
    const feeLimits: Record<string, number> = {};
    const principalLimits: Record<string, number> = {};
    const interestLimits: Record<string, number> = {};
    let foreignPrincipal = false;
    for (const item of allItems) {
      if (item.itemType === 'POST_INTEREST') continue; // motorda kovası yoktur, faizi motor hesaplar
      const room = scoped.get(item.id) ?? 0n;
      // Ödeyenin hiç sorumlu olmadığı kalem, kalanı o an sıfır olsa da yazılır: önceki ödeme iptal edilirse motor bu parayı ona saymamalı.
      // Sorumlu olduğu kapanmış kaleme sınır yazılmaz; iptalden sonra anaparası tutmayan hesap durur.
      const notLiable = item.isAllDebtorsLiable === false && item.liableDebtorIds?.length > 0 && !!payerDebtorId && !isItemLiableForDebtor(item, payerDebtorId);
      if (item.itemType === 'PRINCIPAL') {
        // Sorumlu olunmayan asıl alacak yönergede anılmazsa motor bu parayı ona sayar; oysa defter ileri günlü masrafa yazmış olabilir
        if (!scoped.has(item.id)) foreignPrincipal ||= notLiable || remainingOf(item) > 0n;
        else if (room < remainingOf(item)) principalLimits[item.id] = fromKurus(room);
      } else if (notLiable || room < remainingOf(item)) (['INTEREST', 'PRE_INTEREST'].includes(item.itemType) ? interestLimits : feeLimits)[item.id] = fromKurus(room);
    }
    const limited = Object.keys(principalLimits).length > 0;
    const interestLimited = Object.keys(interestLimits).length > 0;
    if (!interestLimited && Object.keys(feeLimits).length === 0 && !limited && !foreignPrincipal) return directive;
    const claimIds = directive?.appliesTo?.claimIds ?? scopedItems.filter((item) => item.itemType === 'PRINCIPAL').map((item) => String(item.id));
    return { v: 1, ...directive, appliesTo: { ...directive?.appliesTo, claimIds, ...(limited ? { principalLimits } : {}), feeLimits, ...(interestLimited ? { interestLimits } : {}) } };
  }

  /**
   * S22-A (TBK 100-101-102): birden çok asıl alacakta masraf ve fer'iden artan tutar borç borç dağıtılır; sıra ve faiz motorla aynıdır.
   * Tek alacakta null döner, plan değişmez. Sıra kurulamıyorsa nedeni döner. Bütün borçlar kapandıktan sonra artan tutar önce
   * günü ödemeden sonra olan masrafa, kalırsa eski kuralla henüz işlememiş faiz kalemlerine yazılır.
   *
   * <remarks>Çağrıldığı yerler: computeAllocationPlan().</remarks>
   */
  private async orderByDebt(
    db: Prisma.TransactionClient,
    scope: { tenantId: string; caseId: string },
    allItems: readonly any[],
    scopedItems: readonly any[],
    amount: number,
    planned: LedgerAllocationComputation['allocations'],
    options: AllocationPlanOptions,
  ): Promise<{ allocations: LedgerAllocationComputation['allocations']; directive: AllocationDirective | null } | DebtOrderHold | null> {
    const remainingOf = (item: any): bigint => {
      const left = toKurus(this.amountOrLegacy(item.demandedAmount, item.amount)) - toKurus(this.toNumber(item.collectedAmount) || 0);
      return left > 0n ? left : 0n;
    };
    const allPrincipals = allItems.filter((item) => item.itemType === 'PRINCIPAL');
    if (allPrincipals.length < 2) return null;
    const principals = scopedItems.filter((item) => item.itemType === 'PRINCIPAL' && remainingOf(item) > 0n);
    const designated = options.designatedClaimItemId ?? null;
    if (designated && !scopedItems.some((item) => item.id === designated)) return 'DESIGNATED_DEBT_NOT_LIABLE';
    // Kapanmış alacağa yapılan seçimin konusu kalmamıştır; kanuni sıra uygulanır
    const firstDebt = principals.some((item) => item.id === designated) ? designated : null;
    const isInterest = (item: any) => ['INTEREST', 'PRE_INTEREST', 'POST_INTEREST'].includes(item.itemType);
    const belongsToDebt = (item: any) => item.itemType === 'PRINCIPAL' || isInterest(item) ||
      (String(item.itemType).startsWith('TAX_') && ['PRINCIPAL', 'INTEREST'].includes((item.metadata as any)?.taxParentCategory));
    const debtItems = scopedItems.filter(belongsToDebt);
    const debtItemIds = new Set(debtItems.map((item) => item.id));
    const paymentDay = turkeyCalendarDate(options.entryDate ?? new Date());
    const laterFees = scopedItems.filter((item) => this.isFeeBornAfter(item, paymentDay));
    const before = planned.filter((row) => !debtItemIds.has(row.claimItemId) && !laterFees.some((item) => item.id === row.claimItemId));
    let left = toKurus(amount) - before.reduce((sum, row) => sum + toKurus(row.amount), 0n);
    const dayOf = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);
    const shares = await planLedgerDebtShares(
      this.caseBalance, db, { ...scope, day: paymentDay, excludeCollectionId: options.collectionId },
      {
        availableCents: left,
        interestRoom: new Map(allItems.filter((item) => ['INTEREST', 'PRE_INTEREST'].includes(item.itemType)).map((item) => {
          const own = scopedItems.find((candidate) => candidate.id === item.id);
          return [String(item.id), own ? remainingOf(own) : 0n];
        })),
        firstDebt,
        allPrincipalIds: new Set(allPrincipals.map((item) => item.id)),
        principals: principals.map((item) => ({ id: item.id, remainingCents: remainingOf(item), due: dayOf(item.dueDate) ?? (item.interestAccrualStatus === 'NO_INTEREST' ? null : dayOf(item.interestStartDate)) })),
      },
    );
    if (!shares.resolved) return shares.reason;

    const taken = new Map<string, bigint>();
    const take = (item: any, wanted: bigint): bigint => {
      const room = remainingOf(item) - (taken.get(item.id) ?? 0n);
      const part = [wanted, room, left].reduce((a, b) => (a < b ? a : b));
      if (part <= 0n) return 0n;
      taken.set(item.id, (taken.get(item.id) ?? 0n) + part);
      left -= part;
      return part;
    };
    let interest = shares.interestCents;
    for (const type of ['INTEREST', 'PRE_INTEREST', 'POST_INTEREST']) {
      for (const item of debtItems.filter((candidate) => candidate.itemType === type)) interest -= take(item, interest);
    }
    // Motorun ölçtüğü faiz bu borçlunun faiz kalemlerine sığmıyorsa artan, anaparaya yazılamaz
    if (interest > 0n) return 'DEBT_ORDER_NOT_COMPUTABLE';
    for (const [id, cents] of shares.principals) take(principals.find((item) => item.id === id), cents);
    for (const row of planned) {
      const item = debtItems.find((candidate) => candidate.id === row.claimItemId);
      if (item && !isInterest(item)) take(item, remainingOf(item));
    }
    // Kayıtlı faiz kalemi o gün işlemiş faizden büyük olabilir; artan para ona değil önce ileri günlü masrafa yazılır, motor da böyle sayar
    const later = left > 0n && laterFees.length > 0 ? this.allocateWithTBK100(laterFees, fromKurus(left)).allocations : [];
    left -= later.reduce((sum, row) => sum + toKurus(row.amount), 0n);
    for (const item of [...debtItems.filter(isInterest), ...debtItems.filter((candidate) => !isInterest(candidate))]) take(item, remainingOf(item));

    const limited = principals.filter((item) => remainingOf(allPrincipals.find((candidate) => candidate.id === item.id)) !== remainingOf(item));
    const scopedOut = allPrincipals.some((item) => remainingOf(item) > 0n && !principals.some((candidate) => candidate.id === item.id));
    const appliesTo = scopedOut || limited.length > 0
      ? {
          appliesTo: {
            claimIds: principals.map((item) => String(item.id)),
            ...(limited.length > 0 ? { principalLimits: Object.fromEntries(limited.map((item) => [item.id, fromKurus(remainingOf(item))])) } : {}),
          },
        }
      : {};
    return {
      allocations: [...before, ...[...taken].map(([claimItemId, cents]) => ({ claimItemId, amount: fromKurus(cents), allocationOrder: 0 })), ...later]
        .map((row, index) => ({ ...row, allocationOrder: index + 1 })),
      directive: firstDebt || scopedOut || limited.length > 0 ? { v: 1, ...(firstDebt ? { firstDebt } : {}), ...appliesTo } : null,
    };
  }

  /**
   * Ödeme önizlemesi için SALT OKUMA dağıtım planı: bu ödeme mevcut kurallarla ne kadar mahsup edilebilir, kaç TL
   * kalır? `allocatePaymentToLedgerInTx` ile AYNI plan (aynı kalemler, aynı kapsam, aynı dağıtıcı); hiçbir yazma yok.
   * Plan, işlem anındaki yeniden denetimin yerine geçmez: sunucu kararı yazım anında, dosya kilidi altında verilir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CasePaymentPreviewService.preview() → seçimsiz dosyada borçlu belirtilmiş / haciz - icra dairesi kaynaklı ödeme
   * </remarks>
   */
  async planPaymentAllocation(
    db: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    amount: number,
    options: AllocationPlanOptions = {},
  ): Promise<{
    /** false → defter mahsubu kapalı (kural dosyası); sunucu bu ödemeyi mahsup etmez, engel üretmez. */
    ledgerAllocationEnabled: boolean;
    hasClaimItems: boolean;
    /** Etkin paylı / tutarla sınırlı kalem var ve ödeme bir borçlu hesabına (dar istisna yolu). */
    selectionBound: boolean;
    plannedAllocatedAmount: number;
    excessAmount: number;
    excludedOutstanding: number;
  }> {
    if (!this.rules?.ledger_allocation?.enabled) {
      return { ledgerAllocationEnabled: false, hasClaimItems: false, selectionBound: false, plannedAllocatedAmount: 0, excessAmount: 0, excludedOutstanding: 0 };
    }
    const plan = await this.computeAllocationPlan(db, tenantId, caseId, amount, options);
    if (plan.noItems) {
      return { ledgerAllocationEnabled: true, hasClaimItems: false, selectionBound: false, plannedAllocatedAmount: 0, excessAmount: 0, excludedOutstanding: 0 };
    }
    const plannedKurus = plan.allocations.reduce((sum, allocation) => sum + toKurus(allocation.amount), 0n);
    const excessKurus = toKurus(amount) - plannedKurus;
    return {
      ledgerAllocationEnabled: true,
      hasClaimItems: true,
      selectionBound: Boolean(plan.liabilityScope?.scope.shareOrCapBound),
      plannedAllocatedAmount: fromKurus(plannedKurus),
      excessAmount: fromKurus(excessKurus > 0n ? excessKurus : 0n),
      excludedOutstanding: plan.excludedOutstanding,
    };
  }

  /**
   * TBK 100 Allocator ile dağıtım (TEK KAYNAK)
   * Sıra: MASRAF → FER'İ → FAİZ → ANAPARA; birden çok asıl alacakta borç sırası orderByDebt() ile kurulur.
   */
  private allocateWithTBK100(
    items: any[],
    paymentAmount: number,
  ): LedgerAllocationComputation {
    // DebtState oluştur
    let principal = 0;
    let accruedInterest = 0;
    const costs = new Map<AncillaryType, number>();
    const ancillaries = new Map<AncillaryType, number>();
    const diagnostics: LedgerAllocationDiagnostic[] = [];
    let excludedOutstanding = 0;
    
    // Item ID'lerini kategoriye göre grupla
    const itemsByCategory = new Map<string, { id: string; remaining: number }[]>();

    for (const item of items) {
      const demandedAmount = this.amountOrLegacy(item.demandedAmount, item.amount);
      const collectedAmount = this.toNumber(item.collectedAmount) || 0;
      const remaining = Math.max(0, demandedAmount - collectedAmount);

      if (remaining <= 0) continue;

      const itemType = item.itemType;

      // D (vergi): TAX_* tek başına masraf/fer'i DEĞİL → metadata.taxParentCategory'nin
      // tier'ine PARENT kalemin kovasına yönlendirilir (ledger D). metadata YOKSA
      // silent-drop YASAK → diagnostic warn + DIŞLA (D-K-S1a). result-mapping (PR-AO-3)
      // bu item'ı yönlendirildiği mevcut kovadan (PRINCIPAL/INTEREST/OTHER) dağıtır.
      if (['TAX_KDV', 'TAX_BSMV', 'TAX_KKDF'].includes(itemType)) {
        const pc = (item.metadata as any)?.taxParentCategory;
        let taxKey: string | null = null;
        if (pc === 'PRINCIPAL') {
          principal += remaining;
          taxKey = 'PRINCIPAL';
        } else if (pc === 'INTEREST') {
          accruedInterest += remaining;
          taxKey = 'INTEREST';
        } else if (pc === 'ANCILLARY') {
          ancillaries.set(AncillaryType.DIGER, (ancillaries.get(AncillaryType.DIGER) || 0) + remaining);
          taxKey = 'OTHER';
        } else if (pc === 'COST') {
          costs.set(AncillaryType.DIGER, (costs.get(AncillaryType.DIGER) || 0) + remaining);
          taxKey = 'OTHER';
        } else {
          this.logger.warn(
            `TAX item without valid taxParentCategory; excluded from allocation ` +
              `(item=${item.id}, itemType=${itemType}, parent=${pc})`,
          );
          excludedOutstanding = roundMoney(excludedOutstanding + remaining);
          diagnostics.push({
            code: 'EXCLUDED_OUTSTANDING',
            reason: 'TAX_ITEM_WITHOUT_VALID_PARENT',
            claimItemId: item.id,
            itemType,
            amount: remaining,
            message: 'TAX item has no valid taxParentCategory and was excluded from allocation.',
          });
          continue;
        }
        if (!itemsByCategory.has(taxKey)) itemsByCategory.set(taxKey, []);
        itemsByCategory.get(taxKey)!.push({ id: item.id, remaining });
        continue;
      }

      // Kategoriye göre grupla (non-TAX)
      if (!itemsByCategory.has(itemType)) {
        itemsByCategory.set(itemType, []);
      }
      itemsByCategory.get(itemType)!.push({ id: item.id, remaining });

      // DebtState'e ekle
      if (itemType === 'PRINCIPAL') {
        principal += remaining;
      } else if (['INTEREST', 'PRE_INTEREST', 'POST_INTEREST'].includes(itemType)) {
        accruedInterest += remaining;
      } else {
        const ancType = this.mapItemTypeToAncillary(itemType);
        if (ancType) {
          // Masraf mı fer'i mi? (doc-27) FEE/EXPENSE/COMMISSION = masraf; gerisi fer'i.
          // TEK OTORİTE = classifier.isCostItemType (ikinci kopya yok).
          if (isCostItemType(itemType)) {
            costs.set(ancType, (costs.get(ancType) || 0) + remaining);
          } else {
            ancillaries.set(ancType, (ancillaries.get(ancType) || 0) + remaining);
          }
        } else {
          excludedOutstanding = roundMoney(excludedOutstanding + remaining);
          diagnostics.push({
            code: 'EXCLUDED_OUTSTANDING',
            reason: 'UNMAPPED_CLAIM_ITEM_TYPE',
            claimItemId: item.id,
            itemType,
            amount: remaining,
            message: 'ClaimItem type is not mapped to a TBK100 debt component and was excluded from allocation.',
          });
        }
      }
    }

    const debtState: DebtState = { principal, accruedInterest, costs, ancillaries };

    // TBK 100 Allocator ile dağıt
    const result = this.tbk100Allocator!.allocate(paymentAmount, debtState);

    // Allocation sonuçlarını ClaimItem bazına dönüştür
    const allocations: Array<{ claimItemId: string; amount: number; allocationOrder: number }> = [];
    let orderIndex = 1;

    // P-0 (doc-27): MASRAF → FER'İ → FAİZ → ANAPARA. allocationOrder indeksi bu sırayı
    // yansıtır (tutarlar allocator'dan gelir). CONTRACTUAL_PENALTY dahil (yoksa o item'a
    // satır atanmaz).
    const tbk100Order = ['FEE', 'EXPENSE', 'YARGILAMA_GIDERI', 'COMMISSION', 'ATTORNEY_FEE', 'CHECK_PENALTY', 'PENALTY', 'CONTRACTUAL_PENALTY', 'OTHER', 'INTEREST', 'PRE_INTEREST', 'POST_INTEREST', 'PRINCIPAL'];

    // PR-AO-3 ÇİFT-DAĞITIM FIX: result-kategori bazında PAYLAŞILAN kalan havuzu.
    // Birden çok itemType aynı AncillaryType'a maplenince (örn. PENALTY/CONTRACTUAL/
    // OTHER→DIGER, ya da CHECK_PENALTY→CEK), o tutar kombine item listesine TEK KEZ
    // dağıtılır (eskiden her kategoriye TAM tekrar dağıtılıyordu → çift-sayım).
    const remainingByResultCategory = new Map<string, number>();
    for (const alloc of result.allocations) {
      remainingByResultCategory.set(
        alloc.category as string,
        (remainingByResultCategory.get(alloc.category as string) || 0) + alloc.amountAllocated,
      );
    }

    const resolveResultCategory = (cat: string): string | null => {
      if (['INTEREST', 'PRE_INTEREST', 'POST_INTEREST'].includes(cat)) return 'INTEREST';
      if (cat === 'PRINCIPAL') return 'PRINCIPAL';
      return this.mapItemTypeToAncillary(cat); // AncillaryType (string) | null
    };

    for (const category of tbk100Order) {
      const categoryItems = itemsByCategory.get(category) || [];
      if (categoryItems.length === 0) continue;

      const resultCat = resolveResultCategory(category);
      if (!resultCat) continue;

      let avail = remainingByResultCategory.get(resultCat) || 0;
      if (avail <= 0) continue;

      for (const item of categoryItems) {
        if (avail <= 0) break;
        const allocAmount = Math.min(item.remaining, avail);
        if (allocAmount > 0) {
          allocations.push({
            claimItemId: item.id,
            amount: allocAmount,
            allocationOrder: orderIndex++,
          });
          avail -= allocAmount;
        }
      }
      // Paylaşılan havuzdan tüket (sonraki aynı-kategori itemType'lar kalanı paylaşır).
      remainingByResultCategory.set(resultCat, avail);
    }

    return {
      allocations,
      diagnostics,
      excludedOutstanding,
    };
  }

  /**
   * @deprecated Legacy allocation - YAML'dan sıra okur
   * TBK 100'e uygun DEĞİL, sadece geriye uyumluluk için
   */
  private allocateLegacy(
    items: any[],
    paymentAmount: number,
  ): Array<{ claimItemId: string; amount: number; allocationOrder: number }> {
    // Eski YAML sırasını kullan (YANLIŞ ama geriye uyumlu)
    const allocationOrder = this.rules?.policies.allocation_order || [];
    const sortedItems = [...items].sort((a, b) => {
      const orderA = allocationOrder.indexOf(a.itemType);
      const orderB = allocationOrder.indexOf(b.itemType);
      return (orderA === -1 ? 999 : orderA) - (orderB === -1 ? 999 : orderB);
    });

    let remainingAmount = paymentAmount;
    const allocations: Array<{ claimItemId: string; amount: number; allocationOrder: number }> = [];

    for (let i = 0; i < sortedItems.length && remainingAmount > 0; i++) {
      const item = sortedItems[i];
      const demandedAmount = this.amountOrLegacy(item.demandedAmount, item.amount);
      const collectedAmount = this.toNumber(item.collectedAmount) || 0;
      const remaining = demandedAmount - collectedAmount;

      if (remaining > 0) {
        const allocationAmount = Math.min(remaining, remainingAmount);
        allocations.push({
          claimItemId: item.id,
          amount: allocationAmount,
          allocationOrder: i + 1,
        });
        remainingAmount -= allocationAmount;
      }
    }

    return allocations;
  }

  /**
   * Kısmi talep güncelle (demandedAmount)
   */
  async updateDemandedAmount(
    tenantId: string,
    actorUserId: string,
    claimItemId: string,
    newDemandedAmount: number,
  ): Promise<any> {
    const item = await this.prisma.claimItem.findFirst({
      where: { id: claimItemId, tenantId },
    });

    if (!item) {
      throw new Error('Alacak kalemi bulunamadı');
    }

    const originalAmount = this.amountOrLegacy(item.originalAmount, item.amount);
    
    if (newDemandedAmount > originalAmount) {
      throw new Error(`Talep edilen tutar (${newDemandedAmount}) orijinal tutarı (${originalAmount}) aşamaz`);
    }

    if (newDemandedAmount < 0) {
      throw new Error('Talep edilen tutar negatif olamaz');
    }

    const collectedAmount = this.toNumber(item.collectedAmount) || 0;
    if (newDemandedAmount < collectedAmount) {
      throw new Error(`Talep edilen tutar (${newDemandedAmount}) tahsil edilen tutarın (${collectedAmount}) altına düşemez`);
    }

    if (!this.claimItemService) {
      throw new Error('ClaimItem approval service is unavailable');
    }

    return this.claimItemService.updateFromUser(
      tenantId,
      actorUserId,
      claimItemId,
      { amount: newDemandedAmount },
    );
  }

  /**
   * Kuralları getir (frontend için)
   */
  getRules(): SummaryRules | null {
    return this.rules;
  }

  /**
   * Bucket listesini getir
   */
  getBuckets(): Record<string, { label: string; include_types: string[]; color?: string }> {
    return this.rules?.buckets || {};
  }

  /**
   * TBK 100 mahsup sırasını getir
   */
  getAllocationOrder(): string[] {
    return this.rules?.policies?.allocation_order || [];
  }
}
