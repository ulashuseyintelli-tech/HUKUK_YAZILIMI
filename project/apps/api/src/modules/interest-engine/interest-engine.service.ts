/**
 * Task 13.1 - Interest Engine Main Service (Orchestration)
 * 
 * calculate() metodu: strategy → rate → segments → policy → allocation → report → audit
 * 
 * Pipeline:
 * 1. Validate input
 * 2. Select strategy based on case type
 * 3. Get rates for period (using strategy config)
 * 4. Policy Gate validation (using strategy config)
 * 5. Build segments
 * 6. Allocate payments (if any)
 * 7. Generate report
 * 8. Write audit record
 */

import { unsupportedInterestReason } from './supported-types/interest-type-catalog';
import { Injectable, Optional } from '@nestjs/common';
import {
  CalculationRequest,
  CalculationResult,
  type FinalDebtState,
  generateInputHash,
  DEFAULT_INTERPRETATION_PROFILE_ID,
} from './types/calculation.types';
import { ClaimBucket, Payment, Segment, AllocationStep, InterestTypeCode, AncillaryType } from './types/domain.types';
// E-G2a: fixedRate zorunluluk predicate'i + % → 0-1 dönüştürücü (TEK kaynak, packages/types).
import { requiresFixedRate, percentToRate } from '@shared/types';
import { CalculationMode, RoundingMode, RoundingScope } from './types/common.types';
import { RateEntry, RateSourceType } from './rates/rate-entry.entity';
import { buildCoverageMap, hasContractSchedule } from './calc-prep/rate-coverage';
import { INTEREST_DAY_RULE } from './calc-prep/day-rule';
import { generateRateTableVersion } from './rates/rate-version-hash';
import { PolicyGateV2Service } from './policy-gate/policy-gate-v2.service';
import { SegmentBuilderService, SegmentBuildResult } from './segments/segment-builder.service';
import { adjustEndDateForPayment, determinePhase } from './segments/day-count-calculator';
import {
  calculateTotalInterest,
  reconcileEnforcementPhaseInterest,
} from './segments/interest-formula';
import { 
  AllocationEngineService, 
  AllocationOptions,
  ClaimDebtState,
} from './allocation/allocation-engine.service';
import { ClaimPriorityRule } from './allocation/claim-priority.service';
import { fromCents, toCents } from './allocation/minor-unit';
import { LegalReportRendererService } from './reporter/legal-report-renderer.service';
import { AuditWriterService } from './audit/audit-writer.service';
import { InterestEngineError, InterestEngineErrorCode } from './errors/interest-engine-errors';
import { RateProviderService } from './rates/rate-provider.service';
import { InterestRateUnavailableError } from './rates/interest-rate-unavailable';
import { toEntityRate } from './rates/to-entity-rate';
import { toTurkeyCalendarDay } from '../../common/turkey-calendar';
import { VersionPinningService } from './version/version-pinning.service';
import { StrategySelectorService } from './strategy/strategy-selector.service';
import { CaseTypeStrategy, CaseMetadata } from './strategy/case-type-strategy.interface';

// ═══════════════════════════════════════════════════════════════════════════
// ENGINE VERSION
// ═══════════════════════════════════════════════════════════════════════════

export const ENGINE_VERSION = '1.0.0';

// ═══════════════════════════════════════════════════════════════════════════
// INTEREST ENGINE SERVICE
// ═══════════════════════════════════════════════════════════════════════════

@Injectable()
export class InterestEngineService {
  constructor(
    private readonly policyGate: PolicyGateV2Service,
    private readonly segmentBuilder: SegmentBuilderService,
    private readonly allocationEngine: AllocationEngineService,
    private readonly reportRenderer: LegalReportRendererService,
    private readonly auditWriter: AuditWriterService,
    private readonly versionPinning: VersionPinningService,
    @Optional() private readonly strategySelector?: StrategySelectorService,
    @Optional() private readonly rateProvider?: RateProviderService,
  ) {}

  /**
   * Main calculation entry point
   * 
   * Pipeline:
   * 1. Validate input & generate hash
   * 2. Select strategy based on case metadata
   * 3. Get rates for period (using strategy config)
   * 4. Policy Gate validation (using strategy config)
   * 5. Build segments for each claim
   * 6. Allocate payments (if any)
   * 7. Generate result
   * 8. Write audit record
   */
  async calculate(
    request: CalculationRequest,
    rates: RateEntry[],
    tenantId: string,
    userId?: string,
  ): Promise<CalculationResult> {
    // D-A PR-2: orkestratör = saf hesap (computeBalance) + audit side-effect (writeAuditRecord).
    // Public imza KORUNUR (controller + testler etkilenmez); side-effect tek noktada izole.
    // D-A PR-3: interpretationProfileId BACKEND'de türetilir (request/API'den GELMEZ; Hard Rule #13).
    // SEAM: registry/strategy getter (Sprint 3) gelene kadar tek profil = DEFAULT_INTERPRETATION_PROFILE_ID.
    const interpretationProfileId = DEFAULT_INTERPRETATION_PROFILE_ID;
    const result = this.computeBalance(request, rates, new Date().toISOString(), interpretationProfileId);
    result.auditLogId = await this.writeAuditRecord(
      request,
      result,
      result.segments,
      result.allocations,
      rates,
      tenantId,
      userId,
    );
    return result;
  }

