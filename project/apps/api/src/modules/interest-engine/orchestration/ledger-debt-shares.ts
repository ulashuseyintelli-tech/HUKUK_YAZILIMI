import type { Prisma } from '@prisma/client';
import { fromCents, toCents } from '../allocation/minor-unit';
import { debtOrderHold, orderDebtShares, type OrderedDebt } from '../allocation/tbk102-debt-order';
import type { ClaimBucket, Payment } from '../types/domain.types';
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
export type DebtOrderHold = 'DEBT_ORDER_NOT_COMPUTABLE' | 'SECURITY_ORDER_UNKNOWN' | 'DEBT_DUE_DATE_UNKNOWN' | 'DESIGNATED_DEBT_NOT_LIABLE';

export type LedgerDebtShares =
  | { readonly resolved: true; readonly interestCents: bigint; readonly principals: ReadonlyMap<string, bigint> }
  | { readonly resolved: false; readonly reason: DebtOrderHold };

/** Defter kaydında saklanan mahsup yönergesi; motor aynı ödemeyi aynı borçlara sayar. */
export interface AllocationDirective {
  readonly v: 1;
  readonly firstDebt?: string;
  readonly appliesTo?: { readonly claimIds: string[]; readonly principalLimits?: Record<string, number>; readonly feeLimits?: Record<string, number>; readonly interestLimits?: Record<string, number> };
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
  const limits = [value.appliesTo?.feeLimits, value.appliesTo?.interestLimits].filter((row) => row !== undefined);
  if (value.v !== 1 || (value.firstDebt !== undefined && typeof value.firstDebt !== 'string') ||
    (value.appliesTo !== undefined && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string'))) ||
    !limits.every((row) => row && typeof row === 'object' && Object.values(row).every((limit) => typeof limit === 'number' && limit >= 0))) {
    throw new Error('ALLOCATION_DIRECTIVE_INVALID');
  }
  return value;
}

/**
 * Motorun ödemeyi defterle aynı kalemlere sayması. Günü ödemeden sonra olan masrafa yazılmış artan para ve
 * payı aşan fazla ödeme her dosyada aktarılır. Hiçbir
 * kaleme faiz işlemeyen dosyada sıra toplamı değiştirmez; o dosyada bütün dağılım (kayıtlı takip öncesi faiz dahil) defterden okunur ki rapordaki kalem dökümü ve borçluya
 * özel tutar defterle aynı olsun. Tamamı fazla ödeme olarak ayrılmış kaydın (`heldPaymentIds`) satırı yoktur, hiçbir borca sayılmaz. Faiz işleyen dosyada dağılımı motor kendi kuralıyla kurar, farkı measureCollectionSplit() yakalar.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
export function followLedger(payments: readonly Payment[], buckets: readonly ClaimBucket[], sharesByPayment: ReadonlyMap<string, ReadonlyMap<string, number>>, heldPaymentIds: ReadonlySet<string> = new Set()): Payment[] {
  const interestFree = buckets.every((bucket) => bucket.nonAccruing && bucket.nonAccruing !== 'STARTS_AFTER_AS_OF');
  const isPrincipal = (bucket: ClaimBucket) => (bucket.component ?? 'PRINCIPAL') === 'PRINCIPAL';
  const fees = buckets.filter((bucket) => bucket.component === 'COST' || bucket.component === 'ANCILLARY');
  const recorded = buckets.filter((bucket) => bucket.component === 'RECORDED_INTEREST');
  return payments.map((payment) => {
    const shares = sharesByPayment.get(payment.id);
    // Payı dolmuş borçlunun tümüyle fazla ödemesinin satırı yoktur; yönergesiz satırsız kayıt ise eski ödemedir, motor dağıtır
    const unwritten = shares?.size === 0 && heldPaymentIds.has(payment.id);
    if (!shares || (shares.size === 0 && !payment.appliesTo && !unwritten)) return payment;
    const of = (rows: readonly ClaimBucket[]) => Object.fromEntries(rows.map((bucket) => [bucket.id, shares.get(bucket.id) ?? 0]));
    const later = fees.filter((bucket) => bucket.bornOn && bucket.bornOn > payment.date && (shares.get(bucket.id) ?? 0) > 0);
    const written = [...shares].filter(([id]) => !interestFree || buckets.some((bucket) => bucket.id === id)).reduce((sum, [, share]) => sum + toCents(share), 0n);
    const overpaid = payment.appliesTo || interestFree || unwritten ? toCents(payment.amount) - written : 0n;
    const followed: Payment = {
      ...payment, ...(later.length > 0 ? { laterFees: of(later) } : {}), ...(overpaid > 0n ? { overpaid: fromCents(overpaid) } : {}),
    };
    if (!interestFree) return followed;
    const { firstDebt: _sira, ...rest } = followed;
    const principals = buckets.filter((bucket) => isPrincipal(bucket) && (shares.get(bucket.id) ?? 0) > 0);
    return { ...rest, appliesTo: { claimIds: principals.map(({ id }) => id), principalLimits: of(principals), feeLimits: of(fees), interestLimits: of(recorded) } };
  });
}

/**
 * <remarks>Çağrıldığı yerler: SummaryEngineService.computeAllocationPlan() → kalıcı mahsup, bekletilen mahsup ve ödeme önizlemesi.</remarks>
 */
export async function planLedgerDebtShares(
  balances: CaseBalanceReader | undefined,
  db: Prisma.TransactionClient,
  scope: { tenantId: string; caseId: string; day: string; excludeCollectionId?: string },
  input: {
    availableCents: bigint; principals: readonly LedgerPrincipal[]; allPrincipalIds: ReadonlySet<string>; firstDebt?: string | null;
    /** Kayıtlı takip öncesi faizlerden bu ödemenin kapatabileceği tutar; ödeyenin sorumlu olmadığı kayıtta 0. */
    interestRoom: ReadonlyMap<string, bigint>;
  },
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
    if (input.allPrincipalIds.has(id) || state.accruedInterest <= 0) continue;
    const [open, room] = [toCents(state.accruedInterest), input.interestRoom.get(id)];
    debts.push({ id, due: null, interestCents: room !== undefined && room < open ? room : open, principalCents: 0n, unassigned: true });
  }
  const order = { paymentDay: scope.day, debts, first: input.firstDebt, availableCents: input.availableCents };
  const reason = debtOrderHold(order);
  if (reason) return { resolved: false, reason };
  const shares = orderDebtShares(order);
  return {
    resolved: true,
    interestCents: shares.reduce((sum, share) => sum + share.interestCents, 0n),
    principals: new Map(shares.filter((share) => share.principalCents > 0n).map((share) => [share.id, share.principalCents])),
  };
}
