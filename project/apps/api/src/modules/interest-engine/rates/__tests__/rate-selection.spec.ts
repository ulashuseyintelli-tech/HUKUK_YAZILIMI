import { CoverageMapBuilder } from '../coverage-map.builder';
import { RateEntry, RateSourceType } from '../rate-entry.entity';
import { findRateCoverageGaps } from '../../calc-prep/rate-coverage';
import { findRateForDate } from '../../segments/timeline-generator';
import { SegmentBuilderService } from '../../segments/segment-builder.service';
import { ClaimBucket, InterestTypeCode } from '../../types/domain.types';
import { RoundingMode, RoundingScope } from '../../types/common.types';

/** Oran seçiminin tek kuralı: kapsama kapısı, dilim kurucu ve kapsama haritası aynı günde aynı kararı verir. */
const L = InterestTypeCode.LEGAL_3095;
const A = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
const rate = (id: string, validFrom: string, validTo: string | null, annualRate = 0.24, interestType = L): RateEntry => ({
  id, interestType, validFrom, validTo, annualRate, source: RateSourceType.TCMB, versionHash: id, createdAt: '2026-01-01T00:00:00Z',
});
const bucket = (p: Partial<ClaimBucket> = {}): ClaimBucket => ({
  id: 'b', amount: 36_500, currency: 'TRY', startDate: '2026-12-01', interestType: L, dayCountBasis: 365, ...p,
} as ClaimBucket);
const segments = (rates: RateEntry[], asOf: string, b = bucket()) => new SegmentBuilderService().buildSegments(b, asOf, rates, {
  roundingMode: RoundingMode.HALF_UP, roundingScope: RoundingScope.PER_SEGMENT,
} as never);

describe('süresi biten oranda eski açık satıra düşülmez', () => {
  // Eski yükleme betiğinin bıraktığı açık uçlu satır + eşitlemenin yazdığı kapalı yeni satır
  const rates = [rate('eski-acik', '2025-09-17', null, 0.4225), rate('2027-ilk-yari', '2027-01-01', '2027-06-30', 0.3775)];

  it('01.08.2027: oran yok; dönem eksik sayılır; dilim eski oranla kurulmaz', () => {
    expect(findRateForDate('2027-06-30', rates)?.id).toBe('2027-ilk-yari');
    expect(findRateForDate('2027-08-01', rates)).toBeNull();
    expect(findRateCoverageGaps(L, '2027-06-01', '2027-08-02', rates)).toEqual([{ from: '2027-07-01', to: '2027-08-01' }]);
    expect(() => segments(rates, '2027-08-02', bucket({ startDate: '2027-06-01' }))).toThrow('01.07.2027 günü için yasal faiz');
  });

  it('tabloda hiç kapsamayan satır varken son satıra düşülmez', () => {
    expect(findRateForDate('2005-01-01', [rate('x', '2006-01-01', null)])).toBeNull();
    expect(findRateForDate('2027-01-01', [rate('x', '2006-01-01', '2026-12-31')])).toBeNull();
  });

  it('satırın bitişi dilimi keser: oran bitişinden sonraki günlere uzatılmaz', () => {
    const one = [rate('2026', '2026-01-01', '2026-12-31', 0.365)];
    expect(segments(one, '2027-01-01').segments.map((s) => [s.periodStart, s.periodEnd, s.segmentInterest])).toEqual([['2026-12-01', '2027-01-01', 1131.5]]);
    expect(() => segments(one, '2027-01-02')).toThrow('01.01.2027 günü için yasal faiz');
  });
});

describe('CoverageMapBuilder', () => {
  it('bitiş günü dahil: bitişik iki satır arasında sahte boşluk yok', () => {
    const map = CoverageMapBuilder.build([rate('a', '2026-01-01', '2026-06-30'), rate('b', '2026-07-01', '2026-12-31')], '2026-01-01', '2027-01-01');
    expect(map).toMatchObject({ coveragePercent: 100, totalDays: 365, coveredDays: 365, gaps: [], overlaps: [] });
  });

  it('her kova kendi türü ve dönemiyle ölçülür: başka türün satırı boşluğu örtmez, ikinci kova atlanmaz', () => {
    const rates = [rate('avans', '2020-01-01', '2026-12-31', 0.4, A), rate('yasal', '2026-07-31', '2026-12-31')];
    const map = CoverageMapBuilder.buildForBuckets(
      [bucket({ id: '1', interestType: A, startDate: '2026-01-01' }), bucket({ id: '2', startDate: '2026-07-01' })], rates, '2026-08-10');
    expect(map.gaps).toEqual([{ from: '2026-07-01', to: '2026-07-31', days: 30 }]);
    expect(map.coveragePercent).toBeLessThan(100);
  });

  it('yıllar içinde tek günlük eksik %100 gösterilmez', () => {
    const map = CoverageMapBuilder.buildForBuckets([bucket({ startDate: '2020-01-01' })], [rate('a', '2020-01-02', '2026-12-31')], '2026-12-31');
    expect(map.gaps).toHaveLength(1);
    expect(map.coveragePercent).toBe(99);
  });
});
