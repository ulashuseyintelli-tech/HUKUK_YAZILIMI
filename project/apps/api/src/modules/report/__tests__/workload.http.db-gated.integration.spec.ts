// ReportModule grafiğindeki pdf-poppler Linux'ta yükleme anında process.exit(1) çağırır.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { TASK_VIEW_ALL_KEY, TASK_VIEW_SCOPE_FLAG } from "../../task/task-view-scope";
import { WorkScopePermissionService } from "../../work-scope-permission/work-scope-permission.service";
import { ReportModule } from "../report.module";

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Workload reports require TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;
const endpoints = ["/reports/personel", "/reports/lawyer-workload"];

describeDb("F05 — iş dağılımı raporları (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(300_000);
  const taskFlag = scopeFlag(TASK_VIEW_SCOPE_FLAG);
  const caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let unlinkedId: string;
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ReportModule]);
    w = await createScopeWorld(db, "f05-load");
    const unlinked = await db.lawyer.create({ data: { tenantId: w.tA, name: "Zeytin", surname: "Test" } });
    unlinkedId = unlinked.id;
    const grant = { tenantId: w.tA, permissionKey: TASK_VIEW_ALL_KEY, scope: "GLOBAL" as const };
    await db.permissionGrant.createMany({
      data: [
        { ...grant, subjectUserId: w.u.creator },
        { ...grant, subjectUserId: w.u.nobody, tenantId: w.tB },
        { ...grant, subjectUserId: w.u.allow },
        { ...grant, subjectUserId: w.u.deny },
        { ...grant, subjectUserId: w.u.deny, effect: "DENY" },
        { ...grant, subjectUserId: w.u.link, validFrom: new Date("2000-01-01"), validUntil: new Date("2001-01-01") },
        { ...grant, subjectUserId: w.u.staff, validFrom: new Date("2100-01-01") },
        { ...grant, subjectUserId: w.u.noView, scope: "TEAM" },
      ],
    });
    // c3 oluşturanın görebildiği tek dosya. c1 başka bir açık dosya; c6 kapanmış.
    await db.case.update({ where: { id: w.c.c3 }, data: { responsibleLawyerId: w.lawyer.resp } });
    await db.case.update({ where: { id: w.c.c6 }, data: { responsibleLawyerId: w.lawyer.resp, caseStatus: "HITAM" } });
    const assigned = { tenantId: w.tA, caseId: w.c.c1, assigneeId: w.u.resp, createdById: w.u.link };
    const dueDate = new Date("2000-01-01");
    await db.task.createMany({
      data: [
        ...Array.from({ length: 21 }, (_, i) => ({ ...assigned, title: `Bekliyor ${i}`, reviewStatus: null })),
        { ...assigned, title: "Sürüyor", status: "IN_PROGRESS", dueDate, reviewStatus: null },
        {
          ...assigned, title: "Kontrolde", status: "IN_PROGRESS", dueDate, reviewRequired: true,
          reviewStatus: "AWAITING", reviewSubmittedAt: new Date(), reviewSubmittedByUserId: w.u.resp,
        },
        { ...assigned, title: "İptal", status: "CANCELLED", dueDate },
        {
          ...assigned, title: "Bitti", status: "COMPLETED", dueDate,
          completedAt: new Date(), completedByUserId: w.u.resp, resolutionType: "MANUAL",
        },
        { ...assigned, title: "Personele atanan", assigneeId: w.u.staff },
        { ...assigned, title: "Atanmamış", assigneeId: null },
        { tenantId: w.tB, caseId: w.c.b1, title: "Diğer büro" },
        { ...assigned, title: "Uyuşmayan dosya", caseId: w.c.b1 },
        { ...assigned, title: "Başka büro dosyası", status: "COMPLETED", caseId: w.c.b1,
          completedAt: new Date(), completedByUserId: w.u.resp, resolutionType: "MANUAL" },
        { ...assigned, title: "Başka büro hesabı", status: "COMPLETED",
          completedAt: new Date(), completedByUserId: w.v.allow, resolutionType: "MANUAL" },
      ],
    });
  });

  beforeEach(() => {
    taskFlag.off();
    caseFlag.off();
  });

  afterAll(async () => {
    taskFlag.restore();
    caseFlag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await db.task.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await db.$disconnect();
  });

  it.each(endpoints)("%s — liste bayrağının kapalı olması, DENY, süresi dolmuş, ileri tarihli veya TEAM izni raporu açmaz", async (path) => {
    expect((await http.anonymous(path)).status).toBe(401);
    for (const actor of [w.u.nobody, w.u.deny, w.u.link, w.u.staff, w.u.noView, w.v.allow]) {
      const res = await http.get(actor, path);
      expect(res.status).toBe(403);
      expect(res.body).not.toHaveProperty("data");
    }
  });

  it("görev büro geneli izni task-performance raporunu açmaz", async () => {
    expect((await http.get(w.u.allow, "/reports/task-performance")).status).toBe(403);
    const admin = await http.get(w.u.admin, "/reports/task-performance");
    expect(admin.status).toBe(200);
    expect(admin.body.data.people).toHaveLength(1);
    expect(admin.body.data.people[0]).toMatchObject({ personId: w.u.resp, completedManualCount: 1 });
    expect(admin.body.data.people[0]).not.toHaveProperty("avgCompletionHours");
  });

  it.each(endpoints)("%s — 20+ iş, kesişen sayaçlar, tek atanmamış toplamı ve bağımsız dosya kapsamı", async (path) => {
    // Görevde ALLOW var. Dosyada yalnız c3 görünür, liste bayrağı bunu genişletemez.
    for (const enabled of [false, true]) {
      if (enabled) {
        taskFlag.on();
        caseFlag.on();
      }
      const { status, body } = await http.get(w.u.creator, path);
      expect(status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.meta).toMatchObject({ taskScope: "OFFICE", caseScope: "VISIBLE", unassignedTasks: 1 });
      expect(Number.isFinite(Date.parse(body.meta.asOf))).toBe(true);
      const owner = path === "/reports/personel" ? { ownerId: w.lawyer.resp, ownerType: "LAWYER", totalCases: 1, closedCases: 0 } : { id: w.lawyer.resp };
      expect(body.data).toContainEqual(expect.objectContaining({ ...owner, openTasks: 23, overdueTasks: 2, awaitingReview: 1, activeCases: 1 }));
      for (const row of body.data) {
        const taskKeys = ["activeCases", "openTasks", "overdueTasks", "awaitingReview"];
        const sourceKeys = path === "/reports/personel"
          ? ["personel", "personelId", "ownerType", "ownerId", "totalCases", "closedCases"]
          : ["id", "name", "surname"];
        expect(Object.keys(row).sort()).toEqual([...taskKeys, ...sourceKeys].sort());
      }
      expect(body.data.reduce((sum: number, row: { openTasks: number | null }) => sum + (row.openTasks ?? 0), 0)).toBe(path === "/reports/personel" ? 24 : 23);
      for (const hidden of [w.tB, w.c.b1, w.fileNo("c1"), w.fileNo("c6")]) expect(JSON.stringify(body)).not.toContain(hidden);
    }
  });

  it("ayrı dosya ALLOW ile görünen açık, kapalı ve toplam dosya sayıları farklıdır", async () => {
    taskFlag.on();
    caseFlag.on();
    const res = await http.get(w.u.allow, "/reports/personel");
    expect(res.status).toBe(200);
    expect(res.body.meta.caseScope).toBe("OFFICE");
    expect(res.body.data).toContainEqual(expect.objectContaining({
      ownerId: w.lawyer.resp, totalCases: 3, closedCases: 1, activeCases: 2,
    }));
    expect(res.body.data).toContainEqual(expect.objectContaining({ ownerId: w.staff.staff, ownerType: "STAFF", openTasks: 1 }));
    const lawyers = await http.get(w.u.allow, "/reports/lawyer-workload");
    expect(lawyers.status).toBe(200);
    expect(lawyers.body.data).toContainEqual(expect.objectContaining({ id: w.lawyer.resp, activeCases: 2 }));
    // İlk dört avukat aynı adı taşır. Eşitlikte sıra kimliğe bağlıdır, iş sayısına değil.
    expect(lawyers.body.data.map((row: { id: string }) => row.id)).toEqual([...Object.values(w.lawyer).sort(), unlinkedId]);
    expect(lawyers.body.data).toContainEqual({
      id: unlinkedId, name: "Zeytin", surname: "Test", openTasks: null, overdueTasks: null, awaitingReview: null, activeCases: 0,
    });
    expect(lawyers.body.data).toContainEqual(expect.objectContaining({
      id: w.lawyer.viewer, openTasks: 0, overdueTasks: 0, awaitingReview: 0, activeCases: 0,
    }));
  });

  it.each(endpoints)("%s — ADMIN raporu okur, etkin nesne kapsamı dar kalır ve grant oluşturulmaz", async (path) => {
    taskFlag.on();
    caseFlag.on();
    const res = await http.get(w.u.admin, path);
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ taskScope: "VISIBLE", caseScope: "VISIBLE", unassignedTasks: 0 });
    if (path === "/reports/personel") {
      expect(res.body.data).toEqual([]);
    } else {
      expect(res.body.data).toHaveLength(5);
      for (const row of res.body.data) {
        const tasks = row.id === unlinkedId ? null : 0;
        expect(row).toMatchObject({ openTasks: tasks, overdueTasks: tasks, awaitingReview: tasks, activeCases: null });
      }
    }
    expect(await db.permissionGrant.count({ where: { tenantId: w.tA, subjectUserId: w.u.admin } })).toBe(0);
  });

  it("ADMIN açık DENY taşırsa liste bayrağı kapalıyken de görev kapsamı genişlemez", async () => {
    const denied = await db.permissionGrant.create({
      data: { tenantId: w.tA, subjectUserId: w.u.admin, permissionKey: TASK_VIEW_ALL_KEY, effect: "DENY", scope: "GLOBAL" },
    });
    try {
      const res = await http.get(w.u.admin, "/reports/personel");
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.meta).toMatchObject({ taskScope: "VISIBLE", unassignedTasks: 0 });
    } finally {
      await db.permissionGrant.delete({ where: { id: denied.id } });
    }
  });

  it("personel kimliği seçimi dosya ve görev zaman süzgecini genişletmez", async () => {
    const path = `/reports/personel?personelId=${w.lawyer.resp}`;
    const outside = await http.get(w.u.allow, `/reports/personel?personelId=${w.v.allow}`);
    expect(outside.status).toBe(404);
    expect(outside.body).not.toHaveProperty("meta");
    const all = await http.get(w.u.allow, path);
    expect(all.status).toBe(200);
    expect(all.body.data).toEqual([{
      ownerId: w.lawyer.resp, personelId: w.lawyer.resp, ownerType: "LAWYER", personel: expect.stringContaining("P3"),
      totalCases: 3, closedCases: 1, activeCases: 2, openTasks: 23, overdueTasks: 2, awaitingReview: 1,
    }]);
    const older = await http.get(w.u.allow, `${path}&endDate=2000-01-01`);
    expect(older.status).toBe(200);
    expect(older.body.data).toEqual([]);
    expect(older.body.meta.unassignedTasks).toBe(0);
  });

  it.each(endpoints)("%s — yetki çözümleyicisinin teknik hatası boş liste veya 403 olmaz", async (path) => {
    const spy = jest.spyOn(app.get(WorkScopePermissionService), "resolve").mockRejectedValueOnce(new Error("test-resolver-error"));
    try {
      const res = await http.get(w.u.creator, path);
      expect(res.status).toBe(500);
      expect(res.body).not.toHaveProperty("data");
      expect(JSON.stringify(res.body)).not.toContain("test-resolver-error");
    } finally {
      spy.mockRestore();
    }
  });
});
