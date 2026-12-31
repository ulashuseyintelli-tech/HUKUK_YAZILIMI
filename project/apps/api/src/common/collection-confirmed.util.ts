import { CollectionStatus } from "@prisma/client";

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
 * Onaylı tahsilatın dosya borcuna oranında kullanılacak toplam. Başka para biriminden onaylı tahsilat varsa null: tutarlar
 * çevrilmeden toplanmaz, oran bilinmiyor sayılır.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - RiskService.calculateCollectionScore()
///  - AutomationService.calculateRiskScore()
/// </remarks>
export function sumConfirmedInCaseCurrency<T extends CollectionStatusLike & { amount: unknown; currency?: string | null }>(
  collections: readonly T[] | null | undefined,
  caseCurrency: string | null | undefined,
): number | null {
  const own = caseCurrency || 'TRY';
  if (filterConfirmedCollections(collections).some((c) => (c.currency || own) !== own)) return null;
  return sumConfirmedCollections(collections);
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
