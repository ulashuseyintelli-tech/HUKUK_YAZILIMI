import { PayoutApprovalPolicy } from "../../office-approval/client-payout-approval.policy";
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import type { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { OfficeApprovalService } from "../../office-approval/office-approval.service";
import { ResponsibleCandidatesService } from "../../case/responsible-candidates.service";
import { TaskAssignmentService } from "../../task/task-assignment.service";
import { CaseViewScopeService } from "../../case/case-view-scope.service";
import { WorkScopePermissionService } from "../../work-scope-permission/work-scope-permission.service";
import { OfficeLifecycleService } from "../office-lifecycle.service";

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Lifecycle concurrency tests require TEST_DATABASE_URL.");
const describeDb = url ? describe : describe.skip;

describeDb("F04 — iki PostgreSQL oturumunda ayrılış yarışları", () => {
  jest.setTimeout(30000);
  let db: PrismaClient, second: PrismaClient, api: OfficeLifecycleService;
  let tenantId: string, actorUserId: string, userId: string, cardId: string, next: string;
  const context = () => ({ tenantId, actorUserId, cardType: "STAFF" as const, cardId });
  const task = (client: Prisma.TransactionClient, caseId?: string) => client.task.create({
    data: { tenantId, caseId, title: randomUUID(), assigneeId: userId, createdById: actorUserId },
  });
  const transferCommand = async () => ({
    requestId: randomUUID(), fingerprint: (await api.openWork(context())).fingerprint,
    target: { cardType: "STAFF", cardId: next },
  });
  const stale = { status: "rejected", reason: { status: 409, response: { code: "OPEN_WORK_CHANGED" } } };

  beforeAll(() => {
    const single = new URL(url);
    single.searchParams.set("connection_limit", "1");
    const connection = () => new PrismaClient({ datasources: { db: { url: single.toString() } } });
    db = connection();
    second = connection();
    const prisma = second as PrismaService;
    const audit = new AuditService(prisma);
    const permission = new WorkScopePermissionService(prisma, audit);
    const view = new CaseViewScopeService(prisma, permission);
    api = new OfficeLifecycleService(prisma, new OfficeApprovalService(prisma, audit), audit,
      new TaskAssignmentService(audit, undefined, permission), new ResponsibleCandidatesService(prisma, audit, view),
      view, permission, new PayoutApprovalPolicy(prisma));
  });

  beforeEach(async () => {
    tenantId = "test-f04-race-" + randomUUID();
    await db.tenant.create({ data: { id: tenantId, name: "F04", slug: tenantId } });
    const officeId = (await db.office.create({ data: { tenantId, name: "F04" } })).id;
    const user = (role: "ADMIN" | "USER") => db.user.create({ data: {
      tenantId, role, email: randomUUID() + "@example.test", name: "F04", surname: "Test", passwordHash: "test-only",
    } });
    const staff = (uid: string) => db.staffMember.create({ data: {
      tenantId, userId: uid, officeId, firstName: "F04", lastName: "Test", staffType: "DIGER",
    } });
    actorUserId = (await user("ADMIN")).id;
    await db.lawyer.create({ data: {
      tenantId, userId: actorUserId, officeId, name: "Test", surname: "F04", lawyerRank: "PARTNER",
    } });
    userId = (await user("USER")).id;
    cardId = (await staff(userId)).id;
    next = (await staff((await user("USER")).id)).id;
  });

  afterEach(async () => {
    const where = { tenantId };
    await db.taskHistoryEvent.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.task.deleteMany({ where });
    await db.case.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: tenantId } });
  });

  afterAll(async () => { await Promise.all([db.$disconnect(), second.$disconnect()]); });

  // İkinci bağlantı tek oturuma sabit. İlk işlemi ancak ikinci oturumun gerçekten
  // bu işlemde beklediğini PostgreSQL doğruladığında commit et. Başarısız denemede
  // de temizliğe başlamadan önce bekleyen çağrının bittiğinden emin ol.
  async function race(change: (tx: Prisma.TransactionClient) => Promise<unknown>, call: () => Promise<unknown>, whileBlocked?: (tx: Prisma.TransactionClient) => Promise<void>) {
    const [{ pid }] = await second.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await db.$transaction(async tx => {
        await change(tx);
        pending = Promise.allSettled([call()]);
        const until = Date.now() + 5000;
        do {
          const [lock] = await tx.$queryRaw<{ blocked: boolean }[]>`
            SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid}::int)) AS blocked`;
          if (lock.blocked) return await whileBlocked?.(tx);
          await new Promise(resolve => setTimeout(resolve, 10));
        } while (Date.now() < until);
        throw new Error("İkinci PostgreSQL oturumu ilk işlemde beklemedi.");
      }, { timeout: 10000 });
    } finally {
      await pending;
    }
    if (!pending) throw new Error("İkinci çağrı başlamadı.");
    return (await pending)[0];
  }

  it("bekleyen dondurmanın makbuzu daha önce kilit altında tamamlanan dönüşten sonra gelir", async () => {
    await db.staffMember.update({ where: { id: cardId }, data: { userId: null } });
    const result = await race(
      tx => tx.$queryRaw`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId} FOR NO KEY UPDATE`,
      () => api.freezeAccess(context()),
      async tx => {
        await tx.staffMember.update({ where: { id: cardId }, data: { isActive: true } });
        const [clock] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
        await tx.auditLog.create({ data: {
          tenantId, action: "STAFF_REACTIVATE", entityType: "STAFF", entityId: cardId, userId: actorUserId,
          createdAt: clock.at, actorType: "USER", decisionResult: "SUCCESS",
        } });
      },
    );
    expect(result.status).toBe("fulfilled");
    expect(await api.openWork(context())).toMatchObject({ state: "NO_ACCOUNT", frozen: true });
  });

  async function unchangedWork(expected: number) {
    expect(await db.task.count({ where: { tenantId } })).toBe(expected);
    expect(await db.task.count({ where: { tenantId, assigneeId: userId } })).toBe(expected);
    expect(await db.taskHistoryEvent.count({ where: { tenantId } })).toBe(0);
    expect(await db.auditLog.count({ where: {
      tenantId, action: { in: ["OFFICE_WORK_TRANSFER", "OFFICE_DEPARTURE_COMPLETED"] },
    } })).toBe(0);
    expect(await db.staffMember.findUniqueOrThrow({ where: { tenantId, id: cardId } })).toMatchObject({ isActive: true });
  }

  it.each(["freezeAccess", "transfer", "complete"] as const)(
    "%s kilitte beklerken yetkisi kaldırılan aktör değişiklik yapamaz", async operation => {
      if (operation === "transfer") await task(db);
      if (operation !== "freezeAccess") await api.freezeAccess(context());
      const command = operation === "transfer" ? await transferCommand() : null;
      const account = () => db.user.findUniqueOrThrow({
        where: { tenantId, id: userId }, select: { isActive: true, tokenVersion: true },
      });
      const before = await account();
      const logs = await db.auditLog.count({ where: { tenantId } });
      const result = await race(
        tx => tx.user.update({ where: { id: actorUserId, tenantId }, data: { isActive: false } }),
        () => operation === "transfer" ? api.transfer(context(), command) : api[operation](context()),
      );
      expect(result).toMatchObject({ status: "rejected", reason: { status: 403 } });
      expect(await account()).toEqual(before);
      expect(await db.auditLog.count({ where: { tenantId } })).toBe(logs);
      await unchangedWork(operation === "transfer" ? 1 : 0);
    },
  );

  it("devir beklerken eklenen görev eski envanteri geçersiz kılar", async () => {
    await task(db);
    await api.freezeAccess(context());
    const command = await transferCommand();
    const result = await race(tx => task(tx), () => api.transfer(context(), command));
    expect(result).toMatchObject(stale);
    const updated = await api.openWork(context());
    expect(updated.fingerprint).not.toBe(command.fingerprint);
    expect(updated).toMatchObject({ state: "FROZEN", counts: { transfer: 2 } });
    await unchangedWork(2);
  });

  it("tamamlama beklerken ilk görevi eklenen kart kapatılamaz", async () => {
    await api.freezeAccess(context());
    const result = await race(tx => task(tx), () => api.complete(context()));
    expect(result).toMatchObject({ status: "rejected", reason: {
      status: 409, response: { code: "OPEN_WORK_REMAINS" },
    } });
    expect(await api.openWork(context())).toMatchObject({ state: "FROZEN", counts: { transfer: 1 } });
    await unchangedWork(1);
  });

  // Oluşturan boş olduğunda User FK kilidi yalnız ayrılan hesaptadır.
  const externalTask = (tx: Prisma.TransactionClient) => tx.task.create({ data: {
    tenantId, title: "Gizli görev " + randomUUID(), assigneeId: userId,
  } });

  it("beklerken eklenen kapsam dışı görev tamamlama yanıtına sızmaz", async () => {
    const prior = process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED;
    process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED = "true";
    try {
      await api.freezeAccess(context());
      const result = await race(externalTask, () => api.complete(context()));
      expect(result).toMatchObject({ status: "rejected", reason: { status: 403 } });
      const hidden = await db.task.findFirstOrThrow({ where: { tenantId } });
      const response = JSON.stringify(result);
      expect(response).not.toContain(hidden.id);
      expect(response).not.toContain(hidden.title);
      await unchangedWork(1);
    } finally {
      if (prior === undefined) delete process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED;
      else process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED = prior;
    }
  });

  it("ilk işlemde iptal edilen görev bekleme sonrasında kartın kapanmasını engellemez", async () => {
    await api.freezeAccess(context());
    const result = await race(async tx => {
      const { id } = await externalTask(tx);
      await tx.task.update({ where: { tenantId, id }, data: { status: "CANCELLED" } });
    }, () => api.complete(context()));
    expect(result).toMatchObject({ status: "fulfilled", value: { state: "COMPLETED", counts: { transfer: 0 } } });
    expect(await db.staffMember.findUniqueOrThrow({ where: { tenantId, id: cardId } })).toMatchObject({ isActive: false });
    expect(await db.auditLog.count({ where: { tenantId, action: "OFFICE_DEPARTURE_COMPLETED" } })).toBe(1);
    expect(await db.task.findFirstOrThrow({ where: { tenantId } })).toMatchObject({ status: "CANCELLED", assigneeId: userId });
  });

  it.each(["eklenmesi", "silinmesi"])("devralanın dosya üyeliğinin %s eski listeyle devri önler", async change => {
    const { id: caseId } = await db.case.create({ data: {
      tenantId, type: "GENERAL_EXECUTION", fileNumber: randomUUID(), createdById: actorUserId,
    } });
    const data = { caseId, staffMemberId: next, roleOnCase: "KONTROL", canView: true };
    const member = change === "silinmesi" ? await db.caseStaff.create({ data }) : null;
    await task(db, caseId);
    await api.freezeAccess(context());
    const command = await transferCommand();
    const result = await race(
      tx => member ? tx.caseStaff.delete({ where: { id: member.id } }) : tx.caseStaff.create({ data }),
      () => api.transfer(context(), command),
    );
    expect(result).toMatchObject(stale);
    expect((await api.openWork(context())).fingerprint).not.toBe(command.fingerprint);
    expect(await db.caseStaff.count({ where: { caseId, staffMemberId: next } })).toBe(member ? 0 : 1);
    await unchangedWork(1);
  });

  it("büro kurulmamışken dondurma beklerken bağlanan hesabı kapatmaz", async () => {
    const where = { tenantId };
    await db.staffMember.updateMany({ where, data: { officeId: null } });
    await db.lawyer.updateMany({ where, data: { officeId: null } });
    await db.office.delete({ where });
    await db.staffMember.update({ where: { id: cardId }, data: { userId: null } });
    const result = await race(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId} FOR NO KEY UPDATE`;
        await tx.staffMember.update({ where: { id: cardId }, data: { userId } });
      },
      () => api.freezeAccess(context()),
    );
    expect(result).toMatchObject(stale);
    expect(await db.user.count({ where: { tenantId, id: userId, isActive: true } })).toBe(1);
    expect(await db.auditLog.count({ where })).toBe(0);
  });

  it.each(["freezeAccess", "complete"] as const)(
    "%s beklerken hesapsız karta eklenen hesap eski kararın dışında kalır", async operation => {
      const where = { tenantId, id: cardId };
      await db.staffMember.update({ where, data: { userId: null } });
      if (operation === "complete") await api.freezeAccess(context());
      const logs = await db.auditLog.count({ where: { tenantId } });
      const result = await race(
        tx => tx.staffMember.update({ where, data: { userId } }),
        () => api[operation](context()),
      );
      expect(result).toMatchObject(stale);
      expect(await api.openWork(context())).toMatchObject({ state: "ACTIVE", accountActive: true, frozen: false });
      expect(await db.staffMember.findUniqueOrThrow({ where })).toMatchObject({ isActive: true, userId });
      expect(await db.auditLog.count({ where: { tenantId } })).toBe(logs);
      await unchangedWork(0);
    },
  );

  it("bekleme sırasında MANAGER → INTERN olursa eski varsayılan sorumluluk ve imza yazılmaz", async () => {
    const { CaseService } = await import("../../case/case.service");
    const prisma = second as PrismaService;
    const auditService = new AuditService(prisma);
    const cases = Object.assign(Object.create(CaseService.prototype), {
      prisma, auditService, officeApproval: new OfficeApprovalService(prisma, auditService),
    }) as InstanceType<typeof CaseService>;
    const { id: caseId } = await db.case.create({
      data: { tenantId, fileNumber: randomUUID(), type: "GENERAL_EXECUTION" },
    });
    const { id: lawyerId } = await db.lawyer.create({
      data: { tenantId, name: "Test", surname: "F04", lawyerRank: "MANAGER" },
    });
    const add = () => cases.addCaseLawyer(tenantId, caseId, { lawyerId }, actorUserId);
    const result = await race(
      tx => tx.lawyer.update({ where: { tenantId, id: lawyerId }, data: { lawyerRank: "INTERN" } }),
      add,
    );
    expect(result).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(await db.caseLawyer.count({ where: { caseId, lawyerId } })).toBe(0);
    expect(await db.auditLog.count({ where: { tenantId, entityType: "CASE_LAWYER" } })).toBe(0);
    await add();
    expect(await db.caseLawyer.findMany({ where: { caseId, lawyerId } }))
      .toMatchObject([{ role: "INTERN", isResponsible: false, canSign: false }]);
  });
});
