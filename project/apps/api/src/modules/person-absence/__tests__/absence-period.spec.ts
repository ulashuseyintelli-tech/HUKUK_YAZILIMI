import { BadRequestException } from "@nestjs/common";
import { activeAbsenceAt, parseAbsencePeriod } from "../absence-period";

describe("F04 — izin dönemi", () => {
  it("başlangıç ve işe dönüş İstanbul takvim günleridir", () => {
    const period = parseAbsencePeriod({ startsAt: "2028-02-29", endsAt: "2028-03-01" });
    expect(period.startsAt.toISOString()).toBe("2028-02-29T00:00:00.000Z");
    expect(period.endsAt?.toISOString()).toBe("2028-03-01T00:00:00.000Z");
    const before = new Date("2028-02-28T23:59:59.999+03:00");
    const start = new Date("2028-02-29T00:00:00+03:00");
    expect(activeAbsenceAt(before).startsAt.lte).toEqual(new Date("2028-02-28"));
    expect(activeAbsenceAt(start)).toEqual({
      startsAt: { lte: period.startsAt }, cancelledAt: null, OR: [{ endsAt: null }, { endsAt: { gt: period.startsAt } }],
    });
  });

  it("açık uçlu iznin dönüş günü veya vekili olmak zorunda değil", () => {
    expect(parseAbsencePeriod({ startsAt: "2026-12-22" })).toEqual({
      startsAt: new Date("2026-12-22"), endsAt: null, substituteUserId: null,
    });
  });

  it("vekil atanacak kişi için yalnız hesap kimliği alır", () => {
    expect(parseAbsencePeriod({ startsAt: "2026-12-22", endsAt: null, substituteUserId: "u2" }).substituteUserId).toBe("u2");
  });

  it.each([
    {}, { startsAt: null }, { startsAt: "2026-02-29" }, { startsAt: "2026-1-01" }, { startsAt: "0000-01-01" },
    { startsAt: "2026-12-22T00:00:00Z" }, { startsAt: "2026-12-22", endsAt: "2026-12-22" },
    { startsAt: "2026-12-22", endsAt: "2026-12-21" }, { startsAt: "2026-12-22", endsAt: "" },
    { startsAt: "2026-12-22", substituteUserId: " " }, { startsAt: "2026-12-22", substituteUserId: 1 },
    { startsAt: "2026-12-22", reason: "test" }, { startsAt: "2026-12-22", tenantId: "foreign" },
    { startsAt: "2026-12-22", actorUserId: "caller" }, { startsAt: "2026-12-22", autoTransfer: true },
  ])("geçersiz gün, aralık veya kapsam dışı alan reddedilir %#", body => {
    expect(() => parseAbsencePeriod(body)).toThrow(BadRequestException);
  });
});
