import type { TariffPostage } from '@shared/types';

/**
 * Kuruşa yuvarlanınca 0 kalan tutar; resmî tarifede "girilmedi" demektir.
 *
 * <remarks>Çağrıldığı yerler: postageAmountOn(), TariffService (tarife yazımı ve okuması).</remarks>
 */
export const isZeroAmount = (amount: number | null | undefined): boolean => typeof amount === 'number' && Math.round(amount * 100) === 0;

/**
 * Tebligat ücretinin verilen gündeki tutarı; o gün için kayıtlı ücret yoksa ya da 0 girilmişse null (sıfır ya da komşu dönem kullanılmaz).
 *
 * <remarks>Çağrıldığı yerler: FeeEngineService (açılış masrafı, tebligat türleri), ExpenseCalculatorService.calculateTebligatGideri.</remarks>
 */
export function postageAmountOn(postage: Pick<TariffPostage, 'amount' | 'effectiveFrom' | 'earlier'> | undefined, day: string): number | null {
  if (!postage) return null;
  const amount = !postage.effectiveFrom || day >= postage.effectiveFrom
    ? postage.amount
    : (postage.earlier ?? []).filter((period) => period.effectiveFrom <= day).at(-1)?.amount;
  return amount == null || isZeroAmount(amount) ? null : amount;
}
