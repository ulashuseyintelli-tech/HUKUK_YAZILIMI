import type { Prisma } from '@prisma/client';
import { toCents } from '../allocation/minor-unit';
import { needsSecurityOrder, orderDebtShares, type OrderedDebt } from '../allocation/tbk102-debt-order';
import type { CaseBalanceReader } from './accrued-interest-coverage';

/**
 * S22-A: tahsilatın defterdeki dağılımı, motorun kalan borcuyla aynı kuralı (`orderDebtShares`) ve ödeme gününde motorun ölçtüğü
 * faizi kullanır. Yalnız birden çok asıl alacağı olan dosyada sorulur; tek alacakta sıra zaten tektir. Yalnız okur.
 */
export interface LedgerPrincipal {
  readonly id: string;
  /** Bu ödemenin bu kalemden kapatabileceği tutar (borçlunun payı / tavanı dahil). */
  readonly remainingCents: bigint;
  /** Motor bakiye vermediğinde kullanılan vade; yazılı değilse null. */
  readonly due: string | null;
}

/** Borçların sırası kurulamadığında mahsubun bekletilme nedeni. */
export type DebtOrderHold = 'DEBT_ORDER_NOT_COMPUTABLE' | 'SECURITY_ORDER_UNKNOWN' | 'DESIGNATED_DEBT_NOT_LIABLE';

export type LedgerDebtShares =
  | { readonly resolved: true; readonly interestCents: bigint; readonly principals: ReadonlyMap<string, bigint> }
  | { readonly resolved: false; readonly reason: DebtOrderHold };

/** Defter kaydında saklanan mahsup yönergesi; motor aynı ödemeyi aynı borçlara sayar. */
export interface AllocationDirective {
  readonly v: 1;
  readonly firstDebt?: string;
  readonly appliesTo?: { readonly claimIds: string[]; readonly principalLimits?: Record<string, number> };
}

/**
 * Bozuk yönerge yok sayılmaz: tanınmayan biçim null değil hata verir, bakiye eksik bilgiyle üretilmez.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
export function readAllocationDirective(metadata: unknown): AllocationDirective | null {
  const raw = metadata && typeof metadata === 'object' ? (metadata as { allocationDirective?: unknown }).allocationDirective : undefined;
  if (raw === undefined || raw === null) return null;
  const value = raw as AllocationDirective;
  const ids = value.appliesTo?.claimIds;
  if (value.v !== 1 || (value.firstDebt !== undefined && typeof value.firstDebt !== 'string') ||
    (value.appliesTo !== undefined && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string')))) {
    throw new Error('ALLOCATION_DIRECTIVE_INVALID');
  }
  return value;
}

/**
 * <remarks>Çağrıldığı yerler: SummaryEngineService.computeAllocationPlan() → kalıcı mahsup, bekletilen mahsup ve ödeme önizlemesi.</remarks>
 */
export async function planLedgerDebtShares(
  balances: CaseBalanceReader | undefined,
  db: Prisma.TransactionClient,
  scope: { tenantId: string; caseId: string; day: string; excludeCollectionId?: string },
  input: { availableCents: bigint; principals: readonly LedgerPrincipal[]; allPrincipalIds: ReadonlySet<string>; firstDebt?: string | null },
): Promise<LedgerDebtShares> {
  const balance = await balances?.computeCaseBalance(scope.tenantId, scope.caseId, scope.day, db, { excludeCollectionId: scope.excludeCollectionId, withDebtDue: true });
  const row = balance?.currencyResults.length === 1 ? balance.currencyResults[0] : undefined;
  const states = new Map((row?.result?.finalDebtStates ?? []).map((state) => [state.claimId, state]));
  const debts: OrderedDebt[] = [];
  for (const principal of input.principals) {
    const state = states.get(principal.id);
    // Motorun hesapladığı dosyada bu kalemi görmemesi, faizinin bilinmediği anlamına gelir
    if (row?.result && !state) return { resolved: false, reason: 'DEBT_ORDER_NOT_COMPUTABLE' };
    debts.push({
      id: principal.id,
      due: state ? row?.debtDue?.[principal.id] ?? null : principal.due,
      interestCents: state ? toCents(state.accruedInterest) : 0n,
      principalCents: principal.remainingCents,
    });
  }
  for (const [id, state] of states) {
    if (!input.allPrincipalIds.has(id) && state.accruedInterest > 0) debts.push({ id, due: null, interestCents: toCents(state.accruedInterest), principalCents: 0n, unassigned: true });
  }
  const order = { paymentDay: scope.day, debts, first: input.firstDebt };
  // Bütün borçları kapatan ya da seçilen borçta biten ödemede güvence sırası sonucu değiştirmez
  const openOf = (rows: readonly OrderedDebt[]) => rows.reduce((sum, debt) => sum + debt.interestCents + debt.principalCents, 0n);
  const ahead = openOf(debts.filter((debt) => debt.unassigned || debt.id === input.firstDebt));
  if (input.availableCents > ahead && input.availableCents < openOf(debts) && needsSecurityOrder(order)) return { resolved: false, reason: 'SECURITY_ORDER_UNKNOWN' };
  const shares = orderDebtShares({ ...order, availableCents: input.availableCents });
  return {
    resolved: true,
    interestCents: shares.reduce((sum, share) => sum + share.interestCents, 0n),
    principals: new Map(shares.filter((share) => share.principalCents > 0n).map((share) => [share.id, share.principalCents])),
  };
}
