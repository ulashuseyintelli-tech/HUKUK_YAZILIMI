import { Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { OfficeApprovalService } from "../../office-approval/office-approval.service";
import { StaffService } from "../../staff/staff.service";
import { WorkScopePermissionService } from "../../work-scope-permission/work-scope-permission.service";
import { TaskReviewDecisionValue, TaskStatus } from "../dto/task.dto";
import { TaskAssignmentService } from "../task-assignment.service";
import { TaskService } from "../task.service";
import { proveTestIdentities } from "../../office-approval/__tests__/synthetic-tckn.fixture";

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Task assignment spec requires TEST_DATABASE_URL in CI.");
const describeDb = url ? describe : describe.skip;

describeDb("F04 — görev atama (tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(30_000);
  const tenantId = `test-f04-${randomUUID()}`;
  const options = { datasources: { db: { url } } };
  const db = new PrismaClient(options);
  const blocker = new PrismaClient(options);
  const prisma = db as PrismaService;
  const audit = new AuditService(prisma);
  const assignments = new TaskAssignmentService(audit);
  const tasks = new TaskService(prisma, new WorkScopePermissionService(prisma, audit), audit);
  let actor: string;
  const user = async (role: "ADMIN" | "USER" = "USER") =>
    (await db.user.create({ data: { tenantId, email: `${randomUUID()}@example.test`, name: "F04", surname: "Test", role } })).id;
  const read = (id: string) => db.task.findFirstOrThrow({ where: { tenantId, id } });
  const events = (taskId: string) => db.taskHistoryEvent.findMany({ where: { tenantId, taskId } });
  const logs = (entityId: string) => db.auditLog.findMany({ where: { tenantId, entityId, entityType: "TASK" } });

  beforeAll(async () => {
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    actor = await user("ADMIN");
  });

  afterAll(async () => {
    try {
      await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
      await db.auditLog.deleteMany({ where: { tenantId } });
      await db.task.deleteMany({ where: { tenantId } });
      await db.staffMember.deleteMany({ where: { tenantId } });
      await db.user.deleteMany({ where: { tenantId } });
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await Promise.all([db.$disconnect(), blocker.$disconnect()]);
    }
  });

  // Yalnız kendi bağlantımızı doğrudan veya zincir hâlinde bekleyen oturumları say.
  async function waitForBlock(tx: Prisma.TransactionClient, count: number, finished: () => boolean) {
    const deadline = Date.now() + 3000;
    while (!finished() && Date.now() < deadline) {
      const [row] = await tx.$queryRaw<Array<{ waiting: number }>>`
        WITH RECURSIVE queue(pid) AS (
          SELECT pg_backend_pid()
          UNION
          SELECT l.pid FROM pg_locks l JOIN queue q ON q.pid = ANY(pg_blocking_pids(l.pid)) WHERE NOT l.granted
        )
        SELECT count(*)::int - 1 AS waiting FROM queue`;
      if (row.waiting >= count) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return false;
  }

  // Erken sonuç ya da süre aşımı başarı sayılmaz. İlk kilidi bıraktıktan sonra ikinci işlemi de bekle.
  async function race<T>(first: (tx: Prisma.TransactionClient) => Promise<unknown>, second: () => Promise<T>, count = 1) {
    let result!: Promise<T>;
    let finished = false;
    let blocked = false;
    await blocker.$transaction(async tx => {
      await first(tx);
      result = second().finally(() => { finished = true; });
      result.catch(() => undefined); // Beklenen ret, commit sonrasında aşağıdaki await ile yeniden iletilir.
      blocked = await waitForBlock(tx, count, () => finished);
    }, { timeout: 10_000 });
    try {
      return await result;
    } finally {
      expect(blocked).toBe(true);
    }
  }

  it("oluşturma, hesabın kapanmasını bekler ve geçersiz atamayı geçmiş dahil hiç yazmaz", async () => {
    const assigneeId = await user();
    const title = "Hesap kapanırken";
    await expect(race(
      tx => tx.user.update({ where: { id: assigneeId }, data: { isActive: false } }),
      () => tasks.create(tenantId, actor, { title, assigneeId }),
    )).rejects.toMatchObject({ status: 400 });
    expect(await db.task.count({ where: { tenantId, title } })).toBe(0);
  });

  it("güncelleme, hesap hâlâ açık olsa da kapanan personel kartına atanmaz ve diğer alanları da değiştirmez", async () => {
    const assigneeId = await user();
    const card = await db.staffMember.create({ data: { tenantId, userId: assigneeId, firstName: "F04", lastName: "Test", staffType: "DIGER" } });
    const { id } = await tasks.create(tenantId, actor, { title: "İlk" });
    await expect(race(
      tx => tx.staffMember.update({ where: { id: card.id }, data: { isActive: false } }),
      () => tasks.update(tenantId, id, actor, { title: "Yeni", assigneeId }),
    )).rejects.toMatchObject({ status: 400 });
    expect(await read(id)).toMatchObject({ title: "İlk", assigneeId: null });
    expect(await events(id)).toMatchObject([{ eventType: "CREATED" }]);
    expect(await logs(id)).toHaveLength(1);
  });

  it("personel pasifleştirme ve atama aynı kilit sırasında ilerler, kapanan karta görev yazılmaz", async () => {
    const assigneeId = await user();
    const card = await db.staffMember.create({ data: { tenantId, userId: assigneeId, firstName: "F04", lastName: "Test", staffType: "DIGER" } });
    const { id } = await tasks.create(tenantId, actor, { title: "Ayrılış" });
    const staffDb = new PrismaClient(options);
    const staff = new StaffService(staffDb as PrismaService, audit, undefined,
      new OfficeApprovalService(staffDb as PrismaService, audit));
    let removal!: Promise<unknown>;
    let finished = false;
    try {
      await expect(race(async tx => {
        // User kilidi önünde önce gerçek pasifleştirme bekler. Kart kilidinde de atama kuyruğa girer.
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${assigneeId} FOR UPDATE`;
        removal = staff.remove(card.id, tenantId, { userId: actor, role: "ADMIN", requestId: randomUUID() })
          .finally(() => { finished = true; });
        removal.catch(() => undefined);
        expect(await waitForBlock(tx, 1, () => finished)).toBe(true);
      }, () => tasks.update(tenantId, id, actor, { assigneeId }), 2)).rejects.toMatchObject({ status: 400 });
      await removal;
      expect((await db.user.findUniqueOrThrow({ where: { id: assigneeId } })).isActive).toBe(false);
      expect((await db.staffMember.findUniqueOrThrow({ where: { id: card.id } })).isActive).toBe(false);
      expect((await read(id)).assigneeId).toBeNull();
      expect(await events(id)).toMatchObject([{ eventType: "CREATED" }]);
      expect(await logs(id)).toHaveLength(1);
    } finally {
      await staffDb.$disconnect();
    }
  });

  it("düzeltmeye iade, kapanan hesaba atamaz ve asıl yapan ile gerekçeyi korur", async () => {
    const doer = await user();
    await proveTestIdentities(db, tenantId, [actor, doer]);
    const { id } = await tasks.create(tenantId, actor, { title: "Kontrol", reviewRequired: true });
    await tasks.update(tenantId, id, doer, { status: TaskStatus.COMPLETED });
    const note = "Gözden geçir";
    await race(
      tx => tx.user.update({ where: { id: doer }, data: { isActive: false } }),
      () => tasks.review(tenantId, id, actor, { decision: TaskReviewDecisionValue.REQUEST_REVISION, note }),
    );
    expect(await read(id)).toMatchObject({
      assigneeId: null, reviewSubmittedByUserId: doer, reviewedByUserId: actor, reviewNote: note, reviewStatus: "REVISION_REQUESTED",
    });
    const history = await events(id);
    expect(history.filter(e => e.eventType === "ASSIGNEE_CHANGED")).toHaveLength(0);
    expect(history.filter(e => e.eventType === "REVIEW_REVISION_REQUESTED")).toMatchObject([{ reason: note }]);
  });

  it("hesap kilidinden önce eklenmiş pasif personel bağı, kartsız kullanıcı gibi değerlendirilmez", async () => {
    const assigneeId = await user();
    const title = "Kart eklenirken";
    await expect(race(
      tx => tx.staffMember.create({ data: { tenantId, userId: assigneeId, firstName: "F04", lastName: "Test", staffType: "DIGER", isActive: false } }),
      () => tasks.create(tenantId, actor, { title, assigneeId }),
    )).rejects.toMatchObject({ status: 400 });
    expect(await db.task.count({ where: { tenantId, title } })).toBe(0);
  });

  it("atayan hesabın eşzamanlı yetki kaybı yazımı durdurur", async () => {
    const creator = await user();
    const assigneeId = await user();
    const { id } = await tasks.create(tenantId, creator, { title: "Aktör" });
    await expect(race(
      tx => tx.user.update({ where: { id: creator }, data: { isActive: false } }),
      () => tasks.update(tenantId, id, creator, { assigneeId }),
    )).rejects.toMatchObject({ status: 403 });
    expect((await read(id)).assigneeId).toBeNull();
    expect(await events(id)).toMatchObject([{ eventType: "CREATED" }]);
    expect(await logs(id)).toHaveLength(1);
  });

  it("kilit altında işi yapan değişmişse eski kişiye iade etmez", async () => {
    const doer = await user();
    const other = await user();
    const { id } = await tasks.create(tenantId, actor, { title: "İade", reviewRequired: true });
    await tasks.update(tenantId, id, doer, { status: TaskStatus.COMPLETED });
    await expect(race(
      tx => tx.task.update({ where: { id }, data: { reviewSubmittedByUserId: other } }),
      () => tasks.review(tenantId, id, actor, { decision: TaskReviewDecisionValue.REQUEST_REVISION, note: "Düzelt" }),
    )).rejects.toMatchObject({ status: 409 });
    expect(await read(id)).toMatchObject({ reviewSubmittedByUserId: other, reviewStatus: "AWAITING", assigneeId: null, reviewedAt: null });
    expect(await events(id)).toHaveLength(3);
    expect(await logs(id)).toHaveLength(2);
  });

  it("havuzda ilk atama kazanır, açık null önkoşulunu yitiren 409 alır, eşleşen tekrar iz üretmez", async () => {
    const { id } = await tasks.create(tenantId, actor, { title: "Havuz" });
    const winner = await user();
    const other = await user();
    const input = {
      tenantId, actorUserId: actor, taskId: id, reason: "POOL" as const, reasonRef: "pool-1",
      expectedAssigneeId: null, nextAssigneeId: winner,
    };
    await expect(race(
      tx => assignments.assignInTx(tx, input),
      () => db.$transaction(tx => assignments.assignInTx(tx, { ...input, nextAssigneeId: other })),
    )).rejects.toMatchObject({ status: 409 });
    await expect(db.$transaction(tx => assignments.assignInTx(tx, { ...input, expectedAssigneeId: winner })))
      .resolves.toEqual({ changed: false });
    expect((await read(id)).assigneeId).toBe(winner);
    const changes = (await events(id)).filter(e => e.eventType === "ASSIGNEE_CHANGED");
    expect(changes).toMatchObject([{ fromValue: null, toValue: winner, actorUserId: actor }]);
    const updates = (await logs(id)).filter(e => e.action === "TASK_UPDATED");
    expect(updates).toMatchObject([{
      userId: actor, correlationId: changes[0].correlationId, metadata: { assignmentReason: "POOL", reasonRef: input.reasonRef },
    }]);
  });

  it.each(["TaskHistoryEvent", "AuditLog"])("devirde %s hatası bütünüyle geri alır, sonraki deneme tek atama üretir", async model => {
    const assigneeId = await user();
    const nextAssigneeId = await user();
    const { id } = await tasks.create(tenantId, actor, { title: "Devir", assigneeId });
    const input = {
      tenantId, actorUserId: actor, taskId: id, reason: "OFFBOARDING" as const, reasonRef: "transfer-1",
      expectedAssigneeId: assigneeId, nextAssigneeId,
    };
    // Hata yalnız bu istemcide, gerçek yazım yapıldıktan sonra oluşur.
    const fault = new PrismaClient(options);
    fault.$use(async (params, next) => {
      const result = await next(params);
      if (params.model === model && (params.action === "create" || params.action === "createMany")) {
        throw new Error("Sentetik yazma hatası");
      }
      return result;
    });
    try {
      await expect(fault.$transaction(tx => assignments.assignInTx(tx, input))).rejects.toThrow("Sentetik yazma hatası");
    } finally {
      await fault.$disconnect();
    }
    expect((await read(id)).assigneeId).toBe(assigneeId);
    expect(await events(id)).toMatchObject([{ eventType: "CREATED", details: { assigneeId } }]);
    expect(await logs(id)).toHaveLength(1);

    await expect(db.$transaction(tx => assignments.assignInTx(tx, input))).resolves.toEqual({ changed: true });
    expect((await read(id)).assigneeId).toBe(nextAssigneeId);
    expect((await events(id)).filter(e => e.eventType === "ASSIGNEE_CHANGED"))
      .toMatchObject([{ fromValue: assigneeId, toValue: nextAssigneeId }]);
    expect((await logs(id)).filter(e => e.action === "TASK_UPDATED"))
      .toMatchObject([{ metadata: { assignmentReason: "OFFBOARDING", reasonRef: input.reasonRef } }]);
  });
});