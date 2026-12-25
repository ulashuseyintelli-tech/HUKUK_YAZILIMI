/**
 * PR-D4e-3a — İstihbarat SONUÇ yazma: asimetrik DebtorAddress besleme (computeIntelAddressUpdate)
 * + createIntelligence transaction (kayıt + adres besleme + INTEL görev kapama).
 */

import { DebtorService, computeIntelAddressUpdate } from "../debtor.service";

describe("computeIntelAddressUpdate — asimetrik overwrite (M-c/M-d)", () => {
  it("VERIFIED_ABSENT: elle doğrulama (MANUAL) kurum kaydı değildir, düşer", () => {
    expect(computeIntelAddressUpdate({ verified: true, verifiedSource: "MANUAL", confidenceScore: 70, riskFlags: [] }, "VERIFIED_ABSENT")).toMatchObject({ verified: false, confidenceScore: 20 });
  });

  it("VERIFIED_PRESENT: verified=true + verifiedSource=FIELD + confidence max(existing,80)", () => {
    expect(computeIntelAddressUpdate({ verified: false, confidenceScore: 50 }, "VERIFIED_PRESENT"))
      .toEqual({ verified: true, verifiedSource: "FIELD", confidenceScore: 80 });
    expect(computeIntelAddressUpdate({ verified: false, confidenceScore: 95 }, "VERIFIED_PRESENT")!.confidenceScore).toBe(95);
  });

  it("VERIFIED_ABSENT + zayıf/FIELD kaynak → verified=false + ADDRESS_SUSPECT + confidence min(existing,20)", () => {
    const r = computeIntelAddressUpdate({ verified: true, verifiedSource: "FIELD", confidenceScore: 90, riskFlags: [] }, "VERIFIED_ABSENT");
    expect(r).toMatchObject({ verified: false, confidenceScore: 20 });
    expect(r!.riskFlags).toContain("ADDRESS_SUSPECT");
  });

  it("VERIFIED_ABSENT + OTORİTER kaynak (UYAP) → verified KÖRLEMESİNE ezilmez (set edilmez)", () => {
    const r = computeIntelAddressUpdate({ verified: true, verifiedSource: "UYAP AA - q1", confidenceScore: 90, riskFlags: [] }, "VERIFIED_ABSENT");
    expect(r).not.toHaveProperty("verified"); // korunur
    expect(r!.riskFlags).toContain("ADDRESS_SUSPECT");
    expect(r!.confidenceScore).toBe(20);
  });

  it("INCONCLUSIVE / NOT_FOUND → adres update YOK (null)", () => {
    expect(computeIntelAddressUpdate({ verified: true }, "INCONCLUSIVE")).toBeNull();
    expect(computeIntelAddressUpdate({ verified: true }, "NOT_FOUND")).toBeNull();
  });

  it("ADDRESS_SUSPECT mükerrer eklenmez", () => {
    const r = computeIntelAddressUpdate({ verified: false, verifiedSource: null, riskFlags: ["ADDRESS_SUSPECT"] }, "VERIFIED_ABSENT");
    expect(r!.riskFlags!.filter((f) => f === "ADDRESS_SUSPECT")).toHaveLength(1);
  });
});

