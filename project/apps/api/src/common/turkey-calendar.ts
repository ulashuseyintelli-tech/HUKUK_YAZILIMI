/**
 * K3-L KP-11 (owner kararı 2026-10-01) — hesap tarihinin varsayılanı Türkiye takvimine göre BUGÜN.
 *
 * `new Date().toISOString().slice(0, 10)` UTC günüdür: TSİ 00:00–02:59 arasında bir önceki günü verir (ADR-014 I-06
 * gün kesimi). Canlı API süreci TZ=UTC çalıştığı için yerel saat de yardımcı olmaz. Gün burada Europe/Istanbul
 * takviminde `Intl` ile çıkarılır; süreç saat diliminden bağımsızdır.
 *
 * Yalnız VARSAYILAN üretir: kullanıcının ya da kaydın verdiği tarih (YYYY-MM-DD) olduğu gibi kullanılır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - InterestEngineController.getCaseBalance() / getCaseBalanceDisplay() → asOfDate verilmezse
 * - CaseController.getCalculationSummary() → date verilmezse
 * - CasePaymentPreviewService.preview() → paymentDate verilmezse; saatli tarih girdisi TSİ gününe indirgenir
 * - BalanceShadowCompareController.getShadowCompare() / BalanceDisplayShadowDiffController.getShadowDiff()
 * - ReportService.getCaseDebtReport() / getInterestReport() → hesap/bitiş tarihi verilmezse
 * - CaseService.getCalculationSummary() → dosyada takip tarihi yoksa gösterim yedeği
 * </remarks>
 */
export const TURKEY_CALENDAR_TIME_ZONE = 'Europe/Istanbul' as const;

const DAY_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: TURKEY_CALENDAR_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Rakam ya da işaretle başlayan girdi YYYY-AA-GG ile başlamalıdır: `new Date` '1', '2026', '01.02.2026' ve '+012026-01-01' değerlerini de kabul eder. */
const isDayLikeButNotIso = (value: string): boolean => /^[\d+-]/.test(value) && (!ISO_DAY.test(value.slice(0, 10)) || value.startsWith('0000'));

const isExistingDay = (day: string): boolean => {
  const probe = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(probe.getTime()) && probe.toISOString().slice(0, 10) === day;
};

/** Verilen ANIN Türkiye takvimindeki günü (YYYY-MM-DD). Geçersiz an → RangeError (sessiz yedek yok). */
export function turkeyCalendarDate(instant: Date): string {
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) {
    throw new RangeError('turkeyCalendarDate: geçersiz tarih');
  }
  const parts = DAY_PARTS.formatToParts(instant);
  const part = (type: 'year' | 'month' | 'day'): string => {
    const value = parts.find((entry) => entry.type === type)?.value;
    if (!value) throw new RangeError(`turkeyCalendarDate: ${type} çözülemedi`);
    return value;
  };
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Türkiye takvimine göre bugün (YYYY-MM-DD). `now` testte sabitlenir. */
export function turkeyToday(now: Date = new Date()): string {
  return turkeyCalendarDate(now);
}

/**
 * Hesap tarihi girdisini güne indirger. Takvim günü (YYYY-MM-DD) olduğu gibi kalır (geçerli gün olmalı); saat içeren
 * girdi, ANIN Türkiye takvimindeki gününe çevrilir (ör. `2026-10-01T01:30:00+03:00` → `2026-10-01`; UTC günü
 * `2026-09-30` olurdu). Çözülemeyen, günü eksik ya da yılı dört haneli olmayan girdi → null.
 */
export function toTurkeyCalendarDay(value: string): string | null {
  const trimmed = value.trim();
  if (isDayLikeButNotIso(trimmed)) return null;
  if (ISO_DAY.test(trimmed)) {
    return isExistingDay(trimmed) ? trimmed : null;
  }
  // Saatli girdide de olmayan gün (2026-02-30T…) ileri kaydırılmaz
  if (ISO_DAY.test(trimmed.slice(0, 10)) && !isExistingDay(trimmed.slice(0, 10))) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const day = turkeyCalendarDate(parsed);
  return ISO_DAY.test(day) ? day : null; // gün çevirisi yılı 10000'e taşıyabilir
}

/** Türkiye takvimi gününün UTC gece yarısı anı — tarih alanlarının mevcut `new Date('YYYY-MM-DD')` temsiliyle aynı. */
export function turkeyTodayAsUtcMidnight(now: Date = new Date()): Date {
  return new Date(`${turkeyToday(now)}T00:00:00.000Z`);
}

/**
 * Bugünden verilen güne kadar kaç Türkiye takvim günü kaldığı; aynı gün 0, geçmiş gün eksi. Saat farkı günü artırmaz.
 *
 * <remarks>Çağrıldığı yerler: AutomationService.updateDaysLeft().</remarks>
 */
export function turkeyDaysUntil(instant: Date, now: Date = new Date()): number {
  return Math.round((Date.parse(turkeyCalendarDate(instant)) - Date.parse(turkeyToday(now))) / 86_400_000);
}

/**
 * Bugünün Türkiye saatiyle 00.00 anı; günüyle kayıtlı (UTC gece yarısı) bugünkü kayıtlar bundan sonradır.
 *
 * <remarks>Çağrıldığı yerler: CalendarService.getUpcomingEvents().</remarks>
 */
export function turkeyDayStart(now: Date = new Date()): Date {
  return new Date(`${turkeyToday(now)}T00:00:00.000+03:00`);
}

/**
 * Verilen ayın Türkiye saatiyle ilk anı. Ay taşması yıla aktarılır (13 → sonraki yılın ocağı).
 *
 * <remarks>Çağrıldığı yerler: CalendarService.getEvents(), ReportService.getCollectionSummary(), turkeyMonthStart().</remarks>
 */
export function turkeyMonthStartOf(year: number, month: number): Date {
  return new Date(Date.UTC(year, month - 1, 1) - 3 * 3_600_000);
}

/**
 * İçinde bulunulan ayın Türkiye saatiyle ilk anı.
 *
 * <remarks>Çağrıldığı yerler: CaseService.getStats(), ReportService.getCollectionSummary().</remarks>
 */
export function turkeyMonthStart(now: Date = new Date()): Date {
  const [year, month] = turkeyToday(now).split('-').map(Number);
  return turkeyMonthStartOf(year, month);
}

/**
 * Verilen anın Türkiye gününde, verilen saat ve dakikanın anı.
 *
 * <remarks>Çağrıldığı yerler: shouldRunGreetingNow(), adjustForQuietHours().</remarks>
 */
export function turkeyClockTime(instant: Date, hour: number, minute = 0): Date {
  return new Date(turkeyDayStart(instant).getTime() + (hour * 60 + minute) * 60_000);
}

/**
 * Anın Türkiye saati (0–23).
 *
 * <remarks>Çağrıldığı yerler: isQuietHours(), adjustForQuietHours().</remarks>
 */
export function turkeyHour(instant: Date): number {
  return Math.floor((instant.getTime() - turkeyDayStart(instant).getTime()) / 3_600_000);
}

/**
 * Anın Türkiye günü, GG.AA.YYYY.
 *
 * <remarks>Çağrıldığı yerler: formatDateTR() (dışa aktarım), formatTrDateTime() (yükseltme yazısı).</remarks>
 */
export function turkeyDateText(instant: Date): string {
  return turkeyCalendarDate(instant).split('-').reverse().join('.');
}
