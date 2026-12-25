import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { DEFAULT_SPECIAL_DAYS } from './default-special-days';

/** `SpecialDay` satırının tatil hesabında kullanılan alanları. */
export interface HolidayRow {
  month: number;
  day: number;
  isVariable?: boolean;
  year?: number | null;
}

const FIXED_HOLIDAYS: HolidayRow[] = DEFAULT_SPECIAL_DAYS.filter(day => day.type === 'NATIONAL');
const DAY_MS = 86_400_000;

/**
 * İki an arasında BİTMİŞ iş günü sayısı (Türkiye takvimi): başlangıcın günü ve bitişin henüz bitmemiş günü sayılmaz.
 * Hafta sonu, tarihi sabit resmî tatiller ve verilen günler iş günü değildir. Değişken tarihli gün yalnız kendi yılında
 * tatildir. Yarım gün (arife) iş günü sayılır.
 *
 * Çağrıldığı yer: CaseTaskEscalationService.processOverdueReviewAlerts() (owner kararı 1-A).
 */
export function fullBusinessDaysBetween(from: Date, to: Date, holidays: readonly HolidayRow[]): number {
  const all = [...FIXED_HOLIDAYS, ...holidays];
  const end = Date.parse(turkeyCalendarDate(to));
  let count = 0;
  for (let time = Date.parse(turkeyCalendarDate(from)) + DAY_MS; time < end; time += DAY_MS) {
    const date = new Date(time);
    const weekday = date.getUTCDay();
    const holiday = all.some(row => row.month === date.getUTCMonth() + 1 && row.day === date.getUTCDate()
      && (!row.isVariable || row.year === date.getUTCFullYear()));
    if (weekday !== 0 && weekday !== 6 && !holiday) count++;
  }
  return count;
}
