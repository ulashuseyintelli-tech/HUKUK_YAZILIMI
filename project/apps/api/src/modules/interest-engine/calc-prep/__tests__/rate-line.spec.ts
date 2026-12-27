/** R06f K-30, K-31, K-33, K-34 — tek oran çizgisi, birleşen dönem, gerçek gün / 365, Türkiye takvimi. */
import { buildCoverageMap, buildRateLine, findRateCoverageGaps } from '../rate-coverage';
import { INTEREST_DAY_RULE } from '../day-rule';
import { mapPayments } from '../payment-mapper';
import { findRateForDate } from '../../segments/timeline-generator';
import { SegmentBuilderService } from '../../segments/segment-builder.service';
import { toISO } from '../../orchestration/claim-item-input';
import { balance, engine, principal, rate } from '../../orchestration/__tests__/r06f-balance.fixture';
import { ClaimBucket, InterestTypeCode } from '../../types/domain.types';
import { CalculationMode, RoundingMode, RoundingScope } from '../../types/common.types';
import { ClaimPriorityRule, DEFAULT_INTERPRETATION_PROFILE_ID, GapPolicy } from '../../types/calculation.types';
import { RateEntry, RateSourceType } from '../../rates/rate-entry.entity';

const L = InterestTypeCode.LEGAL_3095;
const row = (id: string, validFrom: string, validTo: string | null, percent: number): RateEntry => ({
  id, interestType: L, validFrom, validTo, annualRate: percent / 100, source: RateSourceType.TCMB, sourceReference: id, versionHash: id, createdAt: '2025-01-01T00:00:00Z',
});
const bucket = (extra: Partial<ClaimBucket> = {}): ClaimBucket => ({
  id: 'b', amount: 100_000, currency: 'TRY', startDate: '2025-01-01', interestType: L, dayCountBasis: 365, ...extra,
});
const options = { ...INTEREST_DAY_RULE, roundingMode: RoundingMode.HALF_UP, roundingScope: RoundingScope.PER_SEGMENT };
const build = (rates: RateEntry[], asOf: string, extra: Partial<ClaimBucket> = {}, enforcementDate?: string) =>
  new SegmentBuilderService().buildSegments(bucket(extra), asOf, rates, { ...options, enforcementDate });

describe('K-33 tek kapsama kuralı', () => {
  it('kapsayan satır yoksa son satırın oranı KULLANILMAZ', () => {
    expect(findRateForDate('2025-03-01', [row('a', '2025-01-01', '2025-01-31', 9)])).toBeNull();
    expect(() => build([row('a', '2025-01-01', '2025-01-31', 9)], '2025-03-01')).toThrow(/Faiz oranı eksik: 2025-02-01–2025-02-28/);
  });

  it('yeni satır kapandıktan sonra alttaki eski açık uçlu satıra düşülmez', () => {
    const rates = [row('eski', '2006-01-01', null, 9), row('yeni', '2024-06-01', '2025-01-31', 24)];
    expect(findRateCoverageGaps(L, '2025-01-01', '2025-02-11', rates)).toEqual([{ from: '2025-02-01', to: '2025-02-10' }]);
    expect(findRateForDate('2025-02-05', rates)).toBeNull();
  });

  it('daha geç başlayan satır bitince kapalı eski satıra da dönülmez', () => {
    const rates = [row('a', '2024-01-01', '2025-12-31', 36.5), row('b', '2025-01-06', '2025-01-10', 73)];
    expect(findRateCoverageGaps(L, '2025-01-01', '2025-01-21', rates)).toEqual([{ from: '2025-01-11', to: '2025-01-20' }]);
    expect(findRateForDate('2025-01-10', rates)?.id).toBe('b');
    expect(findRateForDate('2025-01-05', rates)?.id).toBe('a');
  });

  it('ardışık kapalı satırlar arasında sahte boşluk ya da çakışma uyarısı yok', () => {
    const map = buildCoverageMap([bucket()], [row('a', '2025-01-01', '2025-01-31', 9), row('b', '2025-02-01', '2025-12-31', 24)], '2025-03-01');
    expect(map).toMatchObject({ gaps: [], overlaps: [], totalDays: 59, coveredDays: 59, coveragePercent: 100 });
  });

  it('motor kapsamayı bütün kalemlerde arar; yalnız ilkinde değil', () => {
    const request = {
      caseId: 'c', claimBuckets: [bucket({ id: 'yeni', startDate: '2025-02-01' }), bucket({ id: 'eski', startDate: '2024-12-01' })],
      asOfDate: '2025-03-01', mode: CalculationMode.PRODUCTION,
      options: { ...options, gapPolicy: GapPolicy.BLOCK, claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST },
    };
    expect(() => engine().computeBalance(request, [row('a', '2025-01-01', null, 9)], '2025-03-01T00:00:00Z', DEFAULT_INTERPRETATION_PROFILE_ID)).toThrow();
  });
});

