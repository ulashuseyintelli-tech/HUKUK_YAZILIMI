/**
 * G4c-1: CaseBalanceService — compute-on-demand bakiye orkestrasyonu (ADDITIVE, READ-ONLY).
 *
 * Zincir: prisma OKU → assembleClaimBuckets(G4a) → mapPayments+groupByCurrency(G4b-1) →
 *         her currency grubu: deriveRateRequirements→RateProvider + sentetik fixed-rate → computeBalance.
 *
 * Kilitli kararlar (ledger, ulas 2026-06-14):
 *  - Q1 mode=PREVIEW (audit'siz, SAF computeBalance) · Q2 gapPolicy=WARN_ONLY_FOR_PREVIEW (gap bloklamaz,
 *    diagnostic'lenir) · Q3 fixed-rate bucket'lara sentetik CONTRACT RateEntry (coverage için) ·
 *    Q4 0-bucket grup → computeBalance ATLA + fail-closed NO_BUCKETS blocker · Q5 per-currency CalculationResult[]
 *    (cross-currency toplam YOK) + birleşik diagnostics · Q6 endpoint YOK (yalnız servis).
 *  - ADDITIVE: trigger yok · persist yok · case_balance_view yok · summary-engine'e dokunulmaz ·
 *    READ-ONLY (prisma write/transaction yok) · mevcut canlı akış değişmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - InterestEngineController.getCaseBalance() → GET /interest-engine/case/:caseId/balance (read-only bakiye endpoint)
 * - BalanceShadowCompareService.compare() → summary-engine vs computeBalance read-only gözlem
 * </remarks>
 */

import { Injectable } from '@nestjs/common';
import { ClaimItemStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RateProviderService, rateAppliesToCurrency } from '../rates/rate-provider.service';
import { InterestRateUnavailableError } from '../rates/interest-rate-unavailable';
import { rateRowOn } from '../rates/rate-selection';
import { InterestEngineService } from '../interest-engine.service';
import { assembleClaimBuckets } from '../assembler/claim-bucket-assembler';
import type { AssemblerDiagnostic, ClaimBucketAssemblyResult, ClaimItemInput, PrincipalCarryItem } from '../assembler/claim-bucket-assembler';
import { unsupportedInterestReason } from '../supported-types/interest-type-catalog';
import { legalDueOf } from '../allocation/claim-priority.service';
import { followLedger, readAllocationDirective } from './ledger-debt-shares';
import { debtShareOf } from './converted-debt';
import { readsLedgerShares, readsPaymentRates } from '../../../common/f03-read-fields';
import { findActiveCollectionAllocationHolds, isPaymentRatePending, PAYMENT_RATE_PENDING_REASON } from '../../collection/collection-allocation-hold';
import { readPolicyHoldClaimItemIds } from './claim-formation-policy-hold.reader';
import { UNLEDGERED_COLLECTION_REASON, unledgeredCollectionsOf } from './unledgered-collections';
import { hasFatalPaymentMapDiagnostic, mapPayments, PaymentSource } from '../calc-prep/payment-mapper';
import type { LedgerPaymentRow, CollectionRow, PaymentMapDiagnostic } from '../calc-prep/payment-mapper';
import { classifyCurrency, groupByCurrency } from '../calc-prep/currency-grouper';
import type { CurrencyGroupDiagnostic } from '../calc-prep/currency-grouper';
import { deriveRateRequirements } from '../calc-prep/rate-requirements';
import { depositPeriodStop } from '../calc-prep/claim-rate-records';
import { accrualPeriodOf, findUncoveredRateBuckets, isTlDeposit } from '../calc-prep/rate-coverage';
import type { UncoveredRateBucket } from '../calc-prep/rate-coverage';
import {
  computedPrincipalFreeInterest,
  failedPrincipalFreeInterest,
  finalityRecorded,
  finalizationDaysOf,
  resolvePrincipalFreeInterestBucket,
  type PrincipalFreeInterestItem,
  type PrincipalFreeInterestResult,
} from './principal-free-interest';
import { ClaimBucket, AncillaryType, InterestTypeCode, type Payment } from '../types/domain.types';
import { caseInterestTypeChoiceRequired } from './case-principal-interest';
import { filingDayOf, toClaimItemInput, toISO, toNum } from './claim-item-input';
import { buildFeeBuckets, feeDayOf, type ComponentWarning, feeLabel } from './fee-buckets';
import type { FxClaimForm } from '../../case/fx-claim/fx-claim';
import { decideFxClaims, fxStopCarry, preFilingFxInterestBucket, toTry, toTryBucket, type FxConversionPlan } from './fx-claim-conversion';
import { checkInstrumentClaims, checkInstrumentFeeStarts } from './negotiable-instrument-rules';
import { judgmentFeeTypeUnconfirmed, judgmentItemWarnings, needsFinality } from './judgment-item-warnings';
import { checkPrincipalRecords } from './principal-record-check';
import { recordedInterestStart, splitRecordedInterest, type RecordedStart } from './recorded-interest';
import { applyPaymentConversions, type ConvertedPaymentSource } from './payment-conversion';
import { mandatoryLimitStop } from '../calc-prep/interest-choice';
import { comparisonNeeds, contractPeriodOverlap, overlapMessage, rateWarnings } from '../calc-prep/rate-warnings';
import { toEntityRate } from '../rates/to-entity-rate';
import { RateEntry, RateSourceType } from '../rates/rate-entry.entity';
import {
  CalculationRequest,
  CalculationResult,
  CalculationOptions,
  GapPolicy,
  ClaimPriorityRule,
  DEFAULT_INTERPRETATION_PROFILE_ID,
} from '../types/calculation.types';
import { INTEREST_DAY_RULE } from '../calc-prep/day-rule';
import { CalculationMode, RoundingMode, RoundingScope } from '../types/common.types';
import { InterestEngineError } from '../errors/interest-engine-errors';
import { readCaseInterestTypeSource } from '../../../common/case-interest-type-source';
import {
  buildCaseBalanceFeeProjection,
  type CaseBalanceFeeProjection,
} from './case-balance-fee-projection';
import { fromCents, toCents } from '../allocation/minor-unit';
import { requireCalendarDay } from '../../../common/calendar-day-input';
import { requiresFixedRate } from '@shared/types';

/** Oran satırı bulunamayan dönemin nedeni: tür bu para birimine ait değil / dövizin yazılı kaynağı yok / o dönem için satır yok. */
const uncoveredReason = (bucket: { interestType: InterestTypeCode; currency: string; foreignSourceMissing?: true }) =>
  !requiresFixedRate(bucket.interestType) && !rateAppliesToCurrency(bucket.interestType, bucket.currency)
    ? 'RATE_CURRENCY_UNSUPPORTED'
    : bucket.foreignSourceMissing ? 'FOREIGN_RATE_SOURCE_MISSING' : 'RATE_COVERAGE_MISSING';

/**
 * Kovanın türü faiz türü listesinde "hesaplanmıyor" ise nedeni (K-19): oran tablosunda satır bulunsa da hesaplanmaz. Tek
 * istisna, türün para birimindeki alacağa kaynağıyla yazılmış banka yazısı oranıdır (3095 m.4/a).
 */
const unsupportedReasonOf = (bucket: ClaimBucket, recorded: RecordedStart | null = null): string | null => {
  const bankRate = isTlDeposit(bucket.interestType) ? 'MEVDUAT_BANKA' : 'DOVIZ_BANKA';
  if (bucket.nonAccruing) return null;
  return rateAppliesToCurrency(bucket.interestType, bucket.currency) && bucket.rateSchedule?.some((row) => row.kind === bankRate)
    ? depositPeriodStop(bucket, recorded)
    : unsupportedInterestReason(bucket.interestType);
};

/** Hesaplanmayan türdeki anapara, faizi çözülemeyen anapara olarak taşınır; ön izleme ile dosya hesabı aynı nedenle durur. */
function carryUnsupportedTypes(asm: ClaimBucketAssemblyResult, recordedStart: ReadonlyMap<string, RecordedStart | null>): ClaimBucketAssemblyResult {
  const unsupported = asm.buckets.filter((bucket) => unsupportedReasonOf(bucket, recordedStart.get(bucket.id)));
  if (unsupported.length === 0) return asm;
  return {
    ...asm,
    buckets: asm.buckets.filter((bucket) => !unsupported.includes(bucket)),
    principalCarry: [
      ...asm.principalCarry,
      ...unsupported.map(({ id, amount, currency }) => ({ claimItemId: id, amount, currency, kind: 'UNRESOLVED' as const, reasonCode: 'UNSUPPORTED_INTEREST_TYPE' as const })),
    ],
    diagnostics: [
      ...asm.diagnostics,
      ...unsupported.map(({ id, interestType }) => ({ code: 'UNSUPPORTED_INTEREST_TYPE' as const, claimItemId: id, detail: interestType })),
    ],
  };
}

/** Q2: compute-on-demand default options. gapPolicy=WARN_ONLY_FOR_PREVIEW → PREVIEW'de gap bloklamaz. */
const DEFAULT_OPTIONS: CalculationOptions = {
  ...INTEREST_DAY_RULE,
  roundingMode: RoundingMode.HALF_UP,
  roundingScope: RoundingScope.PER_SEGMENT,
  gapPolicy: GapPolicy.WARN_ONLY_FOR_PREVIEW,
  claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
};

export type CaseBalanceSkipReason =
  | 'NO_BUCKETS'
  | 'INVALID_CURRENCY'
  | 'ENGINE_ERROR'
  /**
   * K3-L D2-b1: bu para biriminde faiz ayarı çözülemeyen anapara var → motor çalıştırılmadı, kısmi bakiye yok.
   * K3-L TK-2: faiz dönemi kendi türündeki oran verisiyle kapsanmayan anapara da bu nedene düşer
   * (reasonCode RATE_COVERAGE_MISSING; döviz alacağında türün oranı o para birimine ait değilse RATE_CURRENCY_UNSUPPORTED).
   */
  | 'INTEREST_UNRESOLVED'
  /** Artık üretilmez: faizsiz anapara motora faiz işletmeyen kova olarak girer. Eski kayıtları okuyanlar için durur. */
  | 'NON_ACCRUING_NOT_SIMULATED'
  /**
   * Anaparasız dosya (yalnız masraf / fer'i; örn. ilam vekâlet ücreti + yargılama gideri): principal kovası, taşınan
   * anapara ve kapsamdaki ödeme YOK. Motor çalıştırılmadı; masraf / fer'i tutarları kayıtlı kaynak tutarıdır, faizleri
   * hesaplanmadı (sıfır SAYILMAZ), nihai bakiye üretilmez. Para birimi yalnız kalemin kendi (destekli) para biriminden.
   */
  | 'NO_PRINCIPAL_BASIS'
  /** Motor hesapladı; tahsilatın anapara / faiz ayrımı doğrulanamadığı için sonuç verilmiyor (soru 19-A, withholdUnverifiedSplit). */
  | 'COLLECTION_SPLIT_UNVERIFIED';

