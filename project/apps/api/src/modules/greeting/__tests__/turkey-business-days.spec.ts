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

  describe('owner kararı 27.12.2026, soru 32 — arife yarım iş günüdür (yalnız büro içi planlama)', () => {
    const religious = (month: number, day: number, year = 2026): HolidayRow => ({ type: 'RELIGIOUS', month, day, isVariable: true, year });
    /** 20–22 Mart 2026 (cuma–pazar); 19 Mart perşembe arife. Tarihler sentetik kayıttır, takvim onayı değildir. */
    const spring = [religious(3, 20), religious(3, 21), religious(3, 22)];

    it('karar örneği: çarşamba gönderilen iş, arife yarım + pazartesi tam ile ikinci iş gününü pazartesi doldurur', () => {
      expect(days('2026-03-18T10:00:00', '2026-03-20T00:00:00', spring)).toBe(1); // yalnız arife: 0,5 → yukarı 1
      expect(days('2026-03-18T10:00:00', '2026-03-23T23:59:59', spring)).toBe(1);
      expect(days('2026-03-18T10:00:00', '2026-03-24T00:00:00', spring)).toBe(2); // 1,5 → erken uyaran yorum: 2
    });

    it('iki arife bir iş günü eder; tam gün gibi iki sayılmaz', () => {
      const feasts = [...spring, religious(3, 25)]; // 24 Mart salı ikinci (sentetik) arife
      expect(days('2026-03-18T10:00:00', '2026-03-25T00:00:00', feasts)).toBe(2); // 0,5 + 1 + 0,5
      expect(days('2026-03-18T10:00:00', '2026-03-25T00:00:00', [...feasts, religious(3, 23)])).toBe(1); // 0,5 + 0,5
    });

    it('28 Ekim öğleden sonrası da yarım sayılır; hafta sonuna ya da bayramın içine düşen gün yarım gün değildir', () => {
      expect(days('2026-10-27T10:00:00', '2026-10-31T10:00:00')).toBe(2); // 0,5 + 1 → 2
      expect(days('2026-10-26T10:00:00', '2026-10-31T10:00:00')).toBe(3); // 1 + 0,5 + 1 → 3
      expect(days('2026-11-13T10:00:00', '2026-11-16T00:00:00', [religious(11, 16)])).toBe(0); // arife pazar
      expect(days('2026-03-19T10:00:00', '2026-03-23T00:00:00', spring)).toBe(0);
    });

    it("büro arifeyi de ayrı satır olarak girmişse o gün tam tatil olmaz ve önceki gün yarıma düşmez", () => {
      const eve = { ...religious(3, 19), name: 'Ramazan Bayramı Arifesi' };
      expect(days('2026-03-17T10:00:00', '2026-03-19T00:00:00', [...spring, eve])).toBe(1);
      expect(days('2026-03-16T10:00:00', '2026-03-24T00:00:00', [...spring, eve])).toBe(4); // 17, 18 tam + 19 yarım + 23 tam = 3,5 → 4
      expect(days('2026-03-18T10:00:00', '2026-03-20T00:00:00', [eve])).toBe(1);
    });
  });

  it('bitiş başlangıçtan önceyse sıfırdır', () => {
    expect(days('2026-11-19T00:00:00', '2026-11-16T09:00:00')).toBe(0);
  });
});