describe('K-31 aynı oranlı bitişik dönem', () => {
  it('yarıyıl bölünmesi oran değiştirmiyorsa tek satır; kaynaklar korunur', () => {
    const result = build([row('y1', '2025-01-01', '2025-06-30', 24), row('y2', '2025-07-01', null, 24)], '2025-12-31');
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({ periodStart: '2025-01-01', periodEnd: '2025-12-31', days: 364, principal: 100_000, segmentInterest: 23934.25 });
    expect(result.segments[0].rateSource).toContain('y1');
    expect(result.segments[0].rateSource).toContain('y2');
  });

  it('oran değişirse bölünür; değişim günü yeni orandandır', () => {
    const { pieces } = buildRateLine(bucket(), [row('a', '2025-01-01', '2025-05-31', 9), row('b', '2025-06-01', null, 24)], '2025-05-01', '2025-07-01');
    expect(pieces.map((p) => [p.from, p.toExclusive, p.annualRate])).toEqual([['2025-05-01', '2025-06-01', 0.09], ['2025-06-01', '2025-07-01', 0.24]]);
  });
});

describe('K-30 gün kuralı', () => {
  it('artık yıl: gerçek gün / 365 — 29 Şubat sayılır, tam yıl 366 / 365', () => {
    expect(build([row('a', '2024-01-01', null, 36.5)], '2025-01-01', { startDate: '2024-01-01' }).segments[0]).toMatchObject({ days: 366, segmentInterest: 36_600 });
    expect(build([row('a', '2024-01-01', null, 36.5)], '2024-03-01', { startDate: '2024-02-28' }).segments[0]).toMatchObject({ days: 2, segmentInterest: 200 });
  });

  it('kuruş: yarım kuruş yukarı yuvarlanır', () => {
    // 1.000 × %18,25 × 1 / 365 = 0,50; 10,01 × %18,25 × 1 / 365 = 0,005005 → 0,01
    expect(build([row('a', '2024-01-01', null, 18.25)], '2025-01-02', { amount: 1_000 }).totalInterest).toBe(0.5);
    expect(build([row('a', '2024-01-01', null, 18.25)], '2025-01-02', { amount: 10.01 }).totalInterest).toBe(0.01);
  });

  it('takip günü takip sonrasına aittir; iki bölüm toplamı bütüne eşittir', () => {
    const result = build([row('a', '2024-01-01', null, 24)], '2025-04-01', { amount: 12_345.67 }, '2025-02-15');
    expect(result.segments.map((s) => [s.periodStart, s.periodEnd, s.phase, s.days])).toEqual([
      ['2025-01-01', '2025-02-15', 'PRE_ENFORCEMENT', 45], ['2025-02-15', '2025-04-01', 'POST_ENFORCEMENT', 45],
    ]);
    expect(Math.round((result.preEnforcementInterest + result.postEnforcementInterest) * 100)).toBe(Math.round(result.totalInterest * 100));
  });
});

describe('K-34 Türkiye takvimi', () => {
  const gece = new Date('2025-01-09T21:30:00.000Z'); // TSİ 10 Ocak 00:30

  it('saatli kayıt bir önceki güne düşmez; gün olarak yazılan tarih değişmez', () => {
    expect(toISO(gece)).toBe('2025-01-10');
    expect(toISO(new Date('2025-01-10T00:00:00.000Z'))).toBe('2025-01-10');
  });

  it('ödeme ve faiz başlangıcı aynı takvimden okunur (10 gün, 11 değil)', async () => {
    const { payments } = mapPayments([], [{ id: 'k', status: 'CONFIRMED', amount: 5, currency: 'TRY', date: gece }]);
    expect(payments[0].date).toBe('2025-01-10');
    const result = await balance({ items: [principal('a', 1_000, null, { interestStartDate: gece })], rates: [rate('l', '2024-01-01', null, 36.5)] }, '2025-01-20');
    expect(result.currencyResults[0].result).toMatchObject({ totalInterest: 10, segments: [expect.objectContaining({ periodStart: '2025-01-10', days: 10 })] });
  });
});
