/**
 * Büronun kayıtlı oran satırları ile doğrulanmış oranların farkı (saf; yazmaz).
 *
 * - `additions`: eksik dönem; üstünde eski satır yok, doğrudan eklenebilir.
 * - `corrections`: eksik dönem; üstünde yanlış ya da doğrulanmamış eski satır var. Ancak açık düzeltme isteğiyle yazılır.
 * - `stale`: hesaba girmeyen ya da doğrulanmış orandan farklı eski satırlar, nedeniyle.
 *
 * <remarks>Çağrıldığı yerler: scripts/seed-interest-rates.ts; RateSyncService.</remarks>
 */
import type { VerifiedRateInput } from '../rate-schedule.service';
import type { StoredRateRow } from './rate-schedule-reader';
import { addIsoDays, isUsableRateRow, RATE_STATUS, ratePeriods, uncoveredPeriods } from './rate-selection';

export type StaleRateProblem =
  /** Doğrulanmış orandan farklı oran. */
  | 'ORAN_FARKLI'
  /** Oran doğru; bitiş tarihi ya da doğrulama bilgisi yok. */
  | 'DOGRULANMAMIS'
  /** Doğrulanmış oranlar bu dönemi hiç kapsamıyor. */
  | 'KAYNAGI_YOK';

export interface StaleRate {
  row: StoredRateRow;
  problem: StaleRateProblem;
  /** Satırın kapsadığı dönemde doğrulanmış oranlar (kesir). */
  expected: number[];
}

export interface RateTableDiff {
  matching: number;
  additions: VerifiedRateInput[];
  corrections: VerifiedRateInput[];
  stale: StaleRate[];
}

const FAR_END = '9999-12-31';
const overlaps = (a: { validFrom: string; validTo: string | null }, b: { validFrom: string; validTo: string | null }) =>
  a.validFrom <= (b.validTo ?? FAR_END) && b.validFrom <= (a.validTo ?? FAR_END);

export function diffRateTable(stored: readonly StoredRateRow[], verified: readonly VerifiedRateInput[]): RateTableDiff {
  const right: StoredRateRow[] = [];
  const stale: StaleRate[] = [];
  for (const row of stored) {
    if (row.status === RATE_STATUS.SUPERSEDED) continue;
    const expected = [...new Set(verified.filter((rate) => overlaps(row, rate)).map((rate) => rate.annualRate))];
    const sameRate = expected.every((rate) => rate === row.annualRate);
    // Doğrulanmış satır, katalogda henüz olmayan bir döneme aitse yanlış sayılmaz
    if (isUsableRateRow(row) && sameRate) right.push(row);
    else stale.push({ row, expected, problem: expected.length === 0 ? 'KAYNAGI_YOK' : sameRate ? 'DOGRULANMAMIS' : 'ORAN_FARKLI' });
  }

  const additions: VerifiedRateInput[] = [];
  const corrections: VerifiedRateInput[] = [];
  let matching = 0;
  for (const rate of verified) {
    const gaps = uncoveredPeriods(rate.validFrom, addIsoDays(rate.validTo, 1), right);
    if (gaps.length === 0) matching += 1;
    for (const gap of gaps) {
      // Bir kısmı eski satırla örtüşen dönem bölünmez: tamamı düzeltme bekler
      const missing = { ...rate, validFrom: gap.from, validTo: gap.to };
      (stale.some(({ row }) => overlaps(row, missing)) ? corrections : additions).push(missing);
    }
  }
  return { matching, additions, corrections, stale };
}

/** Düzeltmenin yerine geçeceği eski satırlar. */
export const supersededBy = (diff: RateTableDiff): string[] =>
  diff.stale.filter(({ row }) => diff.corrections.some((rate) => overlaps(row, rate))).map(({ row }) => row.id);

/** Hesabın o dönemde gerçekten kullanacağı satırlar (rapor için). */
export const usedPeriods = (stored: readonly StoredRateRow[], from: string, toExclusive: string) =>
  ratePeriods(from, toExclusive, stored.filter(isUsableRateRow));
