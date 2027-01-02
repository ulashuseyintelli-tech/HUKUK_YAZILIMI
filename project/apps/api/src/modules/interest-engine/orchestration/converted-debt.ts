import { Prisma } from '@prisma/client';
import { fromCents, toCents } from '../allocation/minor-unit';
import { isConvertedToTry, toTry } from './fx-claim-conversion';

/**
 * S52-A: takip ya da vade günü kuruyla Türk Lirasına çevrilmiş döviz alacağında borç TL'dir. Alacak kalemi kendi para biriminde
 * kayıtlı kalır; mahsup ise TL yapılır. Defter satırı ikisini de taşır: `amount` kalemin, `debtAmount` borcun para birimindedir.
 * Bu modül kalemleri TL görünümüne çevirir ve TL mahsubu kaleme geri eşler. Kur tahmin edilmez.
 */
export interface ConvertedDebt {
  /** Kalemlerin ve dosyanın döviz cinsi. */
  readonly currency: string;
  /** Alacağın çevrildiği kur ve günü; yazılmamışsa null. */
  readonly rate: number | null;
  readonly rateDay: string | null;
}

type CaseReader = { case?: { findFirst?: (args: any) => Promise<any> } };
type Amount = Prisma.Decimal | number | string | null | undefined;

/** Dosya kaydındaki talep alanlarından; dosyanın alacağı TL'ye çevrilmiyorsa null. */
export function convertedDebtOf(record: { currency?: string | null; fxClaimForm?: string | null; fxRate?: Amount; exchangeDate?: Date | null } | null | undefined): ConvertedDebt | null {
  const currency = record?.currency || 'TRY';
  if (!isConvertedToTry(record?.fxClaimForm, currency)) return null;
  const rate = Number(record?.fxRate ?? 0);
  return { currency, rate: rate > 0 ? rate : null, rateDay: record?.exchangeDate ? record.exchangeDate.toISOString().slice(0, 10) : null };
}

/**
 * Dosyanın çevrilmiş borcu; çevrilmiyorsa null.
 *
 * <remarks>
 * Çağrıldığı yerler: SummaryEngineService.computeAllocationPlan(), accrued-interest-coverage, CollectionService.getCollectedBreakdown(),
 * CaseService.getDebtorLedgerBalances(), CasePaymentPreviewService.preview()
 * </remarks>
 */
export async function readConvertedDebt(db: CaseReader, scope: { tenantId: string; caseId: string }): Promise<ConvertedDebt | null> {
  if (!db.case?.findFirst) return null; // kısmi Prisma taklidi
  return convertedDebtOf(await db.case.findFirst({ where: { id: scope.caseId, tenantId: scope.tenantId }, select: { currency: true, fxClaimForm: true, fxRate: true, exchangeDate: true } }));
}

/** Borç TL olarak görülebilir mi: alacağın kuru yazılı ve bütün kalemler dosyanın dövizinde ya da TL. */
export const isViewable = (debt: ConvertedDebt, items: ReadonlyArray<{ currency?: string | null }>): boolean =>
  debt.rate !== null && items.every((item) => [debt.currency, 'TRY'].includes(item.currency || 'TRY'));

/** Kalem tutarının TL borçtaki karşılığı. Kur yoksa çağıran daha önce durmuş olmalıdır. */
export function amountInDebt(debt: ConvertedDebt, amount: number, currency: string | null | undefined): number {
  if ((currency || 'TRY') === 'TRY') return amount;
  if (debt.rate === null || currency !== debt.currency) throw new Error('CONVERTED_DEBT_RATE_UNAVAILABLE');
  return toTry(amount, debt.rate);
}

/** Bir defter satırının borçtan düştüğü tutar. */
export const debtShareOf = (row: { amount: Amount; debtAmount?: Amount }): number => Number(row.debtAmount ?? row.amount);

interface ConvertibleItem {
  readonly id: string;
  readonly currency: string | null;
  readonly amount: Amount;
  readonly demandedAmount: Amount;
  readonly collectedAmount: Amount;
}

/**
 * Kalemlerin TL borç görünümü: talep edilen tutar alacağın kuruyla, tahsil edilen tutar defterdeki TL mahsuplarla. Döviz tutarın kurla
 * çarpılması kuruş farkı biriktirirdi; tahsil edilen bu yüzden defterden toplanır.
 *
 * <remarks>
 * Çağrıldığı yerler: SummaryEngineService.computeAllocationPlan(), readInterestRemainder(), CaseService.getDebtorLedgerBalances(),
 * CasePaymentPreviewService.preview()
 * </remarks>
 */
export async function viewItemsInDebt<T extends ConvertibleItem>(
  db: Pick<Prisma.TransactionClient, 'ledgerAllocation'>, scope: { tenantId: string; caseId: string }, debt: ConvertedDebt, items: readonly T[],
): Promise<T[]> {
  const rows = items.length === 0 ? [] : await db.ledgerAllocation.findMany({
    where: { claimItemId: { in: items.map((item) => item.id) }, ledgerEntry: { ...scope, status: 'CONFIRMED' } },
    select: { claimItemId: true, amount: true, debtAmount: true, claimItem: { select: { currency: true } } },
  });
  const collected = new Map<string, bigint>();
  for (const row of rows) {
    const share = row.debtAmount !== null ? Number(row.debtAmount) : amountInDebt(debt, Number(row.amount), row.claimItem.currency);
    collected.set(row.claimItemId, (collected.get(row.claimItemId) ?? 0n) + toCents(share));
  }
  return items.map((item) => ({
    ...item,
    currency: 'TRY',
    amount: amountInDebt(debt, Number(item.amount ?? 0), item.currency),
    demandedAmount: item.demandedAmount === null || item.demandedAmount === undefined ? item.demandedAmount : amountInDebt(debt, Number(item.demandedAmount), item.currency),
    collectedAmount: fromCents(collected.get(item.id) ?? 0n),
  }));
}

/**
 * TL mahsubun kalemin para birimindeki karşılığı. Kalemin toplam TL mahsubundan hesaplanır; yuvarlama birikmez. Kalem ancak TL borcu
 * tümüyle kapanınca tam kapanır, bir kuruş borç kalırken tam ödenmiş görünmez.
 *
 * <remarks>Çağrıldığı yerler: SummaryEngineService.allocatePaymentToLedgerInTx().</remarks>
 */
export function itemShareOf(debt: ConvertedDebt, item: ConvertibleItem, viewed: ConvertibleItem, share: number): number {
  if ((item.currency || 'TRY') === 'TRY') return share;
  if (debt.rate === null) throw new Error('CONVERTED_DEBT_RATE_UNAVAILABLE');
  const demanded = new Prisma.Decimal(item.demandedAmount ?? item.amount ?? 0);
  const collected = new Prisma.Decimal(item.collectedAmount ?? 0);
  const paid = new Prisma.Decimal(viewed.collectedAmount ?? 0).plus(share);
  const target = paid.gte(new Prisma.Decimal(viewed.demandedAmount ?? viewed.amount ?? 0))
    ? demanded
    : Prisma.Decimal.min(paid.div(debt.rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP), demanded.minus('0.01'));
  return Prisma.Decimal.max(0, target.minus(collected)).toNumber();
}
