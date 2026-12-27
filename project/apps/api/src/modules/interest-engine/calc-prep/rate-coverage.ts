/**
 * K3-L TK-2 / R06f K-33: SAF oran çizgisi — bir kovanın faiz döneminin HER gününe hangi oranın düştüğü ve hangi günlerin
 * oransız kaldığı. Oran araması, kapsama denetimi, segment üretimi ve ön izleme AYNI kuralı buradan okur.
 *
 * d günü için kural:
 * - Kapanışı yazılı satır yalnız [validFrom, validTo] günlerini kapsar (iki uç DAHİL; rate_schedule yazım kuralı).
 * - Açık uçlu satır, kendisinden sonra başlayan satırın bir gün öncesine kadar geçerlidir. Yeni satır bittiğinde alttaki
 *   eski açık uçlu satıra geri DÜŞÜLMEZ.
 * - Birden çok satır kapsıyorsa en geç başlayan geçerlidir. Kapsayan satır yoksa oran YOKTUR: komşu ya da gelecek oran,
 *   sıfır faiz ya da son satır varsayılmaz; hesap durur (kararı çağıran verir).
 *
 * Alacağa bağlı oran çizelgesi (`rateSchedule`) varsa:
 * - Sözleşme türünde (CONTRACTUAL / COMMERCIAL_FIXED) günün oranı temerrüt satırı, yoksa akdi satırdır; ikisi de yoksa oran
 *   yoktur (kalemin tek sabit oranına düşülmez).
 * - Banka yazısı satırı varsa seçilen türün oranı yalnız o satırlardan gelir.
 * - Döviz alacağında sözleşme türü sözleşme satırı, diğer türler banka yazısı satırı ister; yoksa oran yoktur.
 * - 3095 m.2/3: sözleşmede temerrüt oranı yazılı değilken kayıtlı akdi oran seçilen türün oranından yüksekse akdi oran
 *   uygulanır ve segmente uyarı yazılır.
 *
 * Faiz dönemi [başlangıç, bitiş): başlangıç = ibraz tarihi ?? kova başlangıcı; bitiş = hesap günü ya da kayıtlı faiz bitişi.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - SegmentBuilderService.buildSegments() → hesap ve ön izleme
 * - InterestEngineService.computeBalance() / previewCalculation() → kapsama haritası
 * - CaseBalanceService.computeCaseBalance() → motor çağrısından önce
 * - RateProviderService.requireRatesForPeriod() → ön izleme, açılış masrafı
 * </remarks>
 */

import { rateToPercent, requiresFixedRate } from '@shared/types';
import { ClaimBucket, InterestTypeCode } from '../types/domain.types';
import { RateEntry } from '../rates/rate-entry.entity';
import type { CoverageMap } from '../rates/coverage-map.builder';
import { addDays, calculateDays } from '../segments/day-count-calculator';

/** Kapsanmayan dönem; iki uç da DAHİL (ISO YYYY-MM-DD). */
export interface RateCoverageGap {
  from: string;
  to: string;
}

export interface UncoveredRateBucket {
  claimItemId: string;
  amount: number;
  currency: string;
  interestType: InterestTypeCode;
  gaps: RateCoverageGap[];
  /** Döviz alacağının kaynağı yazılı oran çizelgesi yok. */
  foreignSourceMissing?: true;
}

/** Oran çizgisinin aynı oranla süren parçası: [from, toExclusive). */
export interface RateLinePiece {
  from: string;
  toExclusive: string;
  annualRate: number;
  rateId: string;
  rateSource: string;
  rateKind?: 'AKDI' | 'TEMERRUT';
  warnings: string[];
}

interface DatedRow {
  validFrom: string;
  validTo?: string | null;
}

type DayRate = Omit<RateLinePiece, 'from' | 'toExclusive'>;

/** Geçerlilik satırları: [start, end) yarı açık; açık uçlu satır bir sonraki başlangıçta biter. */
function intervalsOf<R extends DatedRow>(rows: ReadonlyArray<R>): Array<{ row: R; start: string; end: string | null }> {
  const starts = [...new Set(rows.map((row) => row.validFrom))].sort();
  return rows
    .map((row) => ({
      row,
      start: row.validFrom,
      end: row.validTo ? addDays(row.validTo, 1) : starts.find((start) => start > row.validFrom) ?? null,
    }))
    .filter((interval) => interval.end == null || interval.end > interval.start);
}

/** O gün geçerli satır; yoksa null. */
export function rowOnDay<R extends DatedRow>(day: string, rows: ReadonlyArray<R>): R | null {
  let found: { row: R; start: string } | null = null;
  for (const interval of intervalsOf(rows)) {
    if (interval.start > day || (interval.end != null && interval.end <= day)) continue;
    if (!found || interval.start > found.start) found = interval;
  }
  return found?.row ?? null;
}

const percentText = (rate: number): string => `%${Number(rateToPercent(rate).toFixed(4)).toString().replace('.', ',')}`;

