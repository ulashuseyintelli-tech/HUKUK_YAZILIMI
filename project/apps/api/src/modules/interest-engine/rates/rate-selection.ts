/**
 * Oran satırı seçiminin TEK kuralı (saf işlevler; veritabanı okumaz).
 *
 * 1. Kayıtlı satır hesaba yalnız doğrulanmış, ONAYLANMIŞ ve [başlangıç, bitiş] kapalıysa girer (`isUsableRateRow`). Açık uçlu,
 *    doğrulaması ya da onaylayanı olmayan satır hiç yokmuş gibi davranılır (S3-B, S29).
 * 2. Bir günün satırı, o gün ya da daha önce başlayanların EN GEÇ başlayanıdır (`rateRowOn`). O satırın süresi dolmuşsa o
 *    gün için oran YOKTUR; daha eski, daha uzun süreli satıra düşülmez. İki uç da dahildir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - rate-schedule-reader.ts → rate_schedule okuyan bütün yollar
 * - calc-prep/rate-coverage buildRateLine() → faiz dilimleri, hesap öncesi kapsama kapısı, politika kapısının haritası
 * - calc-prep/rate-warnings → oran karşılaştırma uyarıları
 * - CoverageMapBuilder.build() → tek dönemlik kapsama haritası
 * </remarks>
 */

export const RATE_STATUS = { VERIFIED: 'DOGRULANDI', SUPERSEDED: 'YERINE_GECILDI' } as const;

export interface RatePeriod {
  /** ISO gün, dahil. */
  validFrom: string;
  /** ISO gün, dahil. null yalnız kayıt dışı (bellekteki) girdide kabul edilir. */
  validTo?: string | null;
}

/** [from, to] aralığında kapsanmayan dönem; iki uç da dahil. */
export interface UncoveredPeriod {
  from: string;
  to: string;
}

export function addIsoDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Kayıtlı satır hesaba girebilir mi? */
export function isUsableRateRow(row: {
  status: string | null;
  verifiedAt: unknown;
  approvedById: string | null;
  sourceUrl: string | null;
  validFrom: string;
  validTo: string | null;
  annualRate: number;
}): boolean {
  return row.status === RATE_STATUS.VERIFIED && !!row.verifiedAt && !!row.approvedById && !!row.sourceUrl
    && row.validTo != null && row.validTo >= row.validFrom && row.annualRate > 0;
}

/** O günün satırı; yoksa null. Aynı gün başlayan birden çok satırda listede sonra gelen geçerlidir. */
export function rateRowOn<T extends RatePeriod>(day: string, rows: readonly T[]): T | null {
  let latest: T | null = null;
  for (const row of rows) {
    if (row.validFrom <= day && (latest == null || row.validFrom >= latest.validFrom)) latest = row;
  }
  return latest && (latest.validTo == null || latest.validTo >= day) ? latest : null;
}

/** [from, toExclusive) dönemini, içinde tek satırın (ya da hiçbir satırın) geçerli olduğu parçalara böler. */
export function ratePeriods<T extends RatePeriod>(
  from: string,
  toExclusive: string,
  rows: readonly T[],
): Array<{ from: string; toExclusive: string; row: T | null }> {
  if (from >= toExclusive) return [];
  const starts = new Set([from]);
  for (const row of rows) {
    for (const day of [row.validFrom, ...(row.validTo ? [addIsoDays(row.validTo, 1)] : [])]) {
      if (day > from && day < toExclusive) starts.add(day);
    }
  }
  const days = [...starts].sort();
  return days.map((day, i) => ({ from: day, toExclusive: days[i + 1] ?? toExclusive, row: rateRowOn(day, rows) }));
}

/** [from, toExclusive) içinde oranı olmayan dönemler. */
export function uncoveredPeriods(from: string, toExclusive: string, rows: readonly RatePeriod[]): UncoveredPeriod[] {
  const gaps: UncoveredPeriod[] = [];
  for (const period of ratePeriods(from, toExclusive, rows)) {
    if (period.row) continue;
    const last = gaps[gaps.length - 1];
    const to = addIsoDays(period.toExclusive, -1);
    if (last && addIsoDays(last.to, 1) === period.from) last.to = to;
    else gaps.push({ from: period.from, to });
  }
  return gaps;
}
