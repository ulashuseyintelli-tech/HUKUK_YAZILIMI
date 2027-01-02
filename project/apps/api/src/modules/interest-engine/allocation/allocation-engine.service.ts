/**
 * Task 8.3 - Allocation Engine Service
 * 
 * Multi-payment allocation with interest recalculation between payments.
 * 
 * Sıra (S22-A, TBK 100-101-102; ayrıntı tbk102-debt-order.ts), 3 borç, OLDEST_DUE_FIRST:
 * 1. Bütün masraflar
 * 2. Bütün fer'iler
 * 3. A'nın faizi → A'nın anaparası → B'nin faizi → B'nin anaparası → C'nin faizi → C'nin anaparası
 */

import { Injectable } from '@nestjs/common';
import { 
  AllocationStep, 
  AllocationCategory, 
  Payment, 
  ClaimBucket,
  Segment,
  AncillaryType,
} from '../types/domain.types';
import { 
  TBK100AllocatorService, 
  DebtState,
  DEFAULT_ANCILLARY_PRIORITY,
} from './tbk100-allocator.service';
import {
  ClaimPriorityService,
  ClaimPriorityRule,
  ClaimWithInterest,
  legalDueOf,
} from './claim-priority.service';
import { InterestEngineError, InterestEngineErrorCode } from '../errors/interest-engine-errors';
import { toCents, fromCents } from './minor-unit';
import { orderDebtShares } from './tbk102-debt-order';

// ═══════════════════════════════════════════════════════════════════════════
// ALLOCATION OPTIONS
// ═══════════════════════════════════════════════════════════════════════════

export interface AllocationOptions {
  claimPriorityRule: ClaimPriorityRule;
  ancillaryPriority?: AncillaryType[];
}

// ═══════════════════════════════════════════════════════════════════════════
// INTEREST CALCULATOR FUNCTION TYPE
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Function to recalculate interest for a claim up to a given date
 * This is injected to avoid circular dependency with SegmentBuilder
 */
export type InterestCalculatorFn = (
  claim: ClaimBucket,
  asOfDate: string,
  currentPrincipal: number,
) => { accruedInterest: number; segments: Segment[] };

// ═══════════════════════════════════════════════════════════════════════════
// CLAIM DEBT STATE
// ═══════════════════════════════════════════════════════════════════════════

export interface ClaimDebtState {
  claimId: string;
  claim: ClaimBucket;
  debtState: DebtState;
  segments: Segment[];
}

// ═══════════════════════════════════════════════════════════════════════════
// ALLOCATION ENGINE RESULT
// ═══════════════════════════════════════════════════════════════════════════

export interface AllocationEngineResult {
  steps: AllocationStep[];
  finalDebtStates: ClaimDebtState[];
  totalAllocated: number;
  totalRemaining: number;
  isFullyPaid: boolean;
}

// ═══════════════════════════════════════════════════════════════════════════
// ALLOCATION ENGINE SERVICE
// ═══════════════════════════════════════════════════════════════════════════

@Injectable()
export class AllocationEngineService {
  constructor(
    private readonly tbk100Allocator: TBK100AllocatorService,
    private readonly claimPriority: ClaimPriorityService,
  ) {}

  /**
   * Allocate multiple payments to multiple claims
   * 
   * Process:
   * 1. Sort payments by date
   * 2. For each payment:
   *    a. Recalculate interest up to payment date
   *    b. Sort claims by priority rule
   *    c. Allocate payment following TBK 100 order across all claims
   * 
   * @param payments - Ödemeler
   * @param claims - Alacak kalemleri
   * @param initialSegments - Her claim için başlangıç segmentleri
   * @param options - Allocation options
   * @param interestCalculator - Faiz yeniden hesaplama fonksiyonu
   */
  allocateMultiplePayments(
    payments: Payment[],
    claims: ClaimBucket[],
    initialSegments: Map<string, Segment[]>,
    options: AllocationOptions,
    interestCalculator?: InterestCalculatorFn,
  ): AllocationEngineResult {
    // Validate inputs
    this.validateInputs(payments, claims);

    // Sort payments by date
    const sortedPayments = [...payments].sort((a, b) => 
      a.date.localeCompare(b.date),
    );

    // Initialize claim debt states
    const claimDebtStates = this.initializeClaimDebtStates(
      claims,
      initialSegments,
    );

    const allSteps: AllocationStep[] = [];
    let totalAllocated = 0;

    // Process each payment
    for (const payment of sortedPayments) {
      // Recalculate interest up to payment date if calculator provided
      if (interestCalculator) {
        this.recalculateInterest(
          claimDebtStates,
          payment.date,
          interestCalculator,
        );
      }

      // Allocate this payment
      const paymentSteps = this.allocateSinglePayment(
        payment,
        claimDebtStates,
        options,
      );

      allSteps.push(...paymentSteps);
      
      // Sum actual allocations from all steps for this payment
      const paymentAllocated = paymentSteps.reduce(
        (sum, step) => sum + step.allocations.reduce(
          (s, a) => s + a.amountAllocated, 0
        ), 0
      );
      totalAllocated += paymentAllocated;
    }

    // Calculate final state
    const totalRemaining = sortedPayments.reduce(
      (sum, p) => sum + p.amount,
      0,
    ) - totalAllocated;

    const isFullyPaid = claimDebtStates.every(
      cds => this.tbk100Allocator.isFullyPaid(cds.debtState),
    );

    return {
      steps: allSteps,
      finalDebtStates: claimDebtStates,
      totalAllocated,
      totalRemaining: Math.max(0, totalRemaining),
      isFullyPaid,
    };
  }

