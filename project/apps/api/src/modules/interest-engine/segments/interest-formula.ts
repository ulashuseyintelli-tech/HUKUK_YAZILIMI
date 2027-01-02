/**
 * Task 5.3 - Interest Formula (Tek Kaynak Fonksiyon)
 * 
 * Formula: principal * annualRate * days / dayCountBasis
 * 
 * Bu dosya faiz hesaplamasının TEK KAYNAĞI.
 * Başka hiçbir yerde bu formül tekrarlanmamalı.
 */

import { Prisma } from '@prisma/client';
import { DayCountBasis, RoundingMode, RoundingScope } from '../types/common.types';

/** Tutar, oran ve gün çarpımı tam tutulur; bölümün kesri 40 anlamlı basamakla alınır. */
const Exact = Prisma.Decimal.clone({ precision: 40 });

/**
 * Calculate interest for a single segment
 * 
 * Formula: principal * annualRate * days / dayCountBasis
 * 
 * @param principal - Anapara tutarı
 * @param annualRate - Yıllık oran (decimal, e.g., 0.425 for %42.5)
 * @param days - Gün sayısı
 * @param dayCountBasis - Gün sayımı bazı (365 veya 360)
 * @returns Segment faizi (yuvarlanmamış)
 */
export function calculateSegmentInterest(
  principal: number,
  annualRate: number,
  days: number,
  dayCountBasis: DayCountBasis = 365,
): number {
  if (days <= 0 || principal <= 0 || annualRate < 0) {
    return 0;
  }

  // Ondalık hesap: kayan noktalı çarpım tam yarım kuruşu (0,045) altına düşürüp kuruşu eksiltiyordu
  return new Exact(principal).mul(annualRate).mul(days).div(dayCountBasis).toNumber();
}

/**
 * Exact decimal scaling — IEEE-754 `value * factor` hatasını giderir.
 *
 * Örn: 1.005 * 100 === 100.49999999999999 (float) → yanlış aşağı yuvarlama.
 * `Number(`1.005e2`)` === 100.5 (decimal string parse) → doğru.
 *
 * Çok küçük (<1e-6) / çok büyük (>~1e21) değerlerde exponential string
 * (`"1e-7e2"`) geçersiz olur → NaN. Bu durumda eski `value * 10^d` davranışına
 * fallback yapılır (regresyon olmaması için). Para tutarları bu aralığa düşmez.
 */
function scaleUp(value: number, decimals: number): number {
  const scaled = Number(`${value}e${decimals}`);
  return Number.isFinite(scaled) ? scaled : value * Math.pow(10, decimals);
}

function scaleDown(value: number, decimals: number): number {
  const unscaled = Number(`${value}e-${decimals}`);
  return Number.isFinite(unscaled) ? unscaled : value / Math.pow(10, decimals);
}

/**
 * Round monetary value based on rounding mode
 *
 * Exact minor-unit yuvarlama: `value * factor` float hatası `scaleUp` ile giderilir.
 * - HALF_UP: away-from-zero (para için simetrik; -1.005 → -1.01, +1.005 → +1.01).
 * - BANKERS: round-half-to-even (exact scaled değer üzerinde).
 *
 * @param value - Değer
 * @param mode - Yuvarlama modu
 * @param decimals - Ondalık basamak sayısı (default: 2)
 */
export function roundMoney(
  value: number,
  mode: RoundingMode = RoundingMode.HALF_UP,
  decimals: number = 2,
): number {
  const scaled = scaleUp(value, decimals);

  switch (mode) {
    case RoundingMode.BANKERS:
      return scaleDown(bankersRound(scaled), decimals);

    case RoundingMode.HALF_UP:
    default:
      // away-from-zero: işareti koru, mutlak değerde Math.round uygula
      return scaleDown(Math.sign(scaled) * Math.round(Math.abs(scaled)), decimals);
  }
}

/**
 * Bankers rounding (round half to even)
 * 0.5 → 0, 1.5 → 2, 2.5 → 2, 3.5 → 4
 */