export interface CaseBalanceCurrencyResult {
  currency: string;
  result: CalculationResult | null;
  skippedReason?: CaseBalanceSkipReason;
  /**
   * ALC-AUTH-3B (2026-07-04): bu currency grubundaki PRINCIPAL bucket'ların GROSS
   * (allocation-öncesi, ödemeden bağımsız) toplam tutarı — `assembleClaimBuckets()`'ın
   * ürettiği `ClaimBucket.amount` (Q3: demandedAmount ?? amount) değerlerinin toplamı.
   * Yalnız asıl alacak kovalarını kapsar; masraf / fer'i `projections`'ta, kayıtlı faiz kendi satırında taşınır.
   * `finalDebtStates.principal` (KALAN/net anapara) ile KARIŞTIRILMAMALI.
   */
  grossPrincipal: number;
  /**
   * K3-L D2-b1: bu para biriminde motora GİRMEYEN (simüle edilmeyen) anapara toplamı — açık faizsiz ya da faiz
   * ayarı çözülemeyen kalemler. Yalnız > 0 iken yazılır; `grossPrincipal`'a EKLENMEZ (o alan kova toplamıdır).
   */
  unsimulatedPrincipal?: number;
  /** Faizi hesap gününden sonra başlayan kovalar (hepsi / bir kısmı). Bakiyede dururlar; faizleri henüz işlemedi. */
  interestStartsAfterAsOf?: 'ALL' | 'SOME';
  /** Yalnız `interestStartsAfterAsOf: 'ALL'` iken: başlayacak faizin türü; kalemler farklıysa 'KARMA'. */
  pendingInterestType?: string;
  /** Yalnız `withDebtDue` ile: asıl alacak → TBK 102 vadesi (bilinmiyorsa null). */
  debtDue?: Record<string, string | null>;
}

/**
 * K3-L D2-b1: kovası üretilemeyen anapara kalemi. `accruedInterest: null` = faiz BİLİNMİYOR / hesaplanmadı —
 * sıfır faiz SAYILMAZ (açık faizsizlik beyanında da motor bu PR'da simüle etmez).
 */
export interface CaseBalanceUnsimulatedPrincipal {
  claimItemId: string;
  currency: string;
  amount: number;
  kind: 'NON_ACCRUING' | 'UNRESOLVED';
  reasonCode: string;
  accruedInterest: null;
}

/**
 * Anaparasız dosyada (skippedReason NO_PRINCIPAL_BASIS) para birimi bazında kaynak tutar dökümü. Tutarlar kayıtlı
 * kalem tutarıdır (formül / tarife / çevirme YOK); faiz hesaplanmadı. `interestAccrualStatus` kaydın kendisidir;
 * UNKNOWN / boş değer sıfır faiz ya da "faiz işlemez" kabulüne ÇEVRİLMEZ.
 */
export interface CaseBalancePrincipalFreeBasis {
  currency: string;
  /** Kaynak tutarı geçerli kalemlerin toplamı (kuruş hassasiyetinde). */
  projectedAmount: number;
  items: Array<{
    claimItemId: string;
    itemType: string;
    category: 'COST' | 'ANCILLARY';
    code: AncillaryType;
    amount: number;
    interestAccrualStatus: string | null;
    /** Kalemin kayıtlı açıklaması (örn. "İLAM VEKALET ÜCRETİ"); gösterim etiketi içindir, hesaba girmez. */
    description: string | null;
    /** Vekâlet ücretinin kayıtlı hukuki kaynağı (owner K1); yalnız ATTORNEY_FEE'de dolu olabilir, NULL = bilinmiyor. */
    attorneyFeeBasis: string | null;
    /** D1: kalemin açıklayıcı faiz sonucu (yalnız açıkça belirlenmiş kalemde COMPUTED); anapara / nihai bakiye değildir. */
    interest?: PrincipalFreeInterestResult;
  }>;
}

export interface CaseBalancePerCurrencyDiagnostic {
  currency: string;
  code: string;
  message: string;
}

export interface CaseBalanceHeldOverpayment {
  id: string;
  collectionId: string;
  sourceLedgerEntryId: string | null;
  amount: number;
  remainingAmount: number;
  currency: string;
  status: string;
}

/**
 * K3-L TK-3: hesap tarihinden SONRA tarihli (ters kayıt netleşmesinden sonraki) ödeme — bu tarihin bakiyesine GİRMEDİ.
 * Kayıt değişmez; yalnız bu hesaptan çıkarılır ve bilgi olarak raporlanır.
 */
export interface CaseBalancePaymentAfterAsOf {
  id: string;
  date: string;
  amount: number;
  currency: string;
  source?: string;
}

/**
 * K3-L KP-7: hesap tarihine kadar (tarihi ≤ asOf), ters kayıt netleşmesinden (ADR-014 MUST-6) sonraki ödeme — motora
 * giren ödeme kümesinin kendisi. "Toplam tahsilat"ın ödeme kısmıdır; yüz değer.
 */
export type CaseBalancePaymentInScope = CaseBalancePaymentAfterAsOf & {
  /** Ödeme alacağın para birimine çevrildiyse asıl tutarı ve kullanılan kur. */
  convertedFrom?: ConvertedPaymentSource;
};

/**
 * K3-L KP-3: talep edilmiş işlemiş faiz kalemi, hesaba DAHİL EDİLMEDİ: takip sonrası faiz kaydı (POST_INTEREST; motorun
 * işlettiği faizin kendisidir) ya da hesabı duran para birimindeki kayıt. Toplama eklenmez; varlığı ve tutarı görünür kılınır.
 * Hesaba giren takip öncesi kayıtlar `recordedInterestItems`tadır.
 */
export interface CaseBalanceClaimedInterestItem {
  claimItemId: string;
  itemType: string;
  /** demandedAmount ?? amount */
  amount: number;
  currency: string;
  includedInCanonical: false;
  reasonCode: 'CLAIMED_INTEREST_EXCLUDED_FROM_CANONICAL';
}

/** Kayıtlı tutarıyla bakiyeye ve faiz toplamına giren takip öncesi işlemiş faiz. */
export interface CaseBalanceRecordedInterestItem {
  claimItemId: string;
  itemType: string;
  amount: number;
  currency: string;
}

/** K3-L — mahsubu bekletilen tahsilat (defter kaydı yok; fazla ödeme DEĞİL; ödeme sayılmaz). */
export interface CaseBalanceAllocationHold {
  id: string;
  collectionId: string;
  amount: number;
  currency: string;
  holdReason: string;
  /** K3-L KP-7: bekletilen tahsilatın tarihi (Collection.date, ISO gün) — hesap tarihi kapsamı için; bilinmiyorsa null. */
  collectionDate?: string | null;
  /** S7-A: ödeme günü kuru yazılmadığı için bekleyen TL ödeme; yalnız öyleyse yazılır. */
  ratePending?: true;
}

export interface CaseBalanceBlockedOverpaymentReason {
  reason: string;
  message?: string;
  details?: Record<string, unknown>;
}

export interface CaseBalanceBlockedOverpaymentDiagnostic {
  id: string;
  collectionId?: string;
  sourceLedgerEntryId?: string;
  attemptedOverpaymentAmount: number;
  currency: string;
  blockedReasons: CaseBalanceBlockedOverpaymentReason[];
  createdAt?: string;
}

/** Takip kuruyla Türk Lirasına çevrilen alacağın takip gününe kadar işlemiş döviz faizi; TL karşılığı sonuca kayıtlı faiz olarak girer. */
export interface CaseBalanceFxInterest {
  claimItemId: string;
  currency: string;
  amount: number;
  periods: Array<{ from: string; to: string; rate: number }>;
}

export interface CaseBalanceResult {
  asOfDate: string;
  source: PaymentSource;
  currencyResults: CaseBalanceCurrencyResult[];
  /** G4a costs/ancillaries projeksiyonu: ödemeden ÖNCEKİ kayıtlı tutarlar. Kalanlar sonuç satırının finalDebtStates'indedir. */
  projections: {
    costs: Partial<Record<AncillaryType, number>>;
    ancillaries: Partial<Record<AncillaryType, number>>;
  };
  /** ADR-014 PR-7: formula-free, currency-aware persisted source projection DTO. */
  feeProjection: CaseBalanceFeeProjection;
  diagnostics: {
    fatal: Array<{ code: string; caseId: string }>;
    assembler: AssemblerDiagnostic[];
    payments: PaymentMapDiagnostic[];
    currency: CurrencyGroupDiagnostic[];
    perCurrency: CaseBalancePerCurrencyDiagnostic[];
  };
  overpayments: {
    held: CaseBalanceHeldOverpayment[];
    blocked: CaseBalanceBlockedOverpaymentDiagnostic[];
  };
  /** K3-L: aktif bekletmeler — Collection fallback'inden DIŞLANDI; bilgi amaçlı. */
  allocationHolds?: CaseBalanceAllocationHold[];
  /** K3-L D2-b1: motora girmeyen anapara kalemleri (yalnız dolu iken yazılır). */
  unsimulatedPrincipals?: CaseBalanceUnsimulatedPrincipal[];
  /** K3-L TK-3: hesap tarihinden sonra tarihli ödemeler — bu bakiyeye girmedi (yalnız dolu iken yazılır). */
  paymentsAfterAsOf?: CaseBalancePaymentAfterAsOf[];
  /**
   * K3-L KP-7: hesap tarihine kadar net ödemeler — motora giren küme. Ana hesap yolunda HER ZAMAN yazılır (boş dahil);
   * yokluğu "ödeme kümesi bilinmiyor" demektir (görünüm tahsilat bloğunu üretmez, fail-closed).
   */
  paymentsInScope?: CaseBalancePaymentInScope[];
  /** K3-L KP-3: talep edilmiş işlemiş faiz kalemleri — kanonik hesaba dahil DEĞİL (yalnız dolu iken yazılır). */
  claimedInterestItems?: CaseBalanceClaimedInterestItem[];
  /** Hesaba giren takip öncesi işlemiş faiz kayıtları (yalnız dolu iken yazılır). */
  recordedInterestItems?: CaseBalanceRecordedInterestItem[];
  /** Anaparasız dosya: para birimi bazında kaynak tutar dökümü (yalnız dolu iken yazılır; bkz. NO_PRINCIPAL_BASIS). */
  principalFreeBasis?: CaseBalancePrincipalFreeBasis[];
  /** Takip kuruyla çevrilen alacakta takip öncesi döviz faizi, dövizin kendisiyle (yalnız dolu iken yazılır). */
  fxInterestBeforeFiling?: CaseBalanceFxInterest[];
}

/**
 * Anaparasız dosya tespiti ve dökümü (SAF). Yalnız `sourceStatus=AVAILABLE` ve para birimi destekli kalemler dökülür;
 * eksik / desteksiz para birimli kalem için satır ÜRETİLMEZ (varsayılan para birimi atanmaz; ücret projeksiyonu o kalemi
 * CURRENCY_MISSING / CURRENCY_UNSUPPORTED ile kapatır). Kararlı sıra: para birimi, kalem kimliği.
 */
