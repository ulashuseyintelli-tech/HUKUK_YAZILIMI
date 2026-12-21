import type { Prisma } from "@prisma/client";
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

  it("kilit hatasında uygunluk üretmez", async () => {
    const { query, tx } = fixture();
    const error = new Error("lock conflict");
    query.mockRejectedValueOnce(error);
    await expect(service.getAvailability(tx, "tenant", ["a"], at)).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
