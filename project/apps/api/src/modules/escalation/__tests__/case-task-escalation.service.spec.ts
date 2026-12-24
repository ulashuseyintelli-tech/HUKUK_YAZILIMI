/**
 * CaseTaskEscalationService orkestrasyon testleri (mock prisma + mock TenantNotifier).
 * G4b: RESPONSIBLE alıcısı = case'in GERÇEK KİŞİ owner'ı (responsibleLawyer → responsibleStaff →
 * legacy sorumluPersonel fallback), task.assignee (doer) DEĞİL. `assigneeId` filtresi KALDIRILDI
 * (atanmamış geç görev de owner'a eskale olur). State-machine / audit / flag DEĞİŞMEDİ.
 */

import { CaseTaskEscalationService } from "../case-task-escalation.service";
import { caseTaskEscalationStatus } from "../case-task-escalation-status";
import { addDays } from "../escalation-logic";

const D0 = new Date(2026, 5, 1, 9, 0, 0);

const office = (over: any = {}) => ({
  caseTaskOwnerDays: 2,
  caseTaskTeamLeadDays: 2,
  caseTaskManagerDays: 3,
  opRepeatMonths: 3,
  escalationTeamLeadLawyerIds: [],
  escalationManagerLawyerIds: [],
  escalationFounderLawyerIds: [],
  opEmailEnabled: true,
  opSmsEnabled: true,
  ...over,
});

// G4b: case'in owner alanları RESPONSIBLE alıcısını belirler (lawyer→staff→legacy).
const caseWith = (over: any = {}) => ({
  tenantId: "t1",
  id: "c1",
  fileNumber: "2026/1",
  responsibleLawyer: null,
  responsibleStaff: null,
  sorumluPersonel: null,
  ...over,
});

const task = (over: any = {}) => ({
  id: "tk1",
  title: "Tebligat İade - Ali",
  caseId: "c1",
  // Varsayılan: gerçek kişi owner = responsibleLawyer (lawyer@buro.com).
  case: caseWith({ responsibleLawyer: { id: "responsibleLawyer", tenantId: "t1", isActive: true, name: "Av. Ulaş", surname: "Telli", email: "lawyer@buro.com" } }),
  // assignee = DOER (işi yapan); eskalasyon alıcısı DEĞİL.
  assigneeId: "u1",
  assignee: { id: "u1", name: "Ayşe", surname: "Kaya", email: "ayse@buro.com" },
  createdAt: D0,
  dueDate: addDays(D0, 5),
  priority: "HIGH",
  caseEscalationLevel: null,
  caseLastNotifiedLevel: null,
  caseNextFollowUpAt: null,
  ...over,
});

const buildPrisma = (officeOver: any = {}, taskOver: any = {}) => ({
  case: { findFirst: jest.fn().mockResolvedValue(task(taskOver).case) },
  auditLog: { findMany: jest.fn().mockResolvedValue([]) },
  office: { findUnique: jest.fn().mockResolvedValue(office(officeOver)) },
  tenant: { findMany: jest.fn().mockResolvedValue([{ id: "t1", office: office(officeOver) }]) },
  task: {
    findMany: jest.fn().mockResolvedValue([task(taskOver)]),
    update: jest.fn().mockResolvedValue({}),
  },
  lawyer: { findMany: jest.fn().mockResolvedValue([{ id: "mgr", name: "Av", surname: "Yönetici", email: "mgr@buro.com" }]) },
  caseTaskEscalationEvent: { create: jest.fn().mockResolvedValue({}) },
});

const buildNotifier = (email: "SENT" | "FAILED" | "UNCERTAIN" | "SKIPPED" = "SENT") => ({
  sendEmail: jest.fn().mockResolvedValue(email),
  sendSms: jest.fn().mockResolvedValue("SENT"),
});

const eventOfType = (prisma: any, type: string) =>
  prisma.caseTaskEscalationEvent.create.mock.calls.map((c: any) => c[0].data).find((d: any) => d.eventType === type);

