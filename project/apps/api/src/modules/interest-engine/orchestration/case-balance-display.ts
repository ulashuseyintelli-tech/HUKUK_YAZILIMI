/**
 * BALANCE-DISPLAY PR-1: computeCaseBalance (CaseBalanceResult) → panel-facing CaseBalanceDisplay DTO.
 *
 * Amaç: stabil UI sözleşmesi; ham engine shape'i panelden SIZMASIN. SAF (side-effect yok), ADDITIVE.
 *
 * KIRMIZI ÇİZGİ — UYDURMA YOK: yalnız engine çıktısında DOĞRULANMIŞ alanlar map'lenir.
 *  - `interest`        = CalculationResult.totalInterest  → BRÜT işlemiş faiz (segment'lerden; ödeme tahsisinden BAĞIMSIZ).
 *  - `claimRemaining`  = `claimRemainingOf(result)`        → ödeme TAHSİSİ sonrası NET kalan anapara+faiz (masraf / fer'i hariç).
 *  - `costs`/`ancillaries` = Σ CaseBalanceResult.projections.costs / .ancillaries (ödemeden ÖNCEKİ kayıtlı tutarlar).
 *  - `collected`       = best-effort: ödeme-bazında dedup Σ allocations.paymentAmount (ödeme yoksa 0).
 *  Standalone "kalan anapara" (PRICIPAL bucket) satırı yalnız CalculationResult.finalDebtStates VARSA
 *  üretilir (computeBalance() bunu claim/allocation state'inden zaten dolduruyor — bkz. finalDebtStatesPresent
 *  aşağıda); alan boşsa (örn. 0-bucket currency grubu) uydurma principal ÜRETİLMEZ. `totalDue − totalInterest`
 *  hâlâ GÜVENSİZ (farklı baz: net totalDue vs brüt faiz) → o yol hiç kullanılmaz.
 */

import { AncillaryType } from '../types/domain.types';
import { isSupportedCurrency } from '../types/common.types';
import type { CalculationResult, FinalDebtState } from '../types/calculation.types';
import type { CaseBalanceResult } from './case-balance.service';
import type { CaseBalanceFeeProjection } from './case-balance-fee-projection';
import {
  buildCaseBalanceSnapshotReadiness,
  type CaseBalanceSnapshotReadiness,
} from './case-balance-snapshot-readiness';
import {
  buildCaseBalanceExplainability,
  type CaseBalanceExplainabilityTrace,
  type NonOfficialCaseBalanceSnapshot,
} from './case-balance-explainability';

export interface CaseBalanceDisplayCurrency {
  currency: string;
  /** Allocation-oncesi principal evidence; per-currency ve conversion uygulanmadan tasinir. */
  grossPrincipal: number;
  /** Allocation-sonrasi principal; finalDebtStates yoksa null, turetilmis fallback yoktur. */
  remainingPrincipal: number | null;
  /**
   * BRÜT işlemiş faiz (totalInterest; ödeme tahsisinden bağımsız). K3-L D2-b1: simüle edilmeyen anaparalı satırda
   * (INTEREST_UNRESOLVED / NON_ACCRUING_NOT_SIMULATED) null — faiz BİLİNMİYOR, 0 gösterilmez.
   */
  interest: number | null;
  /** Takip oncesi brut faiz; hesaplama sonucu yoksa null. */
  preEnforcementInterest: number | null;
  /** Takip sonrasi brut faiz; hesaplama sonucu yoksa null. */
  postEnforcementInterest: number | null;
  /** NET kalan alacak (anapara+faiz, ödeme tahsisi sonrası, claim-only) = totalDue. K3-L D2-b1: aynı satırlarda null. */
  claimRemaining: number | null;
  /** Best-effort tahsilat: ödeme-bazında dedup Σ allocations.paymentAmount (ödeme yoksa 0). */
  collected: number;
  /** Bu currency grubu hesaplanmadıysa (0-bucket / engine error). */
  skipped: boolean;
  skippedReason: string | null;
  /** K3-L D2-b1: bu para biriminde motora girmeyen anapara (açık faizsiz / faizi çözülemeyen); yalnız > 0 iken. */
  unsimulatedPrincipal?: number;
}

export type BalanceDisplayAuthority =
  | 'CANONICAL_CANDIDATE'
  | 'LEGACY_DISPLAY'
  | 'SHADOW_ONLY'
  | 'UNSAFE_FOR_PRIMARY_DISPLAY';

export type BalanceDisplayBucketCode =
  | 'EXPENSE'
  | 'ACCRUED_INTEREST'
  | 'ATTORNEY_FEE'
  | 'OTHER_ANCILLARY'
  | 'PRINCIPAL'
  | 'HELD_OVERPAYMENT';

export type BalanceDisplayBucketSource =
  | 'COMPUTE_BALANCE_GROSS'
  | 'COMPUTE_BALANCE_FINAL_DEBT_STATE'
  | 'CASE_LEVEL_PROJECTION'
  | 'OVERPAYMENT_PROJECTION'
  | 'UNAVAILABLE';

export type BalanceDisplayDiagnosticCode =
  | 'NO_BUCKETS'
  | 'REVERSAL_INTEGRITY_INVALID'
  | 'ZERO_OR_NEGATIVE_PAYMENT'
  | 'ENGINE_ERROR'
  | 'CASE_BALANCE_UNAVAILABLE'
  | 'CURRENCY_MISSING'
  | 'CURRENCY_UNSUPPORTED'
  | 'CURRENCY_MISMATCH'
  | 'REVERSAL_CURRENCY_MISMATCH'
  | 'LEGACY_CALCULATION_SUMMARY_LIVE'
  | 'FINAL_DEBT_STATES_MISSING'
  | 'FINAL_DEBT_STATES_CURRENCY_MISMATCH'
  | 'CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY'
  | 'INTEREST_STUB_OR_EMPTY'
  | 'OVERPAYMENT_HELD_NOT_DISPLAYED'
  | 'OVERPAYMENT_BLOCKED'
  | 'RESTRICTED_PAYMENT_DISPLAY_UNSAFE'
  | 'NAFAKA_PRINCIPAL_DISPLAY_RISK'
  | 'MULTI_CURRENCY_DISPLAY_UNSAFE'
  | 'INTEREST_UNRESOLVED'
  | 'NON_ACCRUING_NOT_SIMULATED'
  /**
   * Anaparasız dosya (yalnız masraf / fer'i): kaynak kalem tutarları görünür, faiz hesaplanmadı (sıfır SAYILMAZ),
   * nihai bakiye ve üst toplamlar üretilmez.
   */
  | 'NO_PRINCIPAL_BASIS'
  /** K3-L TK-3: hesap tarihinden sonra tarihli ödemeler bu bakiyeye girmedi (bilgi; kayıt değişmedi). */
  | 'PAYMENTS_AFTER_AS_OF_EXCLUDED'
  /** K3-L KP-3 / TK-7: talep edilmiş işlemiş faiz kaydı var ve mevcut hesaba DAHİL EDİLMEDİ (toplama eklenmedi). */
  | 'CLAIMED_INTEREST_NOT_INCLUDED'
  /**
   * K3-L KP-7: borca uygulanmayan ödeme var ve dosyada masraf/fer'i var — kanonik mahsup masraf ve fer'iyi henüz
   * içermediği için (TK-6) bu tutarın bir kısmı kurala göre masraf/fer'iye ait olabilir.
   */
  | 'UNAPPLIED_MAY_BELONG_TO_COSTS'
  /**
   * K3-L KP-2: en az bir kalem faiz türünü dosya düzeyinden (YASAL) aldı; dosya türü açıkça seçilmemiş ya da kaynağı
   * doğrulanamıyor. Hesap sürer (engel değil); tür geçersiz sayılmaz.
   */
  | 'CASE_INTEREST_TYPE_UNCONFIRMED';

export interface BalanceDisplayBucket {
  code: BalanceDisplayBucketCode;
  currency: string;
  /**
   * null = bu contract bu kovayi guvenilir authority olarak uretemiyor.
   * Ornek: finalDebtStates tasinmadigi icin PRINCIPAL ayrica uretilmez.
   */
  amount: number | null;
  displayable: boolean;
  source: BalanceDisplayBucketSource;
  diagnosticCodes?: BalanceDisplayDiagnosticCode[];
}

