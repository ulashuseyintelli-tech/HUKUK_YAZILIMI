// TaskModule grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { allowCaseTaskCreate } from "../../../../test/case-task-permission";
import { ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { officeFingerprint } from "../../case/__tests__/office-fingerprint";
import { CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { TaskModule } from "../task.module";
import { TASK_VIEW_ALL_KEY, TASK_VIEW_SCOPE_FLAG, TASK_WRITE_HIDDEN_MESSAGE } from "../task-view-scope";
import { proveTestIdentities } from "../../office-approval/__tests__/synthetic-tckn.fixture";

/**
 * K-EK-09 (owner kararı FINAL R03 §3, 23.12.2026) — görev YAZMA kapsamı.
 *
 * Önceki davranış (F10 S02): `GET /tasks/:id` 404 dönerken `PUT /tasks/:id` aynı görevi 200 ile değiştiriyordu. Kural:
 *  1. okunamayan görev yazılamaz (görev görünüm kapsamı, `OFFICE_TASK_VIEW_SCOPE_ENABLED`);
 *  2. dosyaya bağlı görevin yazımı dosya görünüm kapsamı da ister (`OFFICE_CASE_VIEW_SCOPE_ENABLED`): `office.tasks.view_all`
 *     ya da ADMIN rolü gizli dosyanın görevine yazma vermez;
 *  3. görevin aktöre ATANMIŞ ya da aktörce OLUŞTURULMUŞ olması da vermez: sınırlı kartı okur, değiştiremez ("yazma daima dosya
 *     kapsamı"). Dosyasız görevde atanan ve oluşturan yazar;
 *  4. bağımsız kontrolde "kontrol edebilecek kişi" sayımı karar ucuyla AYNI kuralı kullanır (görev kontrolde sahipsiz kalmaz);
 *  5. havuzdan atama, bağlı dosyayı göremeyen üyeyi seçmez: seçilseydi görevi tamamlayamaz, iade ya da devir edemezdi.
 * Kapsam dışı görev, aynı aktör için var olmayanla aynı 404'ü alır ve hiçbir satır yazılmaz. İki bayrak kapalıyken bugünkü davranış
 * sürer.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Task write view scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Verb = "put" | "post";
type NotFoundBody = { statusCode: number; message: string; error: string };
/** `missing`: kapsamı daralmamış aktörün (ve kapalı bayrakta herkesin) bugünkü 404 gövdesi. */
type TaskWrite = { name: string; verb: Verb; path: (id: string) => string; body: () => object; data?: () => Record<string, unknown>; ok: number; missing: NotFoundBody };
const notFound = (message: string): NotFoundBody => ({ statusCode: 404, message, error: "Not Found" });
const POOL_NOT_FOUND = notFound("Kayıt bulunamadı.");

describeDb("K-EK-09 — görev yazma kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  const taskFlag = scopeFlag(TASK_VIEW_SCOPE_FLAG);
  const caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let poolId = "";
  let seq = 0;
  /** tasksAll: yalnız `office.tasks.view_all`; adminTasksAll: aynı izinli ADMIN; bothAll: iki büro geneli izin (ADMIN). */
  const u = { tasksAll: "", adminTasksAll: "", bothAll: "" };
  const fingerprint = officeFingerprint(() => db, () => [w.tA, w.tB]);

  const flags = (task: boolean, kase: boolean) => {
    (task ? taskFlag.on : taskFlag.off)();
    (kase ? caseFlag.on : caseFlag.off)();
  };
  const send = (verb: Verb | "get", actor: string, path: string, body?: object) => {
    const req = request(app.getHttpServer())[verb](path).set("x-test-user-id", actor);
    return body ? req.send(body) : req;
  };
  const title = (n: number) => `EK09-GOREV-${n}-${w.suffix}`;
  const mk = async (data: Record<string, unknown> = {}, tenantId = w.tA) => {
    const row = await db.task.create({ data: { tenantId, title: title(++seq), caseId: w.c.c4, status: "PENDING", createdById: w.u.admin, ...data } as never });
    return { id: row.id, title: row.title };
  };
  const mkPool = async (...memberUserIds: string[]): Promise<string> => {
    const res = await send("post", w.u.admin, "/assignment-pools", { name: `EK09 ${randomUUID()}`, memberUserIds, idempotencyKey: randomUUID() });
    expect(res.status).toBe(201);
    const id = res.body.data?.id ?? res.body.id;
    expect(typeof id).toBe("string");
    return id;
  };
  const assignFromPool = (actor: string, taskId: string, pool: string) =>
    send("post", actor, `/tasks/${taskId}/assign-from-pool`, { poolId: pool, idempotencyKey: randomUUID() });

  const WRITES: TaskWrite[] = [
    { name: "PUT /tasks/:id", verb: "put", path: (id) => `/tasks/${id}`, body: () => ({ title: "EK09 değişti" }), ok: 200, missing: notFound("Görev bulunamadı") },
    { name: "PUT /tasks/:id (tamamlama)", verb: "put", path: (id) => `/tasks/${id}`, body: () => ({ status: "COMPLETED" }), ok: 200, missing: notFound("Görev bulunamadı") },
    { name: "POST /tasks/:id/cancel", verb: "post", path: (id) => `/tasks/${id}/cancel`, body: () => ({ reason: "EK09" }), ok: 201, missing: notFound("Görev bulunamadı.") },
    { name: "POST /tasks/:id/review-requirement", verb: "post", path: (id) => `/tasks/${id}/review-requirement`, body: () => ({ required: false, reason: "EK09" }), data: () => ({ reviewRequired: true }), ok: 201, missing: notFound("Görev bulunamadı.") },
    {
      name: "POST /tasks/:id/review", verb: "post", path: (id) => `/tasks/${id}/review`, body: () => ({ decision: "APPROVE" }), ok: 201, missing: notFound("Görev bulunamadı."),
      data: () => ({ status: "IN_PROGRESS", reviewRequired: true, reviewStatus: "AWAITING", reviewSubmittedAt: new Date(), reviewSubmittedByUserId: w.u.staff }),
    },
    { name: "POST /tasks/:id/service-date-warnings/seen", verb: "post", path: (id) => `/tasks/${id}/service-date-warnings/seen`, body: () => ({ warningIds: ["yok"] }), ok: 201, missing: notFound("Görev bulunamadı.") },
    { name: "POST /tasks/:id/assign-from-pool", verb: "post", path: (id) => `/tasks/${id}/assign-from-pool`, body: () => ({ poolId, idempotencyKey: randomUUID() }), ok: 201, missing: POOL_NOT_FOUND },
  ];
  const named = WRITES.map((r) => [r.name, r] as const);
  /** Kapsamı daralmış aktör nedeni ve çıkış yolunu okur; metin aktörün kapsamına bağlıdır, göreve bağlı DEĞİLDİR (varlık sızmaz). */
  const hidden = (r: TaskWrite, actor: string) => (actor === u.bothAll || r.missing === POOL_NOT_FOUND ? r.missing : notFound(TASK_WRITE_HIDDEN_MESSAGE));
  /** İstek gerçekten görev kilidinde beklerken döner: bekleyen sorgu görülmeden yarış kurulmuş sayılmaz. */
  const waitForTaskLock = async () => {
    for (let i = 0; ; i++) {
      const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM "Task"%FOR UPDATE%'`;
      if (n > 0) return;
      if (i > 200) throw new Error("Yazma isteği görev kilidinde beklemedi");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    flags(false, false);
    app = await buildScopeApp(() => db, [TaskModule]);
    w = await createScopeWorld(db, "ek09t");
    const office = await db.office.create({ data: { tenantId: w.tA, name: `EK09-BURO-${w.suffix}` } as never });
    await db.lawyer.updateMany({ where: { id: { in: [w.lawyer.link, w.lawyer.resp] } }, data: { officeId: office.id } }); // havuz üyesi büro kartı ister
    const user = async (key: string, role: "ADMIN" | "USER", keys: string[]) => {
      const { id } = await db.user.create({ data: { tenantId: w.tA, email: `ek09t-${key}-${w.suffix}@example.test`, name: key, surname: "P3", role } });
      for (const permissionKey of keys) await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: id, permissionKey, effect: "ALLOW", scope: "GLOBAL" } });
      return id;
    };
    u.tasksAll = await user("tasks-all", "USER", [TASK_VIEW_ALL_KEY]);
    u.adminTasksAll = await user("admin-tasks-all", "ADMIN", [TASK_VIEW_ALL_KEY]);
    u.bothAll = await user("both-all", "ADMIN", [TASK_VIEW_ALL_KEY, "office.cases.view_all"]);
    await allowCaseTaskCreate(db, w.tA, ...Object.values(w.u), ...Object.values(u)); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    poolId = await mkPool(w.u.link);
    await proveTestIdentities(db, w.tA, [w.u.admin, w.u.staff, w.u.link, u.adminTasksAll, u.bothAll]);
  });

  afterEach(() => flags(false, false));

  afterAll(async () => {
    taskFlag.restore();
    caseFlag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      for (const remove of [
        () => db.taskCancellationEvent.deleteMany({ where }),
        () => db.taskHistoryEvent.deleteMany({ where }),
        () => db.task.deleteMany({ where }),
        () => db.assignmentPool.updateMany({ where, data: { lastMemberId: null } }),
        () => db.assignmentPoolMember.deleteMany({ where }),
        () => db.assignmentPool.deleteMany({ where }),
        () => db.lawyer.updateMany({ where, data: { officeId: null } }),
        () => db.office.deleteMany({ where }),
      ]) await remove().catch(() => undefined);
    });
    await db.$disconnect();
  });

  it.each(named)("%s: iki bayrak kapalı — bugünkü davranış aynen sürer (ilişkisiz ADMIN yazar; var olmayan görevin yanıtı değişmez)", async (_n, r) => {
    const task = await mk(r.data?.());
    expect([r.name, (await send(r.verb, w.u.admin, r.path(task.id), r.body())).status]).toEqual([r.name, r.ok]);
    expectHiddenResponse(await send(r.verb, w.u.admin, r.path(w.missing), r.body()), r.missing, []);
  });

  describe.each([
    ["yalnız görev kapsamı açık", true, false],
    ["yalnız dosya kapsamı açık", false, true],
    ["iki kapsam açık", true, true],
  ] as Array<[string, boolean, boolean]>)("%s", (_label, task, kase) => {
    it.each(named)("%s: kapsam dışı, var olmayan ve başka büronun görevi aynı 404; hiçbir satır yazılmaz", async (_n, r) => {
      const own = await mk({ ...r.data?.(), createdById: w.u.link });
      const foreign = await mk({ caseId: w.c.b1, createdById: w.v.allow }, w.tB);
      flags(task, kase);
      const before = await fingerprint();
      for (const [actor, ids] of [
        [w.u.nobody, [own.id, foreign.id, w.missing]], // ilişkisiz kullanıcı
        [w.u.resp, [own.id, foreign.id, w.missing]], // aynı büronun dosyada görevi olmayan avukatı
        [w.u.admin, [own.id, foreign.id, w.missing]], // ADMIN rolü kapsam üretmez
        [u.bothAll, [foreign.id, w.missing]], // büro geneli izin başka büroyu açmaz
      ] as Array<[string, string[]]>) {
        for (const id of ids) expectHiddenResponse(await send(r.verb, actor, r.path(id), r.body()), hidden(r, actor), [own.title, foreign.title]);
      }
      expect(await fingerprint()).toBe(before);
    });

    it.each(named)("%s: iki büro geneli izni olan yönetici bugünkü sonucu alır", async (_n, r) => {
      const row = await mk({ ...r.data?.(), createdById: w.u.link });
      flags(task, kase);
      expect([r.name, (await send(r.verb, u.bothAll, r.path(row.id), r.body())).status]).toEqual([r.name, r.ok]);
    });
  });

  it.each(named)("%s: görev görme izni gizli dosyanın görevine YAZMA vermez (GET 200 sınırlı kart, yazma 404)", async (_n, r) => {
    const row = await mk({ ...r.data?.(), createdById: w.u.link });
    flags(true, true);
    const read = await send("get", u.adminTasksAll, `/tasks/${row.id}`);
    expect([read.status, read.body.scopeRestricted, read.body.caseId]).toEqual([200, true, null]);
    const before = await fingerprint();
    for (const actor of [u.adminTasksAll, u.tasksAll]) expectHiddenResponse(await send(r.verb, actor, r.path(row.id), r.body()), hidden(r, actor), [row.title, w.fileNo("c4")]);
    expect(await fingerprint()).toBe(before);
  });

  it.each(named)("%s: atanan ya da oluşturan, görmediği dosyanın görevini okur (sınırlı kart) ama yazamaz; hiçbir satır yazılmaz", async (_n, r) => {
    const rows = [
      await mk({ ...r.data?.(), assigneeId: w.u.nobody, caseId: w.c.c6 }),
      await mk({ ...r.data?.(), createdById: w.u.nobody, caseId: w.c.c6 }),
    ];
    flags(true, true);
    const before = await fingerprint();
    for (const row of rows) {
      const read = await send("get", w.u.nobody, `/tasks/${row.id}`);
      expect([read.status, read.body.scopeRestricted, read.body.caseId]).toEqual([200, true, null]);
      expectHiddenResponse(await send(r.verb, w.u.nobody, r.path(row.id), r.body()), hidden(r, w.u.nobody), [row.title, w.c.c6, w.fileNo("c6")]);
    }
    expect(await fingerprint()).toBe(before);
  });

  it("dosya kapsamı kapalıyken görev görme izni ve atanmış olmak yazmayı bugünkü gibi sürdürür", async () => {
    const row = await mk({ createdById: w.u.link });
    const assigned = await mk({ assigneeId: w.u.nobody, caseId: w.c.c6 });
    flags(true, false);
    expect((await send("put", u.tasksAll, `/tasks/${row.id}`, { title: "EK09" })).status).toBe(200);
    expect((await send("put", w.u.nobody, `/tasks/${assigned.id}`, { status: "COMPLETED" })).status).toBe(200);
  });

  it("dosyayı gören görevinde yazar; dosyasız görevde yalnız atanan / oluşturan yazar (iki kapsam açık)", async () => {
    const byLink = await mk();
    const loose = await mk({ caseId: null });
    const looseAssigned = await mk({ caseId: null, assigneeId: w.u.nobody });
    const looseCreated = await mk({ caseId: null, createdById: w.u.nobody });
    flags(true, true);
    for (const [actor, row] of [[w.u.link, byLink], [w.u.nobody, looseAssigned], [w.u.nobody, looseCreated]] as const) {
      expect((await send("put", actor, `/tasks/${row.id}`, { status: "COMPLETED" })).status).toBe(200);
      expect((await db.task.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("COMPLETED");
    }
    expectHiddenResponse(await send("put", w.u.nobody, `/tasks/${loose.id}`, { status: "COMPLETED" }), notFound(TASK_WRITE_HIDDEN_MESSAGE), [loose.title]);
    expect((await db.task.findUniqueOrThrow({ where: { id: loose.id } })).status).toBe("PENDING");
  });

  it("dosya ekibine eklenen atanan aynı görevi tamamlar (404 iletisindeki çıkış yolu çalışır)", async () => {
    const id = (await db.user.create({ data: { tenantId: w.tA, email: `ek09t-ekip-${w.suffix}@example.test`, name: "ekip", surname: "P3", role: "USER" } })).id;
    const card = await db.staffMember.create({ data: { tenantId: w.tA, userId: id, firstName: "Ekip", lastName: "P3", staffType: "DIGER" } });
    const row = await mk({ assigneeId: id, caseId: w.c.c6 });
    flags(true, true);
    expectHiddenResponse(await send("put", id, `/tasks/${row.id}`, { status: "COMPLETED" }), notFound(TASK_WRITE_HIDDEN_MESSAGE), [row.title]);
    await db.caseStaff.create({ data: { caseId: w.c.c6, staffMemberId: card.id, roleOnCase: "KONTROL", canView: true } });
    expect((await send("put", id, `/tasks/${row.id}`, { status: "COMPLETED" })).status).toBe(200);
    expect(await db.task.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "COMPLETED", completedByUserId: id });
  });

  it.each([
    ["dosyasız görevden alınan atanan", async () => {
      const row = await mk({ caseId: null, assigneeId: w.u.nobody });
      return { row, actor: w.u.nobody, revoke: (tx: Prisma.TransactionClient) => tx.task.update({ where: { id: row.id }, data: { assigneeId: w.u.link } }) };
    }],
    ["dosya ekibinden çıkarılan avukat", async () => {
      const actor = (await db.user.create({ data: { tenantId: w.tA, email: `ek09t-yaris-${w.suffix}@example.test`, name: "yaris", surname: "P3", role: "USER" } })).id;
      const card = await db.lawyer.create({ data: { tenantId: w.tA, userId: actor, name: "Av", surname: "Yarış", isActive: true } });
      const link = await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: card.id } });
      return { row: await mk({ createdById: w.u.link }), actor, revoke: (tx: Prisma.TransactionClient) => tx.caseLawyer.delete({ where: { id: link.id } }) };
    }],
  ] as Array<[string, () => Promise<{ row: { id: string; title: string }; actor: string; revoke: (tx: Prisma.TransactionClient) => Promise<unknown> }>]>)(
    "yarış: kilit beklerken %s eski yetkisiyle yazamaz (404, görev ve geçmiş değişmez)", async (_label, arrange) => {
      const { row, actor, revoke } = await arrange();
      flags(true, true);
      let release!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const ready = new Promise<void>((resolve) => (locked = resolve));
      const revoked = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${row.id} FOR UPDATE`;
        await revoke(tx);
        locked();
        await hold;
      }, { timeout: 30_000 });
      await ready;
      const write = send("put", actor, `/tasks/${row.id}`, { title: "EK09 geç yazım" }).then((res) => res);
      try {
        await waitForTaskLock();
      } finally {
        release();
      }
      await revoked;
      expectHiddenResponse(await write, notFound(TASK_WRITE_HIDDEN_MESSAGE), [row.title]);
      expect((await db.task.findUniqueOrThrow({ where: { id: row.id } })).title).toBe(row.title);
      expect(await db.taskHistoryEvent.count({ where: { taskId: row.id } })).toBe(0);
    });

  it.each([
    ["yöneticiye", () => w.u.link],
    ["oluşturana", () => w.u.nobody],
  ] as Array<[string, () => string]>)("kontrol edebilecek kişi sayımı karar ucuyla aynı kuraldadır: gizli dosyanın görevi, kararı veremeyecek %s güvenilerek kontrole girmez", async (_label, creator) => {
    await db.user.update({ where: { id: u.bothAll }, data: { isActive: false } }); // dosyayı gören tek yönetici ayrıldı
    try {
      const own = await mk({ createdById: creator(), assigneeId: w.u.link, reviewRequired: true });
      flags(true, true);
      const refused = await send("put", w.u.link, `/tasks/${own.id}`, { status: "COMPLETED" });
      expect([refused.status, refused.body.code]).toEqual([409, "TASK_REVIEW_NO_ELIGIBLE_REVIEWER"]);
      expect(await db.task.findUniqueOrThrow({ where: { id: own.id } })).toMatchObject({ status: "PENDING", reviewStatus: null });

      await db.user.update({ where: { id: u.bothAll }, data: { isActive: true } });
      const submitted = await send("put", w.u.link, `/tasks/${own.id}`, { status: "COMPLETED" });
      expect([submitted.status, submitted.body.reviewStatus]).toEqual([200, "AWAITING"]);
      for (const actor of [u.adminTasksAll, w.u.nobody]) expect((await send("post", actor, `/tasks/${own.id}/review`, { decision: "APPROVE" })).status).toBe(404);
      expect((await send("post", u.bothAll, `/tasks/${own.id}/review`, { decision: "APPROVE" })).status).toBe(201);
      expect(await db.task.findUniqueOrThrow({ where: { id: own.id } })).toMatchObject({ status: "COMPLETED", completedByUserId: w.u.link });
    } finally {
      await db.user.update({ where: { id: u.bothAll }, data: { isActive: true } });
    }
  });

  describe("havuzdan atama: üye görevi yazabilecek kişi olmalıdır (resp yalnız c1'i, link yalnız c4'ü görür)", () => {
    it.each([["yalnız dosya kapsamı açık", false], ["iki kapsam açık", true]] as const)(
      "%s: sıradaki göremeyen üye atlanır, gören üye seçilir ve görevi tamamlar; atlanan üye sırasını yitirmez", async (_label, taskScope) => {
        const pool = await mkPool(w.u.resp, w.u.link);
        const rows = [[await mk(), w.u.link], [await mk({ caseId: w.c.c1 }), w.u.resp]] as const;
        flags(taskScope, true);
        for (const [row, member] of rows) {
          const res = await assignFromPool(u.bothAll, row.id, pool);
          expect([res.status, res.body.data?.assigneeId]).toEqual([201, member]);
          expect((await send("put", member, `/tasks/${row.id}`, { status: "COMPLETED" })).status).toBe(200);
          expect(await db.task.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "COMPLETED", completedByUserId: member });
        }
      });

    it("dosyayı gören üye yoksa 409 döner ve hiçbir satır yazılmaz; nedeni yalnız yönetici okur", async () => {
      const pool = await mkPool(w.u.resp);
      const row = await mk();
      flags(true, true);
      const before = await fingerprint();
      for (const [actor, skipped] of [
        [u.bothAll, [{ userId: w.u.resp, reason: "CASE_NOT_VISIBLE" }]],
        [w.u.link, [{ reason: "UNAVAILABLE" }]],
      ] as const) {
        const res = await assignFromPool(actor, row.id, pool);
        expect([res.status, res.body.code, res.body.skipped]).toEqual([409, "NO_ELIGIBLE_MEMBER", skipped]);
      }
      expect(await fingerprint()).toBe(before);
    });

    it("dosya kapsamı kapalıyken, dosyasız görevde ve büro geneli dosya izniyle aynı üye uygundur", async () => {
      const pool = await mkPool(w.u.resp);
      const chosen = async (task: boolean, kase: boolean, data: Record<string, unknown> = {}) => {
        const row = await mk(data);
        flags(task, kase);
        const res = await assignFromPool(u.bothAll, row.id, pool);
        return [res.status, res.body.data?.assigneeId];
      };
      for (const task of [false, true]) expect(await chosen(task, false)).toEqual([201, w.u.resp]);
      expect(await chosen(true, true, { caseId: null })).toEqual([201, w.u.resp]);
      const grant = await db.permissionGrant.create({
        data: { tenantId: w.tA, subjectUserId: w.u.resp, permissionKey: "office.cases.view_all", effect: "ALLOW", scope: "GLOBAL" },
      });
      try {
        expect(await chosen(true, true)).toEqual([201, w.u.resp]);
      } finally {
        await db.permissionGrant.delete({ where: { id: grant.id } });
      }
    });
  });

  describe("Y-50 — dosyayı göremeyen kişiye elle atama engellenmez, uyarılır (resp yalnız c1'i, link yalnız c4'ü görür)", () => {
    const WARNING = { code: "ASSIGNEE_CANNOT_VIEW_CASE", message: "Bu kişi dosyayı göremiyor; görevi tamamlayamaz." };
    const create = (body: object, actor = w.u.link) => send("post", actor, "/tasks", { title: title(++seq), ...body });

    it.each([["yalnız dosya kapsamı açık", false], ["iki kapsam açık", true]] as const)("oluşturma — %s: görev atanır ve uyarı döner; o kişi görevi gerçekten tamamlayamaz", async (_l, task) => {
      flags(task, true);
      const res = await create({ caseId: w.c.c4, assigneeId: w.u.resp });
      expect([res.status, res.body.assigneeWarning]).toEqual([201, WARNING]);
      expect((await db.task.findUniqueOrThrow({ where: { id: res.body.id } })).assigneeId).toBe(w.u.resp);
      expect((await send("put", w.u.resp, `/tasks/${res.body.id}`, { status: "COMPLETED" })).status).toBe(404);
    });

    it("güncelleme: atanan ya da dosya değişince uyarı döner; aynı atamayı geri gönderen düzenleme uyarmaz", async () => {
      const task = await mk({ createdById: w.u.link });
      flags(false, true);
      const put = async (body: object, actor = w.u.link) => {
        const res = await send("put", actor, `/tasks/${task.id}`, body);
        expect(res.status).toBe(200);
        return res.body;
      };
      expect((await put({ assigneeId: w.u.resp })).assigneeWarning).toEqual(WARNING);
      expect(await put({ title: "EK09 yeni başlık", assigneeId: w.u.resp, caseId: w.c.c4 })).not.toHaveProperty("assigneeWarning");
      expect(await put({ caseId: w.c.c1 }, u.bothAll)).not.toHaveProperty("assigneeWarning"); // resp c1'i görür
      expect((await put({ caseId: w.c.c4 }, u.bothAll)).assigneeWarning).toEqual(WARNING);
      expect(await put({ assigneeId: null })).not.toHaveProperty("assigneeWarning");
    });

    it("dosyayı gören kişi, büro geneli dosya izni, atanansız ve dosyasız görev uyarı almaz; alan hiç gelmez", async () => {
      flags(false, true);
      for (const body of [{ caseId: w.c.c4, assigneeId: w.u.link }, { caseId: w.c.c4, assigneeId: u.bothAll }, { caseId: w.c.c4 }, { assigneeId: w.u.resp }]) {
        const res = await create(body);
        expect([res.status, "assigneeWarning" in res.body]).toEqual([201, false]);
      }
    });

    it("Y-80: oluşturma yanıtını alamayan oluşturan uyarıyı tek görev okumasında görür; başkası ve kapalı görev görmez", async () => {
      flags(false, true);
      const { body } = await create({ caseId: w.c.c4, assigneeId: w.u.resp });
      const read = async (actor: string) => (await send("get", actor, `/tasks/${body.id}`)).body;
      expect((await read(w.u.link)).assigneeWarning).toEqual(WARNING);
      expect(await read(u.bothAll)).toMatchObject({ id: body.id });
      expect(await read(u.bothAll)).not.toHaveProperty("assigneeWarning");
      await db.task.update({ where: { id: body.id }, data: { status: "COMPLETED" } });
      expect(await read(w.u.link)).not.toHaveProperty("assigneeWarning");
      await db.task.update({ where: { id: body.id }, data: { status: "PENDING", assigneeId: w.u.link } });
      expect(await read(w.u.link)).not.toHaveProperty("assigneeWarning");
    });

    it("dosya kapsamı kapalıyken yanıt bugünküyle aynıdır", async () => {
      const res = await create({ caseId: w.c.c4, assigneeId: w.u.resp });
      expect([res.status, "assigneeWarning" in res.body]).toEqual([201, false]);
    });
  });

  it("VIEWER dosyada avukat olsa da görev yazamaz (403); fiziksel silme herkese kapalı kalır (405)", async () => {
    const row = await mk();
    flags(true, true);
    const before = await fingerprint();
    for (const r of WRITES) expect([r.name, (await send(r.verb, w.u.viewer, r.path(row.id), r.body())).status]).toEqual([r.name, 403]);
    const removed = await request(app.getHttpServer()).delete(`/tasks/${row.id}`).set("x-test-user-id", w.u.link);
    expect([removed.status, removed.body.code]).toEqual([405, "TASK_PHYSICAL_DELETE_DISABLED"]);
    expect(await fingerprint()).toBe(before);
  });
});
