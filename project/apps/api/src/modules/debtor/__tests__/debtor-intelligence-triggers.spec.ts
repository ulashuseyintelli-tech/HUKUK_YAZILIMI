import { AuditService } from "../../audit/audit.service";
/**
 * PR-D4e-2 — Saha istihbaratı (LOCATION_VERIFICATION) görev tetikleri.
 * best-effort · mükerrer aktif görev açma · 90g VERIFIED_PRESENT skip · kapalı→reopen.
 * SONUÇ YAZMA YOK (D4e-3).
 */

import { DebtorService, intelligenceLocationDedupeKey } from "../debtor.service";

const buildPrisma = (over: { recent?: any; existingTask?: any } = {}) => ({
  debtorIntelligence: { findFirst: jest.fn().mockResolvedValue(over.recent ?? null) },
  auditLog: { create: jest.fn().mockResolvedValue({}) },
  taskHistoryEvent: { createMany: jest.fn() },
  $queryRaw: jest.fn().mockResolvedValue([{ id: "locked" }]),
  $transaction: jest.fn(function (this: any, run: any) { return run(this); }),
  task: {
    findUnique: jest.fn().mockResolvedValue(over.existingTask ?? null),
    create: jest.fn().mockResolvedValue({}),
    update: jest.fn().mockResolvedValue({}),
  },
});

const callIntel = (svc: any, ...args: any[]) => (svc as any).syncIntelligenceTaskSafe(...args);

describe("DebtorService.syncIntelligenceTaskSafe (PR-D4e-2)", () => {
  it("dedupe anahtarı borçlu+adres anchored (caseId yok)", () => {
    expect(intelligenceLocationDedupeKey("d1", "a1")).toBe("INTEL:LOCATION:d1:a1");
    expect(intelligenceLocationDedupeKey("d1", null)).toBe("INTEL:LOCATION:d1:");
  });

  it("görev yok → DEBTOR_INTELLIGENCE/LOCATION görevi create (debtorId+addressId+dedupe)", async () => {
    const prisma = buildPrisma() as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    await callIntel(svc, "t1", "d1", "a1");

    const data = prisma.task.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      tenantId: "t1",
      debtorId: "d1",
      addressId: "a1",
      taskCategory: "OPERATIONAL_COMPLETENESS",
      taskSubType: "DEBTOR_INTELLIGENCE",
      dedupeKey: "INTEL:LOCATION:d1:a1",
      status: "PENDING",
      escalationLevel: "STAFF",
    });
  });

  it("aktif görev (PENDING) → mükerrer AÇMAZ (create/update yok)", async () => {
    const prisma = buildPrisma({ existingTask: { id: "tk", status: "PENDING" } }) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    await callIntel(svc, "t1", "d1", "a1");

    expect(prisma.task.create).not.toHaveBeenCalled();
    expect(prisma.task.update).not.toHaveBeenCalled();
  });

  it("kapalı görev (COMPLETED) + yeni tetik → yeniden açar (PENDING+STAFF, kapanış izi temizlenir)", async () => {
    const prisma = buildPrisma({ existingTask: {
      id: "tk", tenantId: "t1", debtorId: "d1", status: "COMPLETED", assigneeId: "old", dedupeKey: "INTEL:LOCATION:d1:a1",
      resolutionType: "AUTO_SYSTEM", updatedAt: new Date(),
    } }) as any;
    const svc = new DebtorService(prisma, new AuditService(prisma), {} as any);

    await callIntel(svc, "t1", "d1", "a1");

    expect(prisma.task.create).not.toHaveBeenCalled();
    const data = prisma.task.update.mock.calls[0][0].data;
    expect(data.assigneeId).toBeNull();
    expect(prisma.task.findUnique).toHaveBeenCalledWith({ where: { tenantId: "t1", debtorId: "d1", dedupeKey: "INTEL:LOCATION:d1:a1" } });
    expect(prisma.task.update.mock.calls[0][0].where).toMatchObject({
      id: "tk", tenantId: "t1", debtorId: "d1", status: "COMPLETED", assigneeId: "old", updatedAt: expect.any(Date),
    });
    const rows = prisma.taskHistoryEvent.createMany.mock.calls[0][0].data;
    expect(rows.map((row: { eventType: string }) => row.eventType).sort()).toEqual(["ASSIGNEE_CHANGED", "DUE_DATE_CHANGED", "REOPENED"]);
    expect(rows).toContainEqual(expect.objectContaining({
      tenantId: "t1", taskId: "tk", eventType: "ASSIGNEE_CHANGED", actorType: "SYSTEM", fromValue: "old", toValue: null,
      details: expect.objectContaining({ producer: "DEBTOR_INTELLIGENCE" }),
    }));
    expect(prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1", entityId: "tk", actorType: "SYSTEM", correlationId: rows[0].correlationId,
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(data.status).toBe("PENDING");
    expect(data.escalationLevel).toBe("STAFF");
    expect(data.assigneeId).toBeNull();
    expect(data.completedAt).toBeNull();
    expect(data.resolutionType).toBeNull();
  });

  it("[B] checkRecentVerified + son 90g VERIFIED_PRESENT → görev AÇMAZ", async () => {
    const prisma = buildPrisma({ recent: { id: "intel1" } }) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    await callIntel(svc, "t1", "d1", "a1", true);

    expect(prisma.debtorIntelligence.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: "t1", debtorId: "d1", addressId: "a1", result: "VERIFIED_PRESENT" }),
    }));
    expect(prisma.task.update).not.toHaveBeenCalled();
    expect(prisma.task.create).not.toHaveBeenCalled();
  });
});
