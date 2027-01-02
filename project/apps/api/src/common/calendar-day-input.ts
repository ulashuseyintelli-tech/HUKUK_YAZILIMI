import { BadRequestException } from '@nestjs/common';
import { toTurkeyCalendarDay } from './turkey-calendar';

/**
 * İstekle gelen hesap gününü YYYY-AA-GG'ye indirger. Takvimde olmayan gün (ör. 2026-02-30) 400 alır: `new Date` onu sessizce
 * ileri kaydırır ve hesap istenmeyen bir güne yapılırdı.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - calendarDayInput() → hesap ve faiz uçlarının isteğe bağlı gün parametresi
 * - CaseBalanceService.computeCaseBalance()
 * - ClientStatementService.parsePeriod(), ClientStatementNativeService.period()
 * - ExchangeRateController.getHistoricalRate()
 * </remarks>
 */
export function requireCalendarDay(value: unknown): string {
  const day = typeof value === 'string' ? toTurkeyCalendarDay(value) : null;
  if (!day) throw new BadRequestException({ code: 'INVALID_DATE', message: 'Tarih takvimde olan bir gün olmalı (YYYY-AA-GG).' });
  return day;
}

/** İsteğe bağlı gün parametresi: verilmediyse `undefined`, verildiyse geçerli gün. */
export const calendarDayInput = (value: unknown): string | undefined => (value == null || value === '' ? undefined : requireCalendarDay(value));