export interface BalanceDisplayTotals {
  /**
   * ALC-AUTH-3B (2026-07-04): pre-payment/gross toplam borç = grossPrincipal (assembler'ın
   * ALLOCATION-ÖNCESİ `ClaimBucket.amount` toplamı, `CaseBalanceCurrencyResult.grossPrincipal`)
   * + gross accrued interest (ödeme tahsisinden bağımsız) + costs + ancillaries. singleCurrency
   * değilse (MULTI/UNKNOWN) veya bileşenlerden biri hesaplanamıyorsa null (uydurma toplam yok).
   *
   * ⚠️ ClaimItem VERİSİNE BAĞIMLIDIR: costs/ancillaries yalnız case'te GERÇEK COST/ANCILLARY-
   * tipi ClaimItem varsa dolar (bkz. ALC-P0-3D DATA_GAP). Masraf/vekalet ClaimItem'ı olmayan
   * case'lerde bu toplam yalnız anapara+faizi doğru yansıtır, masraf/vekalet EKSİK kalır —
   * bu contract'ın bilinen, ayrı bir sınırıdır (DATA_GAP'i ÇÖZMEZ, yalnız plumbing'i tamamlar).
   */
  totalDebtAmount: number | null;
  /**
   * ALC-AUTH-1A/1B (2026-07-04): bu alan yalnız BORCA FİİLEN TAHSİS EDİLMİŞ tutardır
   * (allocation-engine'in `allocations` step'lerinde göründüğü kadarıyla), "dosyaya
   * gelen toplam para" DEĞİLDİR. Borç tamamen kapandıktan sonra gelen bir ödeme hiçbir
   * kategoriye tahsis edilemediği için burada GÖRÜNMEZ — o tutar `heldOverpaymentAmount`'ta
   * ayrıca yer alır (bkz. `allocatedPaidAmount`/`grossReceivedAmount`, aynı anlam açık
   * isimle tekrarlanır).
   * K3-L TK-5 (owner KP-7, 2026-10-01): DEĞER bu tanıma getirildi = Σ allocations[].allocations[].amountAllocated
   * (önceden tahsis adımı olan ödemelerin YÜZ değeriydi; kısmi fazla ödemede bekletilen kalan da sayılıyordu).
   * Anlam DEĞİŞMEDİ; değer anlamla hizalandı. "Toplam tahsilat" bu alan DEĞİL → `grossReceivedAmount` / `receipts`.
   */
  totalPaidAmount: number | null;
  outstandingAmount: number | null;
  /**
   * ALC-AUTH-1A/1B: borç kapandıktan sonra gelen, hiçbir kategoriye tahsis edilemeyen
   * (allocation step üretmeyen) ödeme tutarı — ayrı, bağımsız `CollectionOverpayment`
   * kaydından okunur (allocation-engine çıktısından TÜRETİLMEZ).
   */
  heldOverpaymentAmount: number | null;
  blockedOverpaymentAmount?: number | null;
  /**
   * ALC-AUTH-1B: `totalPaidAmount` ile AYNI değer, yalnız isim belirsizliğini gidermek
   * için eklendi — "borca fiilen tahsis edilen tutar." `totalPaidAmount` geriye dönük
   * uyumluluk için korunuyor; yeni tüketiciler bu alanı tercih etmeli.
   * K3-L TK-5: değer = `receipts.appliedToDebtAmount` (bkz. `totalPaidAmount`).
   */
  allocatedPaidAmount: number | null;
  /**
   * ALC-AUTH-1B: dosyaya GERÇEKTEN gelen toplam para (avukatın "dosyaya X TL geldi" dediği rakam).
   * Currency güvenli değilse (MULTI/UNKNOWN) veya bileşenlerden biri null'sa null döner (uydurma toplam yok).
   * K3-L KP-7 (owner kararı 2026-10-01): "Toplam tahsilat" = bu alan = `receipts.receivedAmount` — hesap tarihine kadar
   * (tarihi ≤ asOfDate), ters kayıt netleşmesinden (ADR-014 MUST-6) sonraki ödemelerin yüz değeri + mahsubu bekletilen
   * tahsilat (K3-L D1: borçtan DÜŞÜLMEZ, ayrı satırdır). REC-ALLOC-008: = Σ uygulanan + bekletilen kalan. Fazla ödeme
   * kalanı ödemenin yüz değerinin İÇİNDEDİR, ikinci kez eklenmez (TK-4).
   */
  grossReceivedAmount: number | null;
}

/**
 * K3-L KP-7 (owner kararı 2026-10-01) — tahsilat gösterimi; hesap tarihi kapsamlı, tek para birimli.
 * UI etiketleri: "Toplam tahsilat" = receivedAmount · "Borca uygulanan" = appliedToDebtAmount ·
 * "Dağıtım bekleyen" = notAppliedAmount. Aynı para iki kez sayılmaz: receivedAmount = appliedToDebtAmount + notAppliedAmount.
 * "Dağıtım bekleyen" burada BORCA UYGULANMAMIŞ tutardır; müvekkil dağıtımı (client-settlement pendingDistribution)
 * DEĞİLDİR. Resmî (kalıcı) mahsup kaydı bu blokta yeniden yazılmaz; borca uygulanan kanonik simülasyondur.
 */
export interface BalanceDisplayReceipts {
  currency: string;
  /** Tarih kapsamı: tarihi ≤ asOfDate olan net ödemeler ve mahsubu bekletilen tahsilatlar. */
  asOfDate: string;
  scope: 'ON_OR_BEFORE_AS_OF_DATE';
  /** Toplam tahsilat: dosyaya fiilen giren, ters kayıtla netleşmiş para = paymentAmount + allocationHeldAmount. */
  receivedAmount: number;
  /** Toplam tahsilatın ödeme kısmı (defter ya da tahsilat kaydının yüz değeri). */
  paymentAmount: number;
  /** K3-L D1: mahsubu bekletilen tahsilat — borçtan düşülmez, dağıtıma kapalı; ayrı satır olarak gösterilir. */
  allocationHeldAmount: number;
  /** Borca uygulanan: kanonik TBK 100 simülasyonunda borca tahsis edilen (Σ amountAllocated); sonuç yoksa null. */
  appliedToDebtAmount: number | null;
  /** Ödemenin borca uygulanmayan kısmı = paymentAmount − appliedToDebtAmount; uygulanan bilinmiyorsa null. */
  unappliedPaymentAmount: number | null;
  /** Dağıtım bekleyen = allocationHeldAmount + unappliedPaymentAmount; uygulanan bilinmiyorsa null. */
  notAppliedAmount: number | null;
  /** Hesap tarihinden sonra tarihli olduğu için bu toplamlara girmeyen ödeme + bekletilen tahsilat (kayıt değişmedi). */
  afterAsOfExcludedAmount: number;
  /** Borca uygulanan hangi bölümlere tahsisi kapsar: masraf, fer'i, faiz ve anapara (TBK 100 sırası). */
  appliedScope: 'COSTS_INTEREST_AND_PRINCIPAL';
  /** appliedToDebtAmount null ise neden (ör. INTEREST_UNRESOLVED, ENGINE_ERROR, NO_BUCKETS). */
  appliedUnavailableReason?: string;
}

/**
 * K3-L KP-3 / TK-7 (owner kararı 2026-10-01, ilk aşama): talep edilmiş işlemiş faiz kaydı — varlığı, tutarı ve mevcut
 * hesaba DAHİL EDİLMEDİĞİ açıkça gösterilir. Hiçbir toplama eklenmez (aynı faiz talepte ve yeniden hesapta iki kez
 * toplanmaz); muhasebeleştirme (ayrı faiz kovası) ayrı tasarım/karardır.
 */
export interface BalanceDisplayClaimedInterest {
  includedInCalculation: false;
  reasonCode: 'CLAIMED_INTEREST_EXCLUDED_FROM_CANONICAL';
  amountByCurrency: Record<string, number>;
  items: Array<{ claimItemId: string; itemType: string; amount: number; currency: string }>;
}

/** Hesaba kayıtlı tutarıyla GİREN takip öncesi işlemiş faiz; faiz toplamının içindedir, ayrıca eklenmez. */
export interface BalanceDisplayRecordedInterest {
  includedInCalculation: true;
  amountByCurrency: Record<string, number>;
  items: Array<{ claimItemId: string; itemType: string; amount: number; currency: string }>;
}

export interface BalanceDisplayDiagnostic {
  code: BalanceDisplayDiagnosticCode;
  severity: 'INFO' | 'WARNING' | 'BLOCKER';
  message: string;
  details?: Record<string, unknown>;
}

export interface BalanceDisplayUnsafeSource {
  code: BalanceDisplayDiagnosticCode;
  source: string;
  reason: string;
}

