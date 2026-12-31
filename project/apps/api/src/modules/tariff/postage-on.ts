import type { TariffPostage } from '@shared/types';

/**
 * Tebligat ücretinin verilen gündeki tutarı; o gün için kayıtlı ücret yoksa null (sıfır ya da komşu dönem kullanılmaz).
 *
 * <remarks>Çağrıldığı yerler: FeeEngineService (açılış masrafı, tebligat türleri), ExpenseCalculatorService.calculateTebligatGideri.</remarks>
 */
export function postageAmountOn(postage: Pick<TariffPostage, 'amount' | 'effectiveFrom' | 'earlier'> | undefined, day: string): number | null {
  if (!postage) return null;
  if (!postage.effectiveFrom || day >= postage.effectiveFrom) return postage.amount;
  return (postage.earlier ?? []).filter((period) => period.effectiveFrom <= day).at(-1)?.amount ?? null;
}