function bankersRound(value: number): number {
  const rounded = Math.round(value);
  
  // Check if exactly halfway
  if (Math.abs(value - rounded + 0.5) < Number.EPSILON) {
    // Round to even
    return rounded % 2 === 0 ? rounded : rounded - 1;
  }
  
  return rounded;
}


/**
 * Calculate total interest from segments with rounding scope
 * 
 * PER_SEGMENT: Her segment ayrı yuvarlanır, sonra toplanır
 * TOTAL_ONLY: Segmentler ham toplanır, sadece toplam yuvarlanır
 */
export function calculateTotalInterest(
  segmentInterests: number[],
  roundingMode: RoundingMode,
  roundingScope: RoundingScope,
): { total: number; roundingDifference: number } {
  if (roundingScope === RoundingScope.PER_SEGMENT) {
    // Round each segment, then sum
    const roundedSegments = segmentInterests.map(i => roundMoney(i, roundingMode));
    const total = roundedSegments.reduce((sum, i) => sum + i, 0);
    const rawTotal = segmentInterests.reduce((sum, i) => sum + i, 0);
    
    return {
      total: roundMoney(total, roundingMode),
      roundingDifference: roundMoney(total - rawTotal, roundingMode, 4),
    };
  }

  // TOTAL_ONLY: Sum raw values, round only the total
  const rawTotal = segmentInterests.reduce((sum, i) => sum + i, 0);
  const roundedTotal = roundMoney(rawTotal, roundingMode);

  return {
    total: roundedTotal,
    roundingDifference: roundMoney(roundedTotal - rawTotal, roundingMode, 4),
  };
}

/**
 * Reconcile PRE/POST phase totals to the already-authoritative rounded total.
 *
 * The enforcement boundary is an aggregation boundary, not a second interest
 * formula. TOTAL_ONLY rounding can otherwise round both phase subtotals
 * independently and create a one-cent mismatch. The PRE phase keeps its
 * normal rounded value; any rounding remainder is assigned deterministically
 * to POST, so the two minor-unit totals always equal totalInterest.
 */
export function reconcileEnforcementPhaseInterest(
  totalInterest: number,
  rawPreEnforcementInterest: number,
  rawPostEnforcementInterest: number,
  roundingMode: RoundingMode,
): { preEnforcementInterest: number; postEnforcementInterest: number } {
  const totalCents = BigInt(scaleUp(roundMoney(totalInterest, roundingMode), 2));

  if (rawPreEnforcementInterest <= 0) {
    return {
      preEnforcementInterest: 0,
      postEnforcementInterest: Number(totalCents) / 100,
    };
  }
  if (rawPostEnforcementInterest <= 0) {
    return {
      preEnforcementInterest: Number(totalCents) / 100,
      postEnforcementInterest: 0,
    };
  }

  const roundedPreCents = BigInt(
    scaleUp(roundMoney(rawPreEnforcementInterest, roundingMode), 2),
  );
  const preCents = roundedPreCents > totalCents ? totalCents : roundedPreCents;
  const postCents = totalCents - preCents;

  return {
    preEnforcementInterest: Number(preCents) / 100,
    postEnforcementInterest: Number(postCents) / 100,
  };
}

/**
 * Calculate effective annual rate from interest calculation
 * 
 * Useful for sanity checks and anomaly detection
 */
export function calculateEffectiveRate(
  principal: number,
  totalInterest: number,
  days: number,
  dayCountBasis: DayCountBasis = 365,
): number {
  if (days <= 0 || principal <= 0) {
    return 0;
  }

  return (totalInterest / principal) * (dayCountBasis / days);
}

/**
 * Verify segment interest formula correctness
 * 
 * Property 2: Segment Interest Formula Correctness
 * For any segment, interest = P * R * D / B (within tolerance)
 */
export function verifySegmentInterest(
  principal: number,
  annualRate: number,
  days: number,
  dayCountBasis: DayCountBasis,
  calculatedInterest: number,
  tolerance: number = 0.01,
): boolean {
  const expected = calculateSegmentInterest(principal, annualRate, days, dayCountBasis);
  return Math.abs(calculatedInterest - expected) <= tolerance;
}
