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
    source: RateSourceType.TCMB, // rate_schedule kaynaklı; RateProvider enum taşımıyor
    sourceReference: r.sourceName,
    publishedDate: r.publishedAt ? r.publishedAt.slice(0, 10) : undefined,
    versionHash: r.id,
    createdAt: r.publishedAt ?? new Date().toISOString(),
  };
}
