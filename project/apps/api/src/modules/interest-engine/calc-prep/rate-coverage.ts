/**
 * K3-L TK-2: SAF oran kapsama denetimi — değişken oranlı kovanın faiz dönemi kendi türündeki oranlarla GÜN GÜN
 * kapsanıyor mu?
 *
 * Kural oran aramasıyla (segments/timeline-generator `findRateForDate`) aynıdır ve tek yerdedir: rates/rate-selection.
 * `validTo` dahildir; süresi dolan satırın ardından daha eski, daha uzun süreli satıra düşülmez.
 *
 * Faiz dönemi [başlangıç, hesap tarihi): başlangıç = ibraz tarihi ?? kova başlangıcı (segment kurucuyla aynı).
 * Kapsanmayan gün varsa o kovanın faizi BİLİNMİYOR demektir; komşu/gelecek oran ya da sıfır faiz VARSAYILMAZ,
 * yeni oran veya formül üretilmez. Kararı çağıran (CaseBalanceService) verir.
 *
 * Sabit oranlı türler (requiresFixedRate) oran tablosu kullanmaz → denetlenmez.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance() → motor çağrısından önce.</remarks>
 */

import { requiresFixedRate } from '@shared/types';
import { ClaimBucket, InterestTypeCode } from '../types/domain.types';
import { RateEntry } from '../rates/rate-entry.entity';
import { uncoveredPeriods } from '../rates/rate-selection';

/** Kapsanmayan dönem; iki uç da DAHİL (ISO YYYY-MM-DD). */
export interface RateCoverageGap {
  from: string;
  to: string;
}

export interface UncoveredRateBucket {
  claimItemId: string;
  amount: number;
  currency: string;
  interestType: InterestTypeCode;
  gaps: RateCoverageGap[];
}

/** [from, toExclusive) aralığında kendi türündeki oranlarla kapsanmayan dönemler (uçlar dahil biçimde). */
export function findRateCoverageGaps(
  interestType: InterestTypeCode,
  from: string,
  toExclusive: string,
  rates: ReadonlyArray<RateEntry>,
): RateCoverageGap[] {
  return uncoveredPeriods(from, toExclusive, rates.filter((rate) => rate.interestType === interestType));
}

/**
 * Faiz dönemi kendi türündeki oranlarla tam kapsanmayan değişken oranlı kovalar (kararlı sıra: kova sırası).
 * Boş dizi = bütün değişken oranlı kovalar tam kapsanıyor.
 */
export function findUncoveredRateBuckets(
  buckets: ReadonlyArray<ClaimBucket>,
  rates: ReadonlyArray<RateEntry>,
  asOfDate: string,
): UncoveredRateBucket[] {
  const uncovered: UncoveredRateBucket[] = [];
  for (const bucket of buckets) {
    if (bucket.fixedRate !== undefined || requiresFixedRate(bucket.interestType)) continue;
    const start = bucket.ibrazTarihi || bucket.startDate;
    const gaps = findRateCoverageGaps(bucket.interestType, start, asOfDate, rates);
    if (gaps.length > 0) {
      uncovered.push({
        claimItemId: bucket.id,
        amount: bucket.amount,
        currency: bucket.currency,
        interestType: bucket.interestType,
        gaps,
      });
    }
  }
  return uncovered;
}