/** Görev satırında kalan değer: tek görevlik turda yapılan yazımların birleşimi. */
const persisted = (prisma: any) => Object.assign({}, ...prisma.task.update.mock.calls.map(([args]: any) => args.data));

describe("CaseTaskEscalationService — RESPONSIBLE owner-rebind (G4b)", () => {
  afterEach(() => {
    delete process.env.CASE_TASK_ESCALATION_ENABLED;
  });

  it("(1+4) real lawyer owner → RESPONSIBLE maili lawyer.email'e gider, assignee'ye DEĞİL", async () => {
    const prisma = buildPrisma() as any; // varsayılan = responsibleLawyer
    const notifier = buildNotifier("SENT") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    const res = await svc.processCaseTaskEscalations(D0);

    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("lawyer@buro.com"); // owner
    expect(notifier.sendEmail.mock.calls[0][1]).not.toBe("ayse@buro.com"); // assignee (doer) DEĞİL
    const data = persisted(prisma);
    expect(data.caseEscalationLevel).toBe("RESPONSIBLE");
    expect(data.caseLastNotifiedLevel).toBe("RESPONSIBLE");
    expect(res).toEqual({ processed: 1, notified: 1, skipped: 0, failed: 0 });
    expect(eventOfType(prisma, "NOTIFICATION_SENT")).toMatchObject({ toLevel: "RESPONSIBLE", deliveryStatus: "SENT", caseId: "c1", taskId: "tk1" });
  });

  it("(2) real staff owner (lawyer yok) → RESPONSIBLE maili staff.email'e", async () => {
    const prisma = buildPrisma({}, { case: caseWith({ responsibleStaff: { id: "responsibleStaff", tenantId: "t1", isActive: true, firstName: "Büşra", lastName: "Atmaca", email: "staff@buro.com" } }) }) as any;
    const notifier = buildNotifier("SENT") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    await svc.processCaseTaskEscalations(D0);

    expect(notifier.sendEmail.mock.calls[0][1]).toBe("staff@buro.com");
  });

  it("(3) gerçek owner yok ama legacy sorumluPersonel VAR → mail legacy User.email'e (fallback)", async () => {
    const prisma = buildPrisma({}, { case: caseWith({ sorumluPersonel: { id: "sorumluPersonel", tenantId: "t1", isActive: true, name: "Admin", surname: "Kullanıcı", email: "legacy@buro.com" } }) }) as any;
    const notifier = buildNotifier("SENT") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    await svc.processCaseTaskEscalations(D0);

    expect(notifier.sendEmail.mock.calls[0][1]).toBe("legacy@buro.com");
  });

  it("öncelik: lawyer hem staff hem legacy varken lawyer.email kazanır", async () => {
    const prisma = buildPrisma({}, {
      case: caseWith({
        responsibleLawyer: { id: "responsibleLawyer", tenantId: "t1", isActive: true, name: "A", surname: "B", email: "lawyer@buro.com" },
        responsibleStaff: { id: "responsibleStaff", tenantId: "t1", isActive: true, firstName: "C", lastName: "D", email: "staff@buro.com" },
        sorumluPersonel: { id: "sorumluPersonel", tenantId: "t1", isActive: true, name: "E", surname: "F", email: "legacy@buro.com" },
      }),
    }) as any;
    const notifier = buildNotifier("SENT") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);
    await svc.processCaseTaskEscalations(D0);
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("lawyer@buro.com");
  });

  it("(6) owner YOK (lawyer/staff/legacy hiçbiri) → SKIPPED, guard ilerlemez (fail-safe)", async () => {
    const prisma = buildPrisma({}, { case: caseWith() }) as any; // hiç owner yok
    const notifier = buildNotifier() as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    const res = await svc.processCaseTaskEscalations(D0);

    expect(notifier.sendEmail).not.toHaveBeenCalled();
    const data = persisted(prisma);
    expect(data.caseEscalationLevel).toBe("RESPONSIBLE"); // zaman çizelgesi kalıcı
    expect(data.caseLastNotifiedLevel).toBeNull(); // SKIPPED → guard ilerlemez
    expect(res).toEqual({ processed: 1, notified: 0, skipped: 1, failed: 0 });
    expect(eventOfType(prisma, "NOTIFICATION_SKIPPED")).toMatchObject({ toLevel: "RESPONSIBLE", deliveryStatus: "SKIPPED" });
  });

  it("(5) assigneeId=null görev SORGUYA GİRER + owner'a eskale olur (assignee filtresi yok)", async () => {
    const prisma = buildPrisma({}, { assigneeId: null, assignee: null }) as any; // G4a sonrası atanmamış
    const notifier = buildNotifier("SENT") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    const res = await svc.processCaseTaskEscalations(D0);

    const where = prisma.task.findMany.mock.calls[0][0].where;
    expect(where.assigneeId).toBeUndefined(); // filtre yok
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("lawyer@buro.com"); // atanmamış olsa bile owner'a
    expect(res.processed).toBe(1);
  });

  it("gönderim FAILED → guard baseline (null) KALIR + failed=1, tier kalıcı", async () => {
    const prisma = buildPrisma() as any;
    const notifier = buildNotifier("FAILED") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    const res = await svc.processCaseTaskEscalations(D0);

    expect(res).toEqual({ processed: 1, notified: 0, skipped: 0, failed: 1 });
    const data = persisted(prisma);
    expect(data.caseLastNotifiedLevel).toBeNull();
    expect(data.caseEscalationLevel).toBe("RESPONSIBLE");
    expect(eventOfType(prisma, "NOTIFICATION_FAILED")).toMatchObject({ toLevel: "RESPONSIBLE", deliveryStatus: "FAILED" });
  });

  it("K-EK-21: teslimi BELİRSİZ → guard ilerler (yeniden gönderilmez), gönderildi SAYILMAZ, iz UNCERTAIN", async () => {
    const prisma = buildPrisma() as any;
    const notifier = buildNotifier("UNCERTAIN") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    const res = await svc.processCaseTaskEscalations(D0);

    expect(res).toEqual({ processed: 1, notified: 0, skipped: 0, failed: 1 });
    expect(persisted(prisma).caseLastNotifiedLevel).toBe("RESPONSIBLE");
    expect(eventOfType(prisma, "NOTIFICATION_SENT")).toBeUndefined();
    expect(eventOfType(prisma, "NOTIFICATION_FAILED")).toMatchObject({ toLevel: "RESPONSIBLE", deliveryStatus: "UNCERTAIN" });
  });

  it("K-D2: RESPONSIBLE süresi doldu + hasTeamLead=false → MANAGER'a; TIER_ADVANCED", async () => {
    const now = addDays(D0, 2);
    const prisma = buildPrisma(
      { escalationTeamLeadLawyerIds: [] },
      { caseEscalationLevel: "RESPONSIBLE", caseLastNotifiedLevel: "RESPONSIBLE", caseNextFollowUpAt: now }
    ) as any;
    const notifier = buildNotifier("SENT") as any;
    const svc = new CaseTaskEscalationService(prisma, notifier, { report: jest.fn().mockResolvedValue(undefined) } as any);

    await svc.processCaseTaskEscalations(now);

    const data = persisted(prisma);
    expect(data.caseEscalationLevel).toBe("MANAGER");
    expect(prisma.lawyer.findMany).toHaveBeenCalled();
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("mgr@buro.com");
    expect(eventOfType(prisma, "TIER_ADVANCED")).toMatchObject({ fromLevel: "RESPONSIBLE", toLevel: "MANAGER" });
  });

  it("hedef sorgu DİSJOİNT: LEGAL_WORKFLOW + caseId≠null + PENDING/IN_PROGRESS (assigneeId filtresi YOK)", async () => {
    const prisma = buildPrisma() as any;
    const svc = new CaseTaskEscalationService(prisma, buildNotifier() as any, { report: jest.fn().mockResolvedValue(undefined) } as any);

    await svc.processCaseTaskEscalations(D0);

    const where = prisma.task.findMany.mock.calls[0][0].where;
    expect(where.taskCategory).toBe("LEGAL_WORKFLOW");
    expect(where.caseId).toEqual({ not: null });
    expect(where.case).toEqual({ tenantId: "t1" });
    expect(prisma.task.findMany.mock.calls[0][0].include).toEqual({ case: { select: { fileNumber: true } } });
    expect(where.assigneeId).toBeUndefined(); // G4b: assigneeId artık filtrelenmez
    expect(where.status).toEqual({ in: ["PENDING", "IN_PROGRESS"] });
  });
});

