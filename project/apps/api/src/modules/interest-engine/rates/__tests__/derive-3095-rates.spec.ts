import { derive3095RateRows, type DerivedRateRow, type TcmbRateHistory } from '../derive-3095-rates';
import { LEGAL_3095_RATE_TABLE } from '../legal-3095-rate-table';
import { TCMB_REESKONT_AVANS_HISTORY } from '../tcmb-reeskont-avans';
import { InterestTypeCode } from '../../types/domain.types';

const AVANS = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
const LEGAL = InterestTypeCode.LEGAL_3095;
const at = (rows: readonly { validFrom: string; validTo: string; annualRate: number }[], day: string) =>
  rows.filter((r) => r.validFrom <= day && day <= r.validTo).map((r) => r.annualRate);

/** Yalnız sınır denemesi için sentetik tarihçe. */
const history = (observedThrough: string, ...changes: Array<[string, number]>): TcmbRateHistory => ({
  observedThrough,
  changes: changes.map(([from, rate]) => ({ from, reeskont: rate, avans: rate })),
});

describe('derive3095RateRows — 3095 md. 1 ve md. 2/2 dönem kuralı', () => {
  const avans = derive3095RateRows(AVANS, TCMB_REESKONT_AVANS_HISTORY);
  const legal = derive3095RateRows(LEGAL, TCMB_REESKONT_AVANS_HISTORY);

  it('resmî tarihçeden avans dönemleri (2005–2026)', () => {
    expect(avans.map((r) => [r.validFrom, r.annualRate, r.basisDate])).toEqual([
      ['2005-01-01', 0.42, '2004-12-31'], ['2005-07-01', 0.3, '2005-06-30'],
      ['2006-01-01', 0.25, '2005-12-31'], ['2007-01-01', 0.29, '2006-12-31'], ['2008-01-01', 0.27, '2007-12-31'],
      ['2009-01-01', 0.27, '2008-12-31'], ['2009-07-01', 0.19, '2009-06-30'], ['2010-01-01', 0.16, '2009-12-31'],
      ['2011-01-01', 0.15, '2010-12-31'], ['2012-01-01', 0.1775, '2011-12-31'], ['2013-01-01', 0.1375, '2012-12-31'],
      ['2014-01-01', 0.1175, '2013-12-31'], ['2015-01-01', 0.105, '2014-12-31'], ['2016-01-01', 0.105, '2015-12-31'],
      ['2017-01-01', 0.0975, '2016-12-31'], ['2018-01-01', 0.0975, '2017-12-31'], ['2018-07-01', 0.195, '2018-06-30'],
      ['2019-01-01', 0.195, '2018-12-31'], ['2020-01-01', 0.1375, '2019-12-31'], ['2021-01-01', 0.1675, '2020-12-31'],
      ['2022-01-01', 0.1575, '2021-12-31'], ['2023-01-01', 0.1075, '2022-12-31'], ['2023-07-01', 0.1675, '2023-06-30'],
      ['2024-01-01', 0.4425, '2023-12-31'], ['2024-07-01', 0.5175, '2024-06-30'], ['2025-01-01', 0.4925, '2024-12-31'],
      ['2025-07-01', 0.4425, '2025-06-30'], ['2026-01-01', 0.3975, '2025-12-31'],
    ]);
  });

  it('satırlar bitişik ve kapalı: her gün tam bir oran', () => {
    for (const [i, row] of avans.entries()) {
      expect(row.validFrom <= row.validTo).toBe(true);
      if (i > 0) expect(Date.parse(row.validFrom) - Date.parse(avans[i - 1].validTo)).toBe(86_400_000);
    }
  });

  it('yıl içindeki TCMB değişikliği dönemi bölmez: 17.12.2026 kararı 2026 satırını etkilemez', () => {
    expect(at(avans, '2026-12-16')).toEqual([0.3975]);
    expect(at(avans, '2026-12-31')).toEqual([0.3975]);
  });

  it.each([
    ['2025-12-31', 0.4425], ['2026-01-01', 0.3975], // yıl geçişi
    ['2025-06-30', 0.4925], ['2025-07-01', 0.4425], // fark tam 5,00 puan → ikinci yarı değişir
    ['2024-06-30', 0.4425], ['2024-07-01', 0.5175],
    ['2026-06-30', 0.3975], ['2026-07-01', 0.3975], // fark yok → değişmez
  ])('avans sınır günü %s → %s', (day, rate) => {
    expect(at(avans, day)).toEqual([rate]);
  });

  it('kanuni faiz 7589 yayımından başlar: 30.07.2026 türetilmez, 31.07.2026 = 38,75 × 0,80 = %31', () => {
    expect(legal).toEqual<DerivedRateRow[]>([{ validFrom: '2026-07-31', validTo: '2026-12-31', annualRate: 0.31, basisDate: '2025-12-31' }]);
    expect(at(legal, '2026-07-30')).toEqual([]);
  });

  it('kayıtlı kanuni tablo türetilen satırla aynı; 7589 öncesi satırlar olduğu gibi', () => {
    const derivedInTable = LEGAL_3095_RATE_TABLE.filter((r) => r.validFrom >= '2026-07-31');
    expect(derivedInTable.map(({ validFrom, validTo, annualRate }) => ({ validFrom, validTo, annualRate }))).toEqual(
      legal.map(({ validFrom, validTo, annualRate }) => ({ validFrom, validTo, annualRate })),
    );
    expect(at(LEGAL_3095_RATE_TABLE, '2024-05-31')).toEqual([0.09]);
    expect(at(LEGAL_3095_RATE_TABLE, '2024-06-01')).toEqual([0.24]);
    expect(at(LEGAL_3095_RATE_TABLE, '2026-07-30')).toEqual([0.24]);
  });

  it('31.12.2026 görülmeden 2027 satırı üretilmez', () => {
    expect(at(avans, '2027-01-01')).toEqual([]);
    expect(at(legal, '2027-01-01')).toEqual([]);
  });

  it('31 Aralık görülse de kaynak 10 Ocak\'a kadar görülmeden yeni yıl satırı yoktur (geriye dönük düzeltme penceresi)', () => {
    for (const type of [AVANS, LEGAL] as const) {
      for (const seen of ['2026-12-31', '2027-01-01', '2027-01-09']) {
        expect(at(derive3095RateRows(type, { ...TCMB_REESKONT_AVANS_HISTORY, observedThrough: seen }), '2027-01-01')).toEqual([]);
      }
      expect(at(derive3095RateRows(type, { ...TCMB_REESKONT_AVANS_HISTORY, observedThrough: '2027-01-10' }), '2027-01-01')).toHaveLength(1);
    }
  });

  it('31 Aralık görülünce yalnız ilk yarı, 30 Haziran görülünce ikinci yarı türetilir', () => {
    const seenDecember = derive3095RateRows(LEGAL, { ...TCMB_REESKONT_AVANS_HISTORY, observedThrough: '2027-01-10' });
    expect(seenDecember[seenDecember.length - 1]).toEqual({ validFrom: '2027-01-01', validTo: '2027-06-30', annualRate: 0.294, basisDate: '2026-12-31' });
    expect(seenDecember.slice(0, -1)).toEqual(legal); // geçmiş satır değişmez
    expect(at(derive3095RateRows(LEGAL, { ...TCMB_REESKONT_AVANS_HISTORY, observedThrough: '2027-06-30' }), '2027-07-01')).toEqual([0.294]);
  });

  it('beş puan eşiği: 4,99 değiştirmez, 5,00 değiştirir (iki yönde), 30 Haziran günü yürürlüğe giren değişiklik sayılır, 1 Temmuz sayılmaz', () => {
    const second = (rate: number, from = '2027-06-30') =>
      at(derive3095RateRows(AVANS, history('2027-07-01', ['2026-12-31', 40], [from, rate])), '2027-07-01');
    expect(second(44.99)).toEqual([0.4]);
    expect(second(45)).toEqual([0.45]);
    expect(second(35.01)).toEqual([0.4]);
    expect(second(35)).toEqual([0.35]);
    expect(second(60, '2027-07-01')).toEqual([0.4]);
  });

  it('kanuni faizde eşik reeskont puanıyla ölçülür, sonuç yüzde sekseniyle yazılır', () => {
    const rows = derive3095RateRows(LEGAL, history('2027-06-30', ['2026-12-31', 40], ['2027-03-01', 45]));
    expect(rows.map((r) => [r.validFrom, r.validTo, r.annualRate])).toEqual([['2027-01-01', '2027-06-30', 0.32], ['2027-07-01', '2027-12-31', 0.36]]);
  });

  it('31 Aralık günü yürürlüğe giren değişiklik yeni yılın oranıdır; 1 Ocak günkü değişiklik değildir', () => {
    expect(at(avans, '2022-01-01')).toEqual([0.1575]); // 31.12.2021
    expect(at(derive3095RateRows(AVANS, history('2027-01-10', ['2026-12-01', 40], ['2027-01-01', 50])), '2027-01-01')).toEqual([0.4]);
  });
});