export interface BalanceDisplayProvenance {
  computeBalanceUsed: boolean;
  legacyCalculationSummaryUsed: boolean;
  claimItemCollectedAmountUsedAsAuthority: boolean;
  finalDebtStatesAvailable: boolean;
  overpaymentProjectionUsed: boolean;
  blockedOverpaymentDiagnosticsUsed: boolean;
  feeProjectionSourceUsed: boolean;
  feeProjectionAuthorityPromoted: false;
}

export interface CaseBalanceDisplay {
  tenantId: string;
  caseId: string;
  currency: string;
  authority: BalanceDisplayAuthority;
  generatedAt: string;
  sourceVersion: string;
  asOfDate: string;
  source: CaseBalanceResult['source'];
  status: 'OK' | 'UNAVAILABLE';
  /** ADR-014 PR-8a: official/persisted snapshot bu katmanda uretilmez. */
  snapshotAvailable: false;
  /** Read-only, fail-closed snapshot/readiness sinyali; authority URETMEZ. */
  readiness: CaseBalanceSnapshotReadiness;
  /** ADR-014 PR-8b: mevcut canonical sonucu aciklayan, authority uretmeyen allocation trace. */
  trace: CaseBalanceExplainabilityTrace;
  /** Ephemeral read-model; official snapshot, persistence veya hash/lifecycle authority DEGILDIR. */
  nonOfficialSnapshot: NonOfficialCaseBalanceSnapshot;
  /** Masraf projeksiyonu (CASE-level; currency-split DEĞİL) = Σ projections.costs. */
  costs: number;
  /** Fer'i / yan-alacak projeksiyonu (CASE-level) = Σ projections.ancillaries. */
  ancillaries: number;
  /** ADR-014 PR-7: legal totals/authority'den ayrı, fail-closed fee projection contract. */
  feeProjection: CaseBalanceFeeProjection;
  currencies: CaseBalanceDisplayCurrency[];
  buckets: BalanceDisplayBucket[];
  totals: BalanceDisplayTotals;
  /**
   * K3-L KP-7: tahsilat gösterimi (Toplam tahsilat / Borca uygulanan / Dağıtım bekleyen). Durum UNAVAILABLE iken de
   * bilinen tutarlar görünür kalır; ters kayıt bütünlüğü bozuksa, para birimi tekil/destekli değilse ya da sıfır/negatif
   * ödeme varsa null (`receiptsUnavailableReason`).
   */
  receipts: BalanceDisplayReceipts | null;
  receiptsUnavailableReason?: string;
  /** K3-L KP-3 / TK-7: talep edilmiş işlemiş faiz kaydı (yalnız varsa yazılır; hesaba dahil DEĞİL). */
  claimedInterest?: BalanceDisplayClaimedInterest;
  recordedInterest?: BalanceDisplayRecordedInterest;
  diagnostics: BalanceDisplayDiagnostic[];
  unsafeSources?: BalanceDisplayUnsafeSource[];
  provenance: BalanceDisplayProvenance;
  /** Dürüstlük/limit notları (panel sözleşmesi netliği). */
  notes: string[];
  unavailableReason?: string;
}

