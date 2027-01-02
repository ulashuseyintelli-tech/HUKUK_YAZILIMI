import { ConflictException, ValidationPipe } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { ConfirmationTokenService } from "../../permission-diagnostics/guided-edge/confirmation-token.service";
import { PersonAvailabilityService } from "../../person-availability/person-availability.service";
import { CreateTaskDto, TaskReviewDecisionValue, TaskStatus, UpdateTaskDto } from "../dto/task.dto";
import { TaskAssignmentService } from "../task-assignment.service";
import { TaskController } from "../task.controller";
import { TaskService } from "../task.service";
import * as scopeRules from "../task-view-scope";
import type { WorkScopePermissionService } from "../../work-scope-permission/work-scope-permission.service";
import { syntheticPeople } from "../../office-approval/__tests__/synthetic-tckn.fixture";
import { fakeFinanceGrants } from "../../../../test/finance-access";

const create = { title: "Örnek", assigneeId: "next" };
const update = { assigneeId: "next" };

function setup() {
  const row = {
    id: "task", tenantId: "office", createdById: "actor", assigneeId: "old", caseId: null,
    status: "PENDING", priority: "LOW", dueDate: null, updatedAt: new Date("2026-12-21"),
  };
  const absence = {
    id: "private-absence", lawyerId: "private-card", staffMemberId: null,
    startsAt: new Date("2026-12-20"), endsAt: null, updatedAt: new Date("2026-12-20"),
  };
  const rows: Prisma.TaskHistoryEventCreateManyInput[] = [];
  const receipts = new Set<string>();
  let inTransaction = false;
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    permissionGrant: fakeFinanceGrants({ tenantId: "office" }), // izinli kişiye atama mali izin istemez: kimseye izin yok
    user: {
      findFirst: jest.fn(async ({ where }) => ({ id: where.id, role: "USER" })),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(syntheticPeople("office")),
    },
    task: {
      findFirst: jest.fn(async ({ where }) => ({ ...row, id: where.id })),
      create: jest.fn(async ({ data }) => ({ ...row, id: "new", ...data })),
      update: jest.fn(async ({ data }) => ({ ...row, ...data })),
    },
    personAbsence: { findFirst: jest.fn().mockResolvedValue(absence) },
    auditLog: {
      createMany: jest.fn(async ({ data, skipDuplicates }: { data: Prisma.AuditLogCreateManyInput[]; skipDuplicates: boolean }) => {
        expect(skipDuplicates).toBe(true);
        const { id } = data[0];
        if (!id || receipts.has(id)) return { count: 0 };
        receipts.add(id);
        return { count: 1 };
      }),
    },
    expenseRequest: { findMany: jest.fn().mockResolvedValue([]) },
    taskHistoryEvent: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
      createMany: jest.fn(async ({ data }) => { rows.push(...data); }),
    },
  };
  const db = {
    ...tx, $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => {
      inTransaction = true;
      try { return await fn(tx); } finally { inTransaction = false; }
    },
  } as unknown as PrismaService;
  const audit = {
    logInTransaction: jest.fn(), log: jest.fn(async () => { expect(inTransaction).toBe(false); }),
  } as unknown as AuditService;
  const confirmations = new ConfirmationTokenService({
    get: (key: string) => key === "GUIDED_OPEN_CONFIRM_TOKEN_SECRET" ? "unit-test-only" : undefined,
  } as ConfigService, audit);
  const availability = new PersonAvailabilityService();
  const result = { eligible: false, reason: "ON_LEAVE" as "ON_LEAVE" | "OK" | "INACTIVE" };
  jest.spyOn(availability, "getAvailability").mockImplementation(async (_db, _t, ids) => new Map(ids.map(id => [id, result])));
  const workScope = { resolve: jest.fn().mockResolvedValue("DENY") } as unknown as WorkScopePermissionService;
  const assignments = new TaskAssignmentService(audit, availability, workScope);
  const service = new TaskService(db, workScope, audit, undefined, assignments); // TaskModule gibi: iki servis aynı izin servisini alır (K-EK-09)
  const controller = new TaskController(service, confirmations);
  return { tx, row, absence, audit, assignments, availability, service, controller, rows, result, confirmations };
}

async function challenge(action: Promise<unknown>): Promise<string> {
  const failure = await action.then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(ConflictException);
  const body = (failure as ConflictException).getResponse() as { confirmation: string };
  expect(body).toMatchObject({ code: "ON_LEAVE_CONFIRMATION_REQUIRED", confirmation: expect.any(String) });
  expect(JSON.stringify(body)).not.toMatch(/private-|2026-12/);
  return body.confirmation;
}

