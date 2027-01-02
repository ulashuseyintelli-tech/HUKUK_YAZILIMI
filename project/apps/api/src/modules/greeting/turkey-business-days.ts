import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { DEFAULT_SPECIAL_DAYS } from './default-special-days';

/** `SpecialDay` satırının tatil hesabında kullanılan alanları. */
export interface HolidayRow {
  type?: string;
  name?: string;
  month: number;
  day: number;
  isVariable?: boolean;
  year?: number | null;
}

const FIXED_HOLIDAYS: HolidayRow[] = DEFAULT_SPECIAL_DAYS.filter(day => day.type === 'NATIONAL');
const DAY_MS = 86_400_000;

/** Büro arifeyi ayrı satır olarak girmiş olabilir: o satır tam tatil ya da bayram günü değildir, yalnız yarım gündür. */
export const isHolidayEveRow = (row: HolidayRow): boolean => /ar[iİıI]fe/i.test(row.name ?? '');

/**
 * Bir takvim gününün büro içi iş günü ağırlığı: tatil ve hafta sonu 0, arife ve 28 Ekim ½, öteki günler 1.
 * Arife, dinî bayramın ilk gününden önceki gündür; kendisi tatil ya da hafta sonuysa yarım gün oluşmaz.
 *
 * Çağrıldığı yerler: fullBusinessDaysBetween(), businessCalendarNotice().
 */
export function businessDayWeight(time: number, holidays: readonly HolidayRow[]): 0 | 0.5 | 1 {
  const matches = (at: number) => {
    const date = new Date(at);
    return (row: HolidayRow) => row.month === date.getUTCMonth() + 1 && row.day === date.getUTCDate()
      && (!row.isVariable || row.year === date.getUTCFullYear());
  };
  const date = new Date(time);
  const weekday = date.getUTCDay();
  if (weekday === 0 || weekday === 6) return 0;
  const today = matches(time);
  if (FIXED_HOLIDAYS.some(today) || holidays.some(row => !isHolidayEveRow(row) && today(row))) return 0;
  const tomorrow = matches(time + DAY_MS);
  const eve = holidays.some(row => (isHolidayEveRow(row) ? today(row) : row.type === 'RELIGIOUS' && tomorrow(row)));
  return eve || (date.getUTCMonth() === 9 && date.getUTCDate() === 28) ? 0.5 : 1;
}

/**
 * İki an arasında BİTMİŞ iş günü sayısı (Türkiye takvimi): başlangıcın günü ve bitişin henüz bitmemiş günü sayılmaz.
 * Hafta sonu, tarihi sabit resmî tatiller ve verilen günler iş günü değildir. Değişken tarihli gün yalnız kendi yılında
 * tatildir.
 *
 * Owner kararı 27.12.2026, soru 32: arife (ve 28 Ekim) YARIM iş günüdür. Yarımlar toplanır; iki arife bir iş günü eder.
 * Toplam buçuklu kalırsa YUKARI yuvarlanır: beklenen iş geç değil, erken uyarılır (½ + 1 = 1½ → 2 iş günü dolmuş sayılır).
 *
 * Yalnız büro içi iş planlaması içindir. Yasal süre hesabında KULLANILMAZ; business-calendar-boundary.static.spec.ts kilitler.
 *
 * Çağrıldığı yerler: CaseTaskEscalationService.processOverdueReviewAlerts(), TaskService (owner kararı 1-A).
 */
export function fullBusinessDaysBetween(from: Date, to: Date, holidays: readonly HolidayRow[]): number {
  const end = Date.parse(turkeyCalendarDate(to));
  let count = 0;
  for (let time = Date.parse(turkeyCalendarDate(from)) + DAY_MS; time < end; time += DAY_MS) count += businessDayWeight(time, holidays);
  return Math.ceil(count);
}