describe("CaseTaskEscalationService — tek görevin hatası turu durdurmaz", () => {
  afterEach(() => {
    delete process.env.CASE_TASK_ESCALATION_ENABLED;
  });
  const setup = (prisma: any) => {
    const report = jest.fn().mockResolvedValue(undefined);
    const notifier = buildNotifier("SENT");
    const svc = new CaseTaskEscalationService(prisma, notifier as any, { report } as any);
    jest.spyOn((svc as any).logger, "error").mockImplementation(() => undefined);
    return { svc, report, notifier };
  };
  const twoOffices = () => {
    const prisma = buildPrisma() as any;
    prisma.tenant.findMany.mockResolvedValue([{ id: "t1", office: office() }, { id: "t2", office: office() }]);
    prisma.task.findMany.mockImplementation(async ({ where }: any) =>
      where.reviewStatus ? [] : where.tenantId === "t1" ? [task({ id: "bozuk" }), task({ id: "saglam" })] : [task({ id: "oteki" })]);
    return prisma;
  };
  const updated = (prisma: any) => Array.from(new Set(prisma.task.update.mock.calls.map(([args]: any) => args.where.id)));

  it("eskalasyon: düşen görev hatalı sayılır; aynı büronun ve öteki büronun görevleri işlenir, tur 'hatalı' kaydedilir", async () => {
    const prisma = twoOffices();
    prisma.task.update.mockImplementation(async ({ where }: any) => {
      if (where.id === "bozuk") throw new Error("sentetik satır hatası");
    });
    const { svc, report, notifier } = setup(prisma);

    const res = await svc.processCaseTaskEscalations(D0);

    expect(updated(prisma)).toEqual(["bozuk", "saglam", "oteki"]);
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1); // yalnız "saglam": "bozuk" yazılamaz, "oteki" büronun alıcısı yok
    expect(res).toMatchObject({ processed: 3, failed: 1 });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ operation: "caseTaskEscalation.scheduledRun", tenantId: "t1" });

    process.env.CASE_TASK_ESCALATION_ENABLED = "true";
    await svc.scheduledRun();
    expect(caseTaskEscalationStatus()).toMatchObject({ lastRunFailed: true });
  });

  it("eskalasyon: yazım sürekli düşüyorsa hiçbir turda ileti gitmez; her görev hatalı sayılır", async () => {
    const prisma = twoOffices();
    prisma.task.update.mockRejectedValue(new Error("sentetik: salt okunur veritabanı"));
    const { svc, notifier } = setup(prisma);

    for (let tour = 0; tour < 3; tour++) {
      expect(await svc.processCaseTaskEscalations(D0)).toEqual({ processed: 3, notified: 0, skipped: 0, failed: 3, taskErrors: 3 });
    }

    expect(notifier.sendEmail).not.toHaveBeenCalled();
  });

  it("eskalasyon: yazım ileti gittikten sonra düşerse tur durur, tur başına en çok bir görevin iletisi yinelenir", async () => {
    const prisma = twoOffices();
    prisma.task.update.mockImplementation(async ({ data }: any) => {
      if (data.caseLastNotifiedLevel) throw new Error("sentetik: gönderim sonrası yazım hatası");
    });
    const { svc, report, notifier } = setup(prisma);

    for (let tour = 0; tour < 3; tour++) {
      expect(await svc.processCaseTaskEscalations(D0)).toEqual({ processed: 1, notified: 1, skipped: 0, failed: 1, taskErrors: 1 });
    }

    expect(notifier.sendEmail).toHaveBeenCalledTimes(3);
    expect(report).toHaveBeenCalledTimes(3);
  });

  it("eskalasyon: bir büronun görev listesi okunamazsa öteki büro işlenir", async () => {
    const prisma = twoOffices();
    const read = prisma.task.findMany.getMockImplementation();
    prisma.task.findMany.mockImplementation(async (args: any) => {
      if (args.where.tenantId === "t1") throw new Error("sentetik okuma hatası");
      return read(args);
    });
    const { svc, report } = setup(prisma);

    await svc.processCaseTaskEscalations(D0);

    expect(updated(prisma)).toEqual(["oteki"]);
    expect(report.mock.calls[0][0]).toMatchObject({ tenantId: "t1" });
  });

  it("kontrol uyarısı: özel gün okuması düşen büro öteki büronun uyarısını engellemez, tur 'hatalı' kaydedilir", async () => {
    const prisma = buildPrisma() as any;
    const reviewSubmittedAt = new Date("2020-01-06T10:00:00+03:00");
    prisma.tenant.findMany.mockResolvedValue([]);
    prisma.task.findMany.mockResolvedValue([
      { id: "a", tenantId: "t1", reviewSubmittedAt }, { id: "b", tenantId: "t2", reviewSubmittedAt },
    ]);
    prisma.task.count = jest.fn().mockResolvedValue(1);
    prisma.specialDay = { findMany: jest.fn(async ({ where }: any) => {
      if (where.OR[0].tenantId === "t1") throw new Error("sentetik okuma hatası");
      return [];
    }) };
    prisma.taskHistoryEvent = { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) };
    prisma.$queryRaw = jest.fn().mockResolvedValue([]);
    prisma.$transaction = (run: any) => run(prisma);
    const { svc, report } = setup(prisma);

    process.env.CASE_TASK_ESCALATION_ENABLED = "true";
    await svc.scheduledRun();

    expect(prisma.taskHistoryEvent.create.mock.calls.map(([args]: any) => args.data.taskId)).toEqual(["b"]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ operation: "caseTaskEscalation.overdueReviewAlerts", tenantId: "t1" });
    expect(caseTaskEscalationStatus()).toMatchObject({ lastRunFailed: true });
  });
});

describe("CaseTaskEscalationService.scheduledRun (flag)", () => {
  afterEach(() => {
    delete process.env.CASE_TASK_ESCALATION_ENABLED;
  });

  it("flag KAPALI (varsayılan) → hiçbir şey yapmaz (tenant sorgusu yok)", async () => {
    const prisma = buildPrisma() as any;
    const svc = new CaseTaskEscalationService(prisma, buildNotifier() as any, { report: jest.fn().mockResolvedValue(undefined) } as any);

    await svc.scheduledRun();

    expect(prisma.tenant.findMany).not.toHaveBeenCalled();
  });

  it("flag AÇIK → işler (tenant sorgusu yapılır)", async () => {
    process.env.CASE_TASK_ESCALATION_ENABLED = "true";
    const prisma = buildPrisma() as any;
    const svc = new CaseTaskEscalationService(prisma, buildNotifier() as any, { report: jest.fn().mockResolvedValue(undefined) } as any);

    await svc.scheduledRun();

    expect(prisma.tenant.findMany).toHaveBeenCalled();
  });
});
