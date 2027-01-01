import { Prisma } from '@prisma/client';

/**
 * Değer tutar sütununa (Decimal(15,2)) yazılabilen bir sayı mı? Sayı ya da noktalı ondalık metin kabul edilir; veritabanı kuruşa
 * yuvarladıktan sonra en çok 13 tam basamak alır.
 *
 * <remarks>Çağrıldığı yerler: PrecautionaryOrderService.assertCostValues(), assertCostPackageInput()</remarks>
 */
export function fitsMoneyColumn(value: unknown): value is number | string {
  const numeric = (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value));
  return numeric && new Prisma.Decimal(value as string | number).abs().toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).lt(1e13);
}
