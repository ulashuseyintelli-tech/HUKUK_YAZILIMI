/**
 * Task 5.4 - Segment Builder Service
 * 
 * buildSegments() metodu
 * PRE_ENFORCEMENT / POST_ENFORCEMENT phase ayrımı
 */

import { Injectable } from '@nestjs/common';
import { requiresFixedRate } from '@shared/types';
import { ClaimBucket, Segment } from '../types/domain.types';
import { DayCountBasis, RoundingMode, RoundingScope, SameDayPaymentRule } from '../types/common.types';
import { RateEntry } from '../rates/rate-entry.entity';
import { InterestRateUnavailableError } from '../rates/interest-rate-unavailable';
import { accrualPeriodOf, buildRateLine } from '../calc-prep/rate-coverage';
import { InterestEngineError, InterestEngineErrorCode } from '../errors/interest-engine-errors';
import { addDays, adjustEndDateForPayment, calculateDays, determinePhase, getDayCountRuleString } from './day-count-calculator';
import {
  calculateSegmentInterest,
  roundMoney,
  calculateTotalInterest,
  reconcileEnforcementPhaseInterest,
} from './interest-formula';

// ═══════════════════════════════════════════════════════════════════════════
// SEGMENT BUILD OPTIONS
// ═══════════════════════════════════════════════════════════════════════════

export interface SegmentBuildOptions {
  enforcementDate?: string;
  paymentDates?: string[];
  dayCountBasis: DayCountBasis;
  roundingMode: RoundingMode;
  roundingScope: RoundingScope;
  sameDayPaymentRule: SameDayPaymentRule;
}

// ═══════════════════════════════════════════════════════════════════════════
// SEGMENT BUILD RESULT
// ═══════════════════════════════════════════════════════════════════════════

export interface SegmentBuildResult {
  segments: Segment[];
  totalInterest: number;
  preEnforcementInterest: number;
  postEnforcementInterest: number;
  roundingDifference: number;
  timeline: string[];
}


// ═══════════════════════════════════════════════════════════════════════════
// SEGMENT BUILDER SERVICE
// ═══════════════════════════════════════════════════════════════════════════

@Injectable()
export class SegmentBuilderService {
  /**
   * Kovanın faiz dönemleri. Dönem sınırları: oran değişimi (aynı oran sürüyorsa bölünmez), takip günü ve verilen ödeme
   * günleri. Dönemin bir günü bile oransızsa segment ÜRETİLMEZ, hata verilir (eksik gün sessizce atlanmaz).
   *
   * @param claimBucket - Alacak kalemi
   * @param asOfDate - Hesap tarihi
   * @param rates - Dönem için oranlar
   * @param options - Segment build options
   */
  buildSegments(
    claimBucket: ClaimBucket,
    asOfDate: string,
    rates: RateEntry[],
    options: SegmentBuildOptions,
  ): SegmentBuildResult {
    const { start: startDate, end: endDate } = accrualPeriodOf(claimBucket, asOfDate);
    const basis = claimBucket.dayCountBasis || options.dayCountBasis;
    const { pieces, gaps } = buildRateLine(claimBucket, rates, startDate, endDate);
    if (gaps.length > 0) {
      // Oran büro tablosundan okunuyorsa ilk eksik gün ve ne yapılacağı da yazılır; sözleşme / banka çizelgesinde tablo önerilmez
      const fromTable = claimBucket.fixedRate === undefined && !requiresFixedRate(claimBucket.interestType)
        && claimBucket.currency === 'TRY' && !claimBucket.rateSchedule?.length;
      const advice = fromTable
        ? ` ${new InterestRateUnavailableError('RATE_NOT_FOUND', { interestType: claimBucket.interestType, date: gaps[0].from }).message}`
        : '';
      throw new InterestEngineError(
        InterestEngineErrorCode.E_RATE_GAP,
        `Faiz oranı eksik: ${gaps.map((gap) => (gap.from === gap.to ? gap.from : `${gap.from}–${gap.to}`)).join(', ')} döneminde oran yok; faiz hesaplanmadı.${advice}`,
        { gaps: gaps.map((gap) => ({ from: gap.from, to: addDays(gap.to, 1), days: calculateDays(gap.from, gap.to) + 1 })) },
      );
    }

    const cuts = [
      ...(options.enforcementDate ? [options.enforcementDate] : []),
      ...(options.paymentDates ?? []).map((date) => adjustEndDateForPayment(date, options.sameDayPaymentRule)),
    ];
    const segments: Segment[] = [];
    const rawInterests: number[] = [];
    for (const piece of pieces) {
      const bounds = [...new Set([piece.from, ...cuts.filter((cut) => cut > piece.from && cut < piece.toExclusive), piece.toExclusive])].sort();
      for (let i = 0; i < bounds.length - 1; i++) {
        const [periodStart, periodEnd] = [bounds[i], bounds[i + 1]];
        const days = calculateDays(periodStart, periodEnd);
        const interest = calculateSegmentInterest(claimBucket.amount, piece.annualRate, days, basis);
        rawInterests.push(interest);
        segments.push({
          claimBucketId: claimBucket.id,
          periodStart,
          periodEnd,
          days,
          rate: piece.annualRate,
          rateId: piece.rateId,
          ...(piece.rateIds ? { rateIds: piece.rateIds } : {}),
          rateSource: piece.rateSource,
          principal: claimBucket.amount,
          segmentInterest: options.roundingScope === RoundingScope.PER_SEGMENT ? roundMoney(interest, options.roundingMode) : interest,
          phase: determinePhase(periodStart, periodEnd, options.enforcementDate),
          dayCountRule: getDayCountRuleString(basis),
          ...(piece.rateKind ? { rateKind: piece.rateKind } : {}),
          ...(claimBucket.component && claimBucket.component !== 'PRINCIPAL' ? { component: claimBucket.component } : {}),
          ...(piece.warnings.length > 0 ? { warnings: piece.warnings } : {}),
        });
      }
    }

    const { total, roundingDifference } = calculateTotalInterest(rawInterests, options.roundingMode, options.roundingScope);
    const phaseTotal = (phase: Segment['phase']) =>
      segments.filter((segment) => segment.phase === phase).reduce((sum, segment) => sum + segment.segmentInterest, 0);
    const { preEnforcementInterest, postEnforcementInterest } = options.enforcementDate
      ? reconcileEnforcementPhaseInterest(total, phaseTotal('PRE_ENFORCEMENT'), phaseTotal('POST_ENFORCEMENT'), options.roundingMode)
      : { preEnforcementInterest: 0, postEnforcementInterest: 0 };

    return {
      segments,
      totalInterest: total,
      preEnforcementInterest,
      postEnforcementInterest,
      roundingDifference,
      timeline: [...new Set([startDate, ...segments.flatMap((segment) => [segment.periodStart, segment.periodEnd]), endDate])].sort(),
    };
  }
}
