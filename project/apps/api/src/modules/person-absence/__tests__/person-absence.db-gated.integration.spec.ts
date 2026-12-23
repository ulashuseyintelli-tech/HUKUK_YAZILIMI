jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("Unexpected PDF conversion"); } }));
import { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { buildScopeApp, scopeFlag } from "../../../../test/p3-scope-world";
import { OfficeLifecycleModule } from "../../office-lifecycle/office-lifecycle.module";
import { PersonAvailabilityService } from "../../person-availability/person-availability.service";
import { TASK_VIEW_ALL_KEY, TASK_VIEW_SCOPE_FLAG } from "../../task/task-view-scope";
import { TaskAssignmentService } from "../../task/task-assignment.service";
import { AssignmentPoolService } from "../../task/assignment-pool.service";
import { WorkScopePermissionService } from "../../work-scope-permission/work-scope-permission.service";
import { PrismaService } from "../../../prisma/prisma.service";
import { isValidTckn } from "../../../common/identity-validation.util";
import { AuditService } from "../../audit/audit.service";
import { turkeyToday } from "../../../common/turkey-calendar";

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Person absence tests require TEST_DATABASE_URL.");
const describeDb = url ? describe : describe.skip;

describeDb("F04 — izin dönemleri, atamalar ve açık iş devri", () => {
  jest.setTimeout(30000);
  const options = { datasources: { db: { url } } };
  const db = new PrismaClient(options), second = new PrismaService(options);
  let app: INestApplication;
  let tenantId: string, officeId: string, actor: string, owner: string, target: string, other: string;
  let card: string, next: string, partner: string, foreign: string;
  const base = "/office-lifecycle/people";
  const periods = () => base + "/STAFF/" + card + "/absences";
  const send = (user: string, path: string, body: object) =>
    request(app.getHttpServer()).post(path).set("x-test-user-id", user).send(body);
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);
  const get = (user: string, path: string) => request(app.getHttpServer()).get(path).set("x-test-user-id", user);
  const account = async (role: "ADMIN" | "USER" = "USER", tenant = tenantId) => (await db.user.create({ data: {
    tenantId: tenant, email: randomUUID() + "@example.test", name: "F04", surname: "Test", role,
  } })).id;
  const staff = async (userId: string) => (await db.staffMember.create({ data: {
    tenantId, officeId, userId, firstName: "F04", lastName: "Test", staffType: "DIGER",
  } })).id;
  const active = () => ({ startsAt: turkeyToday(), endsAt: null, substituteUserId: target });
  const status = (userId: string, at = new Date()) => db.$transaction(async tx =>
    (await new PersonAvailabilityService().getAvailability(tx, tenantId, [userId], at)).get(userId));
  const list = async () => (await get(actor, periods()).expect(200)).body.periods;
  const create = async () => (await send(actor, periods(), active()).expect(201)).body.id as string;
  const transferTarget = () => ({ cardType: "STAFF", cardId: next });
  const consumed = () => second.auditLog.count({ where: { tenantId, action: "CONFIRM_TOKEN_CONSUMED" } });
  beforeAll(async () => {
    app = await buildScopeApp(() => db, [OfficeLifecycleModule]);
    app.get(ConfigService).set("GUIDED_OPEN_CONFIRM_TOKEN_SECRET", randomUUID());
  });
  afterAll(async () => {
    if (app) await app.close();
    await Promise.all([db.$disconnect(), second.$disconnect()]);
  });
  beforeEach(async () => {
    const tenant = async () => (await db.tenant.create({ data: { name: "Test", slug: "f04-" + randomUUID() } })).id;
    tenantId = await tenant();
    foreign = await tenant();
    officeId = (await db.office.create({ data: { tenantId, name: "Test" } })).id;
    actor = await account("ADMIN");
    partner = (await db.lawyer.create({ data: {
      tenantId, officeId, userId: actor, name: "F04", surname: "Partner", lawyerRank: "PARTNER",
    } })).id;
    owner = await account();
    target = await account();
    other = await account("ADMIN", foreign);
    card = await staff(owner);
    next = await staff(target);
  });
  afterEach(async () => {
    if (!tenantId || !foreign) return;
    const where = { tenantId: { in: [tenantId, foreign] } };
    await db.taskHistoryEvent.deleteMany({ where });
    await db.task.deleteMany({ where });
    await db.permissionGrant.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.personAbsence.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: where.tenantId } });
  });

  it("İstanbul başlangıcı dahil, işe dönüş günü hariç, iki kart ve bitişik açık uç", async () => {
    const start = { startsAt: "2028-02-29", endsAt: "2028-03-01" };
    await send(actor, periods(), start).expect(201);
    await send(actor, base + "/LAWYER/" + partner + "/absences", start).expect(201);
    for (const user of [actor, owner]) {
      expect(await status(user, new Date("2028-02-28T20:59:59.999Z"))).toEqual({ eligible: true, reason: "OK" });
      expect(await status(user, new Date("2028-02-28T21:00:00Z"))).toEqual({ eligible: false, reason: "ON_LEAVE" });
      expect(await status(user, new Date("2028-02-29T21:00:00Z"))).toEqual({ eligible: true, reason: "OK" });
    }
    await send(actor, periods(), { startsAt: "2028-03-01" }).expect(201);
    await send(actor, periods(), { startsAt: "2029-12-31" }).expect(409);
    const [first] = (await list()).filter((row: { endsAt: string | null }) => row.endsAt);
    const path = periods() + "/" + first.id;
    await put(path, { ...start, endsAt: "2028-03-02", version: first.version }).expect(409);
    await put(path, { ...start, startsAt: "2028-02-28", version: first.version }).expect(200);
    await send(actor, path + "/cancel", { version: first.version }).expect(409);
    const fresh = (await list()).find((item: { id: string }) => item.id === first.id);
    const updates = await db.auditLog.findMany({
      where: { tenantId, entityId: first.id, action: "PERSON_ABSENCE_UPDATE" },
      select: { userId: true, policyRef: true, metadata: true, requestId: true, correlationId: true },
    });
    expect(updates).toEqual([{
      userId: actor, policyRef: "F01", requestId: expect.any(String), correlationId: updates[0].requestId,
      metadata: { actorRole: "ADMIN", changedFields: ["startsAt"], previousVersion: first.version, version: fresh.version },
    }]);
    await send(actor, path + "/cancel", { version: fresh.version }).expect(200);
    await send(actor, periods(), start).expect(201);
    expect(await db.personAbsence.count({ where: { tenantId, staffMemberId: card, cancelledById: actor } })).toBe(1);
    expect((await status(owner, new Date("2030-01-01")))?.reason).toBe("ON_LEAVE");
  });

  // Aynı kısıtı iki farklı hata yolundan geçmiş saymamak için her ret örneği bağımsızdır.
  const insert = (client: Prisma.TransactionClient, values: {
    staffMemberId?: string; lawyerId?: string; endsAt?: Date; substituteUserId?: string;
    cancelledAt?: Date; cancelledById?: string;
  }) => client.$executeRaw`
    INSERT INTO "PersonAbsence" (
      "id", "tenantId", "staffMemberId", "lawyerId", "startsAt", "endsAt", "createdById",
      "substituteUserId", "cancelledAt", "cancelledById", "updatedAt"
    ) VALUES (
      ${randomUUID()}, ${tenantId}, ${values.staffMemberId ?? null}, ${values.lawyerId ?? null},
      DATE '2026-01-01', ${values.endsAt ?? null}::date, ${actor}, ${values.substituteUserId ?? null},
      ${values.cancelledAt ?? null}, ${values.cancelledById ?? null}, clock_timestamp()
    )`;
  const constraint = (code: string, name: string) => ({
    code: "P2010", meta: { code, message: expect.stringContaining("PersonAbsence_" + name) },
  });

  it.each(["staff", "lawyer"] as const)("%s için iki bağlantıdan tek açık uç, iptal sonrası yeniden açma", async kind => {
    const person = kind === "staff" ? { staffMemberId: card } : { lawyerId: partner };
    let attempted: Promise<unknown> | undefined;
    let blocked = false;
    await db.$transaction(async tx => {
      expect(await insert(tx, person)).toBe(1);
      attempted = insert(second, person).catch(error => error);
      blocked = await waiting(tx);
    });
    expect(await attempted).toMatchObject(constraint("23P01", kind + "_overlap"));
    expect(blocked).toBe(true);
    const where = { tenantId, ...person, cancelledAt: null };
    expect(await second.personAbsence.count({ where })).toBe(1);
    await db.personAbsence.updateMany({ where, data: { cancelledAt: new Date(), cancelledById: actor } });
    expect(await insert(second, person)).toBe(1);
    expect(await db.personAbsence.count({ where })).toBe(1);
  });

  it("kart, tarih, iptal, büro ve vekil kısıtları başka bir dönem yokken de geçerli", async () => {
    await db.office.create({ data: { tenantId: foreign, name: "Test" } });
    const staffElsewhere = await db.staffMember.create({ data: {
      tenantId: foreign, userId: other, firstName: "F04", lastName: "Test", staffType: "DIGER",
    } });
    const person = { staffMemberId: card };
    await expect(insert(db, {})).rejects.toMatchObject(constraint("23514", "one_card"));
    await expect(insert(db, { ...person, lawyerId: partner })).rejects.toMatchObject(constraint("23514", "one_card"));
    await expect(insert(db, { ...person, endsAt: new Date("2026-01-01") })).rejects.toMatchObject(
      constraint("23514", "valid_period"));
    await expect(insert(db, { ...person, cancelledById: actor })).rejects.toMatchObject(
      constraint("23514", "cancellation_pair"));
    await expect(insert(db, { ...person, cancelledAt: new Date() })).rejects.toMatchObject(
      constraint("23514", "cancellation_pair"));
    await expect(insert(db, { staffMemberId: staffElsewhere.id })).rejects.toMatchObject(
      constraint("23514", "staff_office"));
    await expect(insert(db, { ...person, substituteUserId: other })).rejects.toMatchObject(
      constraint("23503", "substituteUserId_tenantId_fkey"));
    expect(await second.personAbsence.count({ where: { tenantId } })).toBe(0);
  });

  // Yalnız bu işlemin tuttuğu satırı gerçekten bekleyen ikinci bağlantıyı kabul et.
  async function waiting(tx: Prisma.TransactionClient) {
    const until = Date.now() + 2500;
    do {
      const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
      if (row.blocked) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < until);
    return false;
  }

  it("büro kilidi beklenirken kişi kartını tutmaz", async () => {
    let attempt!: Promise<string>;
    const free = await second.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Office" WHERE "tenantId" = ${tenantId} FOR UPDATE`;
      attempt = create();
      attempt.catch(() => undefined);
      expect(await waiting(tx)).toBe(true);
      return tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "StaffMember" WHERE "id" = ${card} FOR UPDATE SKIP LOCKED`;
    }, { timeout: 10000 });
    const id = await attempt;
    expect(free).toEqual([{ id: card }]);
    expect(await second.personAbsence.count({ where: { id, tenantId } })).toBe(1);
  });

  // Gerçek iz yazıldıktan sonra, işlem commit olmadan ikinci bağlantıyı başlat.
  async function race<T, R>(action: string, first: () => Promise<T>, nextWrite: () => Promise<R>) {
    const audit = app.get(AuditService);
    const record = audit.logInTransaction.bind(audit);
    let pending: Promise<R> | undefined;
    let blocked = false;
    const gate = jest.spyOn(audit, "logInTransaction").mockImplementation(async (tx, input) => {
      await record(tx, input);
      if (input.tenantId === tenantId && input.action === action && !pending) {
        pending = nextWrite();
        pending.catch(() => undefined);
        blocked = await waiting(tx);
      }
    });
    try {
      const initial = await first();
      if (!pending) throw new Error("İlk işlem beklenen denetimi yazmadı.");
      const result = await pending;
      expect(blocked).toBe(true);
      return [initial, result] as const;
    } finally {
      gate.mockRestore();
      await pending?.catch(() => undefined);
    }
  }

  it.each(["izin", "atama"])("önce %s yazıldığında diğer işlem kartı bekler ve güncel durumu görür", async first => {
    // Farklı aktörler. İki yazımın ortak kilitleri yalnız atanan kişinin kartı ve hesabı.
    const assigner = await account("ADMIN");
    const job = await db.task.create({ data: { tenantId, createdById: assigner, title: randomUUID() } });
    const assign = (tx: Prisma.TransactionClient) => app.get(TaskAssignmentService).assignInTx(tx, {
      tenantId, taskId: job.id, actorUserId: assigner, nextAssigneeId: owner, expectedAssigneeId: null, reason: "POOL",
    });
    const write = () => second.$transaction(assign);
    if (first === "izin") {
      const [, error] = await race("PERSON_ABSENCE_CREATE", create, () => write().catch(reason => reason));
      expect(error).toMatchObject({ status: 400 });
    } else {
      const [assigned] = await race("TASK_UPDATED", write, create);
      expect(assigned).toEqual({ changed: true });
    }
    expect(await status(owner)).toEqual({ eligible: false, reason: "ON_LEAVE" });
    const assigned = first === "atama";
    expect(await db.task.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      assigneeId: assigned ? owner : null, status: "PENDING",
    });
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: job.id } })).toBe(assigned ? 1 : 0);
    expect(await db.auditLog.count({ where: { tenantId, action: "TASK_UPDATED", entityId: job.id } })).toBe(assigned ? 1 : 0);
  });

  describe("F05 dağıtım havuzu ile izin", () => {
    beforeEach(async () => {
      // F05'in sentetik kimlikleri, kontrolde bağımsızlığı da sınamak için üç ayrı kişi.
      const [adminId, memberId, nextId] = ["10000000146", "30000000014", "40000000082"];
      expect([adminId, memberId, nextId].every(isValidTckn)).toBe(true);
      await db.lawyer.update({ where: { tenantId, id: partner }, data: { tckn: adminId } });
      await db.staffMember.update({ where: { tenantId, id: card }, data: { tckn: memberId } });
      await db.staffMember.update({ where: { tenantId, id: next }, data: { tckn: nextId } });
    });

    afterEach(async () => {
      if (!tenantId) return;
      const where = { tenantId };
      await db.assignmentPool.updateMany({ where, data: { lastMemberId: null } });
      await db.assignmentPoolMember.deleteMany({ where });
      await db.assignmentPool.deleteMany({ where });
    });

    const createPool = async (memberUserIds: string[]) => {
      const response = await send(actor, "/assignment-pools", {
        name: randomUUID(), memberUserIds, idempotencyKey: randomUUID(),
      }).expect(201);
      expect(response.body.data.memberUserIds).toEqual(memberUserIds);
      return response.body.data.id as string;
    };
    const cursor = async (poolId: string) => (await second.assignmentPool.findFirstOrThrow({
      where: { tenantId, id: poolId }, include: { lastMember: true },
    })).lastMember?.userId ?? null;
    const poolPath = (taskId: string) => "/tasks/" + taskId + "/assign-from-pool";
    const job = async (createdById: string, reviewRequired = false) => (await db.task.create({
      data: { tenantId, createdById, reviewRequired, title: randomUUID() },
    })).id;
    async function assignedOnce(poolId: string, taskId: string, assigneeId: string) {
      expect(await second.task.findUniqueOrThrow({ where: { tenantId, id: taskId } })).toMatchObject({ assigneeId });
      expect(await second.taskHistoryEvent.findMany({ where: { tenantId, taskId } })).toMatchObject([
        { eventType: "ASSIGNEE_CHANGED", fromValue: null, toValue: assigneeId },
      ]);
      expect(await second.auditLog.findMany({ where: { tenantId, entityId: taskId, action: "TASK_UPDATED" } })).toMatchObject([
        { metadata: { assignmentReason: "POOL", reasonRef: poolId } },
      ]);
      expect(await second.auditLog.count({ where: {
        tenantId, entityId: poolId, action: "TASK_POOL_ASSIGNED", metadata: { path: ["result", "taskId"], equals: taskId },
      } })).toBe(1);
    }

    it("elle teyit havuzda geçmez, izinli üye atlanır, işe dönüş gününde sıra kendisine gelir", async () => {
      const single = await createPool([owner]);
      const poolId = await createPool([owner, target]);
      const startsAt = turkeyToday(new Date(Date.now() - 86400000));
      const period = await send(actor, periods(), { startsAt }).expect(201);
      expect(await status(owner)).toEqual({ eligible: false, reason: "ON_LEAVE" });
      const first = await job(actor, true);
      const challenge = await put("/tasks/" + first, { assigneeId: owner }).expect(409);
      expect(challenge.body.code).toBe("ON_LEAVE_CONFIRMATION_REQUIRED");
      expect(typeof challenge.body.confirmation).toBe("string");
      const attempt = { poolId: single, idempotencyKey: randomUUID() };
      await send(actor, poolPath(first), { ...attempt, leaveConfirmation: challenge.body.confirmation }).expect(400);
      const unavailable = await send(actor, poolPath(first), attempt).expect(409);
      expect(unavailable.body).toMatchObject({
        code: "NO_ELIGIBLE_MEMBER", skipped: [{ userId: owner, reason: "ON_LEAVE" }],
      });
      expect(await cursor(single)).toBeNull();
      expect(await second.taskHistoryEvent.count({ where: { tenantId, taskId: first } })).toBe(0);
      const command = { poolId, idempotencyKey: randomUUID() };
      const saved = await send(actor, poolPath(first), command).expect(201);
      expect(saved.body.data.assigneeId).toBe(target);
      expect(await cursor(poolId)).toBe(target);

      await put(periods() + "/" + period.body.id, {
        startsAt, endsAt: turkeyToday(), version: (await list())[0].version,
      }).expect(200);
      expect(await status(owner)).toEqual({ eligible: true, reason: "OK" });
      expect(await cursor(poolId)).toBe(target);
      const following = await job(actor, true);
      const result = await send(actor, poolPath(following), { poolId, idempotencyKey: randomUUID() }).expect(201);
      expect(result.body.data.assigneeId).toBe(owner);
      expect(await cursor(poolId)).toBe(owner);
      expect((await send(actor, poolPath(first), command).expect(201)).body).toEqual(saved.body);
      expect(await cursor(poolId)).toBe(owner);
      await assignedOnce(poolId, first, target);
      await assignedOnce(poolId, following, owner);
      expect(await consumed()).toBe(0);
    });

    it.each(["izin", "havuz"])("iki bağlantıda önce %s yazılır, tek atama ve sıra korunur", async first => {
      const poolId = await createPool([owner, target]);
      const assigner = await account("ADMIN");
      const taskId = await job(assigner);
      const command = { poolId, idempotencyKey: randomUUID() };
      // HTTP izin işlemiyle yalnız ilk üye ortak. Havuz servisi ayrı bir Prisma bağlantısında.
      const pools = new AssignmentPoolService(
        second, app.get(TaskAssignmentService), app.get(PersonAvailabilityService),
        app.get(WorkScopePermissionService), app.get(AuditService),
      );
      const leave = async () => send(actor, periods(), { startsAt: turkeyToday() }).expect(201);
      const assign = () => pools.assign(tenantId, assigner, taskId, command);
      const result = first === "izin"
        ? (await race("PERSON_ABSENCE_CREATE", leave, assign))[1]
        : (await race("TASK_POOL_ASSIGNED", assign, leave))[0];
      const expected = first === "izin" ? target : owner;
      expect(result).toEqual({ taskId, poolId, assigneeId: expected });
      expect(await status(owner)).toEqual({ eligible: false, reason: "ON_LEAVE" });
      expect(await cursor(poolId)).toBe(expected);
      const replay = await send(assigner, poolPath(taskId), command).expect(201);
      expect(replay.body.data).toEqual(result);
      expect(await cursor(poolId)).toBe(expected);
      await assignedOnce(poolId, taskId, expected);
      expect(await consumed()).toBe(0);
    });
  });

  it("işlem yetkisi, tek bağlı kişinin kendi bilgileri ve alan sınırı", async () => {
    await send(owner, periods(), active()).expect(403);
    await send(actor, periods(), { ...active(), note: "test" }).expect(400);
    await send(actor, periods(), { ...active(), substituteUserId: other }).expect(404);
    await send(actor, periods(), { ...active(), substituteUserId: owner }).expect(400);
    await create();
    await get(target, periods()).expect(403);
    await get(other, periods()).expect(404);
    const self = (await get(owner, base + "/me/absences").expect(200)).body;
    expect(self).toMatchObject({
      asOf: turkeyToday(), canManage: false, canReadHistory: false, candidates: [],
      periods: [{ ...active(), active: true, transfers: [] }],
    });
    expect((await get(owner, periods())).body).toEqual(self);
    await get(target, base + "/on-leave").expect(403);
    const response = (await get(actor, base + "/on-leave").expect(200)).body;
    expect(response).toEqual({ asOf: turkeyToday(), departureHistory: ["LAWYER", "STAFF"], people: [{ cardType: "STAFF", cardId: card }] });
    await db.lawyer.create({ data: { tenantId, officeId, userId: owner, name: "Two", surname: "Links" } });
    await get(owner, base + "/me/absences").expect(404);
    expect((await status(owner))?.reason).toBe("INACTIVE");
  });

  it("iptalden kontrole gönderme aynı izin teyidini bir kez kabul eder", async () => {
    await create();
    await account("ADMIN");
    const job = await db.task.create({ data: {
      tenantId, title: randomUUID(), createdById: actor, assigneeId: owner, status: "CANCELLED", reviewRequired: true,
    } });
    const path = "/tasks/" + job.id;
    const command = { status: "COMPLETED" };
    const challenge = await put(path, command).expect(409);
    expect(challenge.body.code).toBe("ON_LEAVE_CONFIRMATION_REQUIRED");
    const confirmed = { ...command, leaveConfirmation: challenge.body.confirmation };
    await put(path, confirmed).expect(200);
    await put(path, confirmed).expect(409);
    expect(await consumed()).toBe(1);
    const where = { tenantId, taskId: job.id };
    expect(await second.taskHistoryEvent.findMany({ where: { ...where, eventType: "REOPENED" } }))
      .toMatchObject([{ details: { leaveConfirmed: true } }]);
    expect(await second.taskHistoryEvent.count({ where: { ...where, eventType: "REVIEW_SUBMITTED" } })).toBe(1);
    expect(await second.task.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: "IN_PROGRESS", reviewStatus: "AWAITING", reviewSubmittedByUserId: actor, assigneeId: owner,
    });
  });

  it("elle açılış teyidi aynı aktör ve istekle bir kez tüketilir, geçmişte gizli tarih yoktur", async () => {
    const id = await create();
    const input = { title: randomUUID(), assigneeId: owner };
    const challenge = await send(actor, "/tasks", input).expect(409);
    expect(challenge.body.code).toBe("ON_LEAVE_CONFIRMATION_REQUIRED");
    const leaveConfirmation = challenge.body.confirmation;
    expect(typeof leaveConfirmation).toBe("string");
    const confirmed = { ...input, leaveConfirmation };
    await send(actor, "/tasks", { ...confirmed, title: "another" }).expect(409);
    await send(target, "/tasks", confirmed).expect(409);
    await send(actor, "/tasks", { ...input, leaveConfirmation: true }).expect(400);
    expect(await db.task.count({ where: { tenantId } })).toBe(0);
    expect(await consumed()).toBe(0);
    const results = await Promise.all([send(actor, "/tasks", confirmed), send(actor, "/tasks", confirmed)]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const [row] = await db.task.findMany({ where: { tenantId, title: input.title } });
    const history = await db.taskHistoryEvent.findMany({ where: { tenantId, taskId: row.id } });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ eventType: "CREATED", details: { leaveConfirmed: true } });
    expect(JSON.stringify(history)).not.toContain(leaveConfirmation);
    expect(JSON.stringify(history)).not.toContain(id);
    expect(history[0].id).toMatch(/^c[a-z0-9]{24}$/);
    expect(await consumed()).toBe(1);
    const visible = (await get(actor, "/tasks/" + row.id + "/history").expect(200)).body.data;
    expect(visible).toHaveLength(1);
    expect(visible[0].id).toBe(history[0].id);
    expect(visible[0]).not.toHaveProperty("details");
    expect(JSON.stringify(visible)).not.toContain("leaveConfirmed");
    expect(await second.task.count({ where: { tenantId } })).toBe(1);
    await put("/tasks/" + row.id, { ...input, title: "updated" }).expect(200);
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: row.id } })).toBe(1);
  });

  // Yalnız bu testin UUID'si için, gerçek SQL INSERT'inde hata üret.
  async function failInsert(table: "TaskHistoryEvent" | "AuditLog", id: ReturnType<typeof randomUUID>, run: () => Promise<unknown>) {
    const name = "f04_failure_" + id.replace(/-/g, "");
    const condition = table === "TaskHistoryEvent"
      ? `NEW."taskId" = '${id}' AND NEW."eventType" = 'ASSIGNEE_CHANGED'`
      : `NEW."requestId" = '${id}' AND NEW."action" = 'PERSON_ABSENCE_TRANSFER'`;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic insert failure'; END $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER "${name}" BEFORE INSERT ON "${table}" FOR EACH ROW
        WHEN (${condition}) EXECUTE FUNCTION "${name}"()`);
      await run();
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${name}" ON "${table}"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${name}"()`);
    }
  }

  it("geçmiş yazılamazsa teyit tüketilmez, aynı istekle yalnız bir kez atama yapılır", async () => {
    await create();
    const id = randomUUID();
    await db.task.create({ data: { id, tenantId, createdById: actor, title: randomUUID() } });
    const path = "/tasks/" + id;
    const plan = { assigneeId: owner };
    const challenge = await put(path, plan).expect(409);
    expect(challenge.body.code).toBe("ON_LEAVE_CONFIRMATION_REQUIRED");
    const confirmed = { ...plan, leaveConfirmation: challenge.body.confirmation };
    await failInsert("TaskHistoryEvent", id, async () => put(path, confirmed).expect(500));
    expect(await consumed()).toBe(0);
    expect(await second.taskHistoryEvent.count({ where: { tenantId, taskId: id } })).toBe(0);
    expect(await second.task.findUniqueOrThrow({ where: { id } })).toMatchObject({ assigneeId: null });
    await put(path, confirmed).expect(200);
    await put(path, confirmed).expect(409);
    expect(await consumed()).toBe(1);
    expect(await second.task.findUniqueOrThrow({ where: { id } })).toMatchObject({ assigneeId: owner });
    const rows = await second.taskHistoryEvent.findMany({ where: { tenantId, taskId: id } });
    expect(rows).toMatchObject([{
      id: expect.stringMatching(/^c[a-z0-9]{24}$/), eventType: "ASSIGNEE_CHANGED", details: { leaveConfirmed: true },
    }]);
  });

  it("hedef, görev, dönem ve görev sürümünü ayrı doğrular, havuza izin istisnası vermez", async () => {
    const id = await create();
    const task = async () => db.task.create({ data: { tenantId, createdById: actor, title: randomUUID() } });
    const a = await task(), b = await task();
    const path = "/tasks/" + a.id;
    const plan = { assigneeId: owner };
    const ask = async () => (await put(path, plan).expect(409)).body.confirmation as string;
    const old = await ask();
    await put("/tasks/" + b.id, { ...plan, leaveConfirmation: old }).expect(409);
    await put(path, { assigneeId: target, leaveConfirmation: old }).expect(409);
    await put(periods() + "/" + id, { ...active(), substituteUserId: null, version: (await list())[0].version }).expect(200);
    await put(path, { ...plan, leaveConfirmation: old }).expect(409);
    const nextConfirmation = await ask();
    await db.task.update({ where: { tenantId, id: a.id }, data: { title: "changed", updatedAt: new Date(Date.now() + 100) } });
    await put(path, { ...plan, leaveConfirmation: nextConfirmation }).expect(409);
    await expect(db.$transaction(tx => app.get(TaskAssignmentService).assignInTx(tx, {
      tenantId, taskId: b.id, actorUserId: actor, nextAssigneeId: owner, expectedAssigneeId: null, reason: "POOL",
    }))).rejects.toThrow();
    expect(await second.task.count({ where: { tenantId, assigneeId: owner } })).toBe(0);
    expect(await consumed()).toBe(0);
    await put(path, { ...plan, leaveConfirmation: await ask() }).expect(200);
    expect(await consumed()).toBe(1);
    expect(await db.taskHistoryEvent.findMany({ where: { tenantId, taskId: a.id } })).toMatchObject([
      { eventType: "ASSIGNEE_CHANGED", details: { leaveConfirmed: true } },
    ]);
  });

  it("öneri iş aktarmaz, açık onayla devir erişimi korur, iptalde geri dönmez", async () => {
    const initial = await db.user.findUniqueOrThrow({ where: { id: owner } });
    const job = await db.task.create({ data: { tenantId, createdById: actor, title: randomUUID(), assigneeId: owner } });
    const id = await create();
    const path = periods() + "/" + id;
    expect((await second.task.findUniqueOrThrow({ where: { id: job.id } })).assigneeId).toBe(owner);
    await get(owner, path + "/open-work").expect(403);
    const open = async () => (await get(actor, path + "/open-work").expect(200)).body;
    const work = await open();
    expect(work.periodVersion).toBe((await list())[0].version);
    const body = { target: transferTarget(), requestId: randomUUID(), fingerprint: work.fingerprint };
    await send(actor, path + "/transfer", { ...body, fingerprint: "0".repeat(64) }).expect(409);
    const first = await send(actor, path + "/transfer", body).expect(200);
    expect(first.body).toMatchObject({ transferred: 1, unassigned: 0, addedToCase: 0 });
    expect((await send(actor, path + "/transfer", body).expect(200)).body).toEqual(first.body);
    expect((await open()).counts.transfer).toBe(0);
    expect((await list())[0].transfers).toMatchObject([{ transferred: 1, unassigned: 0 }]);
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: job.id, eventType: "ASSIGNEE_CHANGED" } })).toBe(1);
    expect(await db.user.findUniqueOrThrow({ where: { id: owner } })).toMatchObject({
      isActive: true, tokenVersion: initial.tokenVersion,
    });
    expect(await status(owner)).toEqual({ eligible: false, reason: "ON_LEAVE" });
    await send(actor, path + "/cancel", { version: (await list())[0].version }).expect(200);
    expect(await status(owner)).toEqual({ eligible: true, reason: "OK" });
    expect((await second.task.findUniqueOrThrow({ where: { id: job.id } })).assigneeId).toBe(target);
    expect((await send(actor, path + "/transfer", body).expect(200)).body).toEqual(first.body);
    await send(actor, path + "/transfer", { ...body, target: null }).expect(409);
    await send(actor, path + "/transfer", { ...body, requestId: randomUUID() }).expect(409);
    expect(await second.auditLog.count({ where: { tenantId, action: "PERSON_ABSENCE_TRANSFER" } })).toBe(1);
    expect(await second.taskHistoryEvent.count({ where: { tenantId, taskId: job.id } })).toBe(1);
    await db.staffMember.update({ where: { id: card }, data: { isActive: false } });
    const history = await get(actor, periods()).expect(200);
    expect(history.body).toMatchObject({ canManage: false, canReadHistory: true, candidates: [] });
    expect(await second.auditLog.findFirstOrThrow({ where: { tenantId, entityId: id, action: "PERSON_ABSENCE_TRANSFER" } }))
      .toMatchObject({
        policyRef: "OFFICE_F01", metadata: { actorRole: "ADMIN" },
        requestId: body.requestId, correlationId: body.requestId, userId: actor,
      });
    expect(history.body.periods[0].transfers).toMatchObject([{ transferred: 1, unassigned: 0 }]);
  });

  it("aynı etkin izin değişince envanter eskir ve izinli hedefe aktarım yapılamaz", async () => {
    const job = await db.task.create({ data: { tenantId, createdById: actor, title: randomUUID(), assigneeId: owner } });
    const path = periods() + "/" + await create();
    const open = async () => (await get(actor, path + "/open-work").expect(200)).body;
    const before = await open();
    const plan = { target: transferTarget(), requestId: randomUUID(), fingerprint: before.fingerprint };
    await put(path, { ...active(), substituteUserId: null, version: before.periodVersion }).expect(200);
    const stale = await send(actor, path + "/transfer", plan).expect(409);
    expect(stale.body.code).toBe("OPEN_WORK_CHANGED");
    await send(actor, base + "/STAFF/" + next + "/absences", { startsAt: turkeyToday() }).expect(201);
    const updated = await open();
    expect(updated.periodVersion).not.toBe(before.periodVersion);
    expect(updated.fingerprint).not.toBe(before.fingerprint);
    const denied = await send(actor, path + "/transfer", { ...plan, fingerprint: updated.fingerprint }).expect(409);
    expect(denied.body.code).toBe("SUBSTITUTE_ON_LEAVE");
    expect((await second.task.findUniqueOrThrow({ where: { id: job.id } })).assigneeId).toBe(owner);
    expect(await second.taskHistoryEvent.count({ where: { tenantId } })).toBe(0);
  });

  it("görev görünümü daralırsa devir geçmişi kısıtlıdır ve aynı istek eski makbuzu açamaz", async () => {
    const flag = scopeFlag(TASK_VIEW_SCOPE_FLAG);
    flag.on();
    try {
      const scope = { tenantId, subjectUserId: actor, permissionKey: TASK_VIEW_ALL_KEY, scope: "GLOBAL" as const };
      await db.permissionGrant.create({ data: { ...scope, effect: "ALLOW" } });
      await db.task.create({ data: { tenantId, createdById: owner, title: randomUUID(), assigneeId: owner } });
      const path = periods() + "/" + await create();
      expect((await list())[0]).toMatchObject({ historyRestricted: false, transfers: [] });
      const { fingerprint } = (await get(actor, path + "/open-work").expect(200)).body;
      const body = { target: transferTarget(), requestId: randomUUID(), fingerprint };
      await send(actor, path + "/transfer", body).expect(200);
      expect((await list())[0]).toMatchObject({ historyRestricted: false, transfers: [{ transferred: 1 }] });
      await db.permissionGrant.create({ data: { ...scope, effect: "DENY" } });
      expect((await list())[0]).toMatchObject({ historyRestricted: true, transfers: [] });
      await send(actor, path + "/transfer", body).expect(403);
      expect(await second.auditLog.count({ where: { tenantId, action: "PERSON_ABSENCE_TRANSFER" } })).toBe(1);
    } finally {
      flag.restore();
    }
  });

  it("avukat geçmişi için izin yönetimine ek doğrudan onay yetkisi aranır", async () => {
    const path = base + "/LAWYER/" + partner + "/absences";
    const id = (await send(actor, path, { startsAt: turkeyToday() }).expect(201)).body.id;
    const admin = await account("ADMIN");
    const response = await get(admin, path).expect(200);
    expect(response.body).toMatchObject({ canManage: true, periods: [{ id, historyRestricted: true, transfers: [] }] });
    await get(admin, path + "/" + id + "/open-work").expect(403);
  });

  it("son makbuz yazılamazsa iki atama, geçmiş ve denetim de geri alınır", async () => {
    const jobs = await Promise.all([1, 2].map(() => db.task.create({
      data: { tenantId, createdById: actor, title: randomUUID(), assigneeId: owner },
    })));
    const path = periods() + "/" + await create();
    const { fingerprint } = (await get(actor, path + "/open-work").expect(200)).body;
    const requestId = randomUUID();
    const body = { target: transferTarget(), requestId, fingerprint };
    await failInsert("AuditLog", requestId, async () => send(actor, path + "/transfer", body).expect(500));
    const ids = jobs.map(job => job.id);
    expect(await second.task.count({ where: { tenantId, id: { in: ids }, assigneeId: owner } })).toBe(2);
    expect(await second.taskHistoryEvent.count({ where: { tenantId } })).toBe(0);
    expect(await second.auditLog.count({ where: {
      tenantId, action: { in: ["TASK_UPDATED", "PERSON_ABSENCE_TRANSFER"] },
    } })).toBe(0);
    expect((await list())[0].transfers).toEqual([]);
    const retry = await send(actor, path + "/transfer", body).expect(200);
    expect(retry.body).toMatchObject({ transferred: 2 });
    expect(await second.task.count({ where: { tenantId, id: { in: ids }, assigneeId: target } })).toBe(2);
    expect(await second.taskHistoryEvent.count({ where: { tenantId, eventType: "ASSIGNEE_CHANGED" } })).toBe(2);
  });

  it("zorunlu izin izi yazılamazsa dönem de geri alınır", async () => {
    const audit = app.get(AuditService);
    const failure = jest.spyOn(audit, "logInTransaction").mockRejectedValueOnce(new Error("test"));
    try {
      await send(actor, periods(), active()).expect(500);
      expect(await db.personAbsence.count({ where: { tenantId } })).toBe(0);
    } finally {
      failure.mockRestore();
    }
  });
});
