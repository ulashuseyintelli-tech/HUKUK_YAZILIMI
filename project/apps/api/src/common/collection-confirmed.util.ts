import { CollectionStatus, type Prisma } from "@prisma/client";

/**
 * Tahsilat (Collection) status filtresi — COLLECTION-STATUS-FILTER-HOTFIX.
 *
 * Kural: yalnız CONFIRMED tahsilat "tahsil edildi" sayılır; PENDING (henüz
 * onaylanmamış), CANCELLED (iptal) ve REFUNDED (iade) toplam/oran/sayım
 * metriklerine dahil edilmez. Kanonik DebtorScoring hattı gelene kadar
 * collection-tabanlı metrik hesapları bu helper'ları kullanır
 * (bkz. project/docs/design/debtor-scoring-canonicalization.md Bölüm 3/9).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - RiskService.calculateCollectionScore() / calculateBehaviorScore() -> risk faktör hesapları
 * - AutomationService.calculateRiskScore() / getRiskFactors() -> nightly Case.riskScore cron'u
 * - AiService.buildSuggestionPrompt() / buildPredictionPrompt() / getRuleBasedPrediction() -> AI metrikleri
 * - FactStoreService.getComputedMetrics() -> collectedAmount / collectionRate
 * </remarks>
 */
export interface CollectionStatusLike {
  status?: CollectionStatus | string | null;
}

export function isConfirmedCollection(collection: CollectionStatusLike | null | undefined): boolean {
  return collection?.status === CollectionStatus.CONFIRMED;
}

export function filterConfirmedCollections<T extends CollectionStatusLike>(
  collections: readonly T[] | null | undefined,
): T[] {
  return (collections ?? []).filter((c) => isConfirmedCollection(c));
}

export function sumConfirmedCollections<T extends CollectionStatusLike & { amount: unknown }>(
  collections: readonly T[] | null | undefined,
): number {
  return filterConfirmedCollections(collections).reduce(
    (sum, c) => sum + Number(c.amount),
    0,
  );
}

/**
 * S7-A, S52-A: kurla borca sayılan tahsilatın defteri borcun para birimindedir (döviz alacağına TL ödeme, TL'ye çevrilmiş alacağa döviz ödeme); `debtSideAmount` karşılığı oradan okur. Kur kaydı tablosuna
 * bakılmaz: kısıtlı veritabanı rolü yeni tabloyu okuyamaz, defter ise iki profilde de aynı tutarı verir.
 */
export const DEBT_SIDE_LEDGER = {
  where: { entryType: 'PAYMENT', status: 'CONFIRMED', OR: [{ currency: { not: 'TRY' }, collection: { is: { currency: 'TRY' } } }, { currency: 'TRY', collection: { is: { currency: { not: 'TRY' } } } }] },
  select: { amount: true, currency: true },
} as const satisfies Prisma.Collection$ledgerEntriesArgs;

export interface ConvertibleCollection {
  amount: unknown;
  currency?: string | null;
  /** `DEBT_SIDE_LEDGER` ile okunan defter kaydı; yalnız kurla borca sayılmış tahsilatta vardır. */
  ledgerEntries?: ReadonlyArray<{ amount: unknown; currency: string }> | null;
}

/**
 * Tahsilatın borçtan sayılan tutarı ve para birimi: kurla borca sayıldıysa borcun para birimindeki karşılığı, yoksa kendisi.
 *
 * <remarks>
 * Çağrıldığı yerler: sumConfirmedInCaseCurrency(), CollectionService.calculateCover(), ReportService.getCaseDebtReport(),
 * CaseService.getCaseFinanceSummary() / getLegacyCalculationSummary(), AiService.countedCollections()
 * </remarks>
 */
export function debtSideAmount(collection: ConvertibleCollection, caseCurrency: string): { amount: number; currency: string } {
  const own = collection.currency;
  const converted = own ? collection.ledgerEntries?.find((entry) => entry.currency !== own && (own === 'TRY' || entry.currency === 'TRY')) : undefined;
  if (converted) return { amount: Number(converted.amount), currency: converted.currency };
  return { amount: Number(collection.amount), currency: collection.currency || caseCurrency };
}

/**
 * Onaylı tahsilatın dosya borcuna oranında kullanılacak toplam. Başka para biriminden onaylı tahsilat varsa null: tutarlar
 * çevrilmeden toplanmaz, oran bilinmiyor sayılır. Kurla borca sayılan TL tahsilat (S7-A) kayıtlı karşılığıyla girer.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - RiskService.calculateCollectionScore()
///  - AutomationService.calculateRiskScore()
///  - FactStoreService.getComputedMetrics()
///  - AiService.getRuleBasedPrediction()
/// </remarks>
export function sumConfirmedInCaseCurrency<T extends CollectionStatusLike & ConvertibleCollection>(
  collections: readonly T[] | null | undefined,
  caseCurrency: string | null | undefined,
): number | null {
  const own = caseCurrency || 'TRY';
  const counted = filterConfirmedCollections(collections).map((c) => debtSideAmount(c, own));
  if (counted.some((c) => c.currency !== own)) return null;
  return sumConfirmedCollections(counted.map((c) => ({ ...c, status: CollectionStatus.CONFIRMED })));
}

/**
 * K3-L — mahsubu BEKLETİLEN tahsilat (CollectionAllocationHold HELD). İlişki YÜKLENMEDİYSE false (çağıran
 * `allocationHold: { select: { status: true } }` ile yüklemelidir).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - AiService.buildSuggestionPrompt() / buildPredictionPrompt() / getRuleBasedPrediction()
 * </remarks>
 */
export interface AllocationHoldAwareCollection extends CollectionStatusLike {
  amount: unknown;
  allocationHold?: { status?: string | null } | null;
}

export function isAllocationHeldCollection(collection: AllocationHoldAwareCollection | null | undefined): boolean {
  return collection?.allocationHold?.status === 'HELD';
}

/** ONAYLI ve mahsubu bekletilmeyen tahsilat toplamı — borçtan düşülebilecek tek tahsilat toplamı. */
export function sumAllocatedConfirmedCollections<T extends AllocationHoldAwareCollection>(
  collections: readonly T[] | null | undefined,
): number {
  return sumConfirmedCollections((collections ?? []).filter((c) => !isAllocationHeldCollection(c)));
}

/** ONAYLI ama mahsubu BEKLETİLEN tahsilat toplamı — ayrı gösterilir, borçtan düşülmez. */
export function sumAllocationHeldCollections<T extends AllocationHoldAwareCollection>(
  collections: readonly T[] | null | undefined,
): number {
  return sumConfirmedCollections((collections ?? []).filter((c) => isAllocationHeldCollection(c)));
}