function dayRateOf(bucket: ClaimBucket, ownTypeRates: ReadonlyArray<RateEntry>, day: string): DayRate | null {
  const schedule = bucket.rateSchedule ?? [];
  // Dövize TL oranı uygulanmaz; kaynağı yazılı çizelge yoksa oran da yoktur
  if (foreignRateSourceMissing(bucket)) return null;
  const agreed = (kind: 'AKDI' | 'TEMERRUT') => schedule.filter((row) => row.kind === kind);
  const fromSchedule = (row: (typeof schedule)[number], rateKind?: 'AKDI' | 'TEMERRUT'): DayRate => ({
    annualRate: row.annualRate,
    rateId: row.id,
    rateSource: row.source,
    ...(rateKind ? { rateKind } : {}),
    warnings: [],
  });

  if (bucket.fixedRate !== undefined || requiresFixedRate(bucket.interestType)) {
    if (agreed('AKDI').length > 0 || agreed('TEMERRUT').length > 0) {
      const defaultRow = rowOnDay(day, agreed('TEMERRUT'));
      if (defaultRow) return fromSchedule(defaultRow, 'TEMERRUT');
      const contractRow = rowOnDay(day, agreed('AKDI'));
      return contractRow ? fromSchedule(contractRow, 'AKDI') : null;
    }
    return bucket.fixedRate === undefined
      ? null
      : { annualRate: bucket.fixedRate, rateId: 'FIXED', rateSource: 'Sabit Oran', warnings: [] };
  }

  const bankRows = schedule.filter((row) => row.kind === 'DOVIZ_BANKA');
  let base: DayRate | null;
  if (bankRows.length > 0) {
    const row = rowOnDay(day, bankRows);
    base = row ? fromSchedule(row) : null;
  } else {
    const row = rowOnDay(day, ownTypeRates);
    base = row && {
      annualRate: row.annualRate,
      rateId: row.id,
      rateSource: `${row.source} ${row.sourceReference || ''}`.trim(),
      warnings: [],
    };
  }
  if (!base || agreed('TEMERRUT').length > 0) return base;
  const contractRow = rowOnDay(day, agreed('AKDI'));
  if (!contractRow || contractRow.annualRate <= base.annualRate) return base;
  return {
    ...fromSchedule(contractRow, 'TEMERRUT'),
    warnings: [
      `Sözleşmedeki akdi faiz (${percentText(contractRow.annualRate)}) seçilen türün oranından (${percentText(base.annualRate)}) ` +
        'yüksek ve sözleşmede ayrı temerrüt faizi yazılı değil; 3095 sayılı Kanun m.2/3 uyarınca akdi oran uygulandı.',
    ],
  };
}

/** Döviz alacağında faiz yalnız alacağa bağlı, kaynağı yazılı çizelgeden hesaplanır (sözleşme ya da banka yazısı). */
export function foreignRateSourceMissing(bucket: Pick<ClaimBucket, 'currency' | 'rateSchedule' | 'interestType' | 'fixedRate'>): boolean {
  if (bucket.currency === 'TRY') return false;
  const contract = bucket.fixedRate !== undefined || requiresFixedRate(bucket.interestType);
  return !(bucket.rateSchedule ?? []).some((row) => (row.kind === 'DOVIZ_BANKA') !== contract);
}

/** Kovanın faiz dönemi: [start, end). Hesap günü ve kayıtlı bitişten erken olan bitirir. */
export function accrualPeriodOf(bucket: ClaimBucket, asOfDate: string): { start: string; end: string } {
  return {
    start: bucket.ibrazTarihi || bucket.startDate,
    end: bucket.endDate && bucket.endDate < asOfDate ? bucket.endDate : asOfDate,
  };
}

/** [from, toExclusive) aralığının oran parçaları (bitişik ve aynı oranlılar birleşik) ve oransız günler. */
export function buildRateLine(
  bucket: ClaimBucket,
  rates: ReadonlyArray<RateEntry>,
  from: string,
  toExclusive: string,
): { pieces: RateLinePiece[]; gaps: RateCoverageGap[] } {
  if (bucket.nonAccruing || from >= toExclusive) return { pieces: [], gaps: [] };
  const ownTypeRates = rates.filter((rate) => rate.interestType === bucket.interestType);
  const cuts = new Set([from, toExclusive]);
  for (const row of [...ownTypeRates, ...(bucket.rateSchedule ?? [])]) {
    for (const cut of [row.validFrom, row.validTo ? addDays(row.validTo, 1) : null]) {
      if (cut && cut > from && cut < toExclusive) cuts.add(cut);
    }
  }
  const days = [...cuts].sort();
  const pieces: RateLinePiece[] = [];
  const gaps: RateCoverageGap[] = [];
  for (let i = 0; i < days.length - 1; i++) {
    const [start, end] = [days[i], days[i + 1]];
    const rate = dayRateOf(bucket, ownTypeRates, start);
    if (!rate) {
      const last = gaps[gaps.length - 1];
      if (last && addDays(last.to, 1) === start) last.to = addDays(end, -1);
      else gaps.push({ from: start, to: addDays(end, -1) });
      continue;
    }
    const previous = pieces[pieces.length - 1];
    if (previous && previous.toExclusive === start && sameRate(previous, rate)) {
      previous.toExclusive = end;
      previous.rateSource = joinSources(previous.rateSource, rate.rateSource);
    } else {
      pieces.push({ from: start, toExclusive: end, ...rate });
    }
  }
  return { pieces, gaps };
}