  /**
   * Saf hesap çekirdeği (D-A PR-2): I/O yok, side-effect yok, deterministik.
   * Aynı (request, rates, now) → aynı CalculationResult (auditLogId='' döner; audit'i calculate() yazar).
   * `now` ENJEKTE edilir (duvar-saati determinizm sızıntısı yok); asOf zaten request.asOfDate'tedir.
   *
   * @remarks
   * Çağrıldığı yerler:
   * - InterestEngineService.calculate() → orkestratör (audit ile).
   * - CaseBalanceService.computeCaseBalance() → backend balance/display ve shadow evidence icin read-only hesap.
   * - (gelecek) preview / case_balance_view projection → audit'siz saf hesap (D-E).
   */
  computeBalance(
    request: CalculationRequest,
    rates: RateEntry[],
    now: string,
    interpretationProfileId: string,
  ): CalculationResult {
    // 1. Validate input & generate hash (profil hash'e dahil → farklı profil = farklı hash)
    this.validateRequest(request);
    const inputHash = generateInputHash(request, interpretationProfileId);

    // 2. Select strategy based on case metadata (if strategy selector available)
    const strategy = this.selectStrategy(request);
    const strategyConfig = strategy ? {
      rateConfig: strategy.getRateConfig(),
      policyConfig: strategy.getPolicyConfig(),
      claimConfig: strategy.getClaimConfig(),
    } : null;

    // 3. Apply strategy defaults to request options (if not explicitly set)
    const effectiveOptions = this.applyStrategyDefaults(request.options, strategyConfig);

    // 4. Build coverage map
    const coverageMap = buildCoverageMap(request.claimBuckets, rates, request.asOfDate);

    // 5. Generate rate table version hash
    const rateTableVersion = generateRateTableVersion(rates);

    // 6. Version pinning
    const versions = this.versionPinning.enforceVersionPinning(
      request.mode,
      {},
      rateTableVersion,
    );

    // 7. Policy Gate validation (using strategy config for gap policy)
    const policyResult = this.policyGate.validate(
      { ...request, options: effectiveOptions },
      coverageMap,
    );

    // Check if blocked
    if (!policyResult.canProceed) {
      throw new InterestEngineError(
        InterestEngineErrorCode.E_RATE_GAP,
        'Hesaplama politika kuralları nedeniyle engellendi',
        { 
          gaps: coverageMap.gaps,
          blockedBy: policyResult.blockedBy,
        },
      );
    }

    // 8-9. Faiz ve mahsup TEK akışta yürür: her ödemeden önce o güne kadarki faiz işler, ödeme yalnız ödendiği günde var
    // olan borca mahsup edilir, sonraki faiz kalan matrahtan devam eder. Ödeme yoksa aynı akış tek adımdır.
    const { segmentResults, allocationResult } = this.accrueAndAllocate(request, rates, effectiveOptions);

    // 10. Calculate totals
    const { totalInterest, preEnforcementInterest, postEnforcementInterest } =
      this.calculateTotals(segmentResults, request.enforcementDate !== undefined, effectiveOptions.roundingMode);

    const allSegments = this.collectAllSegments(segmentResults);
    const totalDue = this.calculateTotalDue(allocationResult.finalDebtStates);
    const finalDebtStates = allocationResult.finalDebtStates.map((state) => this.toFinalDebtStateSnapshot(state));

    // 11. Generate result
    const result: CalculationResult = {
      caseId: request.caseId,
      calculatedAt: now,
      asOfDate: request.asOfDate,
      totalInterest,
      totalDue,
      preEnforcementInterest,
      postEnforcementInterest,
      segments: allSegments,
      allocations: request.payments && request.payments.length > 0 ? allocationResult.steps : undefined,
      finalDebtStates,
      policyWarnings: policyResult.warnings,
      legalText: this.generateLegalText(request, allSegments),
      interestType: this.resultInterestType(request.claimBuckets),
      auditLogId: '', // Will be set after audit write
      inputHash,
      rateTableVersion: versions.rateTableVersion,
      engineVersion: versions.engineVersion,
      ruleVersion: versions.ruleVersion,
      dayCountRule: `Actual/${effectiveOptions.dayCountBasis}`,
      sameDayPaymentRule: effectiveOptions.sameDayPaymentRule,
      roundingMode: effectiveOptions.roundingMode,
      roundingScope: effectiveOptions.roundingScope,
      gapPolicy: effectiveOptions.gapPolicy,
      claimPriorityRule: effectiveOptions.claimPriorityRule,
      // Strategy info (if used)
      strategyUsed: strategy?.name,
      // D-A PR-3: yorum profili echo (audit/rapor görünürlüğü)
      interpretationProfileId,
    };

    // computeBalance SAF: audit YAZMAZ; auditLogId='' döner (calculate() orkestratörü doldurur).
    return result;
  }

