import { businessCalendarNotice, type BusinessHolidayRow } from '../business-calendar';

const at = (iso: string) => new Date(iso + '+03:00');
/** Tarihler sentetiktir; yalnız "yılın yedi dinî bayram günü girilmiş" durumunu kurar. */
const year = (value: number, count = 7): BusinessHolidayRow[] =>
  Array.from({ length: count }, (_, index) => ({ type: 'RELIGIOUS', month: 2, day: index + 1, isVariable: true, year: value }));

describe('businessCalendarNotice — tatil takvimi bildirimi (R06 / S28)', () => {
  const missing = (from: string, to: string, rows: BusinessHolidayRow[]) => businessCalendarNotice(at(from), at(to), rows).missingYears;
  const half = (from: string, to: string, rows: BusinessHolidayRow[] = []) => businessCalendarNotice(at(from), at(to), rows).halfDay;

  it('aralığın her yılı ayrı aranır; eksik, yinelenen ya da başka türden gün yılı tamamlamaz', () => {
    expect(missing('2026-12-30T10:00:00', '2027-01-05T00:00:00', [...year(2026), ...year(2027)])).toEqual([]);
    expect(missing('2026-12-30T10:00:00', '2027-01-05T00:00:00', year(2026))).toEqual([2027]);
    expect(missing('2026-11-16T10:00:00', '2026-11-19T00:00:00', year(2026, 6))).toEqual([2026]);
    expect(missing('2026-11-16T10:00:00', '2026-11-19T00:00:00', [...year(2026, 6), ...year(2026, 1)])).toEqual([2026]);
    expect(missing('2026-11-16T10:00:00', '2026-11-19T00:00:00', year(2026).map((row) => ({ ...row, type: 'NATIONAL' })))).toEqual([2026]);
    // Arife satırı bayram günü değildir; yılı tamamlamaz.
    expect(missing('2026-11-16T10:00:00', '2026-11-19T00:00:00', [...year(2026, 6), { ...year(2026)[6], name: 'Bayram arifesi' }])).toEqual([2026]);
  });

  it('yıl Türkiye saatine göre belirlenir', () => {
    expect(missing('2027-01-01T01:00:00', '2027-01-05T00:00:00', year(2027))).toEqual([]); // UTC'de hâlâ 2026
  });

  it('yarım gün yalnız sayılan günlerde aranır: 28 Ekim ve hafta içi bayram arifesi', () => {
    const feast = (day: number): BusinessHolidayRow[] => [{ type: 'RELIGIOUS', month: 11, day, isVariable: true, year: 2026 }];
    expect(half('2026-10-27T10:00:00', '2026-10-30T10:00:00')).toBe(true);
    expect(half('2026-10-28T10:00:00', '2026-10-30T10:00:00')).toBe(false); // başlangıç günü sayılmaz
    expect(half('2026-11-16T10:00:00', '2026-11-19T00:00:00', feast(19))).toBe(true);
    expect(half('2026-11-13T10:00:00', '2026-11-17T00:00:00', feast(16))).toBe(false); // arife pazar
    expect(half('2026-11-16T10:00:00', '2026-11-19T00:00:00', feast(17))).toBe(false); // arife gönderim günü
    expect(half('2026-11-16T10:00:00', '2026-11-18T00:00:00', [{ ...feast(17)[0], name: 'Arife' }])).toBe(true); // ayrı arife satırı
  });
});
