import { turkeyCalendarDate } from "@/common/turkey-calendar";

/**
 * İcra takibindeki gün süresinin ilk günü, son günü ve tatile rastlaması (owner kararı 27.12.2026, soru 27 ve 57).
 *
 * Dayanak (resmî metin, mevzuat.gov.tr, 27.12.2026'da okundu):
 * - 2004 s. İİK m.19: gün olarak belirlenen sürede ilk gün sayılmaz; son gün resmî tatile rastlarsa süre tatili izleyen günde biter.
 * - 2429 s. Kanun m.1-3: resmî ve dinî bayram günleri, yılbaşı, 1 Mayıs, 15 Temmuz ve pazar tatildir; tatil cuma akşamı biterse izleyen
 *   cumartesinin tamamı da tatildir. Dinî bayramların günü Diyanet İşleri Başkanlığı dinî günler listesinden alındı.
 *
 * - Cumartesi 2429 s. Kanun'da tatil sayılmaz, ama icra dairesi kapalıdır: Yargıtay, son günü cumartesiye rastlayan sürenin izleyen iş günü
 *   mesai bitimine uzadığını kabul eder (12. HD 2018/8945 E., 2018/5010 K.; 12. HD 2012/4986 E., 2012/21414 K.).
 *
 * Büronun çalışma takvimi (arife ve büroya özgü tatiller) burada BİLEREK okunmaz: o takvim iç planlama içindir, yasal süreyi değiştirmez.
 * Doğrulanamayan durumda (öğleden sonra başlayan tatil, bayram günleri kayıtlı olmayan yıl) süre uzatılmaz, bu söylenir.
 */
const FIXED_HOLIDAYS: Record<string, string> = {
  "01-01": "yılbaşı",
  "04-23": "Ulusal Egemenlik ve Çocuk Bayramı",
  "05-01": "Emek ve Dayanışma Günü",
  "05-19": "Atatürk'ü Anma, Gençlik ve Spor Bayramı",
  "07-15": "Demokrasi ve Milli Birlik Günü",
  "08-30": "Zafer Bayramı",
  "10-29": "Cumhuriyet Bayramı",
};
/** Bayramın ilk günü ve tam gün sayısı; arife ilk günden bir önceki gündür. */
const RELIGIOUS_HOLIDAYS = [
  { name: "Ramazan Bayramı", first: "2025-03-30", days: 3 },
  { name: "Kurban Bayramı", first: "2025-06-06", days: 4 },
  { name: "Ramazan Bayramı", first: "2026-03-20", days: 3 },
  { name: "Kurban Bayramı", first: "2026-05-27", days: 4 },
  { name: "Ramazan Bayramı", first: "2027-03-09", days: 3 },
  { name: "Kurban Bayramı", first: "2027-05-16", days: 4 },
] as const;
const KNOWN_YEARS = new Set(RELIGIOUS_HOLIDAYS.map(({ first }) => first.slice(0, 4)));

const iso = (day: Date) => day.toISOString().slice(0, 10);
const at = (day: string) => new Date(`${day}T00:00:00.000Z`);
const SUNDAY = 0;
const FRIDAY = 5;
const SATURDAY = 6;

/** Bir anın Türkiye takvimindeki günü, UTC gece yarısı olarak. Tarih alanları zaten böyle saklanır; saatli teslim anı da güne iner. */
export const calendarDay = (instant: Date): Date => at(turkeyCalendarDate(instant));