function buildPrincipalFreeBasis(
  projectionItems: ReadonlyArray<{
    sourceItemId: string;
    itemType: string;
    category: 'COST' | 'ANCILLARY';
    code: AncillaryType;
    amount: number;
    currency: string;
    sourceStatus: 'AVAILABLE' | 'INVALID_AMOUNT';
  }>,
  interestStatusById: ReadonlyMap<string, string | null>,
  descriptionById: ReadonlyMap<string, string | null>,
  attorneyFeeBasisById: ReadonlyMap<string, string | null>,
): CaseBalancePrincipalFreeBasis[] {
  const byCurrency = new Map<string, CaseBalancePrincipalFreeBasis>();
  for (const item of projectionItems) {
    if (item.sourceStatus !== 'AVAILABLE') continue;
    const classified = classifyCurrency(item.currency);
    if (classified.blockedReason) continue;
    const entry = byCurrency.get(classified.currency) ?? { currency: classified.currency, projectedAmount: 0, items: [] };
    entry.items.push({
      claimItemId: item.sourceItemId,
      itemType: item.itemType,
      category: item.category,
      code: item.code,
      amount: fromCents(toCents(item.amount)),
      interestAccrualStatus: interestStatusById.get(item.sourceItemId) ?? null,
      description: descriptionById.get(item.sourceItemId) ?? null,
      attorneyFeeBasis: attorneyFeeBasisById.get(item.sourceItemId) ?? null,
    });
    byCurrency.set(classified.currency, entry);
  }
  return [...byCurrency.values()]
    .map((entry) => {
      const items = [...entry.items].sort((a, b) => a.claimItemId.localeCompare(b.claimItemId));
      return {
        currency: entry.currency,
        projectedAmount: fromCents(items.reduce((sum, item) => sum + toCents(item.amount), 0n)),
        items,
      };
    })
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/** K3-L KP-3: assembler'ın dışladığı talep edilmiş işlemiş faiz kalemleri → sonuç kaydı (kararlı sıra). */
function toClaimedInterestItems(
  items: ReadonlyArray<{ claimItemId: string; itemType: string; amount: number; currency: string }>,
): CaseBalanceClaimedInterestItem[] {
  return items
    .map((item) => ({
      claimItemId: item.claimItemId,
      itemType: item.itemType,
      amount: item.amount,
      currency: classifyCurrency(item.currency).currency,
      includedInCanonical: false as const,
      reasonCode: 'CLAIMED_INTEREST_EXCLUDED_FROM_CANONICAL' as const,
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency) || a.claimItemId.localeCompare(b.claimItemId));
}

/** K3-L D2-b1: taşınan anapara → sonuç kaydı (kararlı sıra; faiz bilinmiyor = null, sıfır DEĞİL). */
function toUnsimulatedPrincipals(
  carry: ReadonlyArray<{ claimItemId: string; amount: number; currency: string; kind: 'NON_ACCRUING' | 'UNRESOLVED'; reasonCode: string }>,
): CaseBalanceUnsimulatedPrincipal[] {
  return carry
    .map((item) => ({
      claimItemId: item.claimItemId,
      currency: classifyCurrency(item.currency).currency,
      amount: item.amount,
      kind: item.kind,
      reasonCode: item.reasonCode,
      accruedInterest: null,
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency) || a.claimItemId.localeCompare(b.claimItemId));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeBlockedReasons(value: unknown): CaseBalanceBlockedOverpaymentReason[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      const rec = asRecord(item);
      const reason = asString(rec?.reason);
      if (!reason) return null;
      const message = asString(rec?.message);
      const details = asRecord(rec?.details);
      return {
        reason,
        ...(message ? { message } : {}),
        ...(details ? { details } : {}),
      };
    })
    .filter((item): item is CaseBalanceBlockedOverpaymentReason => item != null);
}

/** Kovaların asıl alacak bölümü (masraf, fer'i ve kayıtlı faiz hariç). */
const principalSum = (buckets: readonly ClaimBucket[]): number =>
  buckets.reduce((sum, bucket) => sum + ((bucket.component ?? 'PRINCIPAL') === 'PRINCIPAL' ? bucket.amount : 0), 0);

/** Faizi hesap gününden sonra başlayacak kovaların satır bilgisi: hepsi böyleyse başlayacak faizin türüyle (karışıksa KARMA). */
function pendingInterestOf(buckets: readonly ClaimBucket[]): Pick<CaseBalanceCurrencyResult, 'interestStartsAfterAsOf' | 'pendingInterestType'> {
  const bearing = buckets.filter((bucket) => !bucket.nonAccruing || bucket.nonAccruing === 'STARTS_AFTER_AS_OF');
  const pending = bearing.filter((bucket) => bucket.nonAccruing);
  if (pending.length === 0) return {};
  if (pending.length < bearing.length) return { interestStartsAfterAsOf: 'SOME' };
  const kinds = new Set(pending.map((bucket) => `${bucket.interestType}:${bucket.fixedRate ?? ''}`));
  return { interestStartsAfterAsOf: 'ALL', pendingInterestType: kinds.size === 1 ? pending[0].interestType : 'KARMA' };
}

@Injectable()
export class CaseBalanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rateProvider: RateProviderService,
    private readonly engine: InterestEngineService,
  ) {}

  /**
   * Bir case için compute-on-demand bakiye hesaplar (per-currency). READ-ONLY, side-effect yok.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - InterestEngineController.getCaseBalance() → GET /interest-engine/case/:caseId/balance (read-only bakiye endpoint)
   * - InterestEngineController.getCaseBalanceDisplay() → GET /interest-engine/case/:caseId/balance/display (backend display contract)
   * - BalanceShadowCompareService.compare() → summary-engine vs computeBalance read-only gözlem
   * - CaseService.getCalculationSummary() → GET /cases/:id/calculation-summary (canonicalShadow + additive compatibility adapter)
   * - assessAccruedInterestCoverage() → YR-4 mahsup kararı; `excludeCollectionId` ölçülen ödemenin kendisini dışarıda bırakır
   * - ClaimInterestChoiceService → `itemOverrides`: aynı dosyanın bir kalemi başka tür / oranla (yazılmadan) hesaplanır (S23)
   * - ClientStatementService.loadAccruedInterest() / collectNativeClientLevel() → informational interest; E2 passes its source transaction
   * </remarks>
   */
  async computeCaseBalance(
    tenantId: string,
    caseId: string,
    requestedDay: string,
    readContext?: Prisma.TransactionClient,
    options: { excludeCollectionId?: string; /** Asıl alacakların mahsup vadesi satıra yazılır; dışarı verilen bakiyede yoktur. */ withDebtDue?: boolean; itemOverrides?: ReadonlyMap<string, Partial<ClaimItemInput>> } = {},
  ): Promise<CaseBalanceResult> {
    const asOfDate = requireCalendarDay(requestedDay);
    // Alacak, tahsilat ve oranlar tek okuma anından gelir; arada değişen kayıt eski ve yeni haliyle karışmaz.
    // Çağıranın kendi işlemi varsa onun okuma anı geçerlidir.
    if (!readContext && this.prisma.$transaction) {
      return this.prisma.$transaction((tx) => this.computeCaseBalance(tenantId, caseId, asOfDate, tx, options), {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 15_000, timeout: 30_000,
      });
    }
    const empty: CaseBalanceResult = {
      asOfDate,
      source: 'NONE',
      currencyResults: [],
      projections: { costs: {}, ancillaries: {} },
      feeProjection: buildCaseBalanceFeeProjection({ sourceItems: [], currencyResults: [] }),
      diagnostics: { fatal: [], assembler: [], payments: [], currency: [], perCurrency: [] },
      overpayments: { held: [], blocked: [] },
    };

    // 1. Case (tenant-scoped) — faiz fallback kaynağı + varlık kontrolü
    // TBK100 Interest Accrual Contract v1: caseDate (takip tarihi) YALNIZ item'ın kendi
    // interestStartDateProvenance='ENFORCEMENT_PROCEEDING_DATE' ise kullanılır (assembler'da gate'li).
    const caseRow = await (readContext ?? this.prisma).case.findFirst({
      where: { id: caseId, tenantId },
      // K3-L KP-2: dosya faiz türünün kaynağı (metadata.interestTypeSource) — dosya düzeyine düşen kalemde uyarı için
      select: { interestType: true, interestStartDate: true, caseDate: true, metadata: true, type: true, subCategory: true, currency: true, fxClaimForm: true, exchangeDate: true, fxRate: true, fxRateType: true, fxRateSource: true },
    });
    if (!caseRow) {
      empty.diagnostics.fatal.push({ code: 'CASE_NOT_FOUND', caseId });
      empty.feeProjection = buildCaseBalanceFeeProjection({
        sourceItems: [],
        currencyResults: [],
        globalBlockerCodes: ['CASE_NOT_FOUND'],
      });
      return empty;
    }

    const withRates = await readsPaymentRates(readContext ?? this.prisma, ['ledgerEntryId', 'paymentAmount', 'paymentCurrency', 'rate', 'rateDate', 'rateSource']);
    const withShares = await readsLedgerShares(readContext ?? this.prisma);
    // 2. READ-ONLY okumalar (tenant-scoped)
    const [
      claimItems,
      ledgerRows,
      allCollections,
      heldOverpayments,
      blockedOverpayments,
      activeAllocationHolds,
      policyHoldClaimItemIds,
    ] = await Promise.all([
      (readContext ?? this.prisma).claimItem.findMany({
        // İptal edilmiş takip öncesi faiz kaydı tutar taşımaz ama o dönemin yeniden hesaplanmamasını belirler
        where: { caseId, tenantId, OR: [{ status: { not: ClaimItemStatus.CANCELLED } }, { itemType: { in: ['INTEREST', 'PRE_INTEREST'] } }] },
      }),
      (readContext ?? this.prisma).ledgerEntry.findMany({
        where: { caseId, tenantId, entryType: { in: ['PAYMENT', 'REVERSAL'] }, status: 'CONFIRMED' },
        select: {
          id: true,
          tenantId: true,
          caseId: true,
          entryType: true,
          status: true,
          amount: true,
          currency: true,
          entryDate: true,
          effectiveDate: true,
          sourceType: true,
          reversesLedgerEntryId: true,
          collectionId: true,
          createdAt: true,
          metadata: true,
          ...(!withShares ? {} : { allocations: { select: { claimItemId: true, amount: true, debtAmount: true } } }),
          // Kur kaydını okuyamayan rolde tutar yine defterdedir, yalnız kurun dayanağı gösterilmez
          ...(!withRates ? {} : { fxConversion: { select: { paymentAmount: true, paymentCurrency: true, rate: true, rateDate: true, rateSource: true } } }),
        },
      }),
      (readContext ?? this.prisma).collection.findMany({ where: { caseId, tenantId } }),
      this.readHeldOverpayments(tenantId, caseId, readContext),
      this.readBlockedOverpaymentDiagnostics(tenantId, caseId, readContext),
      this.readActiveAllocationHolds(tenantId, caseId, readContext),
      // K3-L TK-10: güncel oluşum kaydı politika bekletmeli kalemler (23.7.8) — salt okuma
      readPolicyHoldClaimItemIds(readContext ?? this.prisma, tenantId, caseId),
    ]);
    // K3-L: mahsubu BEKLETİLEN tahsilat (defter kaydı yok) Collection fallback'ine girmez — girseydi ödeme sayılır,
    // sonra tamamlanınca defterden bir kez daha düşerdi (çift sayım). Bekletme ayrı diagnostic olarak raporlanır.
    const heldCollectionIds = new Set(activeAllocationHolds.map((hold) => hold.collectionId));
    const collections = allCollections.filter((c) => !heldCollectionIds.has(c.id) && c.id !== options.excludeCollectionId);
    // K3-L KP-7: bekletilen tahsilatın tarihi zaten okunmuş tahsilat satırından bağlanır (ek sorgu yok) — hesap tarihi
    // kapsamı ("Toplam tahsilat" ≤ asOf) için.
    const collectionDates = new Map(allCollections.map((c) => [c.id, toISO(c.date)] as [string, string | null]));
    const allocationHolds: CaseBalanceAllocationHold[] = activeAllocationHolds.map((hold) => ({
      ...hold,
      collectionDate: collectionDates.get(hold.collectionId) ?? null,
    }));

    // 3. Assemble (G4a)
    const itemInputs = claimItems.map((ci) => ({ ...toClaimItemInput(ci, policyHoldClaimItemIds), ...options.itemOverrides?.get(ci.id) }));
    const assembled = assembleClaimBuckets(itemInputs, {
      interestType: caseRow.interestType ?? null,
      interestStartDate: toISO(caseRow.interestStartDate),
      enforcementProceedingDate: filingDayOf(caseRow.caseDate),
      // K3-L KP-2
      interestTypeSource: readCaseInterestTypeSource((caseRow as { metadata?: unknown }).metadata),
      typeChoiceRequired: caseInterestTypeChoiceRequired(caseRow),
    });
    const filingDay = filingDayOf(caseRow.caseDate);
    // Önceki dönem ayrı kalemle istenmişse alacağın kendi başlangıcı takip günü yazılmış olabilir; faiz kaydın gününde başlamıştır
    const bearing = assembled.buckets.filter((bucket) => !bucket.nonAccruing).map((bucket) => ({ id: bucket.id, currency: bucket.currency, start: bucket.ibrazTarihi || bucket.startDate }));
    const recordedStart = new Map(bearing.map(({ id, currency, start }) => [id, recordedInterestStart(
      itemInputs.filter((item) => classifyCurrency(item.currency).currency === currency), bearing.filter((other) => other.currency === currency), filingDay, start, itemInputs.find((item) => item.id === id)?.itemType ?? 'PRINCIPAL',
    )]));
    const asm = carryUnsupportedTypes(assembled, recordedStart);

    // 4. Payments (G4b-1)
    const pay = mapPayments(
      ledgerRows.filter((e) => !options.excludeCollectionId || e.collectionId !== options.excludeCollectionId).map(
        (e): LedgerPaymentRow => ({
          id: e.id,
          tenantId: e.tenantId,
          caseId: e.caseId,
          entryType: e.entryType,
          status: e.status,
          amount: e.amount as unknown as string,
          currency: e.currency,
          entryDate: e.entryDate,
          effectiveDate: e.effectiveDate ?? null,
          sourceType: e.sourceType ?? null,
          reversesLedgerEntryId: e.reversesLedgerEntryId ?? null,
          recordedAt: e.createdAt ?? null,
          directive: readAllocationDirective(e.metadata),
        }),
      ),
      collections.map(
        (c): CollectionRow => ({
          id: c.id,
          status: c.status,
          cancelledAt: c.cancelledAt ?? null,
          amount: c.amount as unknown as string,
          currency: c.currency,
          date: c.date,
          sourceType: c.sourceType ?? null,
          channel: c.channel ?? null,
        }),
      ),
    );

    if (hasFatalPaymentMapDiagnostic(pay.diagnostics)) {
      const fatalCode = 'REVERSAL_INTEGRITY_INVALID';
      return {
        asOfDate,
        source: pay.source,
        currencyResults: [],
        projections: { costs: asm.costs, ancillaries: asm.ancillaries },
        feeProjection: buildCaseBalanceFeeProjection({
          sourceItems: asm.projectionItems,
          currencyResults: [],
          globalBlockerCodes: [fatalCode],
        }),
        diagnostics: {
          // K3-L D2-b1: ters kayıt engelinde de taşınan anaparanın engeli eksiksiz raporlanır (readiness INTEREST_BASE)
          fatal: [
            { code: fatalCode, caseId },
            ...(asm.principalCarry.length > 0 ? [{ code: 'INTEREST_UNRESOLVED', caseId }] : []),
          ],
          assembler: asm.diagnostics,
          payments: pay.diagnostics,
          currency: [],
          perCurrency: [],
        },
        overpayments: { held: heldOverpayments, blocked: blockedOverpayments },
        ...(asm.principalCarry.length > 0 ? { unsimulatedPrincipals: toUnsimulatedPrincipals(asm.principalCarry) } : {}),
      };
    }

    // K3-L TK-3: hesap tarihinden SONRAKİ ödeme bu tarihin bakiyesine girmez. Önceden motor faizi hesap tarihinde
    // keserken sonraki ödemeyi yine anaparadan düşüyordu (bakiye hiçbir tarihteki gerçek duruma karşılık gelmiyordu).
    // Filtre, ters kayıt netleşmesinden (mapPayments; ADR-014 MUST-6) SONRAKİ net ödeme listesine uygulanır; kayıt
    // değişmez, çıkarılan ödemeler ayrı bilgi olarak raporlanır.
    const inputById = new Map(itemInputs.map((input) => [input.id, input] as [string, ClaimItemInput]));
    const now = new Date().toISOString();
    const scoped = pay.payments.filter((payment) => payment.date <= asOfDate);
    // Döviz alacağın talep biçimi: dövizde kalır, Türk Lirasına çevrilir ya da hesap durur
    const fx = decideFxClaims({
      record: {
        currency: caseRow.currency ?? null,
        form: (caseRow.fxClaimForm as FxClaimForm | null) ?? null,
        rateDay: toISO(caseRow.exchangeDate),
        rate: caseRow.fxRate == null ? null : Number(caseRow.fxRate),
        rateType: caseRow.fxRateType ?? null,
        rateSource: caseRow.fxRateSource ?? null,
      },
      caseInterest: { interestType: caseRow.interestType, metadata: caseRow.metadata, typeChoiceRequired: caseInterestTypeChoiceRequired(caseRow) },
      buckets: asm.buckets,
      items: itemInputs,
      payments: scoped,
      filingDay,
      asOfDate,
    });
    const converts = (id: string): boolean => fx.plan?.tlTypes.has(id) ?? false;
    const conversion = applyPaymentConversions({
      payments: scoped,
      records: itemInputs
        .filter((item) => item.status !== 'CANCELLED' && item.status !== 'WAIVED')
        // Türk Lirasına çevrilen alacağa TL ödeme doğrudan sayılır; alacak dövizdeyken yazılmış ödeme kuru uygulanmaz
        .flatMap((item) => (item.paymentConversions ?? []).filter((row) => !(converts(item.id) && row.paymentCurrency === 'TRY')).map((row) => ({ row, claimItemId: item.id, currency: item.currency }))),
      claimsConverted: asm.buckets.some((row) => converts(row.id)),
      principalCurrencies: [...asm.buckets.map((row) => (converts(row.id) ? 'TRY' : row.currency)), ...asm.principalCarry.map((row) => row.currency)],
      components: asm.projectionItems.flatMap((source) => {
        const input = inputById.get(source.sourceItemId);
        return input && source.sourceStatus === 'AVAILABLE'
          ? [{ label: feeLabel(input), currency: source.currency, amount: source.amount, ...feeDayOf(input) }]
          : [];
      }),
    });
    const paymentsInScope = conversion.payments;
    // S7-A: tahsilatın kendi kur kaydıyla deftere alacağın para biriminde yazılmış TL ödeme; tutar yeniden çevrilmez, dayanağı gösterilir
    const recordedRates = new Map(ledgerRows.flatMap(({ id, fxConversion: row }) => (row ? [[id, {
      amount: Number(row.paymentAmount), currency: row.paymentCurrency, rate: Number(row.rate), rateDate: toISO(row.rateDate) ?? '', source: row.rateSource,
    }] as const] : [])));
    const convertedFromOf = (payment: { id: string; currency: string }) => {
      const source = conversion.converted.get(payment.id) ?? recordedRates.get(payment.id);
      return source && source.currency !== payment.currency ? { convertedFrom: source } : {};
    };
    // K3-L KP-7: motora giren net ödeme kümesi açıkça taşınır ("Toplam tahsilat"ın ödeme kısmı; yüz değer)
    const paymentsInScopeOut: CaseBalancePaymentInScope[] = paymentsInScope
      .map((payment) => ({
        id: payment.id,
        date: payment.date,
        amount: payment.amount,
        currency: payment.currency,
        ...(payment.source != null ? { source: payment.source } : {}),
        ...convertedFromOf(payment),
      }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const paymentsAfterAsOf: CaseBalancePaymentAfterAsOf[] = pay.payments
      .filter((payment) => payment.date > asOfDate)
      .map((payment) => ({
        id: payment.id,
        date: payment.date,
        amount: payment.amount,
        currency: payment.currency,
        ...(payment.source != null ? { source: payment.source } : {}),
      }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));


    // Çek / senet kaydına bağlı alacak: başlangıç, komisyon ve tazminat denetimi
    const instrumentIds = [...new Set(itemInputs.flatMap((item) => (item.instrumentId ? [item.instrumentId] : [])))];
    const instrumentRows = instrumentIds.length === 0 ? [] : await (readContext ?? this.prisma).caseInstrument.findMany({
      where: { id: { in: instrumentIds }, caseId, tenantId },
      select: { id: true, instrumentType: true, maturityDate: true, presentmentDate: true, presentmentDateSource: true },
    });
    const instrumentRecords = instrumentRows.map((row) => ({
      id: row.id, instrumentType: row.instrumentType, maturityDate: toISO(row.maturityDate), presentmentDate: toISO(row.presentmentDate), presentmentDateSource: row.presentmentDateSource ?? null,
    }));
    const instruments = checkInstrumentClaims(itemInputs, asm.buckets, instrumentRecords);
    // Oran çizelgesi kendi içinde çelişen alacak
    const recordCheck = checkPrincipalRecords(asm.buckets, asOfDate);
    const warnings: ComponentWarning[] = [...conversion.warnings, ...fx.warnings, ...instruments.warnings, ...recordCheck.warnings];

    // Kesinleşmeye bağlı başlangıç, kesinleşmiş ilam kaydı ister
    const finalizationDays = itemInputs.some(needsFinality)
      ? await this.readFinalizationDays(tenantId, caseId, readContext)
      : [];
    warnings.push(...judgmentItemWarnings(itemInputs, finalizationDays));
    const principalCarry: PrincipalCarryItem[] = [...asm.principalCarry];
    const finalPrincipals = asm.buckets.filter((bucket) => {
      const stop = fx.stops.get(bucket.id) ?? instruments.stops.get(bucket.id) ?? recordCheck.stops.get(bucket.id);
      if (stop) {
        principalCarry.push(fxStopCarry(bucket, stop));
        return false;
      }
      const input = inputById.get(bucket.id);
      if (bucket.nonAccruing || finalityRecorded(input?.interestStartDateProvenance, bucket.startDate, finalizationDaysOf(input?.metadata, finalizationDays))) return true;
      principalCarry.push({ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode: 'FINALITY_RECORD_MISSING' });
      warnings.push({
        claimItemId: bucket.id,
        currency: classifyCurrency(bucket.currency).currency,
        code: 'FINALITY_RECORD_MISSING',
        message: 'Faiz kesinleşme gününden başlatılmış ama dosyada bu güne kadar kesinleşmiş ilam kaydı yok; kesinleşme tarihini ilam kaydına işleyin.',
      });
      return false;
    });

    // Senet takibinde vadeden başlayan faizin dayanağı vadedir (takip belgesinin kuralıyla aynı: assertEarlyStartConfirmed)
    const noteCase = caseRow.type === 'BOND' || ['SENET', 'KAMBIYO_SENET'].includes(caseRow.subCategory ?? '');
    const instrumentStarts = new Set([...instruments.confirmedStarts, ...(noteCase ? finalPrincipals.filter((bucket) => bucket.startDate === inputById.get(bucket.id)?.dueDate).map((bucket) => bucket.id) : [])]);
    // Kayıtlı faiz ayrılırken başlangıç takip gününe alınır; sınır ve yıllık dönem faizin asıl başladığı günden ölçülür
    const original = new Map(finalPrincipals.map((bucket) => [bucket.id, bucket]));
    // Kayıtlı takip öncesi faiz ayrı kalemdir; motor o dönemi yeniden hesaplamaz
    const split = splitRecordedInterest({ items: itemInputs, principals: finalPrincipals, payments: paymentsInScope, filingDay, asOfDate, instrumentStarts });
    principalCarry.push(...split.carry);
    warnings.push(...split.warnings);
    // Takip ya da vade kuru: kayıtlı faiz ayrıldıktan sonra asıl alacak ve kayıtlı döviz faizi Türk Lirasına çevrilir
    const convertedInterest = new Map<string, ClaimBucket>();
    const fxInterest: CaseBalanceFxInterest[] = [];
    if (fx.plan) {
      const { plan } = fx;
      const own = <T extends { claimItemId: string; currency: string }>(row: T): T => (converts(row.claimItemId) ? { ...row, currency: 'TRY' } : row);
      warnings.splice(0, warnings.length, ...warnings.map(own));
      const outcome = await this.convertFxPrincipals(caseId, tenantId, split.principals, plan, now, readContext);
      split.principals.splice(0, split.principals.length, ...outcome.principals);
      principalCarry.push(...outcome.carry);
      warnings.push(...outcome.warnings);
      fxInterest.push(...outcome.fxInterest);
      split.recorded.splice(0, split.recorded.length, ...split.recorded.map((bucket) => {
        if (bucket.currency !== plan.currency) return bucket;
        const target = { ...bucket, amount: toTry(bucket.amount, plan.rate), currency: 'TRY' as const, metadata: { source: `${String(bucket.metadata?.source ?? '')}; ${bucket.amount} ${bucket.currency}, ${plan.rateText}` } };
        convertedInterest.set(bucket.id, target);
        return target;
      }), ...outcome.interest);
    }
    // Yalnız masraf / fer'i taşıyan dosyada kalem dökümü korunur, kayıt uyarıyla görünür
    const orphanedInterest = asm.buckets.length > 0 || asm.principalCarry.length > 0 || asm.projectionItems.length === 0 ? split.orphans : [];
    // Çevrilemeyen ödeme hangi alacağa ne kadar sayılacağı bilinmeden yok sayılmaz: dosyanın bakiyesi durur
    if (conversion.stopCode) {
      for (const bucket of split.principals) {
        principalCarry.push({ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode: conversion.stopCode });
      }
      split.principals.length = 0;
    }
    // Ölçülen ödeme (`excludeCollectionId`) kendi kurunu beklemez; ondan sonra kaydedilen kur bekleyen ödeme de onu durdurmaz
    const measured = options.excludeCollectionId ? allCollections.find((row) => row.id === options.excludeCollectionId) : undefined;
    const ratePending = new Set(activeAllocationHolds.filter((hold) => hold.ratePending).map((hold) => hold.collectionId));
    const awaitsRate = allCollections.some((row) => ratePending.has(row.id) && row.id !== measured?.id && (toISO(row.date) ?? '') <= asOfDate &&
      !(measured && row.createdAt > measured.createdAt && (toISO(row.date) ?? '') >= (toISO(measured.date) ?? '')));
    // Soru 50-A: defterde karşılığı olmayan onaylı tahsilat aynı para biriminde de yok sayılmaz ve tahminle düşülmez: dosyanın hesabı durur.
    // S7-A: ödeme günü kuru yazılmamış TL ödeme de böyledir
    for (const [stops, code, message] of [
      [unledgeredCollectionsOf(collections, ledgerRows, asOfDate).length > 0, 'COLLECTION_ALLOCATION_MISSING', UNLEDGERED_COLLECTION_REASON],
      [awaitsRate, 'COLLECTION_RATE_PENDING', PAYMENT_RATE_PENDING_REASON],
    ] as const) {
      if (!stops) continue;
      const currencies = new Set([...split.principals, ...principalCarry, ...asm.projectionItems].map((row) => classifyCurrency(row.currency).currency));
      for (const currency of currencies) warnings.push({ claimItemId: '', currency, code, message });
      principalCarry.push(...split.principals.map(({ id, amount, currency }) => ({ claimItemId: id, amount, currency, kind: 'UNRESOLVED' as const, reasonCode: code })));
      split.principals.length = 0;
      // Asıl alacağı olmayan dosyada masraf / fer'i dökümü de verilmez; kalemin tutarı asıl alacak sayılmaz
      if (principalCarry.length === 0) {
        principalCarry.push(...asm.projectionItems.filter((row) => row.sourceStatus === 'AVAILABLE').map((row) => ({ claimItemId: row.sourceItemId, amount: 0, currency: row.currency, kind: 'UNRESOLVED' as const, reasonCode: code })));
      }
    }

    // Masraf ve fer'iler asıl alacağın yanında kendi kovalarıyla mahsuba girer. Asıl alacağı hiç olmayan dosya aşağıdaki
    // ayrı döküm yolunda kalır (NO_PRINCIPAL_BASIS / ödemeliyse NO_BUCKETS).
    const componentBuckets: ClaimBucket[] = [...split.recorded];
    // Bakiyeyi durduran masraf / fer'i: günü yazılmamış ve ondan önce ödeme var (mahsup sırası kurulamaz) ya da faiz türü hesaplanmıyor; ya da ayrı yazılmış vergi
    const stoppedFees: PrincipalCarryItem[] = [...orphanedInterest, ...instruments.overLimit];
    if (asm.buckets.length > 0 || asm.principalCarry.length > 0) {
      const fees = buildFeeBuckets(asm.projectionItems, inputById, { filingDay, asOfDate, finalizationDays, payments: paymentsInScope });
      componentBuckets.push(...fees.buckets);
      stoppedFees.push(...fees.undated);
      for (const { claimItemId, code } of asm.diagnostics) {
        const tax = code === 'TAX_TIER_DEFERRED' || code === 'TAX_WITHOUT_PARENT' ? inputById.get(claimItemId ?? '') : undefined;
        if (!tax) continue;
        const currency = classifyCurrency(tax.currency).currency;
        stoppedFees.push({ claimItemId: tax.id, amount: Number(tax.demandedAmount ?? tax.amount ?? 0), currency, kind: 'UNRESOLVED', reasonCode: 'TAX_PARENT_UNSUPPORTED' });
        warnings.push({ claimItemId: tax.id, currency, code: 'TAX_PARENT_UNSUPPORTED', message: `${feeLabel(tax)}: ayrı yazılmış vergi kalemi hesap motorunda borca katılamıyor; eksik borç yazılmaması için hesap durdu.` });
      }
      warnings.push(...fees.warnings);
      const feeStarts = checkInstrumentFeeStarts(itemInputs, fees.buckets, instrumentRecords);
      stoppedFees.push(...feeStarts.stopped);
      warnings.push(...feeStarts.warnings);
      for (const bucket of fees.buckets) {
        const overlap = contractPeriodOverlap(bucket, asOfDate);
        if (overlap) {
          stoppedFees.push({ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode: 'CONTRACT_RATE_PERIODS_OVERLAP' });
          warnings.push({ claimItemId: bucket.id, currency: bucket.currency, code: 'CONTRACT_RATE_PERIODS_OVERLAP', message: overlapMessage(overlap) });
        }
        if (judgmentFeeTypeUnconfirmed(inputById.get(bucket.id))) {
          stoppedFees.push({ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode: 'JUDGMENT_FEE_TYPE_UNCONFIRMED' });
        }
        const reason = unsupportedReasonOf(bucket);
        if (!reason) continue;
        stoppedFees.push({ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode: 'UNSUPPORTED_INTEREST_TYPE' });
        warnings.push({ claimItemId: bucket.id, currency: bucket.currency, code: 'UNSUPPORTED_INTEREST_TYPE', message: `Kalem ${bucket.id}: ${reason}` });
      }
    }

    // Alacak Türk Lirasına çevrilirken dövizle yazılmış masraf / fer'i dövizde kalmaz, hangi kurla çevrileceği de yazılı değildir
    if (fx.plan) {
      for (const bucket of componentBuckets) {
        if (bucket.currency !== fx.plan.currency || stoppedFees.some((fee) => fee.claimItemId === bucket.id)) continue;
        stoppedFees.push({ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode: 'FX_COMPONENT_NOT_CONVERTED' });
        warnings.push({ claimItemId: bucket.id, currency: bucket.currency, code: 'FX_COMPONENT_NOT_CONVERTED', message: 'Alacak Türk Lirasına çevriliyor ama bu masraf ya da yan alacak dövizle yazılmış; hangi günün kuruyla çevrileceği belli değil. Kalemi Türk Lirası olarak yazın.' });
      }
    }

    // 5. Currency gruplama (G4b-1). Faizi hesap gününden sonra başlayan alacak bakiyede kalır, faizi henüz işlemez.
    const buckets = [...split.principals, ...componentBuckets].map((bucket): ClaimBucket =>
      !bucket.nonAccruing && (bucket.ibrazTarihi || bucket.startDate) > asOfDate ? { ...bucket, nonAccruing: 'STARTS_AFTER_AS_OF' } : bucket);
    const grouped = groupByCurrency(buckets, paymentsInScope);
    // Ödeme günü kuru alacak kaleminde yazılı eski ödemede defter satırı başka para birimindedir; motor onu kendi kuralıyla dağıtır
    const ledgerShares = new Map((withShares ? ledgerRows : []).filter(({ id }) => !conversion.converted.has(id)).map((row) =>
      [row.id, new Map((row.allocations ?? []).map((share) => [share.claimItemId, debtShareOf(share)]))] as const));
    // Sunucunun tamamını fazla ödeme olarak ayırdığı tahsilatın defterde kalem satırı yoktur; eski dağılımsız ödeme sanılmaz
    const heldPaymentIds = new Set(heldOverpayments.flatMap((row) => (row.sourceLedgerEntryId ? [row.sourceLedgerEntryId] : [])));
    for (const group of grouped.groups) group.payments = followLedger(group.payments, group.buckets, ledgerShares, heldPaymentIds);

    // K3-L D2-b1: kovası üretilemeyen anapara (faizi çözülemeyen) para birimi bazında taşınır. O para
    // biriminde motor ÇALIŞTIRILMAZ (kısmi totalDue ya da "sıfır faiz" varsayımı yok); satır + fatal + tanı üretilir.
    const carryByCurrency = new Map<string, { blockedReason?: string; items: PrincipalCarryItem[] }>();
    const carryCurrencyDiagnostics: CurrencyGroupDiagnostic[] = [];
    for (const carry of principalCarry) {
      const classified = classifyCurrency(carry.currency);
      const entry = carryByCurrency.get(classified.currency) ?? {
        ...(classified.blockedReason ? { blockedReason: classified.blockedReason } : {}),
        items: [],
      };
      entry.items.push(carry);
      carryByCurrency.set(classified.currency, entry);
      if (classified.blockedReason) {
        carryCurrencyDiagnostics.push({
          code: classified.blockedReason,
          currency: classified.currency,
          source: 'CLAIM_BUCKET',
          sourceId: carry.claimItemId,
          detail: `claimItemId=${carry.claimItemId};principalNotSimulated`,
        });
      }
    }
    const carryTotal = (items: PrincipalCarryItem[]): number => items.reduce((sum, item) => sum + item.amount, 0);
    // Taşınan anaparası olan para biriminde "ödeme var, kova yok" bir para birimi uyuşmazlığı DEĞİLDİR (ödeme o para
    // biriminin simüle edilmeyen anaparasına aittir); gerçek neden yukarıdaki açık engeldir.
    const currencyDiagnostics = [
      ...grouped.diagnostics.filter(
        (diagnostic) => !(diagnostic.code === 'CURRENCY_MISMATCH' && carryByCurrency.has(diagnostic.currency)),
      ),
      ...carryCurrencyDiagnostics,
    ];

    const hasNoBuckets = grouped.groups.some(
      (group) => group.blockedReason == null && group.buckets.length === 0 && !carryByCurrency.has(group.currency),
    );
    const invalidCurrencyFatalCodes = [...new Set(
      currencyDiagnostics
        .map((diagnostic) => diagnostic.code)
        .filter((code) => code === 'CURRENCY_MISSING' || code === 'CURRENCY_UNSUPPORTED'),
    )].sort();

    // 6. Her currency grubu için computeBalance
    const currencyResults: CaseBalanceCurrencyResult[] = [];
    const perCurrency: CaseBalancePerCurrencyDiagnostic[] = assembled.buckets.flatMap((bucket) => {
      const reason = unsupportedReasonOf(bucket, recordedStart.get(bucket.id));
      return reason ? [{ currency: classifyCurrency(bucket.currency).currency, code: 'UNSUPPORTED_INTEREST_TYPE', message: `Kalem ${bucket.id}: ${reason}` }] : [];
    });
    // K3-L TK-2: faiz dönemi kendi türündeki oranlarla kapsanmayan kovalar (faiz bilinmiyor; sıfır sayılmaz)
    const rateUncovered: UncoveredRateBucket[] = [];

    for (const group of grouped.groups) {
      // ALC-AUTH-3B: gross (allocation-öncesi) PRINCIPAL toplamı — computeBalance sonucundan bağımsız,
      // bucket'lar zaten mevcutsa her zaman hesaplanabilir.
      const grossPrincipal = principalSum(group.buckets);

      // ADR-014 PR-6: eksik veya domain-dışı currency hiçbir hesaplama hattına girmez.
      // Raw currency kanıtı grup + diagnostic üzerinde korunur; normalizasyon/conversion yapılmaz.
      const carried = carryByCurrency.get(group.currency)?.items ?? [];
      if (group.blockedReason) {
        currencyResults.push({
          currency: group.currency,
          result: null,
          skippedReason: 'INVALID_CURRENCY',
          grossPrincipal,
          ...(carried.length > 0 ? { unsimulatedPrincipal: carryTotal(carried) } : {}),
        });
        continue;
      }

      // K3-L D2-b1: bu para biriminde simüle edilemeyen anapara var → motor çalıştırılmaz (kısmi bakiye yok)
      if (carried.length > 0) {
        currencyResults.push({
          currency: group.currency,
          result: null,
          skippedReason: 'INTEREST_UNRESOLVED',
          grossPrincipal,
          unsimulatedPrincipal: carryTotal(carried),
        });
        continue;
      }

      // Q4 / ADR-014 PR-2: bucket'sız grup (yalnız payment) hesaplanabilir bakiye
      // değildir. Currency kanıtı korunur; case-level fatal blocker aşağıda tekil taşınır.
      if (group.buckets.length === 0) {
        currencyResults.push({ currency: group.currency, result: null, skippedReason: 'NO_BUCKETS', grossPrincipal: 0 });
        continue;
      }

      if (stoppedFees.some((fee) => fee.currency === group.currency)) {
        currencyResults.push({ currency: group.currency, result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal, unsimulatedPrincipal: 0 });
        continue;
      }

      try {
        const rates = await this.gatherRates(tenantId, group.buckets, asOfDate, readContext);
        // K3-L TK-2: oran verisi faiz dönemini gün gün kapsamıyorsa motor ÇALIŞTIRILMAZ — komşu/gelecek oran ya da
        // sıfır faizle "kesin" toplam üretilmez. Bilinen anapara korunur (kapsanan kovalar grossPrincipal'da, kapsanmayanlar
        // simüle edilmeyen anapara olarak); eksik dönem tanıda gösterilir. D2-b1 ile aynı sözleşme (ADR-014 RD01).
        group.buckets = this.endPaidBeforeRateGap(caseId, group.buckets, group.payments, rates, asOfDate, now);
        const uncovered = findUncoveredRateBuckets(group.buckets, rates, asOfDate);
        if (uncovered.length > 0) {
          const uncoveredIds = new Set(uncovered.map((bucket) => bucket.claimItemId));
          rateUncovered.push(...uncovered);
          for (const bucket of uncovered) {
            const code = uncoveredReason(bucket);
            perCurrency.push({
              currency: group.currency,
              code,
              message:
                bucket.foreignSourceMissing
                  ? `Kalem ${bucket.claimItemId}: ${bucket.currency} alacağın faiz oranı ve yazılı kaynağı kayıtlı değil; TL oranı dövize uygulanmaz. Sözleşme oranını ya da banka yazısındaki oranı kaynağıyla alacak kaleminin oran çizelgesine yazın.`
                  : code === 'RATE_CURRENCY_UNSUPPORTED'
                  ? `Kalem ${bucket.claimItemId}: ${new InterestRateUnavailableError('UNSUPPORTED_CURRENCY', bucket).message}`
                  : `Oran verisi eksik: kalem ${bucket.claimItemId} (${bucket.interestType}) için ` +
                    bucket.gaps.map((gap) => (gap.from === gap.to ? gap.from : `${gap.from}–${gap.to}`)).join(', ') +
                    ' döneminde oran yok; faiz hesaplanmadı.',
            });
          }
          currencyResults.push({
            currency: group.currency,
            result: null,
            skippedReason: 'INTEREST_UNRESOLVED',
            grossPrincipal: principalSum(group.buckets.filter((bucket) => !uncoveredIds.has(bucket.id))),
            unsimulatedPrincipal: principalSum(group.buckets.filter((bucket) => uncoveredIds.has(bucket.id))),
          });
          continue;
        }
        const earlier = (id: string): string | null => { const found = recordedStart.get(id); return found && 'day' in found ? found.day : null; };
        const startedOn = (id: string): string | null => earlier(id) ?? (original.get(id)?.ibrazTarihi || original.get(id)?.startDate || null);
        const bornOn = (id: string): string | null => inputById.get(id)?.issueDate ?? earlier(id) ?? original.get(id)?.startDate ?? null;
        const ownerUnknown = (id: string) => { const found = recordedStart.get(id); return !inputById.get(id)?.issueDate && found && 'unknown' in found ? found : null; };
        const bornUnknown = (id: string): string | null => { const found = ownerUnknown(id); return found && !found.sameDayClaim ? found.unknown : null; };
        const startUnknown = (id: string): string | null => { const found = recordedStart.get(id); return found && 'cause' in found ? found.cause : null; };
        const comparison: RateEntry[] = [];
        for (const need of comparisonNeeds(group.buckets, bornOn, asOfDate)) {
          comparison.push(...(await this.fetchRates({ ...need, currency: 'TRY', tenantId }, readContext)));
        }
        const legalRates = comparison.filter((row) => row.interestType === InterestTypeCode.LEGAL_3095);
        const overLimit = group.buckets.flatMap((bucket) => {
          const measuredOn = bornOn(bucket.id) ?? bucket.startDate;
          // Karşılaştırmada (itemOverrides) öteki kalemin yalnız eskimiş seçimi tutarı gizlemez; sınırı aşan oran yine durdurur
          const message = mandatoryLimitStop(bucket, rateRowOn(measuredOn, legalRates)?.annualRate ?? null, ownerUnknown(bucket.id), options.itemOverrides ? null : measuredOn, { rates, asOfDate });
          return message ? [{ bucket, message }] : [];
        });
        if (overLimit.length > 0) {
          for (const { bucket, message } of overLimit) {
            perCurrency.push({ currency: group.currency, code: 'CONTRACT_RATE_OVER_MANDATORY_LIMIT', message: `Kalem ${bucket.id}: ${message}` });
          }
          const stopped = new Set(overLimit.map(({ bucket }) => bucket.id));
          currencyResults.push({
            currency: group.currency, result: null, skippedReason: 'INTEREST_UNRESOLVED',
            grossPrincipal: principalSum(group.buckets.filter((bucket) => !stopped.has(bucket.id))),
            unsimulatedPrincipal: principalSum(group.buckets.filter((bucket) => stopped.has(bucket.id))),
          });
          continue;
        }
        warnings.push(...rateWarnings(group.buckets, rates, comparison, { bornOn, bornUnknown, startedOn, startUnknown }, asOfDate));
        const request: CalculationRequest = {
          caseId,
          claimBuckets: group.buckets,
          payments: group.payments,
          asOfDate,
          enforcementDate: filingDay ?? undefined,
          mode: CalculationMode.PREVIEW,
          options: DEFAULT_OPTIONS,
        };
        const result = this.engine.computeBalance(request, rates, now, DEFAULT_INTERPRETATION_PROFILE_ID);
        for (const warning of warnings.filter((item) => item.currency === group.currency)) {
          result.policyWarnings.push({ code: warning.code, severity: 'WARNING', message: warning.message, evidence: { claimItemId: warning.claimItemId } });
        }
        const pending = pendingInterestOf(group.buckets);
        // Hiçbirinin faizi başlamamışsa motorun bildirdiği tür ilk kaleminkidir; başlayacak faizin türü yazılır (farklıysa KARMA)
        if (pending.pendingInterestType) result.interestType = pending.pendingInterestType;
        const debtDue = options.withDebtDue
          ? { debtDue: Object.fromEntries(group.buckets.filter((bucket) => (bucket.component ?? 'PRINCIPAL') === 'PRINCIPAL').map((bucket) => [bucket.id, legalDueOf(bucket)])) }
          : {};
        currencyResults.push({ currency: group.currency, result, grossPrincipal, ...pending, ...debtDue });
      } catch (e) {
        if (e instanceof InterestEngineError) {
          perCurrency.push({ currency: group.currency, code: e.code, message: e.message });
          currencyResults.push({ currency: group.currency, result: null, skippedReason: 'ENGINE_ERROR', grossPrincipal });
        } else {
          throw e;
        }
      }
    }

    // K3-L D2-b1: kovası ve ödemesi olmayan (grubu hiç oluşmayan) para birimindeki taşınan anapara da satır olarak görünür
    const groupedCurrencies = new Set(grouped.groups.map((group) => group.currency));
    for (const [currency, entry] of [...carryByCurrency.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (groupedCurrencies.has(currency)) continue;
      currencyResults.push({
        currency,
        result: null,
        skippedReason: entry.blockedReason ? 'INVALID_CURRENCY' : 'INTEREST_UNRESOLVED',
        grossPrincipal: 0,
        unsimulatedPrincipal: carryTotal(entry.items),
      });
    }

    for (const currency of new Set(orphanedInterest.map((item) => item.currency))) {
      if (currencyResults.some((row) => row.currency === currency)) continue;
      currencyResults.push({ currency, result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 0, unsimulatedPrincipal: 0 });
    }

    // Anaparasız dosya (yalnız masraf / fer'i; örn. ilam vekâlet ücreti + yargılama gideri): principal kovası, taşınan
    // anapara ve kapsamdaki ödeme YOK, kaynak tutarı geçerli masraf / fer'i kalemi VAR. Eskiden currencyResults boş
    // kalıyor; ücret projeksiyonu boş kümeyi "para birimi uyuşmazlığı" sayıyor, görünüm para birimini UNKNOWN ve durumu
    // OK gösteriyordu. Artık kalemin KENDİ para birimiyle açık satır + neden yazılır; motor ve oran sorgusu çalışmaz;
    // faiz hesaplanmadı (sıfır SAYILMAZ). Ödemeli / anaparalı / taşınan anaparalı dosyalar bu yoldan GEÇMEZ.
    const interestStatusById = new Map<string, string | null>(
      claimItems.map((ci) => [ci.id, (ci.interestAccrualStatus as string | null) ?? null] as [string, string | null]),
    );
    const descriptionById = new Map<string, string | null>(
      claimItems.map((ci) => [ci.id, (ci.description as string | null) ?? null] as [string, string | null]),
    );
    const attorneyFeeBasisById = new Map<string, string | null>(
      claimItems.map((ci) => [ci.id, (ci.attorneyFeeBasis as string | null) ?? null] as [string, string | null]),
    );
    const principalFreeBasis = grouped.groups.length === 0 && carryByCurrency.size === 0 && orphanedInterest.length === 0
      ? buildPrincipalFreeBasis(asm.projectionItems, interestStatusById, descriptionById, attorneyFeeBasisById)
      : [];
    // D1 (owner GO-COMPLETE 13.11.2026): faizi AÇIKÇA belirlenmiş kalemin faizi mevcut motorla, kalem başına ve ödemesiz
    // hesaplanır (yalnız açıklayıcı; anapara / nihai bakiye / otorite DEĞİŞMEZ). Ödemeli dosya bu dala zaten girmez.
    if (principalFreeBasis.length > 0) {
      for (const basis of principalFreeBasis) {
        for (const item of basis.items) {
          const input = inputById.get(item.claimItemId);
          item.interest = await this.computePrincipalFreeInterest(
            caseId,
            tenantId,
            {
              id: item.claimItemId,
              amount: item.amount,
              currency: basis.currency,
              interestAccrualStatus: item.interestAccrualStatus,
              interestTypeCode: input?.interestTypeCode ?? null,
              interestRate: input?.interestRate ?? null,
              interestStartDate: input?.interestStartDate ?? null,
              interestEndDate: input?.interestEndDate ?? null,
              interestStartDateProvenance: input?.interestStartDateProvenance ?? null,
              interestPolicyHold: input?.interestPolicyHold ?? false,
              rateSchedule: input?.rateSchedule,
              ttk1530: input?.ttk1530,
              typeUnconfirmed: judgmentFeeTypeUnconfirmed(input),
            },
            asOfDate,
            filingDay,
            finalizationDaysOf(input?.metadata, finalizationDays),
            now,
            readContext,
          );
        }
      }
    }
    for (const basis of principalFreeBasis) {
      currencyResults.push({ currency: basis.currency, result: null, skippedReason: 'NO_PRINCIPAL_BASIS', grossPrincipal: 0 });
      const anyComputed = basis.items.some((item) => item.interest?.status === 'COMPUTED');
      perCurrency.push({
        currency: basis.currency,
        code: 'NO_PRINCIPAL_BASIS',
        message: anyComputed
          ? "Dosyada anapara kalemi yok; masraf / fer'i tutarları kayıtlı kaynak tutarıdır. Faizi açıkça belirlenmiş kalemlerin " +
            'faizi açıklayıcı olarak hesaplandı; nihai bakiye üretilmedi.'
          : "Dosyada anapara kalemi yok; faiz motoru çalıştırılmadı. Masraf / fer'i tutarları kayıtlı kaynak tutarıdır; " +
            'faizleri hesaplanmadı ve nihai bakiye üretilmedi.',
      });
      for (const item of basis.items) {
        if (item.interestAccrualStatus === 'NO_INTEREST' || item.interest?.status === 'COMPUTED') continue;
        perCurrency.push({
          currency: basis.currency,
          code: item.interestAccrualStatus === 'ACCRUES' ? 'ANCILLARY_INTEREST_NOT_COMPUTED' : 'ANCILLARY_INTEREST_UNKNOWN',
          message: item.interestAccrualStatus === 'ACCRUES'
            ? `Kalem ${item.claimItemId} (${item.itemType}) faiz işler olarak kayıtlı ama faizi hesaplanamadı ` +
              `(${item.interest?.reasonCode ?? 'NEDEN_YOK'}); sıfır sayılmadı.`
            : `Kalem ${item.claimItemId} (${item.itemType}) faiz işleme durumu belirlenmemiş (${item.interestAccrualStatus ?? 'boş'}); faiz hesaplanmadı, sıfır sayılmadı.`,
        });
      }
    }

    perCurrency.push(...warnings.map(({ currency, code, message }) => ({ currency, code, message })));

    // K3-L TK-2: oran kapsaması eksik kovalar da faizi çözülemeyen anapara olarak taşınır (tek liste, kararlı sıra)
    const unsimulated = [
      ...principalCarry,
      ...stoppedFees,
      ...rateUncovered.map((bucket) => ({
        claimItemId: bucket.claimItemId,
        amount: bucket.amount,
        currency: bucket.currency,
        kind: 'UNRESOLVED' as const,
        reasonCode: uncoveredReason(bucket),
      })),
    ];
    const fatalCodes = [
      ...invalidCurrencyFatalCodes,
      ...(hasNoBuckets ? ['NO_BUCKETS'] : []),
      ...(unsimulated.length > 0 ? ['INTEREST_UNRESOLVED'] : []),
    ];

    // Hesaplanan satırlara giren kayıtlı faiz ile dışarıda kalan ayrı raporlanır
    const calculatedIds = new Set(currencyResults.flatMap((row) => row.result?.finalDebtStates ?? []).map((state) => state.claimId));
    const includedInterest = asm.excluded.interestItems.filter((item) => calculatedIds.has(item.claimItemId)).map((item) => {
      const converted = convertedInterest.get(item.claimItemId);
      return converted ? { ...item, amount: converted.amount, currency: converted.currency } : item;
    });
    const excludedInterest = asm.excluded.interestItems.filter((item) => !calculatedIds.has(item.claimItemId));

    return {
      asOfDate,
      source: pay.source,
      currencyResults,
      projections: { costs: asm.costs, ancillaries: asm.ancillaries },
      feeProjection: buildCaseBalanceFeeProjection({
        sourceItems: asm.projectionItems,
        currencyResults: currencyResults.map((row) => ({
          currency: row.currency,
          resultAvailable: row.result != null,
          ...(row.skippedReason ? { skippedReason: row.skippedReason } : {}),
        })),
        globalBlockerCodes: fatalCodes,
      }),
      diagnostics: {
        fatal: fatalCodes.map((code) => ({ code, caseId })),
        assembler: asm.diagnostics,
        payments: pay.diagnostics,
        currency: currencyDiagnostics,
        perCurrency,
      },
      overpayments: { held: heldOverpayments, blocked: blockedOverpayments },
      allocationHolds,
      ...(unsimulated.length > 0 ? { unsimulatedPrincipals: toUnsimulatedPrincipals(unsimulated) } : {}),
      ...(paymentsAfterAsOf.length > 0 ? { paymentsAfterAsOf } : {}),
      paymentsInScope: paymentsInScopeOut,
      ...(excludedInterest.length > 0 ? { claimedInterestItems: toClaimedInterestItems(excludedInterest) } : {}),
      ...(includedInterest.length > 0
        ? { recordedInterestItems: toClaimedInterestItems(includedInterest).map(({ claimItemId, itemType, amount, currency }) => ({ claimItemId, itemType, amount, currency })) }
        : {}),
      ...(principalFreeBasis.length > 0 ? { principalFreeBasis } : {}),
      ...(fxInterest.length > 0 ? { fxInterestBeforeFiling: fxInterest } : {}),
    };
  }

  /** Dosyadaki kesinleşmiş ilamların kesinleşme günleri; salt okuma. */
  private async readFinalizationDays(tenantId: string, caseId: string, readContext?: Prisma.TransactionClient): Promise<string[]> {
    const rows = await (readContext ?? this.prisma).caseJudgment.findMany({
      where: { tenantId, caseId, isFinalized: true, finalizationDate: { not: null } },
      select: { finalizationDate: true },
    });
    return rows.map((row) => toISO(row.finalizationDate)).filter((day): day is string => day != null);
  }

  /**
   * K3-L — aktif (HELD) bekletmeler; salt okuma. Test/mocks'ta model yoksa boş döner.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - CaseBalanceService.computeCaseBalance() → Collection fallback dışlaması + rapor
   * /// </remarks>
   */
  private async readActiveAllocationHolds(
    tenantId: string,
    caseId: string,
    readContext?: Prisma.TransactionClient,
  ): Promise<CaseBalanceAllocationHold[]> {
    if (!(readContext ?? this.prisma).collectionAllocationHold?.findMany) return [];
    const rows = await findActiveCollectionAllocationHolds((readContext ?? this.prisma), tenantId, caseId);
    return rows.map((row) => ({
      id: String(row.id),
      collectionId: String(row.collectionId),
      amount: toNum(row.amount) ?? 0,
      currency: String(row.currency || 'TRY'),
      holdReason: String(row.holdReason),
      ...(isPaymentRatePending(row) ? { ratePending: true as const } : {}),
    }));
  }

  private async readHeldOverpayments(
    tenantId: string,
    caseId: string,
    readContext?: Prisma.TransactionClient,
  ): Promise<CaseBalanceHeldOverpayment[]> {
    const client = ((readContext ?? this.prisma) as any).collectionOverpayment;
    if (!client?.findMany) return [];

    const rows = await client.findMany({
      where: { tenantId, caseId, status: 'HELD' },
      select: {
        id: true,
        collectionId: true,
        sourceLedgerEntryId: true,
        amount: true,
        remainingAmount: true,
        currency: true,
        status: true,
      },
    });

    return rows
      .map((row: any) => ({
        id: String(row.id),
        collectionId: String(row.collectionId),
        sourceLedgerEntryId: row.sourceLedgerEntryId == null ? null : String(row.sourceLedgerEntryId),
        amount: toNum(row.amount) ?? 0,
        remainingAmount: toNum(row.remainingAmount) ?? 0,
        currency: String(row.currency || 'TRY'),
        status: String(row.status || 'HELD'),
      }))
      .filter((row: CaseBalanceHeldOverpayment) => row.remainingAmount > 0);
  }

  private async readBlockedOverpaymentDiagnostics(
    tenantId: string,
    caseId: string,
    readContext?: Prisma.TransactionClient,
  ): Promise<CaseBalanceBlockedOverpaymentDiagnostic[]> {
    const client = ((readContext ?? this.prisma) as any).icrabotTimelineEntry;
    if (!client?.findMany) return [];

    const rows = await client.findMany({
      where: { tenantId, caseId, type: 'OVERPAYMENT_BLOCKED' },
      select: { id: true, body: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return rows
      .map((row: any) => {
        const body = asRecord(row.body);
        const payload = asRecord(body?.payload) ?? {};
        const attemptedOverpaymentAmount = toNum(payload.attemptedOverpaymentAmount) ?? 0;
        return {
          id: String(row.id),
          ...(asString(payload.collectionId) ? { collectionId: asString(payload.collectionId) as string } : {}),
          ...(asString(payload.sourceLedgerEntryId)
            ? { sourceLedgerEntryId: asString(payload.sourceLedgerEntryId) as string }
            : {}),
          attemptedOverpaymentAmount,
          currency: asString(payload.currency) ?? 'UNKNOWN',
          blockedReasons: normalizeBlockedReasons(payload.blockedReasons),
          ...(row.createdAt ? { createdAt: new Date(row.createdAt).toISOString() } : {}),
        };
      })
      .filter((row: CaseBalanceBlockedOverpaymentDiagnostic) => row.attemptedOverpaymentAmount > 0);
  }

  /**
   * Seçilen kurla Türk Lirasına çevrilen asıl alacaklar. Takip kurunda takip gününe kadarki döviz faizi mevcut motorla dövizde
   * hesaplanır, sonra çevrilir; oranı ya da kaynağı eksikse alacak durur.
   */
  private async convertFxPrincipals(
    caseId: string,
    tenantId: string,
    principals: readonly ClaimBucket[],
    plan: FxConversionPlan,
    now: string,
    readContext?: Prisma.TransactionClient,
  ): Promise<{ principals: ClaimBucket[]; interest: ClaimBucket[]; fxInterest: CaseBalanceFxInterest[]; carry: PrincipalCarryItem[]; warnings: ComponentWarning[] }> {
    const out = { principals: [] as ClaimBucket[], interest: [] as ClaimBucket[], fxInterest: [] as CaseBalanceFxInterest[], carry: [] as PrincipalCarryItem[], warnings: [] as ComponentWarning[] };
    for (const bucket of principals) {
      if (!plan.tlTypes.has(bucket.id)) {
        out.principals.push(bucket);
        continue;
      }
      let interest = 0;
      if (plan.form === 'TAKIP_TARIHI_KURU' && !bucket.nonAccruing && (bucket.ibrazTarihi || bucket.startDate) < plan.rateDay) {
        const rates = await this.gatherRates(tenantId, [bucket], plan.rateDay, readContext);
        const [uncovered] = findUncoveredRateBuckets([bucket], rates, plan.rateDay);
        const reasonCode = uncovered ? uncoveredReason(uncovered) : null;
        if (reasonCode) {
          out.carry.push(fxStopCarry(bucket, reasonCode));
          out.warnings.push({
            claimItemId: bucket.id, currency: bucket.currency, code: reasonCode,
            message: `Takip gününe kadar işleyen ${bucket.currency} faiz hesaplanamadı: dönemin tamamı için döviz faiz oranı ve kaynağı kayıtlı değil; TL oranı dövize uygulanmaz. Oranı kaynağıyla alacak kaleminin oran çizelgesine yazın.`,
          });
          continue;
        }
        const result = this.engine.computeBalance(
          { caseId, claimBuckets: [bucket], payments: [], asOfDate: plan.rateDay, enforcementDate: plan.rateDay, mode: CalculationMode.PREVIEW, options: DEFAULT_OPTIONS },
          rates, now, DEFAULT_INTERPRETATION_PROFILE_ID,
        );
        interest = result.totalInterest;
        if (interest > 0) {
          out.interest.push(preFilingFxInterestBucket(bucket, interest, plan));
          const periods = result.segments.filter(({ days }) => days > 0).map(({ periodStart, periodEnd, rate }) => ({ from: periodStart, to: periodEnd, rate }));
          out.fxInterest.push({ claimItemId: bucket.id, currency: bucket.currency, amount: interest, periods });
        }
      }
      const converted = toTryBucket(bucket, plan);
      out.principals.push(converted);
      out.warnings.push({
        claimItemId: bucket.id,
        currency: 'TRY',
        code: 'FX_CLAIM_CONVERTED',
        message:
          `${bucket.amount} ${bucket.currency} asıl alacak ${plan.rateText} ile ${converted.amount} TL sayıldı (kaynak: ${plan.rateSource}).` +
          (interest > 0 ? ` Takip gününe kadar işleyen ${interest} ${bucket.currency} faiz aynı kurla çevrildi.` : '') +
          ' Bundan sonra döviz faizi (3095 s.K. m.4/a) işletilmedi; Türk Lirası faizi uygulandı.',
      });
    }
    return out;
  }

  /**
   * D1 — anaparasız dosyada TEK kalemin açıklayıcı faizi (owner GO-COMPLETE 13.11.2026). Uygun değilse neden kodlu sonuç;
   * uygunsa yalnız bellekte kurulan faiz matrahı kovasıyla mevcut motor (ödemesiz, takip tarihi ile öncesi / sonrası ayrımı).
   * Oran kapsamı eksikse motor ÇALIŞTIRILMAZ (komşu oran ya da sıfır yok); motor hatası "hesaplanamadı" olur.
   */
  private async computePrincipalFreeInterest(
    caseId: string,
    tenantId: string,
    item: PrincipalFreeInterestItem,
    asOfDate: string,
    enforcementDate: string | null,
    finalizationDays: readonly string[],
    now: string,
    readContext?: Prisma.TransactionClient,
  ): Promise<PrincipalFreeInterestResult> {
    const resolved = resolvePrincipalFreeInterestBucket(item, { enforcementProceedingDate: enforcementDate, asOfDate, finalizationDays });
    if ('result' in resolved) return resolved.result;
    const { bucket } = resolved;
    if (unsupportedReasonOf(bucket)) return failedPrincipalFreeInterest(item, bucket, 'UNSUPPORTED_INTEREST_TYPE');
    const rates = await this.gatherRates(tenantId, [bucket], asOfDate, readContext);
    if (findUncoveredRateBuckets([bucket], rates, asOfDate).length > 0) {
      return failedPrincipalFreeInterest(item, bucket, uncoveredReason(bucket) !== 'RATE_COVERAGE_MISSING' ? 'CURRENCY_UNSUPPORTED' : 'RATE_COVERAGE_MISSING');
    }
    try {
      const result = this.engine.computeBalance(
        {
          caseId,
          claimBuckets: [bucket],
          payments: [],
          asOfDate,
          enforcementDate: enforcementDate ?? undefined,
          mode: CalculationMode.PREVIEW,
          options: DEFAULT_OPTIONS,
        },
        rates,
        now,
        DEFAULT_INTERPRETATION_PROFILE_ID,
      );
      return computedPrincipalFreeInterest(item, bucket, result);
    } catch (e) {
      if (e instanceof InterestEngineError) return failedPrincipalFreeInterest(item, bucket, 'ENGINE_ERROR');
      throw e;
    }
  }

  /**
   * Değişken bucket'lar için RateProvider'dan fetch + fixed-rate bucket'lar için SENTETİK CONTRACT
   * RateEntry (Q3: policy-gate coverage; segment-builder yine bucket.fixedRate kullanır).
   */
  /**
   * RateProvider RateEntry (sourceId/sourceName/publishedAt) → motor RateEntry (source/versionHash/createdAt). Hesapta yalnız
   * tür, geçerlilik ve oran kullanılır.
   */
  private async fetchRates(options: Parameters<RateProviderService['getRatesForPeriod']>[0], readContext?: Prisma.TransactionClient): Promise<RateEntry[]> {
    const rates = readContext
      ? await this.rateProvider.getRatesForPeriodInTransaction(options, readContext)
      : await this.rateProvider.getRatesForPeriod(options);
    return rates.map(toEntityRate);
  }

  /**
   * Oransız dönem, alacağın aslı, masrafı / fer'isi ve faizi o güne kadar tamamen ödenmişse bakiyeyi etkilemez: kovanın faizi ilk oransız günde
   * bitirilir. Ödenmemiş en küçük tutar varsa kova değişmez ve hesap oran eksikliğiyle durur.
   */
  private endPaidBeforeRateGap(
    caseId: string,
    buckets: ClaimBucket[],
    payments: Payment[],
    rates: RateEntry[],
    asOfDate: string,
    now: string,
  ): ClaimBucket[] {
    const firstGap = new Map(findUncoveredRateBuckets(buckets, rates, asOfDate).map((row) => [row.claimItemId, row.gaps[0].from] as [string, string]));
    if (firstGap.size === 0 || payments.length === 0) return buckets;
    const gapDay = [...firstGap.values()].sort()[0];
    // Oran boşluğundan önceki durum; boşluk günündeki ödeme o günün faizini kapatmış sayılmaz
    const before = buckets.filter((bucket) => accrualPeriodOf(bucket, asOfDate).start < gapDay || bucket.nonAccruing);
    const paid = payments.filter((payment) => payment.date < gapDay);
    if (before.length !== buckets.length || paid.length === 0) return buckets;
    const states = this.engine.computeBalance(
      { caseId, claimBuckets: before, payments: paid, asOfDate: gapDay, mode: CalculationMode.PREVIEW, options: DEFAULT_OPTIONS },
      rates, now, DEFAULT_INTERPRETATION_PROFILE_ID,
    ).finalDebtStates ?? [];
    const closed = (id: string) => states.some((state) => state.claimId === id
      && [state.principal, state.accruedInterest, ...Object.values(state.costs), ...Object.values(state.ancillaries)].every((left) => !left));
    return buckets.map((bucket) => (firstGap.has(bucket.id) && closed(bucket.id) ? { ...bucket, endDate: gapDay } : bucket));
  }

  private async gatherRates(
    tenantId: string,
    buckets: ClaimBucket[],
    asOfDate: string,
    readContext?: Prisma.TransactionClient,
  ): Promise<RateEntry[]> {
    const requirements = deriveRateRequirements(buckets, asOfDate);
    const fetched: RateEntry[] = [];
    for (const r of requirements) {
      const options = {
        interestType: r.interestType,
        startDate: r.startDate,
        endDate: r.endDate,
        currency: r.currency,
        tenantId,
      };
      fetched.push(...(await this.fetchRates(options, readContext)));
    }

    const synthetic: RateEntry[] = buckets
      .filter((b) => b.fixedRate !== undefined)
      .map((b) => ({
        id: `FIXED_${b.id}`,
        interestType: b.interestType,
        validFrom: b.startDate,
        validTo: asOfDate,
        annualRate: b.fixedRate as number,
        source: RateSourceType.CONTRACT,
        versionHash: `fixed-${b.id}`,
        createdAt: new Date().toISOString(),
      }));

    return [...fetched, ...synthetic];
  }
}