/** K-31: aynı oran, aynı nitelik (akdi / temerrüt) ve aynı uyarı → tek satır. */
export function sameRate(
  a: { annualRate: number; rateKind?: string; warnings: readonly string[] },
  b: { annualRate: number; rateKind?: string; warnings: readonly string[] },
): boolean {
  return a.annualRate === b.annualRate && a.rateKind === b.rateKind && a.warnings.join('\n') === b.warnings.join('\n');
}

/** Birleşen dönemlerin kaynakları kaybolmaz; aynı kaynak bir kez yazılır. */
export function joinSources(a: string, b: string): string {
  return [...new Set([...a.split('; '), ...b.split('; ')].filter(Boolean))].join('; ');
}

/** [from, toExclusive) aralığında kendi türündeki oranlarla kapsanmayan dönemler (uçlar dahil biçimde). */
export function findRateCoverageGaps(
  interestType: InterestTypeCode,
  from: string,
  toExclusive: string,
  rates: ReadonlyArray<RateEntry>,
): RateCoverageGap[] {
  return buildRateLine({ id: '-', amount: 1, currency: 'TRY', startDate: from, interestType, dayCountBasis: 365 }, rates, from, toExclusive).gaps;
}

/**
 * Faiz dönemi oranla tam kapsanmayan kovalar (kararlı sıra: kova sırası). Boş dizi = hepsi kapsanıyor.
 */
export function findUncoveredRateBuckets(
  buckets: ReadonlyArray<ClaimBucket>,
  rates: ReadonlyArray<RateEntry>,
  asOfDate: string,
): UncoveredRateBucket[] {
  return buckets.flatMap((bucket) => {
    const { start, end } = accrualPeriodOf(bucket, asOfDate);
    const { gaps } = buildRateLine(bucket, rates, start, end);
    return gaps.length === 0
      ? []
      : [{ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, interestType: bucket.interestType, gaps, ...(foreignRateSourceMissing(bucket) ? { foreignSourceMissing: true as const } : {}) }];
  });
}

/**
 * Motorun politika denetimi için kapsama haritası: bütün kovalar, her biri kendi türü ve döneminde. Boşlukta `to` HARİÇtir
 * (CoverageMap sözleşmesi); aynı boşluk birden çok kovada olsa bir kez yazılır.
 */
export function buildCoverageMap(
  buckets: ReadonlyArray<ClaimBucket>,
  rates: ReadonlyArray<RateEntry>,
  asOfDate: string,
): CoverageMap {
  const gaps = new Map<string, CoverageMap['gaps'][number]>();
  const overlaps = new Map<string, CoverageMap['overlaps'][number]>();
  let totalDays = 0;
  let coveredDays = 0;
  for (const bucket of buckets) {
    const { start, end } = accrualPeriodOf(bucket, asOfDate);
    if (bucket.nonAccruing || start >= end) continue;
    const line = buildRateLine(bucket, rates, start, end);
    totalDays += calculateDays(start, end);
    coveredDays += line.pieces.reduce((sum, piece) => sum + calculateDays(piece.from, piece.toExclusive), 0);
    for (const gap of line.gaps) {
      const to = addDays(gap.to, 1);
      gaps.set(`${gap.from}|${to}`, { from: gap.from, to, days: calculateDays(gap.from, to) });
    }
    if (bucket.fixedRate !== undefined || requiresFixedRate(bucket.interestType)) continue;
    const rows = rates
      .filter((rate) => rate.interestType === bucket.interestType && rate.validFrom < end && (!rate.validTo || rate.validTo >= start))
      .sort((a, b) => a.validFrom.localeCompare(b.validFrom));
    for (let i = 0; i < rows.length - 1; i++) {
      const next = rows[i + 1];
      if (!rows[i].validTo || (rows[i].validTo as string) >= next.validFrom) {
        overlaps.set(`${rows[i].id}|${next.id}`, { date: next.validFrom, entries: [rows[i].id, next.id] });
      }
    }
  }
  return {
    coveragePercent: totalDays > 0 ? Math.floor((coveredDays / totalDays) * 100) : 0,
    totalDays,
    coveredDays,
    gaps: [...gaps.values()].sort((a, b) => a.from.localeCompare(b.from)),
    overlaps: [...overlaps.values()],
    hasInferredRates: false,
  };
}