  /**
   * Allocate a single payment to multiple claims
   * 
   * 1. All claims' costs (masraf, by priority order)
   * 2. All claims' ancillaries (fer'i, by priority order)
   * 3. Debt by debt (TBK 101-102): its interest, then its principal
   *
   * `laterStates`: günü ödemeden sonra olan masraf ve fer'iler. Defter artan parayı onlara yazdıysa (`payment.laterFees`) ödeyenin sorumlu
   * olduğu borçlardan sonra, başka borçlunun borçlarından önce sayılır.
   *
   * <remarks>Çağrıldığı yerler: InterestEngineService.accrueAndAllocate(), allocateMultiplePayments().</remarks>
   */
  allocateSinglePayment(
    payment: Payment,
    claimDebtStates: ClaimDebtState[],
    options: AllocationOptions,
    laterStates: ClaimDebtState[] = [],
  ): AllocationStep[] {
    // R3 (961bbaf3 dilimi, PR-3h): negatif ödeme normalize edilmeden ÖNCE, orijinal
    // number girdi üzerinde reddedilir. Sebep: cents dönüşümü HALF_UP away-from-zero
    // yuvarlama kullanır — küçük negatif dust değerleri (örn. -0.001) normalize
    // sonrası 0n'a yuvarlanıp bir cents-seviyeli guard'ı atlatabilir. Number-seviyeli
    // guard bunu normalize'a hiç girmeden yakalar. TBK100AllocatorService.allocate()
    // ile aynı desen (E_ALLOCATION_OVERFLOW, normalize öncesi).
    if (payment.amount < 0) {
      throw new InterestEngineError(
        InterestEngineErrorCode.E_ALLOCATION_OVERFLOW,
        'Ödeme tutarı negatif olamaz',
        { paymentAmount: payment.amount, totalDebt: 0, overflow: payment.amount },
      );
    }

    const steps: AllocationStep[] = [];
    // R2 (961bbaf3 dilimi, PR-3h): iç hesap tamamen integer kuruş (bigint) üzerinde
    // yürür; number ↔ cents çevrimi yalnız bu metodun sınırında (TBK100AllocatorService
    // ile aynı desen, minor-unit.ts). Public API (number/Map kontratı) korunur.
    let remainingCents = toCents(payment.amount);

    // Sort claims by priority rule
    const claimsWithInterest: ClaimWithInterest[] = claimDebtStates.map(cds => ({
      claim: cds.claim,
      accruedInterest: cds.debtState.accruedInterest,
      effectiveRate: this.claimPriority.calculateEffectiveRate(cds.segments),
      segments: cds.segments,
    }));

    const sortedClaims = this.claimPriority.sortClaims(
      claimsWithInterest,
      options.claimPriorityRule,
    );

    const claimOrder = sortedClaims.map(c => c.claim.id);
    const ancillaryPriority = options.ancillaryPriority || DEFAULT_ANCILLARY_PRIORITY;

    // Önce bütün masraf, sonra bütün fer'i; ardından borç borç faiz → anapara.
    // İç içe cost+anc DEĞİL: önce TÜM masraf, sonra TÜM fer'i.

    // Ödeyenin sorumlu olmadığı (ya da payı / tavanı sınırlı) masraf ve fer'i bu ödemeyle o sınırdan fazla kapanmaz
    const payable = (claimId: string, owed: bigint): bigint => {
      const limit = payment.appliesTo?.feeLimits?.[claimId];
      const capped = limit !== undefined && toCents(limit) < owed ? toCents(limit) : owed;
      return capped < remainingCents ? capped : remainingCents;
    };

    const payFees = (kind: 'costs' | 'ancillaries', feeStates: readonly ClaimDebtState[], payableOf: (claimId: string, owed: bigint) => bigint) => {
      for (const code of ancillaryPriority) {
        for (const cds of feeStates) {
          if (remainingCents <= 0n) return;
          const before = toCents(cds.debtState[kind].get(code) || 0);
          const allocatedCents = before > 0n ? payableOf(cds.claimId, before) : 0n;
          if (allocatedCents <= 0n) continue;
          cds.debtState[kind].set(code, fromCents(before - allocatedCents));
          remainingCents -= allocatedCents;
          steps.push(this.createAllocationStep(payment, cds.claimId, code, this.getAncillaryLabel(code), fromCents(before), fromCents(allocatedCents), cds.debtState.principal));
        }
      }
    };
    const states = claimOrder.map((claimId) => claimDebtStates.find((c) => c.claimId === claimId)!);

    // 1-2. Bütün alacakların masrafı, sonra bütün fer'ileri; ancillaryPriority sırasıyla
    payFees('costs', states, payable);
    payFees('ancillaries', states, payable);

    // 3-4. BORÇ BORÇ (TBK 100-101-102): her borcun önce faizi, sonra anaparası. Vade sırası yalnız varsayılan kuralda aranır;
    // elle verilen öncelik kuralında borçlar o kuralın sırasıyla ödenir.
    const legalOrder = options.claimPriorityRule === ClaimPriorityRule.OLDEST_DUE_FIRST;
    const scope = payment.appliesTo;
    const interestRoom = new Map(Object.entries(scope?.interestLimits ?? {}).map(([id, limit]) => [id, toCents(limit)]));
    const share = (eligible: (claimId: string) => boolean, limits?: Record<string, number>) => {
      const debts = states.filter((cds) => !this.isAssignedDebt(cds.claim) || eligible(cds.claimId)).map((cds, index) => {
        const principalCents = toCents(cds.debtState.principal);
        const limit = limits?.[cds.claimId];
        const interestCents = toCents(cds.debtState.accruedInterest);
        const room = interestRoom.get(cds.claimId) ?? interestCents;
        return {
          id: cds.claimId,
          due: legalOrder ? legalDueOf(cds.claim) : String(index).padStart(6, '0'),
          interestCents: room < interestCents ? room : interestCents,
          principalCents: limit !== undefined && toCents(limit) < principalCents ? toCents(limit) : principalCents,
          unassigned: !this.isAssignedDebt(cds.claim),
          sequence: cds.claim.sequence,
        };
      });
      for (const part of orderDebtShares({ availableCents: remainingCents, paymentDay: payment.date, debts, first: payment.firstDebt })) {
        const cds = states.find((c) => c.claimId === part.id)!;
        const before = { interest: cds.debtState.accruedInterest, principal: cds.debtState.principal };
        remainingCents -= part.interestCents + part.principalCents;
        if (interestRoom.has(part.id)) interestRoom.set(part.id, interestRoom.get(part.id)! - part.interestCents);
        cds.debtState.accruedInterest = fromCents(toCents(before.interest) - part.interestCents);
        if (part.interestCents > 0n) {
          steps.push(this.createAllocationStep(payment, part.id, 'INTEREST', 'İşlemiş Faiz', before.interest, fromCents(part.interestCents), before.principal));
        }
        if (part.principalCents > 0n) {
          cds.debtState.principal = fromCents(toCents(before.principal) - part.principalCents);
          steps.push(this.createAllocationStep(payment, part.id, 'PRINCIPAL', 'Anapara', before.principal, fromCents(part.principalCents), cds.debtState.principal));
        }
      }
    };
    // Yalnız bazı borçlulara bağlı alacakta ödeme önce o borçlunun sorumlu olduğu borçlara gider; artanı kalan borçlara
    const payLaterFees = () => {
      const limit = (claimId: string, owed: bigint): bigint => [owed, toCents(payment.laterFees?.[claimId] ?? 0), remainingCents].reduce((least, value) => (value < least ? value : least));
      for (const kind of ['costs', 'ancillaries'] as const) payFees(kind, laterStates, limit);
    };
    if (scope) {
      share((claimId) => scope.claimIds.includes(claimId), scope.principalLimits);
      payLaterFees();
      // Payı ya da tavanı aşan tutar fazla ödemedir; başka borçlunun borcundan düşülmez
      const overpaid = toCents(payment.overpaid ?? 0);
      remainingCents = remainingCents > overpaid ? remainingCents - overpaid : 0n;
    }
    share(() => true);
    if (!scope) payLaterFees();

    return steps;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PRIVATE HELPERS
  // ═══════════════════════════════════════════════════════════════════════════

  /** Asıl alacak kovası bir borçtur; masraf, fer'i ve sahibi yazılı olmayan kayıtlı faiz hiçbir borca bağlı değildir. */
  private isAssignedDebt(claim: ClaimBucket): boolean {
    return (claim.component ?? 'PRINCIPAL') === 'PRINCIPAL';
  }

  private validateInputs(payments: Payment[], claims: ClaimBucket[]): void {
    if (claims.length === 0) {
      throw new InterestEngineError(
        InterestEngineErrorCode.E_MISSING_REQUIRED,
        'En az bir alacak kalemi gereklidir',
        { missingFields: ['claims'] },
      );
    }

    for (const payment of payments) {
      if (payment.amount <= 0) {
        throw new InterestEngineError(
          InterestEngineErrorCode.E_ALLOCATION_OVERFLOW,
          'Ödeme tutarı pozitif olmalıdır',
          { paymentAmount: payment.amount, totalDebt: 0, overflow: payment.amount },
        );
      }
    }
  }

  private initializeClaimDebtStates(
    claims: ClaimBucket[],
    initialSegments: Map<string, Segment[]>,
  ): ClaimDebtState[] {
    return claims.map(claim => {
      const segments = initialSegments.get(claim.id) || [];
      const accruedInterest = segments.reduce(
        (sum, s) => sum + s.segmentInterest,
        0,
      );

      return {
        claimId: claim.id,
        claim,
        debtState: this.tbk100Allocator.createDebtState(
          claim.amount,
          accruedInterest,
          claim.costs,
          claim.ancillaries,
        ),
        segments,
      };
    });
  }

  private recalculateInterest(
    claimDebtStates: ClaimDebtState[],
    asOfDate: string,
    interestCalculator: InterestCalculatorFn,
  ): void {
    for (const cds of claimDebtStates) {
      const { accruedInterest, segments } = interestCalculator(
        cds.claim,
        asOfDate,
        cds.debtState.principal,
      );
      
      cds.debtState.accruedInterest = accruedInterest;
      cds.segments = segments;
    }
  }

  private createAllocationStep(
    payment: Payment,
    claimBucketId: string,
    category: AncillaryType | 'INTEREST' | 'PRINCIPAL',
    label: string,
    amountBefore: number,
    amountAllocated: number,
    newPrincipal: number,
  ): AllocationStep {
    return {
      paymentId: payment.id,
      paymentDate: payment.date,
      paymentAmount: payment.amount,
      allocations: [{
        category,
        label,
        amountBefore,
        amountAllocated,
        // R2: amountBefore/amountAllocated çağıranda zaten cent-exact (fromCents) —
        // burada da cents üzerinde çıkarma yapılır (iki temiz number'ın float
        // subtraction'ı yine dust üretebilir), component balance deterministik kalır.
        amountAfter: fromCents(toCents(amountBefore) - toCents(amountAllocated)),
      }],
      remainingPayment: 0, // Will be calculated at the end
      newPrincipal,
      claimBucketId,
    };
  }

  private getAncillaryLabel(type: AncillaryType): string {
    const labels: Record<AncillaryType, string> = {
      [AncillaryType.HARC]: 'Harç',
      [AncillaryType.TEBLIGAT_MASRAFI]: 'Tebligat Masrafı',
      [AncillaryType.YARGILAMA_GIDERI]: 'Yargılama Gideri',
      [AncillaryType.VEKALET_UCRETI]: 'Vekalet Ücreti',
      [AncillaryType.CEK_TAZMINATI]: 'Çek Tazminatı',
      [AncillaryType.KOMISYON]: 'Komisyon',
      [AncillaryType.DIGER]: 'Diğer Masraflar',
    };
    return labels[type];
  }
}
