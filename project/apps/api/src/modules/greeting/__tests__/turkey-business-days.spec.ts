import { fullBusinessDaysBetween, HolidayRow } from '../turkey-business-days';

/** 2026 takvimi: 16.11 Pazartesi, 28.10 Çarşamba, 29.10 Perşembe (Cumhuriyet Bayramı). Anlar TSİ = UTC+3. */
const at = (iso: string) => new Date(iso + '+03:00');
const days = (from: string, to: string, extra: HolidayRow[] = []) => fullBusinessDaysBetween(at(from), at(to), extra);

describe('fullBusinessDaysBetween — tamamlanmış iş günü (Türkiye takvimi)', () => {
  it('gönderildiği gün sayılmaz; ikinci iş günü ancak bitince sayılır', () => {
    expect(days('2026-11-16T09:00:00', '2026-11-16T23:59:00')).toBe(0);
    expect(days('2026-11-16T09:00:00', '2026-11-17T23:59:00')).toBe(0);
    expect(days('2026-11-16T09:00:00', '2026-11-18T23:59:59')).toBe(1);
    expect(days('2026-11-16T09:00:00', '2026-11-19T00:00:00')).toBe(2);
  });

  it('gün sınırı UTC değil Türkiye saatidir', () => {
    // TSİ 17.11 01:00 = UTC 16.11 22:00. UTC günüyle sayılsaydı bir gün erken dolardı.
    expect(days('2026-11-17T01:00:00', '2026-11-19T12:00:00')).toBe(1);
  });

  it('hafta sonu sayılmaz', () => {
    expect(days('2026-11-13T17:00:00', '2026-11-17T12:00:00')).toBe(1);
    expect(days('2026-11-13T17:00:00', '2026-11-18T00:00:00')).toBe(2);
  });

  it('tarihi sabit resmî tatil büro hiç özel gün tanımlamasa da sayılmaz; anma günü iş günüdür', () => {
    expect(days('2026-10-27T10:00:00', '2026-10-31T10:00:00')).toBe(2); // 28 + 30; 29 Ekim sayılmaz
    expect(days('2026-11-09T10:00:00', '2026-11-12T10:00:00')).toBe(2); // 10 Kasım anma günü iş günüdür
  });

  it('değişken tarihli bayram yalnız kendi yılında tatildir', () => {
    const feast: HolidayRow = { month: 11, day: 17, isVariable: true, year: 2026 };
    expect(days('2026-11-16T09:00:00', '2026-11-19T00:00:00', [feast])).toBe(1);
    expect(days('2026-11-16T09:00:00', '2026-11-19T00:00:00', [{ ...feast, year: 2025 }])).toBe(2);
    expect(days('2026-11-16T09:00:00', '2026-11-19T00:00:00', [{ ...feast, year: null }])).toBe(2);
    expect(days('2026-11-16T09:00:00', '2026-11-19T00:00:00', [{ month: 11, day: 17, isVariable: false, year: null }])).toBe(1);
  });

  it('bitiş başlangıçtan önceyse sıfırdır', () => {
    expect(days('2026-11-19T00:00:00', '2026-11-16T09:00:00')).toBe(0);
  });
});