describe("F04 izinli kişiye elle atama", () => {
  it("POST yalnız bir doğrulanmış görev oluşturur, teyit Prisma ve kayıtlara taşınmaz", async () => {
    const { controller, rows, tx, audit } = setup();
    const token = await challenge(controller.create("office", "actor", create));
    expect(tx.task.create).not.toHaveBeenCalled();
    const dto = { ...create, leaveConfirmation: token };
    await controller.create("office", "actor", dto);
    expect(tx.task.create.mock.calls[0][0].data).not.toHaveProperty("leaveConfirmation");
    expect(rows).toMatchObject([{ eventType: "CREATED", details: { leaveConfirmed: true, assigneeId: "next" } }]);
    // Prisma tüm geçmiş satırlarında aynı kimlik üreticisini kullanmalı.
    expect(rows[0]).not.toHaveProperty("id");
    expect(tx.auditLog.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        id: expect.any(String), tenantId: "office", userId: "actor", action: "CONFIRM_TOKEN_CONSUMED",
        entityType: "GUIDED_OPEN_CONFIRM", entityId: "NEW_TASK", metadata: expect.objectContaining({ result: "CONSUMED" }),
      })],
      skipDuplicates: true,
    });
    expect(JSON.stringify(tx.auditLog.createMany.mock.calls)).not.toContain(token);
    expect(JSON.stringify([rows, (audit.log as jest.Mock).mock.calls, (audit.logInTransaction as jest.Mock).mock.calls]))
      .not.toContain(token);
    await expect(controller.create("office", "actor", dto)).rejects.toMatchObject({ status: 409 });
    expect(tx.task.create).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });

  it("PUT teyidi görev ve sürümü, büro, aktör, hedef, gövde ve geçerli izin ile sınırlıdır", async () => {
    const { controller, rows, tx, row, absence } = setup();
    const token = await challenge(controller.update("office", "actor", "task", update));
    const dto = { ...update, leaveConfirmation: token };
    const attempt = (body = dto, task = "task", actor = "actor", office = "office") =>
      controller.update(office, actor, task, body);
    for (const args of [["other"], ["task", "other"], ["task", "actor", "other"]]) {
      await expect(attempt(dto, ...args)).rejects.toMatchObject({ status: 409 });
    }
    await expect(attempt({ ...dto, assigneeId: "other" })).rejects.toMatchObject({ status: 409 });
    await expect(controller.update("office", "actor", "task", { ...dto, title: "Yeni" })).rejects.toMatchObject({ status: 409 });
    await expect(controller.create("office", "actor", { ...create, ...dto })).rejects.toMatchObject({ status: 409 });
    for (const item of [row, absence]) {
      const prior = item.updatedAt;
      item.updatedAt = new Date(prior.valueOf() + 1);
      await expect(attempt()).rejects.toMatchObject({ status: 409 });
      item.updatedAt = prior;
    }
    expect(tx.task.update).not.toHaveBeenCalled();
    await attempt();
    expect(tx.task.update.mock.calls[0][0].data).not.toHaveProperty("leaveConfirmation");
    expect(rows).toMatchObject([{ eventType: "ASSIGNEE_CHANGED", details: { leaveConfirmed: true } }]);
  });

  it("mevcut atananı aynen gönderen düzenleme teyit istemez, yeniden açma ister", async () => {
    const { controller, rows, row } = setup();
    row.assigneeId = "next";
    await controller.update("office", "actor", "task", { ...update, title: "Yeni" });
    expect(rows).toHaveLength(0);
    row.status = "COMPLETED";
    const dto = { ...update, status: TaskStatus.PENDING };
    const token = await challenge(controller.update("office", "actor", "task", dto));
    await controller.update("office", "actor", "task", { ...dto, leaveConfirmation: token });
    expect(rows).toMatchObject([{ eventType: "REOPENED", details: { leaveConfirmed: true, previousCompletedAt: null } }]);
  });

  it("hedef artık izinde değilse eski teyitle yazmaz", async () => {
    const { controller, result, tx } = setup();
    const token = await challenge(controller.create("office", "actor", create));
    result.eligible = true;
    result.reason = "OK";
    await expect(controller.create("office", "actor", { ...create, leaveConfirmation: token })).rejects.toMatchObject({ status: 409 });
    expect(tx.task.create).not.toHaveBeenCalled();
    await controller.create("office", "actor", create);
    expect(tx.task.create).toHaveBeenCalledTimes(1);
  });

  it("pasif hesap, yetkisiz aktör ve doğrulanamayan izin için teyit üretmez", async () => {
    const { controller, tx, audit, result } = setup();
    tx.user.findFirst.mockResolvedValueOnce({ id: "actor", role: "VIEWER" });
    await expect(controller.create("office", "actor", create)).rejects.toMatchObject({ status: 403 });
    tx.personAbsence.findFirst.mockResolvedValueOnce(null);
    await expect(controller.create("office", "actor", create)).rejects.toMatchObject({ status: 409 });
    result.reason = "INACTIVE";
    await expect(controller.create("office", "actor", create)).rejects.toMatchObject({ status: 400 });
    expect(audit.log).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it("kapsam dışı görev izin bilgisini açmaz", async () => {
    const { controller, tx, audit, row } = setup();
    row.createdById = "other";
    const scope = jest.spyOn(scopeRules, "isTaskViewScopeEnabled").mockReturnValue(true);
    try {
      await expect(controller.update("office", "actor", "task", update)).rejects.toMatchObject({ status: 404 });
      expect(tx.task.update).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    } finally { scope.mockRestore(); }
  });

  it("havuz, devir, doğrudan servis ve düzeltmeye iade teyit alamaz", async () => {
    const { tx, assignments, service, controller, audit } = setup();
    const token = await challenge(controller.create("office", "actor", create));
    const db = tx as unknown as Prisma.TransactionClient;
    await expect(service.create("office", "actor", { ...create, leaveConfirmation: token })).rejects.toMatchObject({ status: 400 });
    for (const reason of ["POOL", "OFFBOARDING", "MANUAL"] as const) {
      await expect(assignments.assignInTx(db, {
        tenantId: "office", actorUserId: "actor", taskId: "task", nextAssigneeId: "next", reason,
      })).rejects.toMatchObject({ status: 400 });
    }
    expect(await assignments.lockPeopleInTx(db, "office", "actor", "next")).toBe(false);
    expect(audit.log).toHaveBeenCalledTimes(1);
  });

  it("teyit denetim hizmeti olmadığında kapalı kalır, süresi dolmuş teyidi kabul etmez", async () => {
    const { service, controller, tx } = setup();
    await expect(new TaskController(service).create("office", "actor", create)).rejects.toMatchObject({ status: 503 });
    const token = await challenge(controller.create("office", "actor", create));
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 3600000);
    try {
      await expect(controller.create("office", "actor", { ...create, leaveConfirmation: token })).rejects.toMatchObject({ status: 409 });
      expect(tx.task.create).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it("teyit tek başına bağımsız kontrol koşulunu karşılamaz", async () => {
    const { controller, tx } = setup();
    const dto = { ...create, assigneeId: "actor", reviewRequired: true };
    const token = await challenge(controller.create("office", "actor", dto));
    await expect(controller.create("office", "actor", { ...dto, leaveConfirmation: token })).rejects.toMatchObject({
      status: 409, response: { code: "TASK_REVIEW_NO_ELIGIBLE_REVIEWER" },
    });
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it("eşzamanlı farklı isteklerin bağlamları ve teyit tüketim kayıtları karışmaz", async () => {
    const first = setup(), second = setup();
    const a = challenge(first.controller.create("office", "actor", create));
    const b = challenge(second.controller.update("office", "actor", "task", update));
    const [post, put] = await Promise.all([a, b]);
    await Promise.all([
      first.controller.create("office", "actor", { ...create, leaveConfirmation: post }),
      second.controller.update("office", "actor", "task", { ...update, leaveConfirmation: put }),
    ]);
    expect(first.rows).toMatchObject([{ eventType: "CREATED", details: { leaveConfirmed: true } }]);
    expect(second.rows).toMatchObject([{ eventType: "ASSIGNEE_CHANGED", details: { leaveConfirmed: true } }]);
    expect(first.rows[0]).not.toHaveProperty("id");
    expect(second.rows[0]).not.toHaveProperty("id");
    expect(first.tx.auditLog.createMany.mock.calls[0][0].data[0].id)
      .not.toBe(second.tx.auditLog.createMany.mock.calls[0][0].data[0].id);
  });

  it("teyit kaydedilemezse görev yazılamaz", async () => {
    const { controller, tx, rows } = setup();
    const token = await challenge(controller.create("office", "actor", create));
    tx.auditLog.createMany.mockRejectedValueOnce(new Error("receipt unavailable"));
    await expect(controller.create("office", "actor", { ...create, leaveConfirmation: token }))
      .rejects.toThrow("receipt unavailable");
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it.each(["kişi", "görev"])("%s kilidi beklenirken İstanbul günü değişirse eski uygunlukla yazmaz", async lock => {
    jest.useFakeTimers({ now: new Date("2026-12-21T20:59:59.999Z") });
    try {
      const { controller, tx, result, availability } = setup();
      result.eligible = true;
      result.reason = "OK";
      const midnight = () => jest.setSystemTime(new Date("2026-12-21T21:00:00Z"));
      if (lock === "kişi") {
        jest.spyOn(availability, "getAvailability").mockImplementationOnce(async (_db, _office, ids) => {
          midnight();
          return new Map(ids.map(id => [id, result]));
        });
        await expect(controller.create("office", "actor", create)).rejects.toMatchObject({ status: 409 });
      } else {
        tx.$queryRaw.mockImplementationOnce(async () => { midnight(); return []; });
        await expect(controller.update("office", "actor", "task", update)).rejects.toMatchObject({ status: 409 });
      }
      expect(tx.task.create).not.toHaveBeenCalled();
      expect(tx.task.update).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("revizyon iadesinde görev kilidi İstanbul gününü aşarsa atama ve karar birlikte durur", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-21T20:59:59.999Z") });
    try {
      const { service, row, result, tx, rows, audit } = setup();
      Object.assign(row, { status: "IN_PROGRESS", reviewStatus: "AWAITING", reviewSubmittedByUserId: "next" });
      Object.assign(result, { eligible: true, reason: "OK" });
      tx.$queryRaw.mockImplementationOnce(async () => {
        jest.setSystemTime(new Date("2026-12-21T21:00:00Z"));
        return [];
      });
      const review = () => service.review("office", "task", "actor", {
        decision: TaskReviewDecisionValue.REQUEST_REVISION, note: "Güncelleme gerekiyor",
      });
      await expect(review()).rejects.toMatchObject({ status: 409 });
      expect(tx.task.update).not.toHaveBeenCalled();
      expect(rows).toHaveLength(0);
      expect(audit.logInTransaction).not.toHaveBeenCalled();

      // Yeniden okunduğunda işi yapan izinli. Karar korunur, geri atama yapılmaz.
      Object.assign(result, { eligible: false, reason: "ON_LEAVE" });
      await review();
      expect(tx.task.update.mock.calls[0][0].data).not.toHaveProperty("assigneeId");
      expect(rows.map(r => r.eventType)).toEqual(["REVIEW_REVISION_REQUESTED"]);
    } finally { jest.useRealTimers(); }
  });

  it.each([true, false])("kişi denetiminin günü yalnız kendi işleminin son kilidini bağlar (uygun=%s)", async eligible => {
    jest.useFakeTimers({ now: new Date("2026-12-21T20:59:59.999Z") });
    try {
      const { assignments, tx, result } = setup();
      Object.assign(result, { eligible, reason: eligible ? "OK" : "ON_LEAVE" });
      const first = tx as unknown as Prisma.TransactionClient;
      const other = setup().tx as unknown as Prisma.TransactionClient;
      await assignments.lockPeopleInTx(first, "office", "actor", "next");
      jest.setSystemTime(new Date("2026-12-21T21:00:00Z"));
      await assignments.lockPeopleInTx(other, "office", "actor", "next");
      await expect(assignments.lockTaskInTx(other, "office", "task")).resolves.toBeUndefined();
      await expect(assignments.lockTaskInTx(first, "office", "task")).rejects.toMatchObject({ status: 409 });
    } finally { jest.useRealTimers(); }
  });

  it("havuz ataması görev kilidini beklerken gün değişirse eski uygunlukla yazmaz", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-21T20:59:59.999Z") });
    try {
      const { assignments, result, tx } = setup();
      result.eligible = true;
      result.reason = "OK";
      tx.$queryRaw.mockImplementationOnce(async () => {
        jest.setSystemTime(new Date("2026-12-21T21:00:00Z"));
        return [];
      });
      await expect(assignments.assignInTx(tx as unknown as Prisma.TransactionClient, {
        tenantId: "office", taskId: "task", actorUserId: "actor", nextAssigneeId: "next", reason: "POOL",
      })).rejects.toMatchObject({ status: 409 });
      expect(tx.task.update).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("kişi kilidi sonrası izin okunurken gün değişirse eski karar için teyit üretmez", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-21T20:59:59.999Z") });
    try {
      const { controller, tx, absence, audit } = setup();
      tx.personAbsence.findFirst.mockImplementationOnce(async () => {
        jest.setSystemTime(new Date("2026-12-21T21:00:00Z"));
        return absence;
      });
      await expect(controller.create("office", "actor", create)).rejects.toMatchObject({ status: 409 });
      expect(audit.log).not.toHaveBeenCalled();
      expect(tx.task.create).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("izin teyidi yalnız biçimi doğrulanan bir dize olabilir", async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    const { controller } = setup();
    const valid = await challenge(controller.create("office", "actor", create));
    for (const metatype of [CreateTaskDto, UpdateTaskDto]) {
      for (const leaveConfirmation of [true, null, "", "false", {}, " ", "a".repeat(5000)]) {
        await expect(pipe.transform({ ...create, leaveConfirmation }, { type: "body", metatype })).rejects.toMatchObject({ status: 400 });
      }
      await expect(pipe.transform({ ...create, leaveConfirmation: valid }, { type: "body", metatype }))
        .resolves.toMatchObject({ leaveConfirmation: valid });
    }
  });
});
