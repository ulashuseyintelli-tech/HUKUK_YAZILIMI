/**
 * Task 4.3 - Coverage Map Builder
 * 
 * Rate Provider'ın çıktısı sadece "oran listesi" değil;
 * yanında "coverage map" verir:
 * - coveragePercent
 * - totalDays
 * - coveredDays
 * - gaps[]
 * - overlaps[]
 * - hasInferredRates
 */

import { RateEntry } from './rate-entry.entity';
import { ClaimBucket } from '../types/domain.types';
import { ratePeriods, rateRowOn } from './rate-selection';

// ═══════════════════════════════════════════════════════════════════════════
// COVERAGE MAP TYPES
// ═══════════════════════════════════════════════════════════════════════════

export interface RateGap {
  from: string;
  to: string;
  days: number;
}

export interface RateOverlap {
  date: string;
  entries: string[]; // Rate entry IDs
}

export interface CoverageMap {
  coveragePercent: number;      // 0-100
  totalDays: number;
  coveredDays: number;
  gaps: RateGap[];
  overlaps: RateOverlap[];
  hasInferredRates: boolean;
}

// ═══════════════════════════════════════════════════════════════════════════
// RATE QUERY RESULT (Enhanced)
// ═══════════════════════════════════════════════════════════════════════════

export interface RateQueryResult {
  rates: RateEntry[];
  hasGaps: boolean;
  gaps: RateGap[];
  rateTableVersion: string;
  coverage: CoverageMap;
}


// ═══════════════════════════════════════════════════════════════════════════
// COVERAGE MAP BUILDER
// ═══════════════════════════════════════════════════════════════════════════

export class CoverageMapBuilder {
  /**
   * Build coverage map for a period
   * 
   * @param rates - Rate entries for the period
   * @param startDate - Period start (inclusive)
   * @param endDate - Period end (exclusive)
   */
  static build(
    rates: RateEntry[],
    startDate: string,
    endDate: string,
  ): CoverageMap {
    const totalDays = this.calculateDays(startDate, endDate);
    
    if (totalDays <= 0) {
      return {
        coveragePercent: 0,
        totalDays: 0,
        coveredDays: 0,
        gaps: [],
        overlaps: [],
        hasInferredRates: false,
      };
    }

    if (rates.length === 0) {
      return {
        coveragePercent: 0,
        totalDays,
        coveredDays: 0,
        gaps: [{ from: startDate, to: endDate, days: totalDays }],
        overlaps: [],
        hasInferredRates: false,
      };
    }

    // Seçim kuralı türe göre uygulanır: bir türün süresi dolan satırı başka türün satırıyla karışmaz. validTo dahildir.
    const byType = new Map<string, RateEntry[]>();
    for (const rate of rates) byType.set(rate.interestType, [...(byType.get(rate.interestType) ?? []), rate]);
    const groups = [...byType.values()];

    // Her türün boşluklarının kesişimi: o gün için hiçbir türde geçerli satır yok
    const gaps: RateGap[] = [];
    for (const period of ratePeriods(startDate, endDate, rates)) {
      if (groups.some((group) => rateRowOn(period.from, group))) continue;
      const last = gaps[gaps.length - 1];
      if (last && last.to === period.from) {
        last.to = period.toExclusive;
        last.days = this.calculateDays(last.from, last.to);
      } else {
        gaps.push({ from: period.from, to: period.toExclusive, days: this.calculateDays(period.from, period.toExclusive) });
      }
    }
    let coveredDays = totalDays - gaps.reduce((sum, gap) => sum + gap.days, 0);

    // Çakışma yalnız aynı türde aranır
    const overlaps: RateOverlap[] = [];
    for (const group of groups) {
      const sorted = [...group].sort((x, y) => x.validFrom.localeCompare(y.validFrom));
      for (let i = 0; i < sorted.length - 1; i++) {
        const [current, next] = [sorted[i], sorted[i + 1]];
        if (next.validFrom < endDate && (current.validTo == null || current.validTo >= next.validFrom)) {
          overlaps.push({ date: next.validFrom, entries: [current.id, next.id] });
        }
      }
    }

    // Ensure coveredDays doesn't exceed totalDays
    coveredDays = Math.min(coveredDays, totalDays);

    const coveragePercent = totalDays > 0 
      ? Math.round((coveredDays / totalDays) * 100) 
      : 0;

    return {
      coveragePercent,
      totalDays,
      coveredDays,
      gaps,
      overlaps,
      hasInferredRates: false, // Will be set by caller if inferred rates used
    };
  }

  /**
   * Hesabın kapsama haritası: her değişken oranlı kova KENDİ dönemi ve KENDİ türünün satırlarıyla ölçülür; başka türün oranı
   * boşluğu örtmez, sonraki kovaların dönemi atlanmaz. Bütün kovalar sabit oranlıysa verilen satırlarla tek dönem ölçülür.
   *
   * <remarks>Çağrıldığı yerler: InterestEngineService.computeBalance() → politika kapısı.</remarks>
   */
  static buildForBuckets(buckets: readonly ClaimBucket[], rates: RateEntry[], asOfDate: string): CoverageMap {
    const variable = buckets.filter((bucket) => bucket.fixedRate === undefined);
    if (variable.length === 0) return this.build(rates, buckets[0].startDate, asOfDate);
    const maps = variable.map((bucket) =>
      this.build(rates.filter((rate) => rate.interestType === bucket.interestType), bucket.ibrazTarihi || bucket.startDate, asOfDate));
    const unique = <T>(items: T[]) => [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
    const totalDays = maps.reduce((sum, map) => sum + map.totalDays, 0);
    const coveredDays = maps.reduce((sum, map) => sum + map.coveredDays, 0);
    return {
      // Eksik gün varken 100 gösterilmez
      coveragePercent: totalDays > 0 ? (coveredDays === totalDays ? 100 : Math.min(99, Math.round((coveredDays / totalDays) * 100))) : 0,
      totalDays,
      coveredDays,
      gaps: unique(maps.flatMap((map) => map.gaps)),
      overlaps: unique(maps.flatMap((map) => map.overlaps)),
      hasInferredRates: false,
    };
  }

  /**
   * Calculate days between two dates [start, end)
   */
  private static calculateDays(startDate: string, endDate: string): number {
    const start = new Date(startDate + 'T00:00:00+03:00');
    const end = new Date(endDate + 'T00:00:00+03:00');
    return Math.floor((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
  }

  /**
   * Check if coverage is complete (no gaps)
   */
  static isComplete(coverage: CoverageMap): boolean {
    return coverage.gaps.length === 0 && coverage.coveragePercent === 100;
  }

  /**
   * Check if coverage has critical issues
   */
  static hasCriticalIssues(coverage: CoverageMap): boolean {
    return coverage.gaps.length > 0 || coverage.hasInferredRates;
  }
}
