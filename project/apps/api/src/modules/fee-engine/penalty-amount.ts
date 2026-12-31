import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export interface PenaltyAmount {
  readonly amount: number;
  /** Gerçekten uygulanan oran (üst sınırdan sonra). */
  readonly rate: number;
}

const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * Ceza / tazminat = anapara x oran, kuruşa yuvarlanır. Oran yoksa 0 yazılmaz: `rateMissing` hatası verilir.
 *
 * <remarks>Çağrıldığı yerler: FeeEngineService.calculatePenaltyDetailed(), ClaimEngineService.calculatePenalty()</remarks>
 */
export function penaltyAmount(
  principalAmount: number,
  customRate: number | null | undefined,
  rule: { defaultRate?: number | null; maxRate?: number | null },
  rateMissing: () => UnprocessableEntityException,
): PenaltyAmount {
  if (!isAmount(principalAmount) || (customRate != null && !isAmount(customRate))) {
    throw new BadRequestException({ code: 'PENALTY_INPUT_INVALID', message: 'Anapara ve varsa oran sıfır ya da daha büyük bir sayı olmalıdır; ceza hesaplanmadı.' });
  }
  const requested = customRate ?? rule.defaultRate;
  if (!isAmount(requested)) throw rateMissing();
  const rate = isAmount(rule.maxRate) ? Math.min(requested, rule.maxRate) : requested;
  return { amount: new Prisma.Decimal(principalAmount).times(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber(), rate };
}
