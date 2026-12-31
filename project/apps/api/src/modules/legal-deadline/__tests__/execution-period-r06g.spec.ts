/** Owner kararı 27.12.2026, soru 27 ve 57 — ilk hesap günü, son gün ve tatile rastlama (İİK m.19, 2429 s. Kanun). */
import { ProceedingType } from "@prisma/client";
import { calendarDay, executionPeriod, officialHolidayOf } from "../execution-period";
import { LegalPeriodCalculationService } from "../legal-period-calculation.service";

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const period = (service: string, days = 7) => {
  const { firstDay, lastDay, holidayNote } = executionPeriod(day(service), days);
  return { first: firstDay.toISOString().slice(0, 10), last: lastDay.toISOString().slice(0, 10), note: holidayNote };
};

describe("Sürenin ilk ve son günü", () => {
  it("tebliğ günü sayılmaz: 08.09.2026 tebliğinde ilk gün 09.09, son gün 15.09", () => {
    expect(period("2026-09-08")).toEqual({ first: "2026-09-09", last: "2026-09-15", note: null });
  });

  it.each([
    ["Cumhuriyet Bayramı", "2026-10-22", "2026-10-30"],
    ["pazar", "2026-09-06", "2026-09-14"],
    ["Ramazan Bayramı, cuma-pazar", "2026-03-13", "2026-03-23"],
    ["Kurban Bayramı çarşamba-cumartesi, ardından pazar", "2026-05-21", "2026-06-01"],
    ["cuma biten 1 Mayıs: izleyen cumartesi de tatil", "2026-04-24", "2026-05-04"],
  ])("son gün %s gününe rastlarsa tatili izleyen günde biter ve bu ayrıca söylenir", (_name, service, last) => {
    const result = period(service);
    expect(result.last).toBe(last);
    expect(result.note).toContain("resmî tatile rastlıyor");
    expect(result.note).toContain(last.split("-").reverse().join("."));
  });

  // Yargıtay 12. HD 2018/8945 E., 2018/5010 K.; 2012/4986 E., 2012/21414 K.: cumartesiye rastlayan son gün izleyen iş gününe uzar.
  it.each([
    ["cumartesi", "2026-09-05", "2026-09-14"],
    ["cumartesi, 89/1 örneği", "2026-12-19", "2026-12-28"],
    ["cumartesi, ardından pazar ve bayram", "2027-05-08", "2027-05-20"],
  ])("son gün %s gününe rastlarsa izleyen iş günü biter ve bu söylenir", (_name, service, last) => {
    const result = period(service);
    expect(result.last).toBe(last);
    expect(result.note).toContain("cumartesiye rastlıyor");
    expect(result.note).toContain(last.split("-").reverse().join("."));
    expect(result.note).not.toContain("avukat belirlesin");
  });

  it("bir yıl boyunca hiçbir son gün cumartesi, pazar ya da tam gün resmî tatile düşmez", () => {
    for (let at = day("2026-01-01"); at < day("2027-11-01"); at = new Date(at.getTime() + 86_400_000)) {
      for (const days of [3, 5, 7, 10, 15, 30]) {
        const { lastDay } = executionPeriod(at, days);
        expect({ at, days, open: lastDay.getUTCDay() % 6 !== 0 && !officialHolidayOf(lastDay) }).toEqual({ at, days, open: true });
      }
    }
  });

  it("öğleden sonra başlayan tatilde gün uzatılmaz, avukata bırakıldığı söylenir", () => {
    expect(period("2026-10-21")).toEqual({ first: "2026-10-22", last: "2026-10-28", note: expect.stringContaining("13.00") });
  });

  it("dinî bayramı kayıtlı olmayan yılda gün verilir ama kontrol istenir", () => {
    expect(period("2028-03-01").note).toContain("2028 yılının dinî bayram günleri programda kayıtlı değil");
  });

  // Owner talimatı 31.12.2026, S35-A: erken gün büro içi güvenli işlem günüdür; kanuni son gün değişmez ve ayrıca gösterilir.
  it.each([
    ["son gün iş günüyse aynı gündür", "2026-09-08", "2026-09-15", "2026-09-15"],
    ["pazara uzayan sürede önceki cuma", "2026-09-06", "2026-09-11", "2026-09-14"],
    ["cumartesi biten sürede önceki cuma", "2026-09-05", "2026-09-11", "2026-09-14"],
    ["28 Ekim yarım gündür, önceki tam gün", "2026-10-21", "2026-10-27", "2026-10-28"],
    ["29 Ekim'e rastlayınca 28 Ekim de atlanır", "2026-10-22", "2026-10-27", "2026-10-30"],
    ["arife atlanır: bayram ve öncesindeki yarım gün", "2026-03-13", "2026-03-18", "2026-03-23"],
  ])("büro içi güvenli işlem günü: %s", (_name, service, safe, last) => {
    const result = executionPeriod(day(service), 7);
    expect([result.safeDay, result.lastDay]).toEqual([day(safe), day(last)]);
  });

  it("sürenin içinde tam iş günü yoksa ya da yılın bayramları kayıtlı değilse güvenli gün uydurulmaz", () => {
    expect(executionPeriod(day("2026-05-26"), 3).safeDay).toBeNull();
    expect(executionPeriod(day("2028-03-01"), 7).safeDay).toBeNull();
    expect(executionPeriod(day("2027-12-29"), 7).safeDay).toBeNull();
  });

  it("gece yarısından sonraki teslim anı Türkiye gününe iner", () => {
    expect(calendarDay(new Date("2026-09-07T21:30:00.000Z"))).toEqual(day("2026-09-08"));
    expect(officialHolidayOf(day("2026-07-15"))).toBe("Demokrasi ve Milli Birlik Günü");
  });
});

it("kanonik süre hesabı aynı kuralı kullanır: 22.10.2026 tebliğinde son gün 30.10, uygun tarih ertesi gün 31.10", async () => {
  const service = new LegalPeriodCalculationService(
    { resolveLegalServiceDateForTebligat: async () => ({ legalServiceDate: day("2026-10-22"), deadlineReasonCode: "TK_21_1", calculationRule: "TK_21_1_NO_DELAY" }) } as never,
    { resolveProceedingClassification: async () => ({ proceedingType: ProceedingType.GENERAL_EXECUTION, subTypeCode: null }) } as never,
  );
  expect(await service.computeCanonicalLegalPeriod({ tenantId: "t", tebligatId: "b", caseId: "c" })).toMatchObject({
    periodStartDate: day("2026-10-23"), nextActionEligibleDate: day("2026-10-31"),
  });
});
