import type { Prisma } from "@prisma/client";
import * as policy from "../../../common/f03-boundary";
import { PersonAvailabilityService } from "../person-availability.service";

const at = new Date("2026-12-21T00:00:00Z");
const service = new PersonAvailabilityService();
const ok = { eligible: true, reason: "OK" };
const inactive = { eligible: false, reason: "INACTIVE" };

function fixture() {
  const query = jest.fn();
  const office = { findUnique: jest.fn() };
  const tx = { $queryRaw: query, office } as unknown as Prisma.TransactionClient;
  return { query, tx, office };
}

describe("PersonAvailabilityService.getAvailability", () => {
  it("boş listede sorgu yapmaz", async () => {
    const { query, tx } = fixture();
    expect(await service.getAvailability(tx, "tenant", [], at)).toEqual(new Map());
    expect(query).not.toHaveBeenCalled();
  });

  it("hesapları tekilleştirir ve kartları hesaptan önce aynı büroda kimlik sırasıyla kilitler", async () => {
    const { query, tx, office } = fixture();
    query
      .mockResolvedValueOnce([{ id: "l1", userId: "b", isActive: true, officeId: null }])
      .mockResolvedValueOnce([{ id: "s1", userId: "a", isActive: true, officeId: null }])
      .mockResolvedValueOnce(["a", "b", "c"].map(id => ({ id, isActive: true })))
      .mockResolvedValueOnce([
        { id: "a", hasLawyer: false, hasStaff: true },
        { id: "b", hasLawyer: true, hasStaff: false },
        { id: "c", hasLawyer: false, hasStaff: false },
      ]);

    const result = await service.getAvailability(tx, "tenant", ["b", "a", "a", "c", "outside"], at);
    expect(result).toEqual(new Map([
      ["a", ok], ["b", ok], ["c", ok],
      ["outside", { eligible: false, reason: "NOT_FOUND" }],
    ]));
    expect(query).toHaveBeenCalledTimes(4);
    expect(office.findUnique).not.toHaveBeenCalled();
    for (const [index, table] of ["Lawyer", "StaffMember", "User"].entries()) {
      const [parts, tenant, ids] = query.mock.calls[index];
      const sql = parts.join("?").replace(/\s+/g, " ");
      expect(sql).toContain(`FROM "${table}"`);
      expect(sql).toContain('"tenantId" = ?');
      expect(sql).toContain('ORDER BY "id" FOR UPDATE');
      expect(tenant).toBe("tenant");
      expect(ids.values).toEqual(["a", "b", "c", "outside"]);
    }
  });

  it.each([{ id: "own" }, null])("dolu büro bağı yalnız kiracının ofisiyle eşleştiğinde geçerlidir: %p", async row => {
    const { query, tx, office } = fixture();
    office.findUnique.mockResolvedValue(row);
    query
      .mockResolvedValueOnce([
        { userId: "a", isActive: true, officeId: "foreign" },
        { userId: "b", isActive: true, officeId: "own" },
      ])
      .mockResolvedValueOnce([
        { userId: "c", isActive: true, officeId: "foreign" },
        { userId: "d", isActive: true, officeId: "own" },
      ])
      .mockResolvedValueOnce(["a", "b", "c", "d"].map(id => ({ id, isActive: true })))
      .mockResolvedValueOnce([
        { id: "a", hasLawyer: true, hasStaff: false },
        { id: "b", hasLawyer: true, hasStaff: false },
        { id: "c", hasLawyer: false, hasStaff: true },
        { id: "d", hasLawyer: false, hasStaff: true },
      ]);

    const result = await service.getAvailability(tx, "tenant", ["a", "b", "c", "d"], at);
    expect(result.get("a")).toEqual(inactive);
    expect(result.get("b")).toEqual(row ? ok : inactive);
    expect(result.get("c")).toEqual(inactive);
    expect(result.get("d")).toEqual(row ? ok : inactive);
    expect(office.findUnique).toHaveBeenCalledTimes(1);
    expect(office.findUnique).toHaveBeenCalledWith({ where: { tenantId: "tenant" }, select: { id: true } });
    for (const [sql] of query.mock.calls.slice(0, 2)) expect(sql.join("?")).toContain('"officeId"');
  });

  it("pasif hesabı, pasif kartları ve birden fazla karta bağlı hesabı uygun saymaz", async () => {
    const { query, tx } = fixture();
    query
      .mockResolvedValueOnce([
        { id: "l1", userId: "a", isActive: false, officeId: null },
        { id: "l2", userId: "b", isActive: true, officeId: null },
      ])
      .mockResolvedValueOnce([
        { id: "s1", userId: "b", isActive: true, officeId: null },
        { id: "s2", userId: "c", isActive: false, officeId: null },
      ])
      .mockResolvedValueOnce(["a", "b", "c", "d"].map(id => ({ id, isActive: id !== "d" })))
      .mockResolvedValueOnce([
        { id: "a", hasLawyer: true, hasStaff: false },
        { id: "b", hasLawyer: true, hasStaff: true },
        { id: "c", hasLawyer: false, hasStaff: true },
        { id: "d", hasLawyer: false, hasStaff: false },
      ]);

    const result = await service.getAvailability(tx, "tenant", ["a", "b", "c", "d"], at);
    expect([...result.values()]).toEqual([inactive, inactive, inactive, inactive]);
  });

  it("yabancı veya kilit sırasında eklenmiş kartı ve doğrulanamayan bağı reddeder", async () => {
    const { query, tx } = fixture();
    query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(["a", "b", "c"].map(id => ({ id, isActive: true })))
      .mockResolvedValueOnce([
        { id: "a", hasLawyer: true, hasStaff: false },
        { id: "b", hasLawyer: false, hasStaff: true },
      ]);

    const result = await service.getAvailability(tx, "tenant", ["a", "b", "c"], at);
    expect([...result.values()]).toEqual([inactive, inactive, inactive]);
  });

  it.each([
    ["2026-12-20T20:59:59.999Z", "2026-12-20"],
    ["2026-12-20T21:00:00.000Z", "2026-12-21"],
  ])("izin sorgusu %s anını İstanbul takvim günü %s ile sınar", async (instant, day) => {
    const { query, tx } = fixture();
    query
      .mockResolvedValueOnce([{ userId: "l", isActive: true, officeId: null }])
      .mockResolvedValueOnce([{ userId: "s", isActive: true, officeId: null }])
      .mockResolvedValueOnce(["l", "s"].map(id => ({ id, isActive: true })))
      .mockResolvedValueOnce([
        { id: "l", hasLawyer: true, hasStaff: false, onLeave: true },
        { id: "s", hasLawyer: false, hasStaff: true, onLeave: true },
      ]);

    const result = await service.getAvailability(tx, "tenant", ["s", "l", "l"], new Date(instant));
    expect(result).toEqual(new Map([
      ["l", { eligible: false, reason: "ON_LEAVE" }],
      ["s", { eligible: false, reason: "ON_LEAVE" }],
    ]));
    expect(query).toHaveBeenCalledTimes(4);
    const [parts, tenant, ids, date] = query.mock.calls[3];
    const sql = parts.join("?").replace(/\s+/g, " ");
    expect(tenant).toBe("tenant");
    expect(ids.values).toEqual(["l", "s"]);
    expect(date).toBe(day);
    expect(sql).toContain("?::date");
    expect(sql).toContain('FROM "PersonAbsence"');
    expect(sql).toContain('a."tenantId" = u."tenantId"');
    expect(sql).toContain('a."cancelledAt" IS NULL');
    expect(sql).toContain('a."startsAt" <= d.day');
    expect(sql).toContain('(a."endsAt" IS NULL OR a."endsAt" > d.day)');
    expect(sql).toContain('a."lawyerId" = l."id"');
    expect(sql).toContain('a."staffMemberId" = s."id"');
  });

  it("pasif veya belirsiz hesabın izin durumunu açıklamaz", async () => {
    const { query, tx, office } = fixture();
    office.findUnique.mockResolvedValue({ id: "own" });
    query
      .mockResolvedValueOnce([
        { userId: "passive", isActive: true, officeId: null },
        { userId: "both", isActive: true, officeId: null },
        { userId: "foreign", isActive: true, officeId: "other" },
      ])
      .mockResolvedValueOnce([
        { userId: "both", isActive: true, officeId: null },
        { userId: "inactive", isActive: false, officeId: null },
      ])
      .mockResolvedValueOnce(["passive", "both", "foreign", "inactive"].map(id => ({ id, isActive: id !== "passive" })))
      .mockResolvedValueOnce([
        { id: "passive", hasLawyer: true, hasStaff: false, onLeave: true },
        { id: "both", hasLawyer: true, hasStaff: true, onLeave: true },
        { id: "foreign", hasLawyer: true, hasStaff: false, onLeave: true },
        { id: "inactive", hasLawyer: false, hasStaff: true, onLeave: true },
        { id: "outside", hasLawyer: false, hasStaff: true, onLeave: true },
      ]);

    const result = await service.getAvailability(tx, "tenant", ["passive", "both", "foreign", "inactive", "outside"], at);
    expect(result.get("outside")).toEqual({ eligible: false, reason: "NOT_FOUND" });
    for (const id of ["passive", "both", "foreign", "inactive"]) expect(result.get(id)).toEqual(inactive);
  });

  it("F03 kısıtlı profilinde izin tablosuna gitmez; kart, büro ve hesap denetimi aynı kalır (Y-39)", async () => {
    const { query, tx } = fixture();
    query
      .mockResolvedValueOnce([
        { userId: "lawyer", isActive: true, officeId: null },
        { userId: "both", isActive: true, officeId: null },
      ])
      .mockResolvedValueOnce([
        { userId: "both", isActive: true, officeId: null },
        { userId: "passive", isActive: false, officeId: null },
      ])
      .mockResolvedValueOnce(["lawyer", "both", "passive", "account"].map(id => ({ id, isActive: true })))
      .mockResolvedValueOnce([
        { id: "lawyer", hasLawyer: true, hasStaff: false, onLeave: false },
        { id: "both", hasLawyer: true, hasStaff: true, onLeave: false },
        { id: "passive", hasLawyer: false, hasStaff: true, onLeave: false },
        { id: "account", hasLawyer: false, hasStaff: false, onLeave: false },
      ]);

    Object.assign(policy, { limited: true });
    try {
      const result = await service.getAvailability(tx, "tenant", ["lawyer", "both", "passive", "account", "outside"], at);
      expect(Object.fromEntries(result)).toEqual({ lawyer: ok, both: inactive, passive: inactive, account: ok, outside: { eligible: false, reason: "NOT_FOUND" } });
    } finally {
      Object.assign(policy, { limited: false });
    }
    expect(query).toHaveBeenCalledTimes(4);
    const statements = query.mock.calls.map(([parts]) => parts.join("?").replace(/\s+/g, " "));
    expect(statements.filter(sql => sql.includes("PersonAbsence"))).toEqual([]);
    expect(statements.slice(0, 3).every(sql => sql.endsWith('ORDER BY "id" FOR UPDATE'))).toBe(true);
    const [, tenant, ids] = query.mock.calls[3];
    expect(statements[3]).toContain('"tenantId" = ?');
    expect([tenant, ids.values]).toEqual(["tenant", ["account", "both", "lawyer", "outside", "passive"]]);
  });

  it("geçersiz an için bugüne geri dönmez", async () => {
    const { query, tx } = fixture();
    await expect(service.getAvailability(tx, "tenant", ["a"], new Date(NaN))).rejects.toThrow(RangeError);
    expect(query).not.toHaveBeenCalled();
  });

  it("kilit hatasında uygunluk üretmez", async () => {
    const { query, tx } = fixture();
    const error = new Error("lock conflict");
    query.mockRejectedValueOnce(error);
    await expect(service.getAvailability(tx, "tenant", ["a"], at)).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