export interface ToCaseBalanceDisplayInput {
  tenantId: string;
  caseId: string;
  balance: CaseBalanceResult;
  generatedAt?: string;
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

const sumRecord = (rec: Partial<Record<string, number>> | undefined): number => {
  if (!rec) return 0;
  let total = 0;
  for (const v of Object.values(rec)) total += v ?? 0;
  return total;
};

const valueOfRecord = (rec: Partial<Record<string, number>> | undefined, key: string): number => {
  if (!rec) return 0;
  return rec[key] ?? 0;
};

function remainingPrincipalForCurrency(
  result: CaseBalanceResult['currencyResults'][number]['result'],
  currency: string,
): number | null {
  if (result == null) return null;
  const states = (result.finalDebtStates ?? []).filter((state) => state.currency === currency);
  if (states.length === 0) return null;
  return round2(states.reduce((sum, state) => sum + state.principal, 0));
}

const DISPLAY_NOTES: string[] = [
  'interest = BRÜT işlemiş faiz (totalInterest); claimRemaining = ödeme tahsisi sonrası NET kalan alacak (totalDue) — farklı baz.',
  'Standalone kalan-anapara satırı yalnız CalculationResult.finalDebtStates varsa gösterilir; yoksa uydurma principal yoktur.',
  "costs/ancillaries CASE-level projeksiyon; currency-split DEĞİL.",
  'collected = best-effort (ödeme-bazında dedup Σ allocations.paymentAmount).',
  'receipts: Toplam tahsilat = Borca uygulanan + Dağıtım bekleyen; hesap tarihine kadar; Dağıtım bekleyen = borca uygulanmamış tutar (müvekkil dağıtımı DEĞİL).',
];

const toCents = (n: number): number => Math.round((n + Number.EPSILON) * 100);
const fromCents = (cents: number): number => cents / 100;

/**
 * K3-L KP-7: tahsilat bloğu (saf). Toplam tahsilat = kapsam içi net ödemeler (ters kayıt netleşmesi sonrası, tarihi ≤
 * asOfDate) + kapsam içi mahsubu bekletilen tahsilat. Borca uygulanan = o para biriminin kanonik sonucundaki
 * Σ amountAllocated. Kuruş tamsayısıyla toplanır → receivedAmount = appliedToDebtAmount + notAppliedAmount TAM eşittir.
 * Fail-closed: netleşme bütünlüğü bozuk, sıfır/negatif ödeme, tekil olmayan ya da desteklenmeyen para birimi,
 * tarihi bilinmeyen bekletme → null + neden. Uygulanan bilinmiyorsa (motor çalışmadı) yalnız uygulanan/dağıtım null.
 */
function buildReceipts(
  balance: CaseBalanceResult,
  displayCurrency: string,
): { receipts: BalanceDisplayReceipts | null; unavailableReason?: string } {
  const fatalCodes = new Set((balance.diagnostics?.fatal ?? []).map((diagnostic) => diagnostic.code));
  for (const code of ['CASE_NOT_FOUND', 'REVERSAL_INTEGRITY_INVALID']) {
    if (fatalCodes.has(code)) return { receipts: null, unavailableReason: code };
  }
  if ((balance.diagnostics?.payments ?? []).some((diagnostic) => diagnostic.code === 'ZERO_OR_NEGATIVE_PAYMENT')) {
    return { receipts: null, unavailableReason: 'ZERO_OR_NEGATIVE_PAYMENT' };
  }
  // Ödeme kümesi açıkça taşınmadıysa tahsis adımlarından TÜRETİLMEZ: tahsis almayan ödeme (borç kapandıktan sonra gelen)
  // görünmez kalırdı (TK-4 dersi).
  if (balance.paymentsInScope === undefined) return { receipts: null, unavailableReason: 'PAYMENT_SCOPE_UNAVAILABLE' };
  const asOfDate = balance.asOfDate;
  const inScope = balance.paymentsInScope;
  const afterAsOf = balance.paymentsAfterAsOf ?? [];
  const holds = balance.allocationHolds ?? [];
  if (holds.some((hold) => hold.collectionDate == null)) {
    return { receipts: null, unavailableReason: 'ALLOCATION_HOLD_DATE_UNKNOWN' };
  }

  const currencies = new Set<string>([
    ...inScope.map((payment) => payment.currency),
    ...afterAsOf.map((payment) => payment.currency),
    ...holds.map((hold) => hold.currency),
  ]);
  if (currencies.size > 1) return { receipts: null, unavailableReason: 'MULTI_CURRENCY' };
  const currency = currencies.size === 1 ? [...currencies][0] : displayCurrency;
  if (!isSupportedCurrency(currency)) {
    return {
      receipts: null,
      unavailableReason: currency === 'MULTI' ? 'MULTI_CURRENCY' : currency === 'UNKNOWN' ? 'CURRENCY_UNKNOWN' : 'CURRENCY_UNSUPPORTED',
    };
  }

  const holdInScope = (hold: { collectionDate?: string | null }): boolean => (hold.collectionDate as string) <= asOfDate;
  const paymentCents = inScope.reduce((sum, payment) => sum + toCents(payment.amount), 0);
  const heldCents = holds.filter(holdInScope).reduce((sum, hold) => sum + toCents(hold.amount), 0);
  const afterAsOfCents = afterAsOf.reduce((sum, payment) => sum + toCents(payment.amount), 0)
    + holds.filter((hold) => !holdInScope(hold)).reduce((sum, hold) => sum + toCents(hold.amount), 0);

  let appliedCents: number | null = 0;
  let appliedUnavailableReason: string | undefined;
  if (paymentCents > 0) {
    const row = (balance.currencyResults ?? []).find((result) => result.currency === currency);
    if (row?.result == null) {
      appliedCents = null;
      appliedUnavailableReason = row?.skippedReason ?? 'NO_CALCULATION_RESULT';
    } else {
      appliedCents = (row.result.allocations ?? []).reduce(
        (sum, step) => sum + (step.allocations ?? []).reduce((inner, category) => inner + toCents(category.amountAllocated), 0),
        0,
      );
      if (appliedCents > paymentCents) {
        appliedCents = null;
        appliedUnavailableReason = 'APPLIED_EXCEEDS_PAYMENTS';
      }
    }
  }
  const unappliedCents = appliedCents == null ? null : paymentCents - appliedCents;
  return {
    receipts: {
      currency,
      asOfDate,
      scope: 'ON_OR_BEFORE_AS_OF_DATE',
      receivedAmount: fromCents(paymentCents + heldCents),
      paymentAmount: fromCents(paymentCents),
      allocationHeldAmount: fromCents(heldCents),
      appliedToDebtAmount: appliedCents == null ? null : fromCents(appliedCents),
      unappliedPaymentAmount: unappliedCents == null ? null : fromCents(unappliedCents),
      notAppliedAmount: unappliedCents == null ? null : fromCents(heldCents + unappliedCents),
      afterAsOfExcludedAmount: fromCents(afterAsOfCents),
      appliedScope: 'COSTS_INTEREST_AND_PRINCIPAL',
      ...(appliedUnavailableReason ? { appliedUnavailableReason } : {}),
    },
  };
}

/**
 * Ödemeden sonra kalan anapara + faiz. `totalDue` masraf ve fer'iyi de içerir; masraf toplamını ayrıca ekleyen görünüm bu
 * değeri kullanır, aynı tutar iki kez toplanmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - toCaseBalanceDisplay() → currencies[].claimRemaining
 * - CaseService.getCalculationSummary() → gölge karşılaştırma
 * </remarks>
 */
export function claimRemainingOf(result: Pick<CalculationResult, 'finalDebtStates' | 'totalDue'>): number {
  const feeCents = (result.finalDebtStates ?? []).reduce(
    (sum, state) => [...Object.values(state.costs ?? {}), ...Object.values(state.ancillaries ?? {})].reduce((inner, value) => inner + toCents(value), sum),
    0,
  );
  return fromCents(toCents(result.totalDue) - feeCents);
}

/** K3-L KP-3 / TK-7: talep edilmiş işlemiş faiz bloğu (yalnız kayıt varsa). */
function buildClaimedInterest(balance: CaseBalanceResult): BalanceDisplayClaimedInterest | undefined {
  const block = interestItemsBlock(balance.claimedInterestItems);
  return block && { includedInCalculation: false, reasonCode: 'CLAIMED_INTEREST_EXCLUDED_FROM_CANONICAL', ...block };
}

function interestItemsBlock(
  items: ReadonlyArray<{ claimItemId: string; itemType: string; amount: number; currency: string }> = [],
): Pick<BalanceDisplayRecordedInterest, 'amountByCurrency' | 'items'> | undefined {
  if (items.length === 0) return undefined;
  const amountByCurrency: Record<string, number> = {};
  for (const item of items) amountByCurrency[item.currency] = round2((amountByCurrency[item.currency] ?? 0) + item.amount);
  return {
    amountByCurrency,
    items: items.map((item) => ({ claimItemId: item.claimItemId, itemType: item.itemType, amount: round2(item.amount), currency: item.currency })),
  };
}

/** Ödeme-bazında (paymentId) dedup edilmiş toplam tahsilat. allocations yoksa 0. */
function sumCollected(allocations: { paymentId: string; paymentAmount: number }[] | undefined): number {
  if (!allocations || allocations.length === 0) return 0;
  const seen = new Set<string>();
  let total = 0;
  for (const step of allocations) {
    if (!seen.has(step.paymentId)) {
      seen.add(step.paymentId);
      total += step.paymentAmount;
    }
  }
  return total;
}

function inferDisplayCurrency(balance: CaseBalanceResult): string {
  const currencies = new Set<string>();
  for (const cr of balance.currencyResults ?? []) {
    if (cr.currency) currencies.add(cr.currency);
  }
  for (const row of balance.overpayments?.held ?? []) {
    if (row.currency) currencies.add(row.currency);
  }
  for (const row of balance.overpayments?.blocked ?? []) {
    if (row.currency) currencies.add(row.currency);
  }
  if (currencies.size === 0) return 'UNKNOWN';
  if (currencies.size === 1) return [...currencies][0];
  return 'MULTI';
}

function sourceVersion(balance: CaseBalanceResult): string {
  const versions = new Set<string>();
  for (const cr of balance.currencyResults ?? []) {
    const version = cr.result?.engineVersion;
    if (version) versions.add(version);
  }
  if (versions.size === 0) return 'computeBalance:no-result';
  if (versions.size === 1) return `computeBalance:${[...versions][0]}`;
  return 'computeBalance:mixed';
}

function hasInterestEvidence(balance: CaseBalanceResult): boolean {
  return (balance.currencyResults ?? []).some((cr) => {
    const totalInterest = cr.result?.totalInterest ?? 0;
    const segmentCount = cr.result?.segments?.length ?? 0;
    return totalInterest > 0 || segmentCount > 0;
  });
}

function finalDebtStates(balance: CaseBalanceResult): FinalDebtState[] {
  return (balance.currencyResults ?? []).flatMap((cr) => cr.result?.finalDebtStates ?? []);
}

function finalDebtPrincipal(balance: CaseBalanceResult, currency: string): number | null {
  const states = finalDebtStates(balance).filter((state) => state.currency === currency);
  if (states.length === 0) return null;
  return round2(states.reduce((sum, state) => sum + state.principal, 0));
}

function hasFinalDebtStateCurrencyMismatch(balance: CaseBalanceResult, currency: string): boolean {
  const states = finalDebtStates(balance);
  return states.length > 0 && currency !== 'MULTI' && currency !== 'UNKNOWN'
    ? states.some((state) => state.currency !== currency)
    : false;
}

function blockedReasons(balance: CaseBalanceResult): string[] {
  const reasons = new Set<string>();
  for (const row of balance.overpayments?.blocked ?? []) {
    for (const reason of row.blockedReasons ?? []) {
      if (reason.reason) reasons.add(reason.reason);
    }
  }
  return [...reasons].sort();
}

function buildDiagnostics(
  balance: CaseBalanceResult,
  currency: string,
  blockedTotal: number,
  noBucketCurrencies: string[],
  finalDebtStatesStatus: {
    present: boolean;
    currencyMismatch: boolean;
  },
): BalanceDisplayDiagnostic[] {
  const diagnostics: BalanceDisplayDiagnostic[] = [
    {
      code: 'LEGACY_CALCULATION_SUMMARY_LIVE',
      severity: 'INFO',
      message: 'Live HesapOzetiPanel halen legacy calculation-summary hattini kullanir; bu response shadow/cutover adayidir.',
    },
    {
      code: 'CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY',
      severity: 'INFO',
      message: 'ClaimItem.collectedAmount display authority olarak kullanilmiyor; tahsilat payment/ledger hattindan okunur.',
    },
  ];

  if (noBucketCurrencies.length > 0) {
    diagnostics.push({
      code: 'NO_BUCKETS',
      severity: 'BLOCKER',
      message: 'Odeme etkisi var ancak hesaplanabilir claim bucket yok; bakiye primary display authority olamaz.',
      details: { currencies: noBucketCurrencies },
    });
  }

  const fatalCodes = new Set((balance.diagnostics?.fatal ?? []).map((diagnostic) => diagnostic.code));
  if (fatalCodes.has('REVERSAL_INTEGRITY_INVALID')) {
    diagnostics.push({
      code: 'REVERSAL_INTEGRITY_INVALID',
      severity: 'BLOCKER',
      message: 'Reversal kaniti gecersiz; netting sonucu ve snapshot/readiness fail-closed kalir.',
    });
  }

  const invalidPayments = (balance.diagnostics?.payments ?? [])
    .filter((diagnostic) => diagnostic.code === 'ZERO_OR_NEGATIVE_PAYMENT')
    .sort((a, b) => a.paymentId.localeCompare(b.paymentId));
  if (invalidPayments.length > 0) {
    diagnostics.push({
      code: 'ZERO_OR_NEGATIVE_PAYMENT',
      severity: 'BLOCKER',
      message: 'Sifir veya negatif odeme canonical TBK100 tahsis kaniti olarak kullanilamaz.',
      details: {
        observations: invalidPayments.map((diagnostic) => ({
          paymentId: diagnostic.paymentId,
          ...(diagnostic.detail ? { detail: diagnostic.detail } : {}),
        })),
      },
    });
  }

  const engineErrorCurrencies = [...new Set(
    (balance.currencyResults ?? [])
      .filter((result) => result.skippedReason === 'ENGINE_ERROR')
      .map((result) => result.currency),
  )].sort();
  if (engineErrorCurrencies.length > 0) {
    diagnostics.push({
      code: 'ENGINE_ERROR',
      severity: 'BLOCKER',
      message: 'Interest-base hesaplama sonucu uretilemedi; bos veya sifir basari fallback uygulanmadi.',
      details: {
        currencies: engineErrorCurrencies,
        observations: (balance.diagnostics?.perCurrency ?? [])
          .filter((diagnostic) => engineErrorCurrencies.includes(diagnostic.currency))
          .map((diagnostic) => ({
            currency: diagnostic.currency,
            code: diagnostic.code,
            message: diagnostic.message,
          }))
          .sort((a, b) => a.currency.localeCompare(b.currency) || a.code.localeCompare(b.code)),
      },
    });
  }

  // K3-L D2-b1: simüle edilmeyen anapara açıkça, kalem kalem gösterilir (faiz bilinmiyor = null; sıfır sayılmaz)
  const unsimulated = balance.unsimulatedPrincipals ?? [];
  for (const [code, kind, message] of [
    [
      'INTEREST_UNRESOLVED',
      'UNRESOLVED',
      // K3-L TK-2: oran verisi faiz donemini kapsamayan anapara da bu tanıya düşer (reasonCode RATE_COVERAGE_MISSING / RATE_CURRENCY_UNSUPPORTED).
      // K3-L TK-9/TK-10: denetimi eksik faizsizlik beyanı (NO_INTEREST_AUDIT_INCOMPLETE) ve politika bekletmeli
      // oluşum kalemi (INTEREST_POLICY_HOLD) de bu tanıya düşer; gözlemdeki reasonCode nedeni ayırır.
      'Faiz ayari, oran verisi, faizsizlik denetimi veya politika bekletmesi nedeniyle faizi cozulemeyen anapara var; faizi sifir SAYILMADI ve bu para biriminde kismi bakiye uretilmedi.',
    ],
    [
      'NON_ACCRUING_NOT_SIMULATED',
      'NON_ACCRUING',
      'Faizsiz (NO_INTEREST) anapara kanonik hesapta henuz simule edilmiyor; bu para biriminde kismi bakiye uretilmedi.',
    ],
  ] as const) {
    const rows = unsimulated.filter((principal) => principal.kind === kind);
    if (rows.length === 0) continue;
    const amountByCurrency: Record<string, number> = {};
    for (const row of rows) amountByCurrency[row.currency] = round2((amountByCurrency[row.currency] ?? 0) + row.amount);
    diagnostics.push({
      code,
      severity: 'BLOCKER',
      message,
      details: {
        currencies: Object.keys(amountByCurrency).sort(),
        amountByCurrency,
        observations: rows.map((row) => ({
          claimItemId: row.claimItemId,
          currency: row.currency,
          amount: round2(row.amount),
          reasonCode: row.reasonCode,
          accruedInterest: null,
        })),
      },
    });
  }

  // Anaparasız dosya: kaynak kalem tutarları ve faiz durumları kalem kalem; faiz hesaplanmadı, nihai bakiye yok
  const principalFreeBasis = balance.principalFreeBasis ?? [];
  if (principalFreeBasis.length > 0) {
    diagnostics.push({
      code: 'NO_PRINCIPAL_BASIS',
      severity: 'BLOCKER',
      message:
        "Dosyada anapara kalemi yok; masraf / fer'i kalemleri kayitli kaynak tutarlariyla gosterilir. Faizleri hesaplanmadi " +
        '(sifir SAYILMADI); nihai bakiye ve ust toplamlar uretilmedi.',
      details: {
        currencies: principalFreeBasis.map((basis) => basis.currency),
        projectedAmountByCurrency: Object.fromEntries(
          principalFreeBasis.map((basis) => [basis.currency, round2(basis.projectedAmount)]),
        ),
        observations: principalFreeBasis.flatMap((basis) =>
          basis.items.map((item) => ({
            claimItemId: item.claimItemId,
            itemType: item.itemType,
            category: item.category,
            code: item.code,
            currency: basis.currency,
            amount: round2(item.amount),
            interestAccrualStatus: item.interestAccrualStatus,
            description: item.description,
            attorneyFeeBasis: item.attorneyFeeBasis ?? null,
            // D1: yalnız açıkça belirlenmiş kalemde açıklayıcı faiz; aksi halde null (sıfır SAYILMAZ). Kovalar / toplamlar null kalır.
            accruedInterest: item.interest?.status === 'COMPUTED' ? item.interest.totalInterest : null,
            interestStatus: item.interest?.status ?? null,
            interestReasonCode: item.interest?.reasonCode ?? null,
            preEnforcementInterest: item.interest?.status === 'COMPUTED' ? item.interest.preEnforcementInterest : null,
            postEnforcementInterest: item.interest?.status === 'COMPUTED' ? item.interest.postEnforcementInterest : null,
            interestStartDate: item.interest?.startDate ?? null,
            interestTypeCode: item.interest?.interestTypeCode ?? null,
            interestStartDateProvenance: item.interest?.startDateProvenance ?? null,
          }))),
      },
    });
  }

  // K3-L KP-2: dosya düzeyi YASAL türünün kaynağı doğrulanamıyor — görünür uyarı (engel DEĞİL; tür değiştirilmedi)
  const unconfirmedCaseInterest = (balance.diagnostics?.assembler ?? [])
    .filter((diagnostic) => diagnostic.code === 'CASE_INTEREST_TYPE_UNCONFIRMED');
  if (unconfirmedCaseInterest.length > 0) {
    const source = /source=([A-Z_]+)/.exec(unconfirmedCaseInterest[0].detail ?? '')?.[1] ?? 'UNKNOWN';
    diagnostics.push({
      code: 'CASE_INTEREST_TYPE_UNCONFIRMED',
      severity: 'WARNING',
      message: source === 'SYSTEM_DEFAULT'
        ? 'Dosya faiz turu acilista secilmedi; sistem varsayilani (Yasal) uygulandi. Kesin tercih sayilmaz.'
        : 'Dosya faiz turunun (Yasal) kaynagi dogrulanamadi; eski varsayilan olabilir. Gecersiz sayilmadi ve degistirilmedi.',
      details: {
        caseInterestType: 'YASAL',
        source,
        claimItemIds: [...new Set(unconfirmedCaseInterest.map((diagnostic) => diagnostic.claimItemId))].sort(),
      },
    });
  }

  // K3-L TK-3: hesap tarihinden sonraki ödemeler hesaptan çıkarıldı — görünür bilgi (engel DEĞİL; kayıt değişmedi)
  const paymentsAfterAsOf = balance.paymentsAfterAsOf ?? [];
  if (paymentsAfterAsOf.length > 0) {
    const amountByCurrency: Record<string, number> = {};
    for (const payment of paymentsAfterAsOf) {
      amountByCurrency[payment.currency] = round2((amountByCurrency[payment.currency] ?? 0) + payment.amount);
    }
    diagnostics.push({
      code: 'PAYMENTS_AFTER_AS_OF_EXCLUDED',
      severity: 'INFO',
      message: 'Hesap tarihinden sonra tarihli odemeler bu tarihin bakiyesine dahil edilmedi; odeme kayitlari degismedi.',
      details: {
        asOfDate: balance.asOfDate,
        count: paymentsAfterAsOf.length,
        amountByCurrency,
        observations: paymentsAfterAsOf.map((payment) => ({
          paymentId: payment.id,
          date: payment.date,
          amount: round2(payment.amount),
          currency: payment.currency,
        })),
      },
    });
  }

  const unclassifiedFatalCodes = [...fatalCodes]
    .filter((code) => ![
      'REVERSAL_INTEGRITY_INVALID',
      'NO_BUCKETS',
      'CURRENCY_MISSING',
      'CURRENCY_UNSUPPORTED',
      'INTEREST_UNRESOLVED',
      'NON_ACCRUING_NOT_SIMULATED',
    ].includes(code))
    .sort();
  if (unclassifiedFatalCodes.length > 0) {
    diagnostics.push({
      code: 'CASE_BALANCE_UNAVAILABLE',
      severity: 'BLOCKER',
      message: 'CaseBalance fatal diagnostic nedeniyle kullanilamaz.',
      details: { sourceCodes: unclassifiedFatalCodes },
    });
  }

  const currencyDiagnostics = balance.diagnostics?.currency ?? [];
  for (const code of ['CURRENCY_MISSING', 'CURRENCY_UNSUPPORTED', 'CURRENCY_MISMATCH'] as const) {
    const matches = currencyDiagnostics.filter((diagnostic) => diagnostic.code === code);
    if (matches.length === 0) continue;
    const message = code === 'CURRENCY_MISSING'
      ? 'Currency verisi eksik; ilgili claim/payment grubu hesaplanmadi ve primary authority uretilmedi.'
      : code === 'CURRENCY_UNSUPPORTED'
        ? 'Currency kodu canonical engine domaininde desteklenmiyor; conversion veya fallback uygulanmadi.'
        : 'Odeme currency grubu hesaplanabilir claim bucket ile eslesmiyor; cross-currency tahsis uygulanmadi.';
    diagnostics.push({
      code,
      severity: 'BLOCKER',
      message,
      details: {
        observations: matches.map((diagnostic) => ({
          currency: diagnostic.currency,
          ...(diagnostic.source ? { source: diagnostic.source } : {}),
          ...(diagnostic.sourceId ? { sourceId: diagnostic.sourceId } : {}),
          ...(diagnostic.detail ? { detail: diagnostic.detail } : {}),
        })),
      },
    });
  }

  const reversalCurrencyMismatches = (balance.diagnostics?.payments ?? [])
    .filter((diagnostic) => diagnostic.code === 'REVERSAL_CURRENCY_MISMATCH');
  if (reversalCurrencyMismatches.length > 0) {
    diagnostics.push({
      code: 'REVERSAL_CURRENCY_MISMATCH',
      severity: 'BLOCKER',
      message: 'Reversal currency, bagli payment currency ile eslesmiyor; reversal netting fail-closed durduruldu.',
      details: {
        observations: reversalCurrencyMismatches.map((diagnostic) => ({
          paymentId: diagnostic.paymentId,
          ...(diagnostic.detail ? { detail: diagnostic.detail } : {}),
        })),
      },
    });
  }

  if (!finalDebtStatesStatus.present) {
    diagnostics.push({
      code: 'FINAL_DEBT_STATES_MISSING',
      severity: 'WARNING',
      message: 'CalculationResult finalDebtStates tasimadigi icin standalone principal/outstanding kategori authority uretilmez.',
    });
  }
  if (finalDebtStatesStatus.currencyMismatch) {
    diagnostics.push({
      code: 'FINAL_DEBT_STATES_CURRENCY_MISMATCH',
      severity: 'BLOCKER',
      message: 'finalDebtStates currency bilgisi display currency ile eslesmiyor; principal bucket primary authority olamaz.',
      details: {
        displayCurrency: currency,
        finalDebtStateCurrencies: [...new Set(finalDebtStates(balance).map((state) => state.currency))].sort(),
      },
    });
  }

  if (currency === 'MULTI' || currency === 'UNKNOWN') {
    diagnostics.push({
      code: 'MULTI_CURRENCY_DISPLAY_UNSAFE',
      severity: 'WARNING',
      message: 'Top-level display currency tekil/guvenli degil; top-level toplamlar null birakildi, currency bazli satirlar dikkate alinmali.',
    });
  }

  if (!hasInterestEvidence(balance)) {
    diagnostics.push({
      code: 'INTEREST_STUB_OR_EMPTY',
      severity: 'INFO',
      message: 'Display response pozitif faiz/segment kaniti tasimiyor; bu durum sifir faiz veya bos engine sonucu olabilir.',
    });
  }

  if (blockedTotal > 0) {
    const reasons = blockedReasons(balance);
    diagnostics.push({
      code: 'OVERPAYMENT_BLOCKED',
      severity: 'WARNING',
      message: 'Borca mahsup edilemeyen overpayment denemesi diagnostic event olarak gorundu; borcu negatif yapmaz.',
      details: { blockedOverpaymentAmount: blockedTotal, reasons },
    });
    if (reasons.includes('RESTRICTED_PAYMENT_UNSUPPORTED')) {
      diagnostics.push({
        code: 'RESTRICTED_PAYMENT_DISPLAY_UNSAFE',
        severity: 'WARNING',
        message: 'Restricted/earmarked payment sinyali PaymentDesignation olmadan primary display authority olamaz.',
      });
    }
  }

  return diagnostics;
}

function buildUnsafeSources(diagnostics: BalanceDisplayDiagnostic[]): BalanceDisplayUnsafeSource[] | undefined {
  const sources: BalanceDisplayUnsafeSource[] = [];
  if (diagnostics.some((d) => d.code === 'NO_BUCKETS')) {
    sources.push({
      code: 'NO_BUCKETS',
      source: 'CaseBalanceResult.currencyResults[].skippedReason',
      reason: 'Odeme etkisi hesaplanabilir claim bucket ile eslesmedigi icin usable balance veya primary authority uretilmez.',
    });
  }
  for (const code of [
    'CURRENCY_MISSING',
    'CURRENCY_UNSUPPORTED',
    'CURRENCY_MISMATCH',
    'REVERSAL_CURRENCY_MISMATCH',
  ] as const) {
    if (!diagnostics.some((diagnostic) => diagnostic.code === code)) continue;
    sources.push({
      code,
      source: code === 'REVERSAL_CURRENCY_MISMATCH'
        ? 'CaseBalanceResult.diagnostics.payments'
        : 'CaseBalanceResult.diagnostics.currency',
      reason: 'Currency integrity blocker nedeniyle conversion, aggregation veya primary display authority uretilmez.',
    });
  }
  for (const code of ['INTEREST_UNRESOLVED', 'NON_ACCRUING_NOT_SIMULATED'] as const) {
    if (!diagnostics.some((diagnostic) => diagnostic.code === code)) continue;
    sources.push({
      code,
      source: 'CaseBalanceResult.unsimulatedPrincipals',
      reason: 'Motora girmeyen anapara nedeniyle bu para biriminde bakiye, snapshot ve primary display authority uretilmez.',
    });
  }
  if (diagnostics.some((d) => d.code === 'NO_PRINCIPAL_BASIS')) {
    sources.push({
      code: 'NO_PRINCIPAL_BASIS',
      source: 'CaseBalanceResult.principalFreeBasis',
      reason: "Anaparasiz dosyada kaynak kalem tutarlari aciklayici dokumdur; faiz hesaplanmadigi icin bakiye, snapshot ve primary display authority uretilmez.",
    });
  }
  for (const code of [
    'REVERSAL_INTEGRITY_INVALID',
    'ZERO_OR_NEGATIVE_PAYMENT',
    'ENGINE_ERROR',
    'CASE_BALANCE_UNAVAILABLE',
  ] as const) {
    if (!diagnostics.some((diagnostic) => diagnostic.code === code)) continue;
    sources.push({
      code,
      source: code === 'ZERO_OR_NEGATIVE_PAYMENT'
        ? 'CaseBalanceResult.diagnostics.payments'
        : code === 'ENGINE_ERROR'
          ? 'CaseBalanceResult.currencyResults'
          : 'CaseBalanceResult.diagnostics.fatal',
      reason: 'Canonical readiness blocker nedeniyle snapshot ve primary display authority fail-closed kalir.',
    });
  }
  if (diagnostics.some((d) => d.code === 'LEGACY_CALCULATION_SUMMARY_LIVE')) {
    sources.push({
      code: 'LEGACY_CALCULATION_SUMMARY_LIVE',
      source: 'GET /cases/:id/calculation-summary',
      reason: 'Canli panel halen legacy authority kullanir; backend display contract shadow olarak degerlendirilmeli.',
    });
  }
  if (diagnostics.some((d) => d.code === 'FINAL_DEBT_STATES_MISSING')) {
    sources.push({
      code: 'FINAL_DEBT_STATES_MISSING',
      source: 'CalculationResult',
      reason: 'PRINCIPAL kovasi finalDebtStates olmadan turetilmez.',
    });
  }
  if (diagnostics.some((d) => d.code === 'FINAL_DEBT_STATES_CURRENCY_MISMATCH')) {
    sources.push({
      code: 'FINAL_DEBT_STATES_CURRENCY_MISMATCH',
      source: 'CalculationResult.finalDebtStates',
      reason: 'PRINCIPAL kovasi yalniz display currency ile eslesen finalDebtStates snapshotindan turetilir.',
    });
  }
  if (diagnostics.some((d) => d.code === 'MULTI_CURRENCY_DISPLAY_UNSAFE')) {
    sources.push({
      code: 'MULTI_CURRENCY_DISPLAY_UNSAFE',
      source: 'CaseBalanceResult.currencyResults',
      reason: 'Top-level display tutarlari tek currency authority olmadan primary display icin guvenli degildir.',
    });
  }
  if (diagnostics.some((d) => d.code === 'RESTRICTED_PAYMENT_DISPLAY_UNSAFE')) {
    sources.push({
      code: 'RESTRICTED_PAYMENT_DISPLAY_UNSAFE',
      source: 'OVERPAYMENT_BLOCKED',
      reason: 'PaymentDesignation uygulanmadan restricted payment overpayment olarak display edilemez.',
    });
  }
  return sources.length > 0 ? sources : undefined;
}

function buildBuckets(
  currency: string,
  totals: {
    costs: number;
    interest: number;
    attorneyFee: number;
    otherAncillary: number;
    principal: number | null;
    principalAuthorityAvailable: boolean;
    principalDiagnosticCodes?: BalanceDisplayDiagnosticCode[];
    heldOverpayment: number | null;
    /** K3-L D2-b1: simüle edilmeyen anapara varsa faiz BİLİNMİYOR — kova 0 gösterilmez (null + neden). */
    interestUnknownCodes?: BalanceDisplayDiagnosticCode[];
  },
): BalanceDisplayBucket[] {
  const currencyIsSafe = currency !== 'MULTI' && currency !== 'UNKNOWN';
  const maybeAmount = (amount: number): number | null => (currencyIsSafe ? round2(amount) : null);
  const currencyDiagnostic: BalanceDisplayDiagnosticCode[] | undefined = currencyIsSafe
    ? undefined
    : ['MULTI_CURRENCY_DISPLAY_UNSAFE'];

  return [
    {
      code: 'EXPENSE',
      currency,
      amount: maybeAmount(totals.costs),
      displayable: currencyIsSafe,
      source: 'CASE_LEVEL_PROJECTION',
      ...(currencyDiagnostic ? { diagnosticCodes: currencyDiagnostic } : {}),
    },
    totals.interestUnknownCodes && totals.interestUnknownCodes.length > 0
      ? {
        code: 'ACCRUED_INTEREST',
        currency,
        amount: null,
        displayable: false,
        source: 'UNAVAILABLE',
        diagnosticCodes: [...totals.interestUnknownCodes, ...(currencyDiagnostic ?? [])],
      }
      : {
        code: 'ACCRUED_INTEREST',
        currency,
        amount: maybeAmount(totals.interest),
        displayable: currencyIsSafe,
        source: 'COMPUTE_BALANCE_GROSS',
        ...(currencyDiagnostic ? { diagnosticCodes: currencyDiagnostic } : {}),
      },
    {
      code: 'ATTORNEY_FEE',
      currency,
      amount: maybeAmount(totals.attorneyFee),
      displayable: currencyIsSafe,
      source: 'CASE_LEVEL_PROJECTION',
      ...(currencyDiagnostic ? { diagnosticCodes: currencyDiagnostic } : {}),
    },
    {
      code: 'OTHER_ANCILLARY',
      currency,
      amount: maybeAmount(totals.otherAncillary),
      displayable: currencyIsSafe,
      source: 'CASE_LEVEL_PROJECTION',
      ...(currencyDiagnostic ? { diagnosticCodes: currencyDiagnostic } : {}),
    },
    {
      code: 'PRINCIPAL',
      currency,
      amount: totals.principalAuthorityAvailable && currencyIsSafe ? totals.principal : null,
      displayable: totals.principalAuthorityAvailable && currencyIsSafe && totals.principal != null,
      source: totals.principalAuthorityAvailable ? 'COMPUTE_BALANCE_FINAL_DEBT_STATE' : 'UNAVAILABLE',
      ...(totals.principalAuthorityAvailable
        ? (currencyDiagnostic ? { diagnosticCodes: currencyDiagnostic } : {})
        : { diagnosticCodes: totals.principalDiagnosticCodes ?? ['FINAL_DEBT_STATES_MISSING'] }),
    },
    {
      code: 'HELD_OVERPAYMENT',
      currency,
      amount: totals.heldOverpayment,
      displayable: totals.heldOverpayment != null,
      source: 'OVERPAYMENT_PROJECTION',
      ...(currencyDiagnostic ? { diagnosticCodes: currencyDiagnostic } : {}),
    },
  ];
}

/** CaseBalanceResult → CaseBalanceDisplay. SAF. caseId/tenantId controller param'ından gelir. */
export function toCaseBalanceDisplay(input: ToCaseBalanceDisplayInput): CaseBalanceDisplay {
  const { tenantId, caseId, balance } = input;
  const fatal = balance.diagnostics?.fatal ?? [];
  const readiness = buildCaseBalanceSnapshotReadiness(balance);
  const noBucketCurrencies = [...new Set(
    (balance.currencyResults ?? [])
      .filter((cr) => cr.skippedReason === 'NO_BUCKETS')
      .map((cr) => cr.currency),
  )].sort();
  const currencyBlockerCodes = new Set(
    (balance.diagnostics?.currency ?? [])
      .map((diagnostic) => diagnostic.code)
      .filter((code) =>
        code === 'CURRENCY_MISSING' || code === 'CURRENCY_UNSUPPORTED' || code === 'CURRENCY_MISMATCH'),
  );
  const hasReversalCurrencyMismatch = (balance.diagnostics?.payments ?? [])
    .some((diagnostic) => diagnostic.code === 'REVERSAL_CURRENCY_MISMATCH');
  const status: 'OK' | 'UNAVAILABLE' = readiness.blockers.length > 0 ? 'UNAVAILABLE' : 'OK';

  const currencies: CaseBalanceDisplayCurrency[] = (balance.currencyResults ?? []).map((cr) => {
    // Anaparasız satırda (NO_PRINCIPAL_BASIS) ve doğrulanamayan tahsilat ayrımında da faiz ve kalan BİLİNMİYOR → null (0 değil)
    const principalNotSimulated =
      cr.skippedReason === 'INTEREST_UNRESOLVED' || cr.skippedReason === 'NON_ACCRUING_NOT_SIMULATED'
      || cr.skippedReason === 'NO_PRINCIPAL_BASIS' || cr.skippedReason === 'COLLECTION_SPLIT_UNVERIFIED';
    return {
    currency: cr.currency,
    grossPrincipal: round2(cr.grossPrincipal),
    remainingPrincipal: remainingPrincipalForCurrency(cr.result, cr.currency),
    interest: principalNotSimulated ? null : round2(cr.result?.totalInterest ?? 0),
    preEnforcementInterest: cr.result == null
      ? null
      : round2(cr.result.preEnforcementInterest ?? 0),
    postEnforcementInterest: cr.result == null
      ? null
      : round2(cr.result.postEnforcementInterest ?? 0),
    claimRemaining: principalNotSimulated ? null : cr.result ? claimRemainingOf(cr.result) : 0,
    collected: round2(sumCollected(cr.result?.allocations)),
    skipped: cr.result == null,
    skippedReason: cr.skippedReason ?? null,
    ...(cr.unsimulatedPrincipal ? { unsimulatedPrincipal: round2(cr.unsimulatedPrincipal) } : {}),
    };
  });

  const displayCurrency = inferDisplayCurrency(balance);
  const singleCurrency = status === 'OK' && isSupportedCurrency(displayCurrency);
  const costs = round2(sumRecord(balance.projections?.costs));
  const ancillaries = round2(sumRecord(balance.projections?.ancillaries));
  const attorneyFee = round2(valueOfRecord(balance.projections?.ancillaries, AncillaryType.VEKALET_UCRETI));
  const otherAncillary = round2(ancillaries - attorneyFee);
  // null (bilinmeyen) satırlar toplamı 0 ile SIFIRLAMAZ: bu durumda durum UNAVAILABLE, üst toplamlar ve faiz kovası null
  const interest = round2(currencies.reduce((sum, c) => sum + (c.interest ?? 0), 0));
  const claimRemaining = round2(currencies.reduce((sum, c) => sum + (c.claimRemaining ?? 0), 0));
  // ALC-AUTH-3B: gross (allocation-öncesi) PRINCIPAL toplamı — ClaimItem verisine bağımlı (bkz. tip yorumu).
  const grossPrincipal = round2(
    (balance.currencyResults ?? []).reduce((sum, cr) => sum + (cr.grossPrincipal ?? 0), 0),
  );
  const finalDebtStatesPresent = finalDebtStates(balance).length > 0;
  const finalDebtStatesCurrencyMismatch = hasFinalDebtStateCurrencyMismatch(balance, displayCurrency);
  const principalAuthorityAvailable = finalDebtStatesPresent && !finalDebtStatesCurrencyMismatch;
  const principal = singleCurrency ? finalDebtPrincipal(balance, displayCurrency) : null;
  const heldOverpayment = round2(
    (balance.overpayments?.held ?? []).reduce((sum, row) => sum + (row.remainingAmount ?? 0), 0),
  );
  const blockedOverpayment = round2(
    (balance.overpayments?.blocked ?? []).reduce((sum, row) => sum + (row.attemptedOverpaymentAmount ?? 0), 0),
  );
  // K3-L KP-7: tahsilat bloğu — hesap tarihi kapsamlı; durum UNAVAILABLE iken de bilinen tutarlar görünür
  const { receipts, unavailableReason: receiptsUnavailableReason } = buildReceipts(balance, displayCurrency);
  const claimedInterest = buildClaimedInterest(balance);
  const recordedInterest = interestItemsBlock(balance.recordedInterestItems);
  const diagnostics = buildDiagnostics(balance, displayCurrency, blockedOverpayment, noBucketCurrencies, {
    present: finalDebtStatesPresent,
    currencyMismatch: finalDebtStatesCurrencyMismatch,
  });
  if (claimedInterest) {
    diagnostics.push({
      code: 'CLAIMED_INTEREST_NOT_INCLUDED',
      severity: 'WARNING',
      message: 'Dosyada talep edilmis islemis faiz kaydi var; mevcut hesaba DAHIL EDILMEDI (hicbir toplama eklenmedi). Tutar ayri gosterilir.',
      details: {
        count: claimedInterest.items.length,
        amountByCurrency: claimedInterest.amountByCurrency,
        observations: claimedInterest.items,
      },
    });
  }
  // Kalan masraf / fer'i = kayıtlı tutarlar − ödemelerden bu kalemlere mahsup edilen
  const paidFeeCents = (balance.currencyResults ?? []).flatMap((cr) => cr.result?.allocations ?? []).flatMap((step) => step.allocations ?? [])
    .reduce((sum, row) => sum + (row.category === 'INTEREST' || row.category === 'PRINCIPAL' ? 0 : toCents(row.amountAllocated)), 0);
  const remainingFees = fromCents(toCents(costs + ancillaries) - paidFeeCents);
  if (receipts?.unappliedPaymentAmount != null && receipts.unappliedPaymentAmount > 0 && remainingFees > 0) {
    diagnostics.push({
      code: 'UNAPPLIED_MAY_BELONG_TO_COSTS',
      severity: 'WARNING',
      message: "Borca uygulanmayan odeme var ve odenmemis masraf/fer'i var; odeme gununde henuz dogmamis masraf/fer'iye mahsup yapilmadi. Masraf tarihlerini denetleyin.",
      details: { unappliedPaymentAmount: receipts.unappliedPaymentAmount, remainingFees },
    });
  }
  const unsafeSources = buildUnsafeSources(diagnostics);

  const outstandingAmount = singleCurrency ? round2(claimRemaining + remainingFees) : null;
  // ALC-AUTH-3B: gross toplam borç = gross anapara + gross faiz + masraf + fer'i (hepsi ödeme-öncesi/bağımsız).
  const totalDebtAmount = singleCurrency ? round2(grossPrincipal + interest + costs + ancillaries) : null;
  // K3-L TK-5 / KP-7: üst toplamlar tahsilat bloğuyla AYNI kaynaktan (UI = API = rapor, ADR-014 I-10). Para birimi
  // tekil/güvenli değilse ya da blok farklı para biriminde/yoksa null (uydurma toplam yok).
  const receiptsForTotals = singleCurrency && receipts != null && receipts.currency === displayCurrency ? receipts : null;
  const totals: BalanceDisplayTotals = {
    totalDebtAmount,
    // K3-L TK-5: borca fiilen tahsis edilen (önceden tahsis adımı olan ödemelerin yüz değeri)
    totalPaidAmount: receiptsForTotals?.appliedToDebtAmount ?? null,
    outstandingAmount,
    heldOverpaymentAmount: singleCurrency ? heldOverpayment : null,
    ...(blockedOverpayment > 0 ? { blockedOverpaymentAmount: singleCurrency ? blockedOverpayment : null } : {}),
    // ALC-AUTH-1B: totalPaidAmount ile aynı değer, açık isimle tekrarlanır (bkz. tip yorumu).
    allocatedPaidAmount: receiptsForTotals?.appliedToDebtAmount ?? null,
    // K3-L KP-7: "Toplam tahsilat" — dosyaya fiilen giren, netleşmiş para (fazla ödeme kalanı yüz değerin içinde)
    grossReceivedAmount: receiptsForTotals?.receivedAmount ?? null,
  };
  const principalFree = (balance.currencyResults ?? []).some((cr) => cr.skippedReason === 'NO_PRINCIPAL_BASIS');
  const unavailableReason = status === 'UNAVAILABLE'
    ? fatal[0]?.code
      ?? (noBucketCurrencies.length > 0 ? 'NO_BUCKETS' : undefined)
      ?? [...currencyBlockerCodes].sort()[0]
      ?? (hasReversalCurrencyMismatch ? 'REVERSAL_CURRENCY_MISMATCH' : undefined)
      ?? (principalFree ? 'NO_PRINCIPAL_BASIS' : undefined)
      ?? readiness.blockers[0]?.sourceCodes[0]
      ?? readiness.blockers[0]?.code
      ?? 'UNKNOWN'
    : undefined;

  const displayCore: Omit<CaseBalanceDisplay, 'trace' | 'nonOfficialSnapshot'> = {
    tenantId,
    caseId,
    currency: displayCurrency,
    authority: status === 'UNAVAILABLE' ? 'UNSAFE_FOR_PRIMARY_DISPLAY' : 'SHADOW_ONLY',
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    sourceVersion: sourceVersion(balance),
    asOfDate: balance.asOfDate,
    source: balance.source,
    status,
    snapshotAvailable: readiness.snapshotAvailable,
    readiness,
    costs,
    ancillaries,
    feeProjection: balance.feeProjection,
    currencies,
    buckets: buildBuckets(displayCurrency, {
      costs,
      interest,
      attorneyFee,
      otherAncillary,
      principal,
      principalAuthorityAvailable,
      principalDiagnosticCodes: finalDebtStatesCurrencyMismatch
        ? ['FINAL_DEBT_STATES_CURRENCY_MISMATCH']
        // Anaparasız dosyada anapara "yok"tur (eksik durum değil); sahte 0 basılmaz, neden açık yazılır
        : principalFree ? ['NO_PRINCIPAL_BASIS'] : undefined,
      heldOverpayment: singleCurrency ? heldOverpayment : null,
      interestUnknownCodes: ([
        ...((balance.unsimulatedPrincipals ?? []).some((p) => p.kind === 'UNRESOLVED') ? ['INTEREST_UNRESOLVED'] : []),
        ...((balance.unsimulatedPrincipals ?? []).some((p) => p.kind === 'NON_ACCRUING') ? ['NON_ACCRUING_NOT_SIMULATED'] : []),
        ...(principalFree ? ['NO_PRINCIPAL_BASIS'] : []),
      ] as BalanceDisplayDiagnosticCode[]),
    }),
    totals,
    receipts,
    ...(receiptsUnavailableReason ? { receiptsUnavailableReason } : {}),
    ...(claimedInterest ? { claimedInterest } : {}),
    ...(recordedInterest ? { recordedInterest: { includedInCalculation: true as const, ...recordedInterest } } : {}),
    diagnostics,
    ...(unsafeSources ? { unsafeSources } : {}),
    provenance: {
      computeBalanceUsed: true,
      legacyCalculationSummaryUsed: false,
      claimItemCollectedAmountUsedAsAuthority: false,
      finalDebtStatesAvailable: principalAuthorityAvailable,
      overpaymentProjectionUsed: (balance.overpayments?.held?.length ?? 0) > 0,
      blockedOverpaymentDiagnosticsUsed: (balance.overpayments?.blocked?.length ?? 0) > 0,
      feeProjectionSourceUsed: balance.feeProjection.groups.some((group) => group.lines.length > 0),
      feeProjectionAuthorityPromoted: false,
    },
    notes: DISPLAY_NOTES,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
  const explainability = buildCaseBalanceExplainability({
    tenantId,
    caseId,
    balance,
    display: displayCore,
  });
  const display: CaseBalanceDisplay = {
    ...displayCore,
    ...explainability,
  };
  return display;
}