describe("DebtorService.createIntelligence (transaction)", () => {
  const buildPrisma = (over: { debtor?: any; address?: any; task?: any; actor?: { id: string; role: string } | null } = {}) => {
    const tx = {
      debtorIntelligence: { create: jest.fn().mockResolvedValue({ id: "intel1" }) },
      // R04 ADR-1: adres kilit altında, işlemin içinde okunur; doğrulama değişikliği geçmişe yazılır.
      debtorAddress: { update: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(over.address ?? null) },
      debtorAddressHistory: { create: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue(over.task ? [over.task] : []),
      taskHistoryEvent: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      task: {
        update: jest.fn().mockResolvedValue({}),
      },
    };
    tx.$queryRaw.mockResolvedValueOnce(over.actor === null ? [] : [over.actor ?? { id: "u9", role: "USER" }]);
    return {
      _tx: tx,
      debtor: { findFirst: jest.fn().mockResolvedValue("debtor" in over ? over.debtor : { id: "d1" }) },
      debtorAddress: { findFirst: jest.fn().mockResolvedValue("address" in over ? over.address : null) },
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };
  };

  it("PRESENT + addressId + açık INTEL görev → kayıt + adres besleme + görev MANUAL COMPLETED", async () => {
    const prisma = buildPrisma({
      address: { id: "a1", type: "DECLARED", verified: false, verifiedSource: null, confidenceScore: 10, riskFlags: [] },
      task: { id: "tk", status: "PENDING" },
    }) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    await svc.createIntelligence("t1", "d1", "u9", { addressId: "a1", intelType: "LOCATION_VERIFICATION", result: "VERIFIED_PRESENT", confidence: 95 });

    const intelData = prisma._tx.debtorIntelligence.create.mock.calls[0][0].data;
    expect(intelData).toMatchObject({ tenantId: "t1", debtorId: "d1", addressId: "a1", result: "VERIFIED_PRESENT", createdById: "u9" });
    expect(prisma._tx.debtorAddress.update.mock.calls[0][0].data).toMatchObject({ verified: true, verifiedSource: "FIELD", confidenceScore: 80 });
    expect(prisma._tx.task.update.mock.calls[0][0].data).toMatchObject({ status: "COMPLETED", resolutionType: "MANUAL", completedByUserId: "u9" });
    expect(prisma._tx.debtorAddress.update.mock.calls[0][0].data.verifiedAt).toBeInstanceOf(Date);
    expect(prisma._tx.debtorAddressHistory.create.mock.calls[0][0].data).toMatchObject({ tenantId: "t1", addressId: "a1", event: "VERIFIED", actorUserId: "u9" });
    expect(prisma._tx.$queryRaw).toHaveBeenCalledTimes(3);
    expect(prisma._tx.$queryRaw.mock.calls[1][0].join("?")).toMatch(/FROM "DebtorAddress".*"debtorId".*FOR UPDATE/s);
    const [actorSql, ...actorArgs] = prisma._tx.$queryRaw.mock.calls[0];
    expect(actorSql.join("?")).toMatch(/FROM "User".*"tenantId".*"isActive".*FOR SHARE/s);
    expect(actorArgs).toEqual(["t1", "u9"]);
    const [sql, ...args] = prisma._tx.$queryRaw.mock.calls[2];
    expect(sql.join("?")).toMatch(/FROM "Task".*"tenantId".*"debtorId".*FOR UPDATE/s);
    expect(args).toEqual(expect.arrayContaining(["INTEL:LOCATION:d1:a1", "t1", "d1"]));
    expect(prisma._tx.taskHistoryEvent.createMany).toHaveBeenCalledWith({
      data: [{
        tenantId: "t1", taskId: "tk", actorType: "USER", actorUserId: "u9", actorRole: "USER",
        authoritySource: "TENANT_WRITER", eventType: "STATUS_CHANGED", fromValue: "PENDING", toValue: "COMPLETED",
        correlationId: expect.stringMatching(/\S/),
      }],
    });
  });

  it.each([
    ["USER", "u9", null, "ASSIGNEE"],
    ["ADMIN", "u9", null, "ASSIGNEE"],
    ["ADMIN", "u9", "u9", "CREATOR"],
    ["ADMIN", null, null, "ADMIN"],
  ])("IN_PROGRESS kapanışında gerçek rol %s, atanan %s, oluşturan %s → %s", async (role, assigneeId, createdById, authoritySource) => {
    const prisma = buildPrisma({ task: { id: "tk", status: "IN_PROGRESS", assigneeId, createdById }, actor: { id: "u9", role } });
    const svc = new DebtorService(prisma as any, {} as any, {} as any);
    await svc.createIntelligence("t1", "d1", "u9", {
      intelType: "LOCATION_VERIFICATION", result: "NOT_FOUND", note: "Saha notu", evidence: { source: "Özel delil" },
    });
    expect(prisma._tx.taskHistoryEvent.createMany).toHaveBeenCalledTimes(1);
    expect(prisma._tx.taskHistoryEvent.createMany.mock.calls[0][0].data).toEqual([{
      tenantId: "t1", taskId: "tk", actorType: "USER", actorUserId: "u9", actorRole: role,
      authoritySource, eventType: "STATUS_CHANGED", fromValue: "IN_PROGRESS", toValue: "COMPLETED",
      correlationId: expect.stringMatching(/\S/),
    }]);
  });

  it.each(["COMPLETED", "CANCELLED"])("terminal görev %s için ikinci kapanış ve geçmiş üretilmez", async status => {
    const prisma = buildPrisma({ task: { id: "tk", status } });
    const svc = new DebtorService(prisma as any, {} as any, {} as any);
    await svc.createIntelligence("t1", "d1", "u9", { intelType: "LOCATION_VERIFICATION", result: "NOT_FOUND" });
    expect(prisma._tx.task.update).not.toHaveBeenCalled();
    expect(prisma._tx.taskHistoryEvent.createMany).not.toHaveBeenCalled();
  });

  it("aktif büro aktörü doğrulanamazsa kapanışa rol uydurulmaz", async () => {
    const prisma = buildPrisma({ task: { id: "tk", status: "PENDING" }, actor: null });
    const svc = new DebtorService(prisma as any, {} as any, {} as any);
    await expect(svc.createIntelligence("t1", "d1", "u9", { intelType: "LOCATION_VERIFICATION", result: "NOT_FOUND" }))
      .rejects.toMatchObject({ status: 403 });
    expect(prisma._tx.task.update).not.toHaveBeenCalled();
    expect(prisma._tx.taskHistoryEvent.createMany).not.toHaveBeenCalled();
  });

  it("geçmiş yazımı reddedilirse tek transaction da reddedilir", async () => {
    const prisma = buildPrisma({ task: { id: "tk", status: "PENDING" } });
    prisma._tx.taskHistoryEvent.createMany.mockRejectedValue(new Error("history failed"));
    const svc = new DebtorService(prisma as any, {} as any, {} as any);
    await expect(svc.createIntelligence("t1", "d1", "u9", { intelType: "LOCATION_VERIFICATION", result: "NOT_FOUND" }))
      .rejects.toThrow("history failed");
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma._tx.task.update).toHaveBeenCalledTimes(1);
  });

  it("INCONCLUSIVE → yalnız kayıt, adres update YOK", async () => {
    const prisma = buildPrisma({ address: { id: "a1", verified: true, verifiedSource: "UYAP", confidenceScore: 90, riskFlags: [] } }) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);

    await svc.createIntelligence("t1", "d1", "u9", { addressId: "a1", intelType: "LOCATION_VERIFICATION", result: "INCONCLUSIVE" });

    expect(prisma._tx.debtorIntelligence.create).toHaveBeenCalled();
    expect(prisma._tx.debtorAddress.update).not.toHaveBeenCalled();
    expect(prisma._tx.taskHistoryEvent.createMany).not.toHaveBeenCalled();
  });

  it("tenant guard: borçlu yoksa NotFound", async () => {
    const prisma = buildPrisma({ debtor: null }) as any;
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);
    await expect(svc.createIntelligence("t1", "dX", "u9", { intelType: "LOCATION_VERIFICATION", result: "IN_FIELD" })).rejects.toThrow();
  });

  it("addressId başka borçluya aitse BadRequest", async () => {
    const prisma = buildPrisma({ debtor: { id: "d1" }, address: null }) as any; // address.findFirst null
    const svc = new DebtorService(prisma, { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any, {} as any);
    await expect(svc.createIntelligence("t1", "d1", "u9", { addressId: "aX", intelType: "LOCATION_VERIFICATION", result: "VERIFIED_PRESENT" })).rejects.toThrow();
  });
});
