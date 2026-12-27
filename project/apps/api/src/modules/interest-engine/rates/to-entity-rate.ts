import type { RateEntry as ProviderRateEntry } from './rate-provider.service';
import { RateEntry, RateSourceType } from './rate-entry.entity';

/**
 * RateProvider RateEntry → motorun RateEntry'si (alan adı / şekil köprüsü).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseBalanceService.gatherRates() → dosya bakiyesi
 * - RateProviderService.requireRatesForPeriod() → kapsama denetimi
 * - InterestEngineService.previewCalculation() → form ön izlemesi
 * - ExpenseRequestService → otomatik masraf matrahı
 * </remarks>
 */
export function toEntityRate(r: ProviderRateEntry): RateEntry {
  return {
    id: r.id,
    interestType: r.interestType,
    validFrom: r.validFrom,
    validTo: r.validTo,
    annualRate: r.annualRate,
    // Satırın kendi kaynağı: Resmî Gazete kararı TCMB diye gösterilmez
    source: Object.values(RateSourceType).find((source) => source === r.sourceName) ?? RateSourceType.MANUAL,
    sourceReference: r.sourceReference ?? r.sourceName,
    // Kaydın yazıldığı an yayım tarihi diye gösterilmez; bilinmiyorsa boş kalır
    publishedDate: r.publishedAt?.slice(0, 10),
    versionHash: r.sourceId,
    createdAt: r.recordedAt ?? r.publishedAt ?? new Date().toISOString(),
  };
}
