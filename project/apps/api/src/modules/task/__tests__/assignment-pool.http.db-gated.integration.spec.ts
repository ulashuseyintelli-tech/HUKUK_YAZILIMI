import { turkeyTodayAsUtcMidnight } from "../../../common/turkey-calendar";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { Test } from "@nestjs/testing";
import { Prisma, PrismaClient, UserRole } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditModule } from "../../audit/audit.module";
import { AuditService } from "../../audit/audit.service";
import { AuthService } from "../../auth/auth.service";
import { JwtStrategy } from "../../auth/strategies/jwt.strategy";
import { StaffModule } from "../../staff/staff.module";
import { StaffService } from "../../staff/staff.service";
import { TASK_VIEW_SCOPE_FLAG } from "../task-view-scope";
import * as policy from "../../office-approval/approval-delegation-policy";
import { TaskAssignmentService } from "../task-assignment.service";
import { TaskModule } from "../task.module";

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Assignment pool HTTP spec requires TEST_DATABASE_URL in CI.");
const describeDb = url ? describe : describe.skip;

describeDb("F05 — görev dağıtım havuzları (JWT, HTTP, PostgreSQL)", () => {
  jest.setTimeout(60_000);
  const options = { datasources: { db: { url } } };
  const db = new PrismaClient(options);
  const blocker = new PrismaClient(options);
  const tenantId = `test-f05-pool-${randomUUID()}`;
  const other = `test-f05-other-${randomUUID()}`;
  const tenants = { tenantId: { in: [tenantId, other] } };
  const oldScope = process.env[TASK_VIEW_SCOPE_FLAG];
  const pools = "/assignment-pools";
  let app: INestApplication;
  let jwt: JwtService;
  let audit: AuditService;
  let admin: string, user: string, viewer: string, outside: string;
  let a: string, b: string, c: string;

  async function account(role: UserRole, tckn: string | null, tenant = tenantId, staff = false) {
    const { id } = await db.user.create({
      data: { tenantId: tenant, email: `${randomUUID()}@example.test`, name: "F05", surname: "Test", role },
    });
    if (tckn !== null) {
      const office = await db.office.findUniqueOrThrow({ where: { tenantId: tenant } });
      const person = { tenantId: tenant, userId: id, officeId: office.id, tckn };
      if (staff) {
        await db.staffMember.create({ data: { ...person, firstName: "F05", lastName: "Test", staffType: "DIGER" } });
      } else {
        await db.lawyer.create({ data: { ...person, name: "F05", surname: "Test" } });
      }
    }
    return id;
  }

  beforeAll(async () => {
    process.env[TASK_VIEW_SCOPE_FLAG] = "true";
    const secret = randomUUID();
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, validate: () => ({ JWT_SECRET: secret }) }),
        PassportModule.register({ defaultStrategy: "jwt" }), JwtModule.register({ secret }),
        AuditModule, TaskModule, StaffModule,
      ],
      providers: [AuthService, JwtStrategy],
    }).overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, "127.0.0.1");
    jwt = module.get(JwtService);
    audit = module.get(AuditService);
    for (const id of tenants.tenantId.in) {
      await db.tenant.create({ data: { id, name: id, slug: id } });
      await db.office.create({ data: { tenantId: id, name: "F05 Test", opEmailEnabled: false, opSmsEnabled: false } });
    }
    admin = await account("ADMIN", "10000000146");
    user = await account("USER", "20000000046");
    viewer = await account("VIEWER", "10000000382");
    outside = await account("ADMIN", "10000000146", other);
    a = await account("USER", "30000000014");
    b = await account("USER", "40000000082", tenantId, true);
    c = await account("USER", "50000000050");
  });

  afterAll(async () => {
    try {
      if (oldScope === undefined) delete process.env[TASK_VIEW_SCOPE_FLAG];
      else process.env[TASK_VIEW_SCOPE_FLAG] = oldScope;
      await app?.close();
      await db.taskHistoryEvent.deleteMany({ where: tenants });
      await db.auditLog.deleteMany({ where: tenants });
      await db.task.deleteMany({ where: tenants });
      await db.case.deleteMany({ where: tenants });
      await db.assignmentPool.updateMany({ where: tenants, data: { lastMemberId: null } });
      await db.assignmentPoolMember.deleteMany({ where: tenants });
      await db.assignmentPool.deleteMany({ where: tenants });
      await db.staffMember.deleteMany({ where: tenants });
      await db.lawyer.deleteMany({ where: tenants });
      await db.user.deleteMany({ where: tenants });
      await db.office.deleteMany({ where: tenants });
      await db.tenant.deleteMany({ where: { id: tenants.tenantId } });
    } finally {
      await Promise.all([db.$disconnect(), blocker.$disconnect()]);
    }
  });

  const bearer = (sub: string) => `Bearer ${jwt.sign({ sub, tokenVersion: 0 }, { expiresIn: "10m" })}`;
  const get = (id: string, path = pools) => request(app.getHttpServer()).get(path).set("Authorization", bearer(id));
  const post = (id: string, path: string, body: object) =>
    request(app.getHttpServer()).post(path).set("Authorization", bearer(id)).send(body);
  type Pool = { selectionRevision?: string; id: string; name: string; memberUserIds: string[]; version: number; isActive: boolean };
  const draft = (memberUserIds: string[]) => ({ name: `Test ${randomUUID()}`, memberUserIds, idempotencyKey: randomUUID() });
  async function createPool(members: string[], actor = admin): Promise<Pool> {
    const data = draft(members);
    const result = await post(actor, pools, data).expect(201);
    expect(result.body).toMatchObject({ success: true, data: { id: expect.any(String), name: data.name,
      memberUserIds: members, isActive: true, version: 1 } });
    return result.body.data;
  }

  const change = (pool: Pool, memberUserIds: string[], actor = admin, isActive = true, idempotencyKey = randomUUID()) =>
    request(app.getHttpServer()).put(`${pools}/${pool.id}`).set("Authorization", bearer(actor))
      .send({ name: pool.name, selectionRevision: pool.selectionRevision, version: pool.version, isActive, memberUserIds, idempotencyKey });
  const path = (taskId: string) => `/tasks/${taskId}/assign-from-pool`;
  const assign = (taskId: string, poolId: string, actor = admin, idempotencyKey = randomUUID()) =>
    post(actor, path(taskId), { poolId, idempotencyKey });
  const operation = (key: string, actor = admin) => get(actor, `${pools}/operations/${key}`);
  const task = async (data: Partial<Prisma.TaskUncheckedCreateInput> = {}) =>
    (await db.task.create({ data: { tenantId, createdById: admin, title: "F05 Test", ...data } })).id;
  const read = (id: string) => db.task.findFirstOrThrow({ where: { tenantId, id } });
  const cursor = async (pool: Pool) => (await db.assignmentPool.findFirstOrThrow({
    where: { tenantId, id: pool.id }, include: { lastMember: true },
  })).lastMember?.userId ?? null;

  async function expectAssignment(taskId: string, pool: Pool, assigneeId: string, actor = admin) {
    expect((await read(taskId)).assigneeId).toBe(assigneeId);
    const events = await db.taskHistoryEvent.findMany({ where: { tenantId, taskId } });
    expect(events).toMatchObject([{ actorUserId: actor, eventType: "ASSIGNEE_CHANGED", fromValue: null, toValue: assigneeId }]);
    const logs = await db.auditLog.findMany({ where: { tenantId, entityId: taskId, action: "TASK_UPDATED" } });
    expect(logs).toMatchObject([{ userId: actor, correlationId: events[0].correlationId,
      metadata: { assignmentReason: "POOL", reasonRef: pool.id } }]);
    const receipts = await db.auditLog.findMany({ where: { tenantId, entityId: pool.id, action: "TASK_POOL_ASSIGNED",
      metadata: { path: ["result", "taskId"], equals: taskId } } });
    expect(receipts).toMatchObject([{ userId: actor, entityType: "ASSIGNMENT_POOL",
      metadata: { operation: "ASSIGN", assignmentEventCount: 1, result: { poolId: pool.id, taskId, assigneeId } } }]);
  }

  async function expectUntouched(taskId: string, previousAssignee: string | null = null) {
    expect((await read(taskId)).assigneeId).toBe(previousAssignee);
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId } })).toBe(0);
    expect(await db.auditLog.count({ where: { tenantId, entityId: taskId, action: "TASK_UPDATED" } })).toBe(0);
  }

  it("JWT zorunlu, yönetim ve kişi seçimi yalnız yöneticiye açık", async () => {
    await request(app.getHttpServer()).get(pools).expect(401);
    await get(admin).expect(200);
    await get(user, pools + "/candidates").expect(403);
    await get(viewer).expect(403);
    await post(user, pools, draft([a])).expect(403);
    const inactive = await account("USER", null);
    await db.user.update({ where: { id: inactive }, data: { isActive: false } });
    await get(inactive).expect(401);
    const candidates = await get(admin, pools + "/candidates").expect(200);
    const ids = candidates.body.data.map((row: { userId: string }) => row.userId);
    expect(ids).toEqual(expect.arrayContaining([a, b, c]));
    expect(ids).not.toContain(outside);
    expect(ids).not.toContain(inactive);
    expect(ids).not.toContain(viewer);
    expect(candidates.text).not.toMatch(/tckn|proof|passwordHash|tokenVersion|@example\.test/i);
  });

  it("yönetim tekrarı tek sonuç üretir, sürüm ve anahtar uyuşmazlığı üyeleri değiştirmez", async () => {
    const input = draft([a, b]);
    const first = await post(admin, pools, input).expect(201);
    const pool: Pool = first.body.data;
    expect((await post(admin, pools, input).expect(201)).body).toEqual(first.body);
    await post(admin, pools, { ...input, memberUserIds: [b, a] }).expect(409);
    await change(pool, [c], user).expect(403);
    await change(pool, [c], viewer).expect(403);
    await change(pool, [outside], outside).expect(404);
    const key = randomUUID();
    const updated = await change(pool, [b, c], admin, true, key).expect(200);
    expect(updated.body.data).toMatchObject({ id: pool.id, memberUserIds: [b, c], version: 2 });
    expect((await change(pool, [b, c], admin, true, key).expect(200)).body).toEqual(updated.body);
    await change(pool, [b, a], admin, true, key).expect(409);
    await change(pool, [a]).expect(409);
    expect(await db.assignmentPool.count({ where: { tenantId, name: input.name } })).toBe(1);
    const rows = await db.assignmentPoolMember.findMany({
      where: { tenantId, poolId: pool.id, isActive: true }, orderBy: { position: "asc" },
    });
    expect(rows.map(member => member.userId)).toEqual([b, c]);
  });

  it("çalışana yalnız etkin havuzun kimliği ve adı döner, başka büro her iki listeden dışlanır", async () => {
    const enabled = await createPool([a]);
    const disabled = await createPool([b]);
    const foreign = await createPool([outside], outside);
    await change(disabled, [b], admin, false).expect(200);
    const list = (await get(user).expect(200)).body.data as Pool[];
    expect(list.find(pool => pool.id === enabled.id)).toEqual({ id: enabled.id, name: enabled.name });
    expect(list.map(pool => pool.id)).not.toContain(disabled.id);
    expect(list.map(pool => pool.id)).not.toContain(foreign.id);
    const managed = (await get(admin).expect(200)).body.data as Pool[];
    expect(managed.find(pool => pool.id === disabled.id)).toMatchObject({ isActive: false, memberUserIds: [b] });
    expect(managed.map(pool => pool.id)).not.toContain(foreign.id);
    const taskId = await task();
    await assign(taskId, foreign.id).expect(404);
    await assign(taskId, disabled.id).expect(404);
    await assign(taskId, foreign.id, outside).expect(404);
    await expectUntouched(taskId);
  });

  it("eksik veya çift kart, yabancı kişi, kapalı hesap ve yinelenen üyelik kabul edilmez", async () => {
    const noCard = await account("USER", null);
    const both = await account("USER", "60000000028");
    const closed = await account("USER", "70000000096");
    const office = await db.office.findUniqueOrThrow({ where: { tenantId } });
    await db.staffMember.create({ data: { tenantId, userId: both, officeId: office.id,
      firstName: "F05", lastName: "Test", staffType: "DIGER", tckn: "60000000028" } });
    await db.user.update({ where: { id: closed }, data: { isActive: false } });
    const pool = await createPool([a]);
    for (const id of [outside, randomUUID()]) {
      await post(admin, pools, draft([a, id])).expect(404);
      await change(pool, [a, id]).expect(404);
    }
    for (const id of [noCard, both, closed, viewer, a]) {
      await post(admin, pools, draft([a, id])).expect(400);
      await change(pool, [a, id]).expect(400);
    }
    expect(await db.assignmentPoolMember.count({ where: { tenantId, poolId: pool.id } })).toBe(1);
  });

  it("atayanı, büroyu, üyeyi veya kaynağı istemci seçemez, VIEWER yazamaz", async () => {
    const pool = await createPool([a]);
    const taskId = await task();
    await request(app.getHttpServer()).post(path(taskId)).send({ poolId: pool.id, idempotencyKey: randomUUID() }).expect(401);
    await assign(taskId, pool.id, viewer).expect(403);
    for (const extra of [{ tenantId: other }, { actorUserId: user }, { nextAssigneeId: c }, { reason: "OFFBOARDING" },
      { reasonRef: other }, { expectedAssigneeId: null }, { idempotencyKey: "invalid" }]) {
      await post(admin, path(taskId), { poolId: pool.id, idempotencyKey: randomUUID(), ...extra }).expect(400);
    }
    await expectUntouched(taskId);
    expect(await cursor(pool)).toBeNull();
  });

  it("görev kapsamı rolü de sınırlar, oluşturan USER kendi açık görevini atayabilir", async () => {
    const pool = await createPool([b]);
    const file = await db.case.create({ data: { tenantId, fileNumber: randomUUID(), type: "GENERAL_EXECUTION" } });
    const hidden = await task({ caseId: file.id, createdById: c });
    await assign(hidden, pool.id, user).expect(404);
    await assign(hidden, pool.id, admin).expect(404);
    await expectUntouched(hidden);
    const own = await task({ createdById: user, reviewStatus: null });
    const response = await assign(own, pool.id, user).expect(201);
    expect(response.body).toEqual({ success: true, data: { poolId: pool.id, taskId: own, assigneeId: b } });
    await expectAssignment(own, pool, b, user);
  });

  it("dolu, kapalı veya kontroldeki görev değişmez, sırada kayıp olmaz", async () => {
    const pool = await createPool([a]);
    const inputs: Partial<Prisma.TaskUncheckedCreateInput>[] = [
      { assigneeId: b }, { assigneeId: a }, { status: "CANCELLED" }, { status: "COMPLETED" },
      { status: "IN_PROGRESS", reviewRequired: true, reviewStatus: "AWAITING", reviewSubmittedByUserId: c },
    ];
    for (const input of inputs) {
      const id = await task(input);
      await assign(id, pool.id).expect(409);
      await expectUntouched(id, input.assigneeId);
    }
    expect(await cursor(pool)).toBeNull();
  });

  it("dosya bağı kalkınca anahtarla tekrar veya işlem sorgusu eski başarıyı göstermez", async () => {
    const pool = await createPool([a]);
    const file = await db.case.create({ data: { tenantId, fileNumber: randomUUID(), type: "GENERAL_EXECUTION" } });
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId, userId: user } });
    const link = await db.caseLawyer.create({ data: { caseId: file.id, lawyerId: lawyer.id } });
    const id = await task({ caseId: file.id });
    const key = randomUUID();
    await assign(id, pool.id, user, key).expect(201);
    await operation(key, user).expect(200);
    await db.caseLawyer.delete({ where: { id: link.id } });
    await operation(key, user).expect(404);
    await assign(id, pool.id, user, key).expect(404);
    await expectAssignment(id, pool, a, user);
    expect(await db.caseLawyer.count({ where: { caseId: file.id } })).toBe(0);
  });

  it("NULL kontrol durumunda ilk üç üyeyi seçilen sırayla dolaşır, otomatik görev kendiliğinden atanmaz", async () => {
    const system = await task({ createdById: null, dedupeKey: randomUUID() });
    const pool = await createPool([c, b, a]);
    for (const assigneeId of [c, b, a, c, b, a, c]) {
      const taskId = await task({ status: "IN_PROGRESS", reviewStatus: null });
      const response = await assign(taskId, pool.id).expect(201);
      expect(response.body.data).toEqual({ taskId, poolId: pool.id, assigneeId });
      await expectAssignment(taskId, pool, assigneeId);
    }
    expect(await cursor(pool)).toBe(c);
    await expectUntouched(system);
  });

  it("son üye çıkarıldığında eski ardılı, sıra değiştiğinde yeni ardılı seçer", async () => {
    const pool = await createPool([a, b, c]);
    const next = async () => (await assign(await task(), pool.id).expect(201)).body.data.assigneeId;
    expect(await next()).toBe(a);
    expect(await next()).toBe(b);
    const updated = await change(pool, [a, c]).expect(200);
    expect(await next()).toBe(c);
    await change(updated.body.data, [a, c, b]).expect(200);
    expect(await next()).toBe(b);
    expect(await next()).toBe(a);
  });

  it("bağımsız kontrolcüyü ortadan kaldıran aynı kişinin diğer hesabını atlar", async () => {
    const samePerson = await account("USER", "10000000146", tenantId, true);
    const pool = await createPool([samePerson, b]);
    const taskId = await task({ reviewRequired: true });
    await assign(taskId, pool.id).expect(201);
    await expectAssignment(taskId, pool, b);
    expect(await read(taskId)).toMatchObject({ reviewRequired: true, reviewStatus: null, reviewSubmittedByUserId: null });
    const single = await createPool([samePerson]);
    const blocked = await task({ reviewRequired: true });
    const conflict = await assign(blocked, single.id).expect(409);
    expect(conflict.body.code).toBe("NO_ELIGIBLE_MEMBER");
    expect(conflict.body.skipped).toEqual([{ userId: samePerson, reason: "NO_INDEPENDENT_REVIEWER" }]);
    await expectUntouched(blocked);
    expect(await cursor(single)).toBeNull();
  });

  it("üyesiz havuz ve uygun kimse kalmayan havuz 409 döner, nedenleri yalnız yönetici görür", async () => {
    const empty = await createPool([]);
    const taskId = await task();
    const result = await assign(taskId, empty.id).expect(409);
    expect(result.body).toMatchObject({ code: "NO_ELIGIBLE_MEMBER", skipped: [] });
    const target = await account("USER", "80000000064");
    const pool = await createPool([target]);
    await assign(taskId, pool.id).expect(201);
    await db.user.update({ where: { id: target }, data: { isActive: false } });
    const mine = await task({ createdById: user });
    const theirs = await task();
    const masked = await assign(mine, pool.id, user).expect(409);
    expect(masked.body.code).toBe("NO_ELIGIBLE_MEMBER");
    expect(masked.body.skipped).toEqual([{ reason: "UNAVAILABLE" }]);
    expect(masked.text).not.toContain(target);
    const full = await assign(theirs, pool.id).expect(409);
    expect(full.body.code).toBe("NO_ELIGIBLE_MEMBER");
    expect(full.body.skipped).toEqual([{ userId: target, reason: "INACTIVE" }]);
    expect(full.text).not.toMatch(/tckn|proof|leaveId|startsAt|endsAt|@example\.test/i);
    await expectUntouched(mine);
    await expectUntouched(theirs);
    expect(await cursor(pool)).toBe(target);
  });

  it("görev ve havuz anahtara bağlı, sonraki atamadan sonra tekrar ilk sonucu ve aynı sırayı korur", async () => {
    const pool = await createPool([a, b, c]);
    const different = await createPool([c]);
    const id = await task(), second = await task();
    const key = randomUUID();
    const original = await assign(id, pool.id, admin, key).expect(201);
    await assign(second, pool.id).expect(201);
    expect((await assign(id, pool.id, admin, key).expect(201)).body).toEqual(original.body);
    await assign(second, pool.id, admin, key).expect(409);
    await assign(id, different.id, admin, key).expect(409);
    expect((await operation(key).expect(200)).body).toEqual({ success: true, data: { operation: "ASSIGN", result: original.body.data } });
    await operation(key, outside).expect(404);
    await operation(key, user).expect(404);
    await expectAssignment(id, pool, a);
    await expectAssignment(second, pool, b);
    expect(await cursor(pool)).toBe(b);
    expect(await cursor(different)).toBeNull();
  });

  it("kartı bağlı olsa da geçerli kimlik kanıtı olmayan kişiyi bağımsız kontrol hesabına katmaz", async () => {
    const unproven = await account("USER", "");
    const pool = await createPool([unproven, b]);
    const taskId = await task({ reviewRequired: true });
    await assign(taskId, pool.id).expect(201);
    await expectAssignment(taskId, pool, b);
  });

  // Gerçek kilit kuyruğunu yalnız bu işlemden başlayarak izle. Sabit süre beklemek yarış kanıtı değildir.
  async function waitForLock(tx: Prisma.TransactionClient, expected: number) {
    const deadline = Date.now() + 5_000;
    do {
      const [row] = await tx.$queryRaw<Array<{ waiting: number }>>`
        WITH RECURSIVE queue(pid) AS (
          SELECT pg_backend_pid()
          UNION
          SELECT l.pid FROM pg_locks l JOIN queue q ON q.pid = ANY(pg_blocking_pids(l.pid)) WHERE NOT l.granted
        )
        SELECT count(*)::int - 1 AS waiting FROM queue`;
      if (row.waiting >= expected) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    return false;
  }

  async function race(
    lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
    calls: Array<() => request.Test>,
  ) {
    const pending: Array<Promise<request.Response>> = [];
    let queued = true;
    await blocker.$transaction(async tx => {
      await lock(tx);
      for (const call of calls) {
        pending.push(call().then(response => response));
        if (!(await waitForLock(tx, pending.length))) {
          queued = false;
          break;
        }
      }
    }, { timeout: 15_000 });
    const responses = await Promise.all(pending);
    expect(queued).toBe(true);
    return responses;
  }

  const holdPool = (pool: Pool) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT "id" FROM "AssignmentPool" WHERE "tenantId" = ${tenantId} AND "id" = ${pool.id} FOR UPDATE`;

  it("izin bittiği gün eski aday listesiyle ilk üyeyi atlamaz", async () => {
    const pool = await createPool([a, b]);
    const id = await task();
    const key = randomUUID();
    const card = await db.lawyer.findFirstOrThrow({ where: { tenantId, userId: a } });
    const today = turkeyTodayAsUtcMidnight();
    const yesterday = new Date(today.getTime() - 86_400_000);
    const absence = await db.personAbsence.create({ data: {
      tenantId, lawyerId: card.id, createdById: admin, startsAt: yesterday, endsAt: today,
    } });
    const clock = jest.spyOn(policy, "decisionTime").mockResolvedValueOnce(yesterday).mockResolvedValue(today);
    try {
      const [result] = await race(
        tx => tx.$queryRaw`SELECT "id" FROM "Task" WHERE "tenantId" = ${tenantId} AND id = ${id} FOR UPDATE`,
        [() => assign(id, pool.id, admin, key)],
      );
      expect(result.status).toBe(409);
      await expectUntouched(id);
      expect(await cursor(pool)).toBeNull();
      await assign(id, pool.id, admin, key).expect(201);
      await expectAssignment(id, pool, a);
    } finally {
      clock.mockRestore();
      await db.personAbsence.delete({ where: { id: absence.id, tenantId } });
    }
  });

  it.each([0, 1])("İstanbul günü değişirse sıra korunur ve anahtar kullanılabilir (atama çağrısı: %i)", async writes => {
    const pool = await createPool([a, b]);
    const id = await task();
    const key = randomUUID();
    const before = new Date("2026-12-01T20:59:59.999Z");
    const clock = jest.spyOn(policy, "decisionTime").mockResolvedValueOnce(before);
    if (writes) clock.mockResolvedValueOnce(before);
    clock.mockResolvedValue(new Date("2026-12-01T21:00:00.000Z"));
    const assignment = jest.spyOn(app.get(TaskAssignmentService), "assignInTx");
    try {
      const [result] = await race(
        tx => tx.$queryRaw`SELECT "id" FROM "Task" WHERE "tenantId" = ${tenantId} AND id = ${id} FOR UPDATE`,
        [() => assign(id, pool.id, admin, key)],
      );
      expect(result.status).toBe(409);
      expect(assignment).toHaveBeenCalledTimes(writes);
      await expectUntouched(id);
      expect(await cursor(pool)).toBeNull();
      await operation(key).expect(404);
    } finally {
      assignment.mockRestore();
      clock.mockRestore();
    }
    await assign(id, pool.id, admin, key).expect(201);
    await expectAssignment(id, pool, a);
  });

  it("bekleyen havuz işleminin kanıtı önce biten elle kaldırmadan sonra yazılır", async () => {
    const pool = await createPool([b]);
    const taskId = await task({ assigneeId: c });
    let pending: Promise<request.Response> | undefined;
    await blocker.$transaction(async tx => {
      await holdPool(pool)(tx);
      pending = assign(taskId, pool.id).then(response => response);
      expect(await waitForLock(tx, 1)).toBe(true);
      await request(app.getHttpServer()).put("/tasks/" + taskId)
        .set("Authorization", bearer(admin)).send({ assigneeId: null }).expect(200);
    }, { timeout: 15_000 });
    expect((await pending)?.status).toBe(201);
    expect((await read(taskId)).assigneeId).toBe(b);
    const changes = await db.taskHistoryEvent.findMany({
      where: { tenantId, taskId, eventType: "ASSIGNEE_CHANGED" }, orderBy: { createdAt: "desc" },
    });
    expect(changes).toHaveLength(2);
    expect(changes.map(change => change.toValue)).toEqual(expect.arrayContaining([null, b]));
    const receipt = await db.auditLog.findFirstOrThrow({ where: {
      tenantId, entityId: pool.id, action: "TASK_POOL_ASSIGNED",
    } });
    expect(receipt.metadata).toMatchObject({ assignmentEventCount: 2, result: { taskId, assigneeId: b } });
  });

  it("20 eşzamanlı görevde sıra kaybı, çift atama veya kısmi iz yok", async () => {
    const pool = await createPool([b, c, a]);
    const tasks = await Promise.all(Array.from({ length: 20 }, () => task()));
    const responses = await Promise.all(tasks.map(id => assign(id, pool.id)));
    expect(responses.map(row => row.status)).toEqual(Array(20).fill(201));
    const assigned = responses.map(row => row.body.data.assigneeId);
    expect([b, c, a].map(id => assigned.filter(value => value === id).length)).toEqual([7, 7, 6]);
    expect(await cursor(pool)).toBe(c);
    for (const [index, id] of tasks.entries()) {
      expect(responses[index].body.data).toEqual({ taskId: id, poolId: pool.id, assigneeId: assigned[index] });
      await expectAssignment(id, pool, assigned[index]);
    }
  });

  it("iki farklı anahtar aynı görev için yarıştığında tek atama ve tek sıra hareketi oluşur", async () => {
    const pool = await createPool([c, b]);
    const id = await task();
    const results = await race(holdPool(pool), [() => assign(id, pool.id), () => assign(id, pool.id)]);
    expect(results.map(row => row.status).sort()).toEqual([201, 409]);
    await expectAssignment(id, pool, c);
    expect(await cursor(pool)).toBe(c);
    const next = await assign(await task(), pool.id).expect(201);
    expect(next.body.data.assigneeId).toBe(b);
  });

  it("aynı anahtarla yarışan iki istek aynı sonucu okur", async () => {
    const pool = await createPool([b, a]);
    const id = await task();
    const key = randomUUID();
    const retry = () => assign(id, pool.id, admin, key);
    const [first, second] = await race(holdPool(pool), [retry, retry]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.body).toEqual(second.body);
    await expectAssignment(id, pool, b);
    expect(await cursor(pool)).toBe(b);
  });

  it("kilidi bekleyen atama, öndeki yönetim işleminin çıkardığı kişi yerine yeni üyeyi seçer", async () => {
    const pool = await createPool([a]);
    const id = await task();
    const [edit, assignment] = await race(holdPool(pool), [() => change(pool, [b]), () => assign(id, pool.id)]);
    expect([edit.status, assignment.status]).toEqual([200, 201]);
    await expectAssignment(id, pool, b);
    expect(await cursor(pool)).toBe(b);
  });

  it("hesap pasifleştirmesi bitince kilit altında tekrar okur ve sıradaki uygun kişiye geçer", async () => {
    const closing = await account("USER", "90000000032");
    const pool = await createPool([closing, b]);
    const id = await task();
    const [result] = await race(
      tx => tx.user.update({ where: { id: closing }, data: { isActive: false } }),
      [() => assign(id, pool.id)],
    );
    expect(result.status).toBe(201);
    await expectAssignment(id, pool, b);
    expect(await cursor(pool)).toBe(b);
  });

  it("yeni görev ilk işlemde yazılırken havuzu bekleyen istek yalnız kesinleşen görevi atar", async () => {
    const pool = await createPool([c]);
    const id = randomUUID();
    const [result] = await race(async tx => {
      await holdPool(pool)(tx);
      await tx.task.create({ data: { id, tenantId, createdById: admin, title: "Yeni görev" } });
    }, [() => assign(id, pool.id)]);
    expect(result.status).toBe(201);
    await expectAssignment(id, pool, c);
  });

  it("aktif oturumun yazma yetkisi kilit sırasında kalkınca görevi ve sırayı korur", async () => {
    const actor = await account("USER", "10000000450");
    const pool = await createPool([a]);
    const id = await task({ createdById: actor });
    const [result] = await race(
      tx => tx.user.update({ where: { id: actor }, data: { role: "VIEWER" } }),
      [() => assign(id, pool.id, actor)],
    );
    expect(result.status).toBe(403);
    await expectUntouched(id);
    expect(await cursor(pool)).toBeNull();
  });

  it("aynı anda elle atanmış görevi devralmaz", async () => {
    const pool = await createPool([a]);
    const id = await task();
    const [result] = await race(
      tx => tx.task.update({ where: { id }, data: { assigneeId: c } }),
      [() => assign(id, pool.id)],
    );
    expect(result.status).toBe(409);
    await expectUntouched(id, c);
    expect(await cursor(pool)).toBeNull();
  });

  it.each(["inactive", "double", "foreign"])("geçersiz aktör bağlantısı (%s) eski sonuçlara ve yönetime erişemez", async fault => {
    const actor = await account("ADMIN", "10000000382");
    const body = draft([b]);
    const pool = (await post(actor, pools, body).expect(201)).body.data;
    const id = await task({ createdById: actor });
    const key = randomUUID();
    await assign(id, pool.id, actor, key).expect(201);
    await operation(body.idempotencyKey, actor).expect(200);
    await operation(key, actor).expect(200);
    if (fault === "double") {
      await db.staffMember.create({ data: { tenantId, firstName: "F05", lastName: "Test", userId: actor, staffType: "DIGER" } });
    } else {
      const data = fault === "foreign" ? { tenantId: other } : { isActive: false };
      await db.lawyer.update({ where: { userId: actor }, data });
    }
    await get(actor).expect(403);
    await get(actor, pools + "/candidates").expect(403);
    await operation(randomUUID(), actor).expect(403);
    await operation(body.idempotencyKey, actor).expect(403);
    await operation(key, actor).expect(403);
    await post(actor, pools, body).expect(403);
    await assign(id, pool.id, actor, key).expect(403);
    await expectAssignment(id, pool, b, actor);
  });

  it("kartı olmayan etkin ADMIN büro yönetimine ve kendi sonucuna erişebilir", async () => {
    const actor = await account("ADMIN", null);
    const body = draft([b]);
    const saved = await post(actor, pools, body).expect(201);
    await get(actor).expect(200);
    await get(actor, pools + "/candidates").expect(200);
    await operation(body.idempotencyKey, actor).expect(200);
    expect((await post(actor, pools, body).expect(201)).body).toEqual(saved.body);
  });

  it("açık hesaba bağlı pasif kart atama veya yönetim yetkisi sağlamaz", async () => {
    const actor = await account("ADMIN", "10000000382");
    const pool = await createPool([a]);
    const id = await task({ createdById: actor });
    await db.lawyer.update({ where: { userId: actor }, data: { isActive: false } });
    await assign(id, pool.id, actor).expect(403);
    await change(pool, [a, b], actor).expect(403);
    await post(actor, pools, draft([a])).expect(403);
    await expectUntouched(id);
    expect(await cursor(pool)).toBeNull();
  });

  it("etkin saklanmış eski üyelik için güncel seçim kanıtı gerekir", async () => {
    const pool = await createPool([a]);
    await db.assignmentPoolMember.update({
      where: { tenantId_poolId_userId: { tenantId, poolId: pool.id, userId: a } }, data: { proof: "0".repeat(64) },
    });
    const current = (await get(admin).expect(200)).body.data.find((item: Pool) => item.id === pool.id);
    expect(current.memberUserIds).toEqual([]);
    expect(current.version).toBe(pool.version);
    expect(current.selectionRevision).toMatch(/^[0-9a-f]{64}$/);
    await change(pool, [a]).expect(409);
    await change({ ...current, selectionRevision: "0".repeat(64) }, [a]).expect(409);
    await change(current, [a]).expect(200);
  });

  it("personel kartı ve hesabı açılsa da ayrılan kişi ancak açık yönetici seçimiyle geri döner", async () => {
    const person = await account("USER", "10000000214", tenantId, true);
    await db.user.update({ where: { id: person }, data: { passwordHash: randomUUID() } });
    const card = await db.staffMember.findFirstOrThrow({ where: { tenantId, userId: person } });
    const pool = await createPool([person]);
    const staff = app.get(StaffService);
    const actor = () => ({ userId: admin, role: "ADMIN", requestId: randomUUID() });
    await staff.remove(card.id, tenantId, actor());
    await staff.reactivate(card.id, tenantId, {
      staffType: "DIGER", canCreateCase: false, canEditCase: false, canGenerateDocuments: false,
      canApproveDocuments: false, canSeeFinance: false, canApproveFinance: false,
      canPrepareCollectionDisposition: false, canSendNotifications: false, isDefaultForNewCases: false,
    }, actor());
    const review = await staff.reviewAccountReopen(card.id, tenantId, admin);
    if (!review.reviewFingerprint) throw new Error("Hesap açma incelemesi eksik");
    await staff.reopenAccount(card.id, tenantId, { reviewFingerprint: review.reviewFingerprint, keepGrantIds: [] }, actor());
    const taskId = await task();
    const blocked = await assign(taskId, pool.id).expect(409);
    expect(blocked.body.code).toBe("NO_ELIGIBLE_MEMBER");
    await expectUntouched(taskId);
    const current = (await get(admin).expect(200)).body.data.find((item: Pool) => item.id === pool.id);
    expect(current.memberUserIds).toEqual([]);
    // F04 bağlantısı eski üyeliği kapattığında liste sürümü artar. Önceki yazıcıda
    // etkin satırın dayanağı eskir ve aynı sürümde ayrıca seçim kanıtı gerekir.
    const member = await db.assignmentPoolMember.findUniqueOrThrow({
      where: { tenantId_poolId_userId: { tenantId, poolId: pool.id, userId: person } },
    });
    if (member.isActive) {
      expect(current.version).toBe(pool.version);
      expect(current.selectionRevision).toMatch(/^[0-9a-f]{64}$/);
    } else {
      expect(current.version).toBe(pool.version + 1);
      expect(current.selectionRevision).toBeUndefined();
    }
    await change({ ...pool, name: "eski liste" }, [person]).expect(409);
    await change({ ...current, selectionRevision: "0".repeat(64) }, [person]).expect(409);
    await assign(taskId, pool.id).expect(409);
    await expectUntouched(taskId);
    await change(current, [person]).expect(200);
    await assign(taskId, pool.id).expect(201);
    await expectAssignment(taskId, pool, person);
  });

  it.each(["TASK_UPDATED", "TASK_POOL_ASSIGNED"])("%s denetiminden sonra hata çıkarsa görev, geçmiş, sıra ve sonuç birlikte geri alınır", async action => {
    const pool = await createPool([a, b]);
    const taskId = await task();
    const key = randomUUID();
    const write = audit.logInTransaction.bind(audit);
    const fault = jest.spyOn(audit, "logInTransaction").mockImplementation(async (tx, input) => {
      await write(tx, input);
      if (input.action === action) throw new Error("F05 transaction fault");
    });
    try {
      await assign(taskId, pool.id, admin, key).expect(500);
      expect(fault.mock.calls.some(([, input]) => input.action === action)).toBe(true);
    } finally {
      fault.mockRestore();
    }
    await expectUntouched(taskId);
    expect(await cursor(pool)).toBeNull();
    await operation(key).expect(404);
    await assign(taskId, pool.id, admin, key).expect(201);
    await expectAssignment(taskId, pool, a);
  });
});
