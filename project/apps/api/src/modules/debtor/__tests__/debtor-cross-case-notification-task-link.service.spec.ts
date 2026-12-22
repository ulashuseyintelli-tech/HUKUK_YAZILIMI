import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { DebtorCrossCaseNotificationTaskLinkService } from "../debtor-cross-case-notification-task-link.service";

// DBND-D6-TASK-LINK (owner-locked, bkz `docs/design/d6-legal-semantics-triage.md` Q6)
describe("DebtorCrossCaseNotificationTaskLinkService.createTaskForNotification", () => {
  let service: DebtorCrossCaseNotificationTaskLinkService;

  const availability = { getAvailability: jest.fn() };
  const tx = {
    $queryRaw: jest.fn(),
    user: { findFirst: jest.fn() },
    task: { findUnique: jest.fn(), create: jest.fn() },
  };
  const mockPrisma = {
    $transaction: jest.fn(),
    debtorCrossCaseNotification: { findFirst: jest.fn() },
    task: { findUnique: jest.fn(), create: jest.fn() },
  };

  beforeEach(() => {
    jest.resetAllMocks();
    mockPrisma.$transaction.mockImplementation(callback => callback(tx));
    tx.$queryRaw.mockResolvedValue([{ changeSummary: "Paylaşılan borçlunun adresi güncellendi", severity: "CRITICAL" }]);
    tx.task.findUnique.mockResolvedValue(null);
    tx.user.findFirst.mockResolvedValue({ role: "USER" });
    availability.getAvailability.mockResolvedValue(new Map([["user-1", { eligible: true, reason: "OK" }]]));
    service = new DebtorCrossCaseNotificationTaskLinkService(mockPrisma as any, availability);
  });

  it("throws NotFoundException when the notification does not belong to the tenant/recipient", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue(null);

    await expect(
      service.createTaskForNotification("tenant-1", "notif-1", "user-1")
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it("scopes the notification lookup to tenant + recipient (cannot create a task from someone else's notification)", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({
      id: "notif-1",
      debtorId: "debtor-1",
      changeSummary: "Paylaşılan borçlunun adresi güncellendi",
      severity: "CRITICAL",
    });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    tx.task.create.mockResolvedValue({ id: "task-1" });

    await service.createTaskForNotification("tenant-1", "notif-1", "user-1");

    expect(mockPrisma.debtorCrossCaseNotification.findFirst).toHaveBeenCalledWith({
      where: { id: "notif-1", tenantId: "tenant-1", recipientUserId: "user-1" },
      select: { id: true, debtorId: true },
    });
  });

  it("creates a new Task with dedupeKey, LEGAL_WORKFLOW category, no dueDate, and the recipient as assignee/creator", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({
      id: "notif-1",
      debtorId: "debtor-1",
      changeSummary: "Paylaşılan borçlunun adresi güncellendi",
      severity: "CRITICAL",
    });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    tx.task.create.mockResolvedValue({ id: "task-1" });

    const result = await service.createTaskForNotification("tenant-1", "notif-1", "user-1");

    expect(availability.getAvailability).toHaveBeenCalledWith(tx, "tenant-1", ["user-1"], expect.any(Date));
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeGreaterThan(availability.getAvailability.mock.invocationCallOrder[0]);
    const [parts, ...values] = tx.$queryRaw.mock.calls[0];
    expect(parts.join("?")).toContain("FOR SHARE");
    expect(values).toEqual(expect.arrayContaining(["notif-1", "tenant-1", "user-1", "debtor-1"]));
    expect(mockPrisma.task.create).not.toHaveBeenCalled();
    expect(tx.task.create).toHaveBeenCalledWith({
      data: {
        tenantId: "tenant-1",
        debtorId: "debtor-1",
        title: "D6 bildirimi takibi: Paylaşılan borçlunun adresi güncellendi",
        taskCategory: "LEGAL_WORKFLOW",
        status: "PENDING",
        priority: "HIGH",
        assigneeId: "user-1",
        createdById: "user-1",
        dedupeKey: "D6-TASK-LINK:notif-1",
        dueDate: null,
      },
    });
    expect(result).toEqual({ id: "task-1" });
  });

  it("maps non-CRITICAL severity to MEDIUM priority", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({
      id: "notif-2",
      debtorId: "debtor-1",
      changeSummary: "Paylaşılan borçlunun adı/unvanı güncellendi",
      severity: "WARNING",
    });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    tx.$queryRaw.mockResolvedValue([{ changeSummary: "Paylaşılan borçlunun adı/unvanı güncellendi", severity: "WARNING" }]);
    tx.task.create.mockResolvedValue({ id: "task-2" });

    await service.createTaskForNotification("tenant-1", "notif-2", "user-1");

    const calledWith = tx.task.create.mock.calls[0][0];
    expect(calledWith.data.priority).toBe("MEDIUM");
  });

  it("is idempotent: returns the existing Task without creating a new one on a second call for the same notification", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({
      id: "notif-1",
      debtorId: "debtor-1",
      changeSummary: "x",
      severity: "CRITICAL",
    });
    mockPrisma.task.findUnique.mockResolvedValue({ id: "existing-task-1", dedupeKey: "D6-TASK-LINK:notif-1" });

    const result = await service.createTaskForNotification("tenant-1", "notif-1", "user-1");

    expect(tx.task.create).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.task.findUnique).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", debtorId: "debtor-1", dedupeKey: "D6-TASK-LINK:notif-1" },
    });
    expect(result).toEqual({ id: "existing-task-1", dedupeKey: "D6-TASK-LINK:notif-1" });
  });

  it("rejects a recipient who became inactive before creation", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({ id: "notif-1", debtorId: "debtor-1" });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    availability.getAvailability.mockResolvedValue(new Map([["user-1", { eligible: false, reason: "INACTIVE" }]]));

    await expect(service.createTaskForNotification("tenant-1", "notif-1", "user-1")).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(mockPrisma.task.create).not.toHaveBeenCalled();
  });

  it.each([{ role: "VIEWER" }, null])("rechecks write authority after locking the recipient: %p", async actor => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({ id: "notif-1", debtorId: "debtor-1" });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    tx.user.findFirst.mockResolvedValue(actor);

    await expect(service.createTaskForNotification("tenant-1", "notif-1", "user-1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.user.findFirst).toHaveBeenCalledWith({
      where: { id: "user-1", tenantId: "tenant-1", isActive: true },
      select: { role: true },
    });
    expect(tx.user.findFirst.mock.invocationCallOrder[0]).toBeGreaterThan(availability.getAvailability.mock.invocationCallOrder[0]);
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it("rejects a notification whose recipient or debtor changed during the account lock", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({ id: "notif-1", debtorId: "debtor-1" });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    tx.$queryRaw.mockResolvedValue([]);

    await expect(service.createTaskForNotification("tenant-1", "notif-1", "user-1")).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it.each(["recipient", "notification", "actor", "insert"])("rejects yesterday's assignment if the Istanbul day changes during %s", async step => {
    jest.useFakeTimers({ now: new Date("2026-12-21T20:59:59.999Z") });
    try {
      mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({ id: "notif-1", debtorId: "debtor-1" });
      mockPrisma.task.findUnique.mockResolvedValue(null);
      const midnight = () => jest.setSystemTime(new Date("2026-12-21T21:00:00Z"));
      if (step === "recipient") availability.getAvailability.mockImplementationOnce(async () => {
        midnight();
        return new Map([["user-1", { eligible: true, reason: "OK" }]]);
      });
      if (step === "notification") tx.$queryRaw.mockImplementationOnce(async () => {
        midnight();
        return [{ changeSummary: "x", severity: "WARNING" }];
      });
      if (step === "actor") tx.user.findFirst.mockImplementationOnce(async () => {
        midnight();
        return { role: "USER" };
      });
      if (step === "insert") tx.task.create.mockImplementationOnce(async () => {
        midnight();
        return { id: "new-task" };
      });
      await expect(service.createTaskForNotification("tenant-1", "notif-1", "user-1")).rejects.toMatchObject({ status: 409 });
      expect(tx.task.create).toHaveBeenCalledTimes(step === "insert" ? 1 : 0);
    } finally { jest.useRealTimers(); }
  });

  it("still returns the concurrent winner after Istanbul midnight", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-21T20:59:59.999Z") });
    try {
      mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({ id: "notif-1", debtorId: "debtor-1" });
      mockPrisma.task.findUnique.mockResolvedValue(null);
      tx.$queryRaw.mockImplementationOnce(async () => {
        jest.setSystemTime(new Date("2026-12-21T21:00:00Z"));
        return [{ changeSummary: "x", severity: "WARNING" }];
      });
      tx.task.findUnique.mockResolvedValue({ id: "winner" });
      await expect(service.createTaskForNotification("tenant-1", "notif-1", "user-1")).resolves.toEqual({ id: "winner" });
      expect(tx.task.create).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("returns a winner committed during lock acquisition without a second write", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({ id: "notif-1", debtorId: "debtor-1" });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    tx.task.findUnique.mockResolvedValue({ id: "winner" });

    await expect(service.createTaskForNotification("tenant-1", "notif-1", "user-1")).resolves.toEqual({ id: "winner" });
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it("recovers from a concurrent double-create (P2002 unique violation) by returning the task the other request created", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({
      id: "notif-1",
      debtorId: "debtor-1",
      changeSummary: "x",
      severity: "CRITICAL",
    });
    mockPrisma.task.findUnique
      .mockResolvedValueOnce(null) // ilk "zaten var mı" kontrolü
      .mockResolvedValueOnce({ id: "race-winner-task" }); // P2002 sonrası tekrar bak
    tx.task.create.mockRejectedValue({ code: "P2002" });

    const result = await service.createTaskForNotification("tenant-1", "notif-1", "user-1");

    expect(mockPrisma.task.findUnique).toHaveBeenLastCalledWith({
      where: { tenantId: "tenant-1", debtorId: "debtor-1", dedupeKey: "D6-TASK-LINK:notif-1" },
    });
    expect(result).toEqual({ id: "race-winner-task" });
  });

  it("re-throws non-P2002 errors from Task creation", async () => {
    mockPrisma.debtorCrossCaseNotification.findFirst.mockResolvedValue({
      id: "notif-1",
      debtorId: "debtor-1",
      changeSummary: "x",
      severity: "CRITICAL",
    });
    mockPrisma.task.findUnique.mockResolvedValue(null);
    tx.task.create.mockRejectedValue(new Error("connection lost"));

    await expect(service.createTaskForNotification("tenant-1", "notif-1", "user-1")).rejects.toThrow(
      "connection lost"
    );
  });
});
