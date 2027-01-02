import { BadRequestException } from '@nestjs/common';
import { ValidateBy } from 'class-validator';

export const SUB_KURUS_AMOUNT_MESSAGE = 'Tutar en çok iki ondalık basamakla yazılabilir (kuruş). Tutarı düzeltip yeniden gönderin.';

/** Tutar sütunları iki basamaklıdır; üçüncü basamak sessizce yuvarlanmaz. 0,1 + 0,2 gibi hesap artığı üçüncü basamak sayılmaz. */
export const isKurusAmount = (value: unknown): boolean => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return true; // tür denetimi IsNumber'ın işidir
  const nearest = Number(value.toFixed(2));
  return Math.abs(value - nearest) <= Math.max(1e-6, Math.abs(value) * 1e-15);
};

/** Alacak, açılış kalemi ve çek / senet tutarı alanları için. */
export const IsKurusAmount = () =>
  ValidateBy({ name: 'isKurusAmount', validator: { validate: isKurusAmount, defaultMessage: () => SUB_KURUS_AMOUNT_MESSAGE } });

/**
 * <remarks>Çağrıldığı yerler: ClaimItemService.createFromUser() → masraf, harç ve vekâlet ücreti ekleme uçları.</remarks>
 */
export function assertKurusAmount(value: unknown): void {
  if (!isKurusAmount(value)) throw new BadRequestException(SUB_KURUS_AMOUNT_MESSAGE);
}