  /**
   * Select strategy based on case metadata
   */
  private selectStrategy(request: CalculationRequest): CaseTypeStrategy | null {
    if (!this.strategySelector) {
      return null;
    }

    const metadata: CaseMetadata = {
      caseType: request.caseType,
      claimType: request.claimBuckets[0]?.claimType,
      isCommercial: request.isCommercial,
      currency: request.claimBuckets[0]?.currency,
    };

    try {
      return this.strategySelector.selectStrategy(metadata);
    } catch {
      // If strategy selection fails, continue without strategy
      return null;
    }
  }

  /**
   * Apply strategy defaults to request options
   */
  private applyStrategyDefaults(
    options: CalculationRequest['options'],
    strategyConfig: {
      rateConfig: ReturnType<CaseTypeStrategy['getRateConfig']>;
      policyConfig: ReturnType<CaseTypeStrategy['getPolicyConfig']>;
      claimConfig: ReturnType<CaseTypeStrategy['getClaimConfig']>;
    } | null,
  ): CalculationRequest['options'] {
    if (!strategyConfig) {
      return options;
    }

    const { policyConfig } = strategyConfig;

    return {
      ...options,
      // Apply strategy defaults only if not explicitly set
      roundingScope: options.roundingScope || policyConfig.defaultRoundingScope as 'TOTAL_ONLY' | 'PER_SEGMENT',
      roundingMode: options.roundingMode || policyConfig.defaultRoundingMode as 'HALF_UP' | 'FLOOR' | 'CEIL',
      claimPriorityRule: options.claimPriorityRule || policyConfig.defaultClaimPriorityRule as ClaimPriorityRule,
      sameDayPaymentRule: options.sameDayPaymentRule || policyConfig.sameDayPaymentRule as 'START_OF_DAY' | 'END_OF_DAY',
      gapPolicy: options.gapPolicy || policyConfig.gapPolicy as 'BLOCK' | 'WARN' | 'IGNORE',
    };
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // PRIVATE METHODS
  // ═══════════════════════════════════════════════════════════════════════════

  private validateRequest(request: CalculationRequest): void {
    if (!request.caseId) {
      throw new InterestEngineError(
        InterestEngineErrorCode.E_MISSING_REQUIRED,
        'Dosya numarası zorunludur',
        { missingFields: ['caseId'] },
      );
    }

    if (!request.claimBuckets || request.claimBuckets.length === 0) {
      throw new InterestEngineError(
        InterestEngineErrorCode.E_MISSING_REQUIRED,
        'En az bir alacak kalemi zorunludur',
        { missingFields: ['claimBuckets'] },
      );
    }

    if (!request.asOfDate) {
      throw new InterestEngineError(
        InterestEngineErrorCode.E_MISSING_REQUIRED,
        'Hesap tarihi zorunludur',
        { missingFields: ['asOfDate'] },
      );
    }

    // E-G2a/Q3: KANONİK ENFORCEMENT — fixedRate zorunlu türde (COMMERCIAL_FIXED/CONTRACTUAL)
    // oran yoksa generic hataya DÜŞME; net E_FIXED_RATE_REQUIRED üret (silent default yok).
    // claim.fixedRate burada 0-1 (ClaimBucket kanoniktir; % dönüşümü intake sınırında yapılır).
    for (const claim of request.claimBuckets) {
      if (claim.nonAccruing || hasContractSchedule(claim.rateSchedule)) continue;
      if (requiresFixedRate(claim.interestType) && claim.fixedRate == null) {
        throw new InterestEngineError(
          InterestEngineErrorCode.E_FIXED_RATE_REQUIRED,
          `Sabit oranlı faiz türü (${claim.interestType}) için fixedRate zorunludur`,
          { claimId: claim.id, interestType: claim.interestType },
        );
      }
    }
  }

  /** Sonucun tek tür alanı: faizi istenen ilk asıl alacağın türü; faiz istenen kalem yoksa NO_INTEREST. */
  private resultInterestType(claims: ClaimBucket[]): string {
    const typed = (claim: ClaimBucket) => claim.nonAccruing !== 'NO_INTEREST_DECLARED' && claim.nonAccruing !== 'NO_INTEREST_BASIS';
    const claim =
      claims.find((item) => (item.component ?? 'PRINCIPAL') === 'PRINCIPAL' && typed(item)) ?? claims.find((item) => !item.nonAccruing);
    return claim?.interestType ?? 'NO_INTEREST';
  }

  private accrueAndAllocate(
    request: CalculationRequest,
    rates: RateEntry[],
    effectiveOptions: CalculationRequest['options'],
  ): {
    segmentResults: Map<string, SegmentBuildResult>;
    allocationResult: { steps: AllocationStep[]; finalDebtStates: ClaimDebtState[] };
  } {
    const claimDebtStates = this.createInitialClaimDebtStates(request);
    const lastAccrualBoundary = new Map<string, string>();
    for (const claim of request.claimBuckets) {
      lastAccrualBoundary.set(claim.id, claim.ibrazTarihi || claim.startDate);
    }
    const accrueUpTo = (toDate: string) => {
      for (const claimState of claimDebtStates) {
        const fromDate = lastAccrualBoundary.get(claimState.claimId)!;
        if (toDate <= fromDate) continue;
        this.accrueInterestForCurrentBase(claimState, fromDate, toDate, rates, request, effectiveOptions);
        lastAccrualBoundary.set(claimState.claimId, toDate);
      }
    };

    const allocationOptions: AllocationOptions = {
      claimPriorityRule: effectiveOptions.claimPriorityRule || ClaimPriorityRule.OLDEST_DUE_FIRST,
      ancillaryPriority: effectiveOptions.ancillaryPriority,
    };
    const sortedPayments = [...(request.payments ?? [])].sort((a, b) =>
      a.date.localeCompare(b.date) || (a.recordedAt ?? '').localeCompare(b.recordedAt ?? '') || a.id.localeCompare(b.id),
    );

    const allSteps: AllocationStep[] = [];
    for (const payment of sortedPayments) {
      const paymentBoundary = adjustEndDateForPayment(payment.date, effectiveOptions.sameDayPaymentRule);
      accrueUpTo(paymentBoundary <= request.asOfDate ? paymentBoundary : request.asOfDate);
      allSteps.push(...this.allocationEngine.allocateSinglePayment(
        payment,
        claimDebtStates.filter((state) => !state.claim.bornOn || state.claim.bornOn <= payment.date),
        allocationOptions,
      ));
      allSteps.push(...this.allocateToLaterFees(payment, allSteps, claimDebtStates, allocationOptions));
    }
    accrueUpTo(request.asOfDate);

    return {
      segmentResults: this.buildSegmentResultsFromClaimStates(claimDebtStates, effectiveOptions),
      allocationResult: { steps: allSteps, finalDebtStates: claimDebtStates },
    };
  }

  /** O gün açık bütün borçlardan artan para, defter onu günü sonraki bir masrafa yazdıysa o masraftan düşülür; yazmadıysa düşülmez. */
  private allocateToLaterFees(payment: Payment, steps: readonly AllocationStep[], states: ClaimDebtState[], options: AllocationOptions): AllocationStep[] {
    const fees = payment.laterFees ?? {};
    const later = states.filter((state) => state.claim.bornOn && state.claim.bornOn > payment.date && fees[state.claimId] > 0);
    if (later.length === 0) return [];
    const spent = steps.filter((step) => step.paymentId === payment.id).reduce((sum, step) => sum + step.allocations.reduce((part, row) => part + toCents(row.amountAllocated), 0n), 0n);
    const left = toCents(payment.amount) - spent;
    if (left <= 0n) return [];
    return this.allocationEngine.allocateSinglePayment({ ...payment, amount: fromCents(left), appliesTo: { claimIds: [], feeLimits: fees } }, later, options)
      .map((step) => ({ ...step, paymentAmount: payment.amount }));
  }

  private createInitialClaimDebtStates(request: CalculationRequest): ClaimDebtState[] {
    return request.claimBuckets.map((claim) => {
      const costs = this.ancillaryRecordToMap(claim.costs);
      const ancillaries = this.ancillaryRecordToMap(claim.ancillaries);
      const component = claim.component ?? 'PRINCIPAL';
      if (component === 'COST' || component === 'ANCILLARY') {
        const target = component === 'COST' ? costs : ancillaries;
        const code = claim.componentCode ?? AncillaryType.DIGER;
        target.set(code, (target.get(code) ?? 0) + claim.amount);
      }
      const recorded = component === 'RECORDED_INTEREST';
      return {
        claimId: claim.id,
        claim,
        debtState: {
          principal: component === 'PRINCIPAL' ? claim.amount : 0,
          accruedInterest: recorded ? claim.amount : 0,
          costs,
          ancillaries,
        },
        segments: recorded ? [this.recordedInterestSegment(claim, request.enforcementDate)] : [],
      };
    });
  }

  /** Kayıtlı takip öncesi faiz: motor yeniden hesaplamaz; dökümde sıfır günlük satır olarak tutarı ve kaynağıyla görünür. */
  private recordedInterestSegment(claim: ClaimBucket, enforcementDate?: string): Segment {
    return {
      claimBucketId: claim.id,
      periodStart: claim.startDate,
      periodEnd: claim.startDate,
      days: 0,
      rate: 0,
      rateId: 'RECORDED',
      rateSource: typeof claim.metadata?.source === 'string' ? claim.metadata.source : 'Kayıtlı takip öncesi işlemiş faiz',
      principal: 0,
      segmentInterest: claim.amount,
      phase: determinePhase(claim.startDate, claim.startDate, enforcementDate),
      component: 'RECORDED_INTEREST',
    };
  }

  /** Faizin işlediği kalan tutar: asıl alacakta kalan anapara, masraf / fer'ide kendi kalanı. */
  private accrualBaseOf(state: ClaimDebtState): number {
    const code = state.claim.componentCode ?? AncillaryType.DIGER;
    if (state.claim.component === 'COST') return state.debtState.costs.get(code) ?? 0;
    if (state.claim.component === 'ANCILLARY') return state.debtState.ancillaries.get(code) ?? 0;
    return state.debtState.principal;
  }

  private ancillaryRecordToMap(rec?: Record<string, number | undefined>): Map<AncillaryType, number> {
    const values = new Map<AncillaryType, number>();
    for (const [key, value] of Object.entries(rec ?? {})) {
      if (value != null && value > 0) {
        values.set(key as AncillaryType, value);
      }
    }
    return values;
  }

  /**
   * Kalan matraha [fromDate, toDate) faizi işler. Ödeme günü dönem sınırıdır. Borca yazılan faiz, dökümdeki yuvarlanmış
   * toplamın artışıdır; döküm ile kalan borç + ödenen kuruşu kuruşuna aynı kalır.
   */
  private accrueInterestForCurrentBase(
    claimState: ClaimDebtState,
    fromDate: string,
    toDate: string,
    rates: RateEntry[],
    request: CalculationRequest,
    effectiveOptions: CalculationRequest['options'],
  ): void {
    const base = this.accrualBaseOf(claimState);
    if (claimState.claim.nonAccruing || base <= 0) return;
    const totalOf = () =>
      calculateTotalInterest(
        claimState.segments.map((segment) => segment.segmentInterest),
        effectiveOptions.roundingMode,
        effectiveOptions.roundingScope,
      ).total;
    const before = totalOf();
    const result = this.segmentBuilder.buildSegments(
      { ...claimState.claim, amount: base, startDate: fromDate, ibrazTarihi: undefined },
      toDate,
      rates,
      {
        enforcementDate: request.enforcementDate,
        dayCountBasis: effectiveOptions.dayCountBasis,
        roundingMode: effectiveOptions.roundingMode,
        roundingScope: effectiveOptions.roundingScope,
        sameDayPaymentRule: effectiveOptions.sameDayPaymentRule,
      },
    );
    claimState.segments.push(...result.segments);
    claimState.debtState.accruedInterest = fromCents(
      toCents(claimState.debtState.accruedInterest) + toCents(totalOf()) - toCents(before),
    );
  }

  private buildSegmentResultsFromClaimStates(
    claimDebtStates: ClaimDebtState[],
    effectiveOptions: CalculationRequest['options'],
  ): Map<string, SegmentBuildResult> {
    const results = new Map<string, SegmentBuildResult>();

    for (const claimState of claimDebtStates) {
      const { total, roundingDifference } = calculateTotalInterest(
        claimState.segments.map((segment) => segment.segmentInterest),
        effectiveOptions.roundingMode,
        effectiveOptions.roundingScope,
      );
      const rawPreEnforcementInterest = claimState.segments
        .filter((segment) => segment.phase === 'PRE_ENFORCEMENT')
        .reduce((sum, segment) => sum + segment.segmentInterest, 0);
      const rawPostEnforcementInterest = claimState.segments
        .filter((segment) => segment.phase === 'POST_ENFORCEMENT')
        .reduce((sum, segment) => sum + segment.segmentInterest, 0);
      const hasEnforcementPhase = claimState.segments.some((segment) => segment.phase !== undefined);
      const { preEnforcementInterest, postEnforcementInterest } = hasEnforcementPhase
        ? reconcileEnforcementPhaseInterest(
            total,
            rawPreEnforcementInterest,
            rawPostEnforcementInterest,
            effectiveOptions.roundingMode,
          )
        : { preEnforcementInterest: 0, postEnforcementInterest: 0 };
      const timeline = Array.from(new Set(
        claimState.segments.flatMap((segment) => [segment.periodStart, segment.periodEnd]),
      )).sort();

      results.set(claimState.claimId, {
        segments: claimState.segments,
        totalInterest: total,
        preEnforcementInterest,
        postEnforcementInterest,
        roundingDifference,
        timeline,
      });
    }

    return results;
  }

  private calculateTotals(
    segmentResults: Map<string, SegmentBuildResult>,
    hasEnforcementDate: boolean,
    roundingMode: RoundingMode,
  ): { totalInterest: number; preEnforcementInterest: number; postEnforcementInterest: number } {
    let totalInterestCents = 0n;
    let preEnforcementInterestCents = 0n;
    let postEnforcementInterestCents = 0n;

    for (const result of segmentResults.values()) {
      totalInterestCents += toCents(result.totalInterest);
      preEnforcementInterestCents += toCents(result.preEnforcementInterest);
      postEnforcementInterestCents += toCents(result.postEnforcementInterest);
    }

    const totalInterest = fromCents(totalInterestCents);
    if (!hasEnforcementDate) {
      return { totalInterest, preEnforcementInterest: 0, postEnforcementInterest: 0 };
    }

    return {
      totalInterest,
      ...reconcileEnforcementPhaseInterest(
        totalInterest,
        fromCents(preEnforcementInterestCents),
        fromCents(postEnforcementInterestCents),
        roundingMode,
      ),
    };
  }

  private collectAllSegments(segmentResults: Map<string, SegmentBuildResult>): Segment[] {
    const allSegments: Segment[] = [];
    for (const result of segmentResults.values()) {
      allSegments.push(...result.segments);
    }
    return allSegments;
  }

  private toFinalDebtStateSnapshot(state: ClaimDebtState): FinalDebtState {
    return {
      claimId: state.claimId,
      currency: state.claim.currency,
      principal: state.debtState.principal,
      accruedInterest: state.debtState.accruedInterest,
      costs: this.mapToAncillaryRecord(state.debtState.costs),
      ancillaries: this.mapToAncillaryRecord(state.debtState.ancillaries),
    };
  }

  private mapToAncillaryRecord(map: Map<AncillaryType, number>): Record<AncillaryType, number> {
    const out: Partial<Record<AncillaryType, number>> = {};
    for (const [key, value] of map.entries()) {
      out[key] = value;
    }
    return out as Record<AncillaryType, number>;
  }

  /** Kalan borç: anapara + faiz + masraf + fer'i (kuruş toplamı). */
  private calculateTotalDue(states: ClaimDebtState[]): number {
    let cents = 0n;
    for (const { debtState } of states) {
      cents += toCents(debtState.principal) + toCents(debtState.accruedInterest);
      for (const value of [...debtState.costs.values(), ...debtState.ancillaries.values()]) cents += toCents(value);
    }
    return fromCents(cents);
  }

  private generateLegalText(request: CalculationRequest, segments: Segment[]): string {
    const interestType = this.resultInterestType(request.claimBuckets);
    const dayCount = `Gün sayımı: Actual/${request.options.dayCountBasis}.`;
    const rates = [...new Set(segments.filter((s) => s.days > 0).map((s) => `%${(s.rate * 100).toFixed(2)}`))];
    if (interestType === 'NO_INTEREST') return `Faiz işletilen kalem yok. ${dayCount}`;
    if (rates.length === 0) return `${interestType} uyarınca hesap gününe kadar işlemiş faiz yok. ${dayCount}`;
    return `${interestType} uyarınca hesaplanan faiz. Uygulanan oranlar: ${rates.join(', ')}. ${dayCount}`;
  }

  private async writeAuditRecord(
    request: CalculationRequest,
    result: CalculationResult,
    segments: Segment[],
    allocations: AllocationStep[] | undefined,
    rates: RateEntry[],
    tenantId: string,
    userId?: string,
  ): Promise<string> {
    // Write main record
    const recordId = await this.auditWriter.writeRecord({
      caseId: request.caseId,
      inputHash: result.inputHash,
      request: request as unknown as Record<string, unknown>,
      totalInterest: result.totalInterest,
      totalDue: result.totalDue,
      segmentCount: segments.length,
      warningCount: result.policyWarnings.length,
      rateTableVersion: result.rateTableVersion,
      engineVersion: result.engineVersion,
      ruleVersion: result.ruleVersion,
      interpretationProfileId: result.interpretationProfileId ?? DEFAULT_INTERPRETATION_PROFILE_ID,
      mode: request.mode,
      calculatedAt: result.calculatedAt,
    }, tenantId, userId);

    // Write trace for LEGAL_REPORT mode
    if (request.mode === CalculationMode.LEGAL_REPORT) {
      await this.auditWriter.writeTrace(
        recordId,
        segments,
        allocations,
        rates,
      );
    }

    return recordId;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PREVIEW CALCULATION (Phase 3.1 - Tek Kaynak)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Preview hesaplama - aynı matematik, daha az bürokrasi
   * 
   * calculate() ile AYNI:
   * - Rate lookup
   * - Segment builder
   * - Day count
   * - Rounding
   * 
   * calculate() ile FARKLI:
   * - NO audit log
   * - NO execution record
   * - NO hard policy gate (sadece soft warning)
   * 
   * @see docs/single-source-of-truth-architecture.md - Phase 3.1
   */
  async previewCalculation(params: {
    principalAmount: number;
    startDate: string;
    endDate: string;
    interestType: string;
    fixedRate?: number;
    currency?: string;
    dayCountBasis?: number;
    /** Kimliği doğrulanmış kiracı; verilmezse değişken oran okunmaz (RATE_NOT_FOUND). İstek gövdesinden ALINMAZ. */
    tenantId?: string;
  }): Promise<InterestPreviewResult> {
    const { 
      principalAmount, 
      interestType, 
      fixedRate,
      currency = 'TRY',
      dayCountBasis = INTEREST_DAY_RULE.dayCountBasis,
    } = params;

    const warnings: PreviewWarning[] = [];

    // 1. Takvim günleri (oran satırları güne bağlıdır)
    const startDate = toTurkeyCalendarDay(String(params.startDate));
    const endDate = toTurkeyCalendarDay(String(params.endDate));
    
    if (!startDate || !endDate || startDate >= endDate) {
      return {
        success: false,
        error: {
          code: 'INVALID_DATE_RANGE',
          message: 'Bitiş tarihi başlangıç tarihinden sonra olmalıdır.',
        },
      };
    }

    // E-G2a/Q3: validateRequest guard'ının PREVIEW yansıması — fixedRate zorunlu türde oran
    // yoksa generic RATE_NOT_FOUND yerine net FIXED_RATE_REQUIRED döndür (silent default yok).
    if (requiresFixedRate(interestType) && fixedRate === undefined) {
      return {
        success: false,
        error: {
          code: 'FIXED_RATE_REQUIRED',
          message: `Sabit oranlı faiz türü (${interestType}) için fixedRate (oran) zorunludur`,
        },
      };
    }

    // Desteklenmeyen tür hesaplanmaz; neden, form seçenekleriyle aynı listeden gelir (K-19)
    const unsupported = unsupportedInterestReason(interestType);
    if (unsupported) return { success: false, error: { code: 'UNSUPPORTED_INTEREST_TYPE', message: unsupported } };

    if (!requiresFixedRate(interestType) && !(Object.values(InterestTypeCode) as string[]).includes(interestType)) {
      return { success: false, error: { code: 'RATE_NOT_FOUND', message: `Faiz türü tanınmıyor: ${interestType}` } };
    }

    // Döviz alacağında kaleme yazılı oran, kaynağı oran çizelgesinde olmadan hesaba girmez (motorla aynı kural); çizelge burada okunmaz
    if (currency !== 'TRY' && requiresFixedRate(interestType)) {
      return {
        success: false,
        error: {
          code: 'RATE_NOT_FOUND',
          message: `${currency} alacağında yazılı oran tek başına hesaba girmez; oranın yazılı kaynağı (sözleşme maddesi, ilam ya da banka yazısı) alacağın oran çizelgesinde kayıtlı olmalıdır. Ön izleme çizelgeyi okumaz; kaynağı kayıtlı alacağın faizi dosyanın Hesap Özeti ekranında görünür.`,
        },
      };
    }

    // 2. Dönemin oranları: sabit oran kullanıcının yazdığı değerdir, değişken oran `rate_schedule` satırlarıdır.
    // Eksik gün varsa tahmin üretilmez.
    let rates: RateEntry[];
    try {
      rates = await this.getPreviewRates({ interestType: interestType as InterestTypeCode, currency, startDate, endDate, fixedRate, tenantId: params.tenantId });
    } catch (error) {
      if (!(error instanceof InterestRateUnavailableError)) throw error;
      return {
        success: false,
        error: { code: error.reason === 'SOURCE_UNREADABLE' ? 'SERVICE_UNAVAILABLE' : 'RATE_NOT_FOUND', message: error.message },
      };
    }

    // 3. Build coverage map - GERÇEK coverage analizi
        // 3. Hesap motorunun kovası
    const claimBucket: ClaimBucket = {
      id: 'preview',
      amount: principalAmount,
      currency: currency as 'TRY' | 'USD' | 'EUR' | 'GBP' | 'CHF',
      startDate,
      interestType: interestType as InterestTypeCode,
      dayCountBasis: dayCountBasis as 365 | 360,
      // Değişken türde gövdedeki oran yok sayılır; oran kaynaktan gelir
      fixedRate: requiresFixedRate(interestType) && fixedRate !== undefined ? percentToRate(fixedRate) : undefined, // E-G2a: % → 0-1
    };

    // 4. Kapsama: hesap ile aynı kural
    const coverage = buildCoverageMap([claimBucket], rates, endDate);

    // Coverage warnings
    if (coverage.gaps.length > 0) {
      warnings.push({
        code: 'RATE_GAP',
        severity: 'warn',
        message: `Oran tablosunda ${coverage.gaps.length} boşluk tespit edildi`,
        evidence: { 
          gaps: coverage.gaps.slice(0, 3), // Max 3 gap göster
          totalGapDays: coverage.gaps.reduce((sum, g) => sum + g.days, 0),
        },
      });
    }
    
    if (coverage.overlaps.length > 0) {
      warnings.push({
        code: 'RATE_OVERLAP',
        severity: 'info',
        message: 'Oran tablosunda çakışma tespit edildi; en yeni kayıt kullanıldı',
        evidence: { overlaps: coverage.overlaps.slice(0, 3) },
      });
    }

    const segmentResult = this.segmentBuilder.buildSegments(
      claimBucket,
      endDate,
      rates,
      {
        dayCountBasis: dayCountBasis as 365 | 360,
        roundingMode: RoundingMode.HALF_UP,
        roundingScope: RoundingScope.PER_SEGMENT,
        sameDayPaymentRule: INTEREST_DAY_RULE.sameDayPaymentRule,
      },
    );

    // 5. K-44: bütün dönemler döner (kesme yok); her dönem kendi oran satırının kaynağını taşır
    const segments = segmentResult.segments;
    const rateRow = new Map(rates.map((rate) => [rate.id, rate]));

    // 6. Dönemin son gününde geçerli oran; dönem içindeki değişiklik `segments`'te ayrı ayrı görünür
    const totalDays = segmentResult.segments.reduce((sum, s) => sum + s.days, 0);
    const lastSegment = segmentResult.segments[segmentResult.segments.length - 1];

    // 7. Return enhanced result
    return {
      success: true,
      data: {
        estimatedInterest: segmentResult.totalInterest,
        currentRate: lastSegment ? Math.round(lastSegment.rate * 10000) / 100 : 0,
        days: totalDays,
        interestType,
        dayCountBasis,
        formula: `Segment-based calculation (${segments.length} segments)`,
        // Phase 3.1.1: Segment detayları
        preEnforcementInterest: segmentResult.preEnforcementInterest,
        postEnforcementInterest: segmentResult.postEnforcementInterest,
      },
      segments: segments.map(s => ({
        startDate: s.periodStart,
        endDate: s.periodEnd,
        days: s.days,
        annualRatePct: Math.round(s.rate * 10000) / 100, // Decimal to %
        principal: s.principal,
        interest: s.segmentInterest,
        phase: s.phase,
        rateId: s.rateId,
        rateSource: [...new Set((s.rateIds ?? [s.rateId]).map((id) => rateRow.get(id)?.sourceReference ?? s.rateSource))].join('; '),
      })),
      segmentsMeta: { total: segments.length, returned: segments.length, truncated: false },
      // Phase 3.1.1: Coverage info
      coverage: {
        percent: coverage.coveragePercent,
        totalDays: coverage.totalDays,
        coveredDays: coverage.coveredDays,
        hasGaps: coverage.gaps.length > 0,
        hasOverlaps: coverage.overlaps.length > 0,
      },
      // Phase 3.1.1: Warnings
      warnings,
      versions: {
        engineVersion: ENGINE_VERSION,
        ruleVersion: this.versionPinning.getRuleVersion(),
        rateTableVersion: generateRateTableVersion(rates),
      },
    };
  }

  /** Ön izleme oranları — dosya bakiyesiyle aynı kaynak (`rate_schedule`); sabit türde kullanıcının oranı. */
  private async getPreviewRates(params: {
    interestType: InterestTypeCode;
    currency: string;
    startDate: string;
    endDate: string;
    fixedRate?: number;
    tenantId?: string;
  }): Promise<RateEntry[]> {
    const { interestType, currency, startDate, endDate, fixedRate, tenantId } = params;
    if (requiresFixedRate(interestType) && fixedRate !== undefined) {
      return [{
        id: 'FIXED',
        interestType,
        validFrom: startDate,
        validTo: endDate,
        annualRate: percentToRate(fixedRate), // E-G2a: % → 0-1
        source: RateSourceType.CONTRACT,
        sourceReference: 'Sabit Oran',
        versionHash: 'fixed-rate',
        createdAt: new Date().toISOString(),
      }];
    }
    if (!this.rateProvider || !tenantId) {
      throw new InterestRateUnavailableError('OFFICE_NOT_FOUND', { interestType });
    }
    return (await this.rateProvider.requireRatesForPeriod({ tenantId, interestType, currency, startDate, endDate })).map(toEntityRate);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// PREVIEW TYPES (Phase 3.1.1 Enhanced)
// ═══════════════════════════════════════════════════════════════════════════

export interface PreviewWarning {
  code: string;
  severity: 'info' | 'warn';
  message: string;
  evidence?: Record<string, unknown>;
}

export interface PreviewSegment {
  startDate: string;
  endDate: string;
  days: number;
  annualRatePct: number;
  principal: number;
  interest: number;
  phase?: 'PRE_ENFORCEMENT' | 'POST_ENFORCEMENT';
  /** Uygulanan `rate_schedule` satırı; sabit oranda `FIXED`. */
  rateId?: string;
  rateSource?: string;
}

export interface PreviewCoverage {
  percent: number;
  totalDays: number;
  coveredDays: number;
  hasGaps: boolean;
  hasOverlaps: boolean;
}

export interface InterestPreviewResult {
  success: boolean;
  data?: {
    estimatedInterest: number;
    currentRate: number;
    days: number;
    interestType: string;
    dayCountBasis: number;
    formula: string;
    // Phase 3.1.1: Detaylı breakdown
    preEnforcementInterest?: number;
    postEnforcementInterest?: number;
  };
  /** Hesabın bütün dönemleri. */
  segments?: PreviewSegment[];
  segmentsMeta?: {
    total: number;
    returned: number;
    truncated: boolean;
  };
  // Phase 3.1.1: Coverage bilgisi
  coverage?: PreviewCoverage;
  // Phase 3.1.1: Warnings
  warnings?: PreviewWarning[];
  error?: {
    code: string;
    message: string;
  };
  versions?: {
    engineVersion: string;
    ruleVersion: string;
    rateTableVersion?: string;
  };
}
