/**
 * M2-G5b-1 — getPersonelReport gerçek kişi (Lawyer/Staff) + legacy User (orphan-only).
 * KRİTİK KURAL: legacy satırı yalnız responsibleLawyerId IS NULL & responsibleStaffId IS NULL olan
 * dosyaları sayar → gerçek sahibi olan dosya legacy'de SAYILMAZ (çift sayım yok); User→Lawyer/Staff map yok.
 * F05: aynı sahiplik ve tekillik, yalnız planlama alanları.
 */

import { ReportService } from "../report.service";

// Bellek-içi dosyalar. c2 KRİTİK: hem gerçek sahip (L1) hem eski legacy (u9) taşır → legacy'de sayılmamalı.
const CASES = [
  { id: "c1", responsibleLawyerId: "L1", responsibleStaffId: null, sorumluPersonelId: null, caseStatus: "DERDEST", amount: 100 },
  { id: "c2", responsibleLawyerId: "L1", responsibleStaffId: null, sorumluPersonelId: "u9", caseStatus: "HITAM", amount: 100 },
  { id: "c3", responsibleLawyerId: null, responsibleStaffId: "S1", sorumluPersonelId: null, caseStatus: "DERDEST", amount: 100 },
  { id: "c4", responsibleLawyerId: null, responsibleStaffId: null, sorumluPersonelId: "u9", caseStatus: "DERDEST", amount: 100 },
  { id: "c5", responsibleLawyerId: null, responsibleStaffId: null, sorumluPersonelId: "u9", caseStatus: "INFAZ", amount: 100 },
];

const build = () => {
  const prisma: any = {
    $transaction: (work: any) => work(prisma),
    task: { groupBy: jest.fn().mockResolvedValue([]) },
    lawyer: {
      findMany: jest.fn(() =>
        Promise.resolve([{ id: "L1", name: "Ulaş", surname: "Telli", title: null, lawyerRank: "LAWYER" }])
      ),
    },
    staffMember: {
      findMany: jest.fn(() =>
        Promise.resolve([{ id: "S1", firstName: "Büşra", lastName: "Atmaca", staffType: "SEKRETER" }])
      ),
    },
    user: {
      findFirst: jest.fn().mockResolvedValue({ role: "ADMIN" }),
      findMany: jest.fn(() => Promise.resolve([{ id: "u9", name: "Admin", surname: "Kullanıcı" }])),
    },
    case: { groupBy: jest.fn().mockResolvedValue(CASES.map(c => ({ ...c, _count: { _all: 1 } }))) },
    collection: { aggregate: jest.fn() },
  };
  const permissions = { resolve: jest.fn().mockResolvedValue("ALLOW") };
  const svc = new ReportService(prisma, {} as any, {} as any, permissions as any);
  return { svc, prisma, permissions };
};

const byOwner = (rows: any[], id: string) => rows.find((r) => r.ownerId === id);

describe("ReportService.getPersonelReport — G5b real-person + legacy", () => {
  it("(1) lawyer count → responsibleLawyerId kolonundan sayar (c1+c2=2, kapanan c2=1)", async () => {
    const { svc } = build();
    const { data: rows } = await svc.getPersonelReport("t1", "admin");
    const L1 = byOwner(rows, "L1");
    expect(L1).toMatchObject({ ownerType: "LAWYER", ownerId: "L1", totalCases: 2, closedCases: 1 });
    expect(L1.personel).toBe("Av. Ulaş Telli");
  });

  it("(2) staff count → responsibleStaffId kolonundan sayar (c3=1)", async () => {
    const { svc } = build();
    const { data: rows } = await svc.getPersonelReport("t1", "admin");
    const S1 = byOwner(rows, "S1");
    expect(S1).toMatchObject({ ownerType: "STAFF", ownerId: "S1", totalCases: 1, closedCases: 0 });
    expect(S1.personel).toBe("Büşra Atmaca");
  });

  it("(3) legacy orphan count → yalnız iki-FK-null dosyalar (c4+c5=2, kapanan c5=1)", async () => {
    const { svc } = build();
    const { data: rows } = await svc.getPersonelReport("t1", "admin");
    const u9 = byOwner(rows, "u9");
    expect(u9).toMatchObject({ ownerType: "LEGACY_USER", ownerId: "u9", totalCases: 2, closedCases: 1 });
    expect(u9.personel).toBe("Admin Kullanıcı");
  });

  it("(4) real-owner case legacy'de SAYILMAZ — c2 (L1 atanmış + u9 eski) legacy'ye düşmez → u9=2 (3 değil)", async () => {
    const { svc } = build();
    const { data: rows } = await svc.getPersonelReport("t1", "admin");
    // c2 hem L1 (lawyer) hem u9 (eski legacy). L1'de sayılır, u9'da SAYILMAZ → çift sayım yok.
    expect(byOwner(rows, "u9").totalCases).toBe(2);
    expect(byOwner(rows, "L1").totalCases).toBe(2);
  });

  it("(5) planlama alanları, kararlı ad sırası ve eski sahip anahtarları", async () => {
    const { svc, prisma } = build();
    const { data } = await svc.getPersonelReport("t1", "admin");
    expect(data.map(r => r.ownerId)).toEqual(["u9", "S1", "L1"]);
    for (const r of data) {
      expect(r.personelId).toBe(r.ownerId);
      expect(r).not.toHaveProperty("totalCollection");
      expect(r).not.toHaveProperty("closureRate");
    }
    expect(prisma.collection.aggregate).not.toHaveBeenCalled();
  });

  it("(6) personelId paramı → ownerId ile filtreler, tip bilinmeden legacy'de de çalışır", async () => {
    const { svc } = build();
    const { data: onlyLegacy } = await svc.getPersonelReport("t1", "admin", "u9");
    expect(onlyLegacy.map((r) => r.ownerId)).toEqual(["u9"]);
    const { data: onlyLawyer } = await svc.getPersonelReport("t1", "admin", "L1");
    expect(onlyLawyer.map((r) => r.ownerId)).toEqual(["L1"]);
  });

  it("iki kartta aynı hesap varsa görev doğrudan User satırında bir kez kalır", async () => {
    const { svc, prisma } = build();
    prisma.lawyer.findMany.mockResolvedValue([{ id: "L1", name: "Ali", surname: "Test", userId: "u9" }]);
    prisma.staffMember.findMany.mockResolvedValue([{ id: "S1", firstName: "Ali", lastName: "Test", userId: "u9" }]);
    prisma.task.groupBy.mockResolvedValueOnce([{ assigneeId: "u9", _count: { _all: 2 } }]);
    const { data } = await svc.getPersonelReport("t1", "admin");
    expect(data.filter(r => r.openTasks !== null)).toEqual([expect.objectContaining({ ownerId: "u9", openTasks: 2 })]);
  });

  it("(7) rapor izni yoksa hiçbir sayaç veya para sorgusu çalışmaz", async () => {
    const { svc, prisma, permissions } = build();
    prisma.user.findFirst.mockResolvedValue({ role: "USER" });
    permissions.resolve.mockResolvedValue("DENY");
    await expect(svc.getPersonelReport("t1", "staff")).rejects.toMatchObject({ status: 403 });
    expect(prisma.collection.aggregate).not.toHaveBeenCalled();
    expect(prisma.case.groupBy).not.toHaveBeenCalled();
    expect(prisma.task.groupBy).not.toHaveBeenCalled();
  });
});
