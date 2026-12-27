// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("pdf-poppler is stubbed in unit tests"); } }));

import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { closeExpenseTasksInTx } from "../../expense-request/expense-task-link";
import { LimitationEngineModule } from "../../limitation-engine/limitation-engine.module";
import { TaskModule } from "../task.module";

/**
 * Owner kararı 27.12.2026, soru 30: zamanaşımı görevi "gördüm" ile de, işaretleyerek de kapanmaz. Önce alınan aksiyon ya da
 * gerekçeli avukat kararı kaydedilir. Üç iş günü kayıtsız kalan görev yöneticiye çıkar. Gerçek HTTP + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Limitation task closing requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("soru 30 — zamanaşımı görevinin kapanması (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let intern: string;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const EXPIRED = { caseType: "KAMBIYO", instrumentType: "CEK", startDate: "2010-01-15" };
  const NOTE = "Zamanaşımını kesen takip talebi 03.02.2019 tarihlidir.";
  const day = 86_400_000;

  const event = (actor: string, id: string, name: string, caseId?: string) => http.post(actor, `/limitation-engine/warnings/${id}/events`, { event: name, caseId });
  const resolve = (actor: string, id: string, body: object = { kind: "ACTION", note: NOTE }, caseId = w.c.c1) =>
    http.post(actor, `/limitation-engine/cases/${caseId}/warnings/${id}/resolution`, body);
  const list = async (actor: string) => (await http.get(actor, `/limitation-engine/cases/${w.c.c1}/warnings`)).body;
  const taskOf = (id: string) => db.task.findFirstOrThrow({ where: { tenantId: w.tA, dedupeKey: `LIMITATION_WARNING:${id}` } });
  const complete = (actor: string, taskId: string) => request(app.getHttpServer()).put(`/tasks/${taskId}`).set("x-test-user-id", actor).send({ status: "COMPLETED" });
  const cancel = (actor: string, taskId: string) => http.post(actor, `/tasks/${taskId}/cancel`, { reason: "Sentetik iptal" });
  const refused = (res: { status: number; body: { code?: string } }) => expect([res.status, res.body.code]).toEqual([409, "LIMITATION_RESOLUTION_REQUIRED"]);
  const alerts = async (actor: string) => {
    const res = await http.get(actor, "/tasks/review-alerts");
    expect(res.status).toBe(200);
    return (res.body.limitation as Array<{ id: string; mine: boolean }>).map((row) => [row.id, row.mine]);
  };
  /** c1 dosyasına bağlı, sorumlu avukatın "gördüm" dediği uyarı ve açık görevi. */
  const seen = async () => {
    const id = randomUUID();
    await http.post(w.u.resp, "/limitation-engine/warnings", { warningId: id, ...EXPIRED });
    expect((await http.post(w.u.resp, `/limitation-engine/cases/${w.c.c1}/warnings`, { warningIds: [id] })).body.tasks).toBe(1);
    for (const name of ["SHOWN", "SEEN"]) expect((await event(w.u.resp, id, name, w.c.c1)).status).toBe(201);
    return { id, task: await taskOf(id) };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    flag.on();
    app = await buildScopeApp(() => db, [LimitationEngineModule, TaskModule]);
    w = await createScopeWorld(db, "zamanasimi-kapanis");
    intern = (await db.user.create({ data: { tenantId: w.tA, email: `stajyer-${w.suffix}@example.test`, name: "Stajyer", surname: "P3", role: "USER" } })).id;
    const card = await db.lawyer.create({ data: { tenantId: w.tA, userId: intern, name: "St", surname: "P3", isActive: true, lawyerRank: "INTERN" } });
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: card.id, role: "INTERN" } });
  });
  afterEach(async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    await db.limitationRiskLog.deleteMany({ where });
    await db.taskCancellationEvent.deleteMany({ where });
    await db.taskHistoryEvent.deleteMany({ where });
    await db.task.deleteMany({ where });
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup();
    await db?.$disconnect();
  });

  it("'gördüm' görevi kapattırmaz: tamamlama, kontrole gönderme, kontrol onayı ve iptal reddedilir; görev açık kalır", async () => {
    const { id, task } = await seen();
    refused(await complete(w.u.resp, task.id));
    await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: w.u.admin, permissionKey: "office.cases.view_all", effect: "ALLOW", scope: "GLOBAL" } });
    try {
      refused(await cancel(w.u.admin, task.id));
      await db.task.update({ where: { id: task.id }, data: { reviewRequired: true, createdById: w.u.allow } });
      refused(await complete(w.u.resp, task.id));
      await db.task.update({ where: { id: task.id }, data: { status: "IN_PROGRESS", reviewStatus: "AWAITING", reviewSubmittedAt: new Date(), reviewSubmittedByUserId: w.u.resp } });
      refused(await http.post(w.u.admin, `/tasks/${task.id}/review`, { decision: "APPROVE" }));
    } finally {
      await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, subjectUserId: w.u.admin } });
    }
    expect(await taskOf(id)).toMatchObject({ status: "IN_PROGRESS", completedAt: null });
    expect(await db.taskCancellationEvent.count({ where: { taskId: task.id } })).toBe(0);
  });

  it("alınan aksiyon ya da gerekçeli karar kaydedilince görev kapanır; kayıt görevi kendiliğinden kapatmaz ve kim / ne zaman / ne yazdı görünür", async () => {
    for (const kind of ["ACTION", "DECISION"] as const) {
      const { id, task } = await seen();
      expect((await resolve(w.u.resp, id, { kind, note: `  ${NOTE}  ` })).status).toBe(201);
      expect((await taskOf(id)).status).toBe("PENDING");
      expect((await list(w.u.resp)).warnings.find((row: { warningId: string }) => row.warningId === id).resolutions)
        .toEqual([{ kind, note: NOTE, name: "resp P3", at: expect.any(String) }]);
      expect((await complete(w.u.resp, task.id)).status).toBe(200);
      expect(await taskOf(id)).toMatchObject({ status: "COMPLETED", completedByUserId: w.u.resp, resolutionType: "MANUAL" });
    }
  });

  it("aynı kayıt yinelenmez; kayıt risk kabulü (`ackAction`) değildir", async () => {
    const { id } = await seen();
    for (let i = 0; i < 2; i++) expect((await resolve(w.u.resp, id)).status).toBe(201);
    const rows = await db.limitationRiskLog.findMany({ where: { tenantId: w.tA, metadata: { path: ["event"], equals: "RESOLVED" } } });
    expect(rows).toEqual([expect.objectContaining({ caseId: w.c.c1, userId: w.u.resp, ackAction: null, ackAt: null })]);
  });

  it("kaydı yalnız dosyayı gören, stajyer olmayan avukat yazar; boş gerekçe, gösterilmemiş uyarı, başka dosya ve taslak kabul edilmez", async () => {
    const { id, task } = await seen();
    expect((await event(intern, id, "SHOWN", w.c.c1)).status).toBe(201);
    const lawyerOnly = await resolve(intern, id);
    expect([lawyerOnly.status, lawyerOnly.body.code]).toEqual([403, "LIMITATION_RESOLUTION_LAWYER_REQUIRED"]);
    expect((await resolve(w.u.viewer, id)).status).toBe(403);
    expect((await resolve(w.u.allow, id)).status).toBe(403); // dosyayı görür, avukat değildir
    for (const [actor, caseId] of [[w.u.link, w.c.c1], [w.u.link, w.c.c4], [w.v.allow, w.c.c1]] as const) expect((await resolve(actor, id, undefined, caseId)).status).toBe(404);
    for (const body of [{ kind: "ACTION", note: "   " }, { kind: "ACTION" }, { kind: "SEEN", note: NOTE }, { kind: "ACTION", note: "x".repeat(2001) }]) expect((await resolve(w.u.resp, id, body)).status).toBe(400);
    const draft = randomUUID();
    await http.post(w.u.resp, "/limitation-engine/warnings", { warningId: draft, ...EXPIRED });
    expect((await resolve(w.u.resp, draft)).status).toBe(404);
    const unseen = randomUUID();
    await http.post(w.u.resp, "/limitation-engine/warnings", { warningId: unseen, ...EXPIRED });
    await http.post(w.u.resp, `/limitation-engine/cases/${w.c.c1}/warnings`, { warningIds: [unseen] });
    expect((await resolve(w.u.resp, unseen)).body.code).toBe("LIMITATION_WARNING_NOT_SHOWN");
    refused(await complete(w.u.resp, task.id));
  });

  it("masraf talebinin otomatik kapanışı da bu görevi kapatmaz", async () => {
    const { id, task } = await seen();
    await db.$transaction((tx) => closeExpenseTasksInTx(tx, w.tA, { id: `talep-${w.suffix}`, caseId: w.c.c1, taskId: task.id }, "EXPENSE_CANCEL", new Date()));
    expect((await taskOf(id)).status).toBe("PENDING");
  });

  it("üç iş günü kayıt yoksa atanana ve dosyayı gören yöneticiye çıkar; kayıt girilince iner; denetlenemeyen kalem de aynıdır", async () => {
    const { id, task } = await seen();
    const lost = randomUUID();
    await http.post(w.u.resp, `/limitation-engine/cases/${w.c.c1}/warnings`, { warningIds: [], unchecked: [{ warningId: lost, ...EXPIRED }] });
    const lostTask = await taskOf(lost);
    expect(await alerts(w.u.resp)).toEqual([]);

    const old = new Date(Date.now() - 20 * day);
    await db.task.updateMany({ where: { id: { in: [task.id, lostTask.id] } }, data: { createdAt: old } });
    const both = [task.id, lostTask.id].sort();
    expect((await alerts(w.u.resp)).sort()).toEqual(both.map((taskId) => [taskId, true]));
    expect(await alerts(w.u.admin)).toEqual([]); // dosyayı göremeyen yöneticiye varlığı da söylenmez
    for (const other of [w.u.link, w.u.allow, w.v.allow]) expect(await alerts(other)).toEqual([]);
    await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: w.u.admin, permissionKey: "office.cases.view_all", effect: "ALLOW", scope: "GLOBAL" } });
    try {
      expect((await alerts(w.u.admin)).sort()).toEqual(both.map((taskId) => [taskId, false]));
      await resolve(w.u.resp, id);
      expect(await alerts(w.u.admin)).toEqual([[lostTask.id, false]]);
      await event(w.u.resp, lost, "SHOWN", w.c.c1);
      await resolve(w.u.resp, lost, { kind: "DECISION", note: NOTE });
      expect(await alerts(w.u.admin)).toEqual([]);
    } finally {
      await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, subjectUserId: w.u.admin } });
    }
  });
});
