import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { businessDayWeight, isHolidayEveRow, type HolidayRow } from './turkey-business-days';

/** Tatil hesabında okunan `SpecialDay` satırları: büronun kendi günleri ile ortak günler. */
export const businessHolidayQuery = (tenantId: string) => ({
  where: { OR: [{ tenantId }, { tenantId: null }], isActive: true, type: { in: ['NATIONAL', 'RELIGIOUS'] } },
  select: { type: true, name: true, month: true, day: true, isVariable: true, year: true },
});

export type BusinessHolidayRow = HolidayRow;

/** Ramazan Bayramı 3, Kurban Bayramı 4 tam gündür; yılın takvimi en az 7 ayrı dinî bayram günü taşımalıdır. */
const RELIGIOUS_DAYS_PER_YEAR = 7;
const DAY_MS = 86_400_000;

/**
 * R06 / S28 — aralığın tatil takvimi üzerine iki bildirim. Tarih ÜRETMEZ; yalnız kayıtlı günleri okur.
 *  - `missingYears`: dinî bayram günleri tam girilmemiş yıllar. Bu yıllarda bayram günü iş günü sayılmış olabilir.
 *  - `halfDay`: aralıkta hafta içi yarım gün (28 Ekim ya da bayram arifesi) var; süre onu yarım iş günü sayar (soru 32).
 * Kaydın resmî takvimle karşılaştırılıp onaylandığı buradan anlaşılamaz.
 *
 * Çağrıldığı yer: TaskService.reviewAlerts().
 */
export function businessCalendarNotice(from: Date, to: Date, holidays: readonly BusinessHolidayRow[]): { missingYears: number[]; halfDay: boolean } {
  const first = Date.parse(turkeyCalendarDate(from));
  const last = Date.parse(turkeyCalendarDate(to));
  const missingYears: number[] = [];
  for (let year = new Date(first).getUTCFullYear(); year <= new Date(last).getUTCFullYear(); year++) {
    const days = new Set(holidays.filter((row) => row.type === 'RELIGIOUS' && !isHolidayEveRow(row) && row.isVariable && row.year === year).map((row) => `${row.month}-${row.day}`));
    if (days.size < RELIGIOUS_DAYS_PER_YEAR) missingYears.push(year);
  }
  let halfDay = false;
  for (let time = first + DAY_MS; time < last && !halfDay; time += DAY_MS) halfDay = businessDayWeight(time, holidays) === 0.5;
  return { missingYears, halfDay };
}
