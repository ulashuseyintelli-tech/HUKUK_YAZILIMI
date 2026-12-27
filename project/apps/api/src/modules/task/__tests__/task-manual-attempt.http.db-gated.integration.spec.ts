// TaskModule grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("pdf-poppler is stubbed in unit tests"); } }));

import { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { allowCaseTaskCreate } from "../../../../test/case-task-permission";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { turkeyToday } from "../../../common/turkey-calendar";
import { CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { TaskModule } from "../task.module";
import { TASK_VIEW_SCOPE_FLAG } from "../task-view-scope";

/**
 * M-2 (R8 8085951c9): el ile görev açma denemesi. Görevin kimliği oturum + dosya + denemeden sunucuda türetilir:
 * aynı deneme ikinci görevi oluşturmaz, eşleşmeyen oturum 403 alır. Görev kurallarının geri kalanı değişmez.
 * Gerçek HTTP (TaskModule + ValidationPipe) + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Manual task attempt spec requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("M-2 — el ile görev denemesi (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const taskFlag = scopeFlag(TASK_VIEW_SCOPE_FLAG);
  const caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);

  const idFor = (tenantId: string, actor: string, caseId: string | null, attempt: string) =>
    "m" + createHash("sha256").update(JSON.stringify(["manual-task-v1", tenantId, actor, caseId, attempt])).digest("hex");
  /** Tarayıcının gönderdiği gövde: kimliği oturumdaki kişi için hesaplar. */
  const body = (actor: string, extra: { caseId?: string } & Record<string, unknown> = {}, tenantId = w.tA) => {
    const manualAttempt = randomUUID();
    return { title: `M2-${manualAttempt}`, ...extra, manualAttempt, expectedTaskId: idFor(tenantId, actor, extra.caseId ?? null, manualAttempt) };
  };
  const written = async (id: string) => ({
    tasks: await db.task.count({ where: { id } }),
    history: await db.taskHistoryEvent.count({ where: { taskId: id } }),
    audit: await db.auditLog.count({ where: { entityType: "TASK", entityId: id, action: "TASK_CREATED" } }),
  });
  const NONE = { tasks: 0, history: 0, audit: 0 };
  const ONE = { tasks: 1, history: 1, audit: 1 };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [TaskModule]);
    app.get(ConfigService).set("GUIDED_OPEN_CONFIRM_TOKEN_SECRET", randomUUID());
    w = await createScopeWorld(db, "m2");
    await allowCaseTaskCreate(db, w.tA, w.u.link); // soru 5: burada izin değil, sınanan öteki kural ölçülür
  });
  beforeEach(() => { taskFlag.on(); caseFlag.on(); });
  afterAll(async () => {
    taskFlag.restore();
    caseFlag.restore();
    await app?.close();
    await w?.cleanup(async tenants => {
      const where = { tenantId: { in: tenants } };
      await db.taskHistoryEvent.deleteMany({ where });
      await db.task.deleteMany({ where });
      await db.personAbsence.deleteMany({ where });
      await db.staffMember.updateMany({ where, data: { officeId: null } });
      await db.office.deleteMany({ where });
    });
    await db.$disconnect();
  });

  it("aynı deneme ikinci görevi oluşturmaz; içerik değişse de ilk kayıt durur", async () => {
    const input = body(w.u.link, { caseId: w.c.c4 });
    const first = await http.post(w.u.link, "/tasks", input).expect(201);
    expect(first.body.id).toBe(input.expectedTaskId);
    const again = await http.post(w.u.link, "/tasks", { ...input, title: "başka içerik" }).expect(409);
    expect(again.body).toMatchObject({ code: "TASK_MANUAL_ATTEMPT_RECORDED", message: expect.stringContaining("daha önce kaydedildi") });
    expect(await written(input.expectedTaskId)).toEqual(ONE);
    expect((await db.task.findUniqueOrThrow({ where: { id: input.expectedTaskId } })).title).toBe(input.title);
  });

  it("aynı anda gelen eş denemelerden yalnız biri yazılır", async () => {
    const input = body(w.u.link);
    const results = await Promise.all(Array.from({ length: 5 }, () => http.post(w.u.link, "/tasks", input)));
    expect(results.map(r => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    for (const refused of results.filter(r => r.status === 409)) expect(refused.body.code).toBe("TASK_MANUAL_ATTEMPT_RECORDED");
    expect(await written(input.expectedTaskId)).toEqual(ONE);
  });

  it("ayrı denemeler aynı içerikle iki ayrı görevdir", async () => {
    const a = body(w.u.link, { title: "Aynı başlık" }), b = body(w.u.link, { title: "Aynı başlık" });
    await http.post(w.u.link, "/tasks", a).expect(201);
    await http.post(w.u.link, "/tasks", b).expect(201);
    expect(a.expectedTaskId).not.toBe(b.expectedTaskId);
  });

  it("oturum, büro ya da dosya eşleşmezse 403 döner ve satır yazılmaz", async () => {
    const mine = body(w.u.link);
    const before = await db.task.count({ where: { tenantId: { in: [w.tA, w.tB] } } });
    const refused = [
      await http.post(w.u.creator, "/tasks", mine),
      await http.post(w.v.allow, "/tasks", mine),
      await http.post(w.u.link, "/tasks", { ...mine, caseId: w.c.c4 }),
      await http.post(w.u.link, "/tasks", { ...mine, expectedTaskId: undefined }),
      await http.post(w.u.link, "/tasks", { ...mine, manualAttempt: undefined }),
    ];
    expect(refused.map(r => r.status)).toEqual([403, 403, 403, 403, 403]);
    for (const res of refused) expect(res.body.message).toBe("Görev için oturum eşleşmedi. Sayfayı yenileyin.");
    await http.post(w.u.link, "/tasks", { ...mine, manualAttempt: "deneme" }).expect(400);
    expect(await db.task.count({ where: { tenantId: { in: [w.tA, w.tB] } } })).toBe(before);
  });

  it("görev kuralları aynen sürer: görünmeyen dosya, başka büronun dosyası, geçersiz atanan ve VIEWER yazamaz", async () => {
    const cases: [string, Record<string, unknown>, number][] = [
      [w.u.link, { caseId: w.c.c1 }, 400],
      [w.u.link, { caseId: w.c.b1 }, 400],
      [w.u.link, { assigneeId: w.v.nobody }, 400],
      [w.u.viewer, {}, 403],
    ];
    for (const [actor, extra, status] of cases) {
      const input = body(actor, extra);
      await http.post(actor, "/tasks", input).expect(status);
      expect(await written(input.expectedTaskId)).toEqual(NONE);
    }
  });

  it.each([false, true])("ekranın sonucu doğruladığı okumalar yeterlidir (kontrol gerekli=%s)", async reviewRequired => {
    const input = body(w.u.link, { caseId: w.c.c4, ...(reviewRequired ? { reviewRequired } : {}) });
    await http.get(w.u.link, "/tasks/" + input.expectedTaskId).expect(404);
    await http.post(w.u.link, "/tasks", input).expect(201);
    const task = (await http.get(w.u.link, "/tasks/" + input.expectedTaskId).expect(200)).body;
    expect(task).toMatchObject({ id: input.expectedTaskId, tenantId: w.tA, createdById: w.u.link, title: input.title,
      caseId: w.c.c4, case: { id: w.c.c4 }, reviewRequired, status: "PENDING" });
    const { data, meta } = (await http.get(w.u.link, `/tasks/${input.expectedTaskId}/history?page=1&limit=20`).expect(200)).body;
    const total = reviewRequired ? 2 : 1;
    expect(meta).toMatchObject({ page: 1, limit: 20, total, totalPages: 1, coverage: { creationRecorded: true } });
    expect(data).toHaveLength(total);
    const created = data.find((row: { eventType: string }) => row.eventType === "CREATED");
    expect(created).toMatchObject({ fromValue: null, toValue: "PENDING", correlationId: expect.any(String) });
    for (const row of data) {
      expect(row).toMatchObject({ id: expect.any(String), kind: "HISTORY", actorType: "USER", actorUserId: w.u.link,
        authoritySource: "CREATOR", correlationId: created.correlationId });
    }
    if (reviewRequired) expect(data).toContainEqual(expect.objectContaining({ eventType: "REVIEW_REQUIREMENT_SET", fromValue: "false", toValue: "true" }));
  });

  it("izinli kişiye atamada teyit aynı denemeyle tek görev yazar; yinelenen teyit kaydı gizlemez", async () => {
    const office = await db.office.create({ data: { tenantId: w.tA, name: "M2" } });
    await db.staffMember.update({ where: { id: w.staff.staff }, data: { officeId: office.id } });
    await db.personAbsence.create({ data: {
      tenantId: w.tA, staffMemberId: w.staff.staff, startsAt: new Date(turkeyToday() + "T00:00:00.000Z"), createdById: w.u.admin,
    } });
    const input = body(w.u.link, { assigneeId: w.u.staff });
    const challenge = await http.post(w.u.link, "/tasks", input).expect(409);
    expect(challenge.body.code).toBe("ON_LEAVE_CONFIRMATION_REQUIRED");
    expect(await written(input.expectedTaskId)).toEqual(NONE);
    const confirmed = { ...input, leaveConfirmation: challenge.body.confirmation };
    expect((await http.post(w.u.link, "/tasks", confirmed).expect(201)).body.id).toBe(input.expectedTaskId);
    // Tüketilmiş teyit tek başına "yazılmadı" sayılırdı; kayıt varsa yanıt bunu söyler.
    expect((await http.post(w.u.link, "/tasks", confirmed).expect(409)).body.code).toBe("TASK_MANUAL_ATTEMPT_RECORDED");
    expect(await written(input.expectedTaskId)).toEqual(ONE);
  });
});