/** Takvim günü ekler; sunucunun saat diliminden etkilenmez. */
export function addCalendarDays(day: Date, days: number): Date {
  const result = new Date(day);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function bayramOf(day: Date): string | null {
  const key = iso(day);
  const religious = RELIGIOUS_HOLIDAYS.find(({ first, days }) => key >= first && key < iso(addCalendarDays(at(first), days)));
  return FIXED_HOLIDAYS[key.slice(5)] ?? religious?.name ?? null;
}

/** Tam gün resmî tatilin adı; değilse null. */
export function officialHolidayOf(day: Date): string | null {
  const bayram = bayramOf(day);
  if (bayram) return bayram;
  if (day.getUTCDay() === SUNDAY) return "pazar";
  const previous = addCalendarDays(day, -1);
  const afterFriday = day.getUTCDay() === SATURDAY && previous.getUTCDay() === FRIDAY ? bayramOf(previous) : null;
  return afterFriday && `${afterFriday} sonrasındaki cumartesi`;
}

/** Dinî bayram günleri kayıtlı yıllar; onaya yalnız bunlar sunulur. */
export const OFFICIAL_CALENDAR_YEARS: readonly number[] = [...KNOWN_YEARS].map(Number).sort((a, b) => a - b);

/**
 * Yılın hesapta kullanılan resmî listesi (pazarlar hariç), gün sırasıyla; yıl kayıtlı değilse null.
 *
 * <remarks>Çağrıldığı yerler: calendarContent ve officeCalendarContent (takvim onayı ekranı).</remarks>
 */
export function officialCalendarOf(year: number): { day: string; name: string; half: boolean; religious: boolean }[] | null {
  if (!KNOWN_YEARS.has(String(year))) return null;
  const days: { day: string; name: string; half: boolean; religious: boolean }[] = [];
  for (let day = at(`${year}-01-01`); day.getUTCFullYear() === year; day = addCalendarDays(day, 1)) {
    const religious = RELIGIOUS_HOLIDAYS.some(({ first, days: length }) => iso(day) >= first && iso(day) < iso(addCalendarDays(at(first), length)));
    const holiday = day.getUTCDay() === SUNDAY ? bayramOf(day) : officialHolidayOf(day);
    if (holiday) days.push({ day: iso(day), name: holiday, half: false, religious });
    else if (startsAtNoon(day)) days.push({ day: iso(day), name: iso(day).slice(5) === "10-28" ? "Cumhuriyet Bayramı başlangıcı" : "bayram arifesi", half: true, religious: false });
  }
  return days;
}

const startsAtNoon = (day: Date) => iso(day).slice(5) === "10-28" || RELIGIOUS_HOLIDAYS.some(({ first }) => iso(addCalendarDays(day, 1)) === first);

export const showDay = (day: Date): string => iso(day).split("-").reverse().join(".");

/** Sürenin bitemeyeceği gün: resmî tatil ya da cumartesi. Cumartesi resmî tatil listesine YAZILMAZ (`officialHolidayOf`). */
const isClosedDay = (day: Date) => Boolean(officialHolidayOf(day)) || day.getUTCDay() === SATURDAY;

const isFullWorkday = (day: Date) => !isClosedDay(day) && !startsAtNoon(day);

/** Sayılan son günden geriye doğru ilk tam iş günü. Süre içinde böyle gün yoksa ya da yılın bayram günleri kayıtlı değilse null; gün uydurulmaz. */
function safeDayOf(firstDay: Date, counted: Date): Date | null {
  for (let day = counted; day >= firstDay; day = addCalendarDays(day, -1)) {
    if (!KNOWN_YEARS.has(iso(day).slice(0, 4))) return null;
    if (isFullWorkday(day)) return day;
  }
  return null;
}

export interface ExecutionPeriod {
  /** Sürenin ilk hesap günü: tebliğ gününün ertesi. */
  firstDay: Date;
  /** Sürenin son günü; resmî tatile ya da cumartesiye rastlıyorsa izleyen iş günü. */
  lastDay: Date;
  /**
   * Büro içi güvenli işlem günü (owner talimatı 31.12.2026, S35-A): sürenin tatille uzadığı varsayılmadan, son tam iş günü. Yalnız iç
   * planlama uyarısıdır; kanuni son günün (`lastDay`) yerine geçmez, kayıtlı süreye yazılmaz. Belirlenemiyorsa null.
   */
  safeDay: Date | null;
  /** Son günün tatile rastlaması ya da doğrulanamayan durum; yoksa null. */
  holidayNote: string | null;
}

/**
 * Sürenin ilk ve son günü.
 *
 * @param serviceDay hukuki tebliğ günü (calendarDay)
 * <remarks>
 * Çağrıldığı yerler: LegalPeriodCalculationService, ServiceOccurrenceDeadlineCalculationService (kayıtlı süre), noticePeriod() (89 süreleri).
 * </remarks>
 */
export function executionPeriod(serviceDay: Date, days: number): ExecutionPeriod {
  const counted = addCalendarDays(serviceDay, days);
  const holiday = officialHolidayOf(counted);
  let lastDay = counted;
  while (isClosedDay(lastDay)) lastDay = addCalendarDays(lastDay, 1);

  const notes: string[] = [];
  if (holiday) notes.push(`Son gün ${showDay(counted)} resmî tatile rastlıyor (${holiday}); süre tatili izleyen ${showDay(lastDay)} günü biter.`);
  else if (counted.getUTCDay() === SATURDAY) notes.push(`Son gün ${showDay(counted)} cumartesiye rastlıyor; süre izleyen iş günü ${showDay(lastDay)} biter.`);
  if (startsAtNoon(lastDay)) notes.push(`${showDay(lastDay)} günü tatil 13.00'te başlar; sürenin uzayıp uzamadığını avukat belirlesin.`);
  const year = iso(counted).slice(0, 4);
  if (!KNOWN_YEARS.has(year)) notes.push(`${year} yılının dinî bayram günleri programda kayıtlı değil; son günün bayrama rastlayıp rastlamadığını kontrol edin.`);
  const firstDay = addCalendarDays(serviceDay, 1);
  return { firstDay, lastDay, safeDay: safeDayOf(firstDay, counted), holidayNote: notes.join(" ") || null };
}
