import { AutomationService } from "../automation.service";
import { PoaExpiryDeliveryService } from "../poa-expiry-delivery.service";

const NOW = new Date("2026-06-27T09:00:00.000Z");
const EXPIRY = new Date("2026-07-20T00:00:00.000Z");

function p2002() {
  return Object.assign(new Error("unique violation"), { code: "P2002" });
}

function lawyer(overrides: any = {}) {
  return {
    id: overrides.id || "law-1",
    tenantId: overrides.tenantId || "t1",
    name: overrides.name || "Ada",
    surname: overrides.surname || "Lovelace",
    email: overrides.email ?? "ada@law.test",
    isActive: overrides.isActive ?? true,
    userId: overrides.userId ?? null,
    user: overrides.user,
  };
}

function poa(overrides: any = {}) {
  return {
    id: overrides.id || "poa-1",
    validUntil: overrides.validUntil || EXPIRY,
    client: overrides.client || { id: "client-1", tenantId: "t1", displayName: "Client A" },
    lawyers: overrides.lawyers || [],
  };
}

function link(lawyerRow: any, overrides: any = {}) {
  return {
    id: overrides.id || `link-${lawyerRow.id}`,
    isPrimary: overrides.isPrimary ?? false,
    createdAt: overrides.createdAt || new Date("2026-01-01T00:00:00.000Z"),
    lawyer: lawyerRow,
  };
}

function build(overrides: any = {}) {
  const delivery = {
    create: jest.fn(async ({ data }) => ({ id: "delivery-1", ...data })),
    findUnique: jest.fn(),
    updateMany: jest.fn(async () => ({ count: 0 })),
    update: jest.fn(async ({ data }) => ({ id: "delivery-1", ...data })),
    groupBy: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
  };
  const defaultOfficeSettings = [{
    tenantId: "t1",
    poaExpiryNotificationEnabled: true,
    poaExpiryThresholdDays: 30,
    poaExpiryRecipientLawyerIds: [],
  }];
  const prisma: any = {
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    clientPowerOfAttorney: {
      findMany: jest.fn().mockResolvedValue(overrides.poas || []),
      findFirst: jest.fn(async ({ where }) => overrides.poas?.find((row: any) => row.id === where.id) ?? null),
    },
    office: {
      findUnique: jest.fn(async () => ({ ...overrides.officeSettings?.[0], ...overrides.office })),
      findMany: jest.fn().mockResolvedValue(overrides.officeSettings || defaultOfficeSettings),
    },
    lawyer: { findMany: jest.fn(async ({ where }) => [
      ...(overrides.managers || []),
      ...(overrides.poas || []).flatMap((p: any) => p.lawyers.map((link: any) => link.lawyer)),
    ].filter(row => row && where.id.in.includes(row.id))) },
    user: { findMany: jest.fn().mockResolvedValue(overrides.admins || []) },
    notificationQueue: { create: jest.fn() },
    poaExpiryNotificationDelivery: delivery,
  };
  prisma.$transaction = jest.fn((fn: any) => fn({ poaExpiryNotificationDelivery: delivery }));
  const notifier: any = { sendEmail: jest.fn().mockResolvedValue(overrides.dispatch || "SENT") };
  const service = new PoaExpiryDeliveryService(prisma, notifier);
  return { service, prisma, notifier, delivery };
}

describe("PoaExpiryDeliveryService", () => {
  it("havuz okunamazsa yalnız etkilenen kaydı durdurur, sıradaki birincil avukata devam eder", async () => {
    const previous = process.env.OFFICE_WORK_POOL_READ_SOURCE;
    process.env.OFFICE_WORK_POOL_READ_SOURCE = "EFFECTIVE_DATED";
    try {
      const { service, notifier, delivery, prisma } = build({
        poas: [poa(), poa({ id: "poa-2", lawyers: [link(lawyer(), { isPrimary: true })] })],
      });
      expect(await service.sendExpiringPoaNotifications(NOW)).toMatchObject({ scanned: 2, failed: 1, sent: 1 });
      expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
      expect(prisma.user.findMany).not.toHaveBeenCalled();
      expect(delivery.create.mock.calls[0][0].data.recipientSource).toBe("PRIMARY_ATTORNEY");
    } finally {
      if (previous === undefined) delete process.env.OFFICE_WORK_POOL_READ_SOURCE;
      else process.env.OFFICE_WORK_POOL_READ_SOURCE = previous;
    }
  });

  it("primary attorney varsa yalniz onu recipient yapar ve dedupe expiry tarihini kullanir", async () => {
    const primary = lawyer({ id: "law-primary", email: " PRIMARY@LAW.TEST ", userId: "user-primary" });
    const secondary = lawyer({ id: "law-secondary", email: "secondary@law.test" });
    const { service, notifier, delivery } = build({
      poas: [poa({ lawyers: [link(secondary), link(primary, { isPrimary: true })] })],
    });

    const result = await service.sendExpiringPoaNotifications(NOW);

    expect(result.sent).toBe(1);
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("primary@law.test");
    const data = delivery.create.mock.calls[0][0].data;
    expect(data.recipientSource).toBe("PRIMARY_ATTORNEY");
    expect(data.recipientUserId).toBe("user-primary");
    expect(data.dedupeKey).toContain("2026-07-20");
    expect(data.dedupeKey).not.toContain("2026-06-27");
  });


  it("manual client-scoped command filters by tenant/client and reuses delivery semantics", async () => {
    const primary = lawyer({ id: "law-primary", email: "primary@law.test", userId: "user-primary" });
    const { service, prisma, notifier, delivery } = build({
      poas: [poa({ lawyers: [link(primary, { isPrimary: true })] })],
    });

    const result = await service.sendExpiringPoaNotificationsForClient("t1", "client-1", NOW);

    expect(result).toMatchObject({ scanned: 1, recipients: 1, sent: 1, failed: 0 });
    expect(prisma.clientPowerOfAttorney.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ clientId: "client-1", client: { tenantId: "t1" } }),
    }));
    expect(delivery.create.mock.calls[0][0].data).toMatchObject({ tenantId: "t1", clientId: "client-1" });
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("primary@law.test");
  });
  it("primary yoksa aktif POA attorney'lerini tenant ve email guard ile kullanir", async () => {
    const a = lawyer({ id: "law-a", email: "a@law.test" });
    const b = lawyer({ id: "law-b", email: "b@law.test" });
    const cross = lawyer({ id: "law-x", tenantId: "t2", email: "x@law.test" });
    const inactive = lawyer({ id: "law-i", email: "i@law.test", isActive: false });
    const { service, notifier, delivery } = build({
      poas: [poa({ lawyers: [link(a), link(cross), link(inactive), link(b)] })],
    });

    await service.sendExpiringPoaNotifications(NOW);

    expect(notifier.sendEmail.mock.calls.map((c: any[]) => c[1])).toEqual(["a@law.test", "b@law.test"]);
    expect(delivery.create.mock.calls.map((c: any[]) => c[0].data.recipientSource)).toEqual([
      "POA_ATTORNEY",
      "POA_ATTORNEY",
    ]);
  });

  it("avukat yoksa ayni tenant escalation manager'a duser ve cross-tenant manager'i kullanmaz", async () => {
    const manager = lawyer({ id: "mgr-good", email: "mgr@law.test" });
    const cross = lawyer({ id: "mgr-cross", tenantId: "t2", email: "cross@law.test" });
    const { service, prisma, notifier } = build({
      poas: [poa()],
      office: { escalationManagerLawyerIds: ["mgr-cross", "mgr-good"] },
      managers: [cross, manager],
    });

    await service.sendExpiringPoaNotifications(NOW);

    expect(prisma.lawyer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: "t1", id: { in: ["mgr-cross", "mgr-good"] }, isActive: true }),
    }));
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("mgr@law.test");
  });

  it("manager yoksa ayni tenant aktif admin fallback kullanir", async () => {
    const { service, prisma, notifier, delivery } = build({
      poas: [poa()],
      admins: [{ id: "admin-1", tenantId: "t1", email: "admin@law.test", name: "Admin", surname: "A", isActive: true }],
    });

    await service.sendExpiringPoaNotifications(NOW);

    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: "t1", role: "ADMIN", isActive: true, email: { not: "" } },
    }));
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("admin@law.test");
    expect(delivery.create.mock.calls[0][0].data.recipientSource).toBe("ADMIN_FALLBACK");
  });

  it("SENT dedupe kaydi varsa ikinci cron mail gondermez", async () => {
    const { service, notifier, delivery } = build({ poas: [poa({ lawyers: [link(lawyer())] })] });
    delivery.create.mockRejectedValueOnce(p2002());
    delivery.findUnique.mockResolvedValueOnce({ id: "d-sent", status: "SENT", attempts: 1 });

    const result = await service.sendExpiringPoaNotifications(NOW);

    expect(result.skipped).toBe(1);
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(delivery.updateMany).not.toHaveBeenCalled();
  });

  it("P2002 + fresh PENDING race durumunda mail tekrari yapmaz", async () => {
    const { service, notifier, delivery } = build({ poas: [poa({ lawyers: [link(lawyer())] })] });
    delivery.create.mockRejectedValueOnce(p2002());
    delivery.findUnique.mockResolvedValueOnce({ id: "d-pending", status: "PENDING", attempts: 1, reservedAt: NOW });

    await service.sendExpiringPoaNotifications(NOW);

    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(delivery.updateMany).not.toHaveBeenCalled();
  });

  it("stale PENDING atomik claim ile retry edilir", async () => {
    const stale = new Date("2026-06-27T08:00:00.000Z");
    const { service, notifier, delivery } = build({ poas: [poa({ lawyers: [link(lawyer())] })] });
    delivery.create.mockRejectedValueOnce(p2002());
    delivery.findUnique
      .mockResolvedValueOnce({ id: "d-stale", dedupeKey: "k", status: "PENDING", attempts: 1, reservedAt: stale })
      .mockResolvedValueOnce({ id: "d-stale", dedupeKey: "k", status: "PENDING", attempts: 2, reservedAt: NOW });
    delivery.updateMany.mockResolvedValueOnce({ count: 1 });

    await service.sendExpiringPoaNotifications(NOW);

    expect(delivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "PENDING", attempts: { lt: 3 } }),
      data: expect.objectContaining({ attempts: { increment: 1 }, reservedAt: NOW }),
    }));
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("FAILED retry zamani geldiyse yeniden denenir", async () => {
    const { service, notifier, delivery } = build({ poas: [poa({ lawyers: [link(lawyer())] })] });
    delivery.create.mockRejectedValueOnce(p2002());
    delivery.findUnique
      .mockResolvedValueOnce({ id: "d-failed", dedupeKey: "k", status: "FAILED", attempts: 1, nextRetryAt: new Date("2026-06-27T08:00:00.000Z") })
      .mockResolvedValueOnce({ id: "d-failed", dedupeKey: "k", status: "PENDING", attempts: 2 });
    delivery.updateMany.mockResolvedValueOnce({ count: 1 });

    await service.sendExpiringPoaNotifications(NOW);

    expect(delivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "FAILED", attempts: { lt: 3 } }),
      data: expect.objectContaining({ status: "PENDING", attempts: { increment: 1 } }),
    }));
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("max attempts asildiysa tekrar denenmez", async () => {
    const { service, notifier, delivery } = build({ poas: [poa({ lawyers: [link(lawyer())] })] });
    delivery.create.mockRejectedValueOnce(p2002());
    delivery.findUnique.mockResolvedValueOnce({ id: "d-max", status: "FAILED", attempts: 3, nextRetryAt: new Date("2026-06-27T08:00:00.000Z") });

    await service.sendExpiringPoaNotifications(NOW);

    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(delivery.updateMany).not.toHaveBeenCalled();
  });

  it("TenantNotifier FAILED donerse ayni row FAILED olur ve lastError kisa kalir", async () => {
    const { service, delivery } = build({ poas: [poa({ lawyers: [link(lawyer())] })], dispatch: "FAILED" });

    await service.sendExpiringPoaNotifications(NOW);

    expect(delivery.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "delivery-1" },
      data: expect.objectContaining({ status: "FAILED", lastError: expect.any(String) }),
    }));
    expect(delivery.update.mock.calls[0][0].data.lastError.length).toBeLessThanOrEqual(500);
  });

  // ACT-07: büro-geneli POA expiry ayarları (eşik/enable/alıcı-override)
  it("K-EK-21: sonucu belirsiz teslim deneme hakkını kapatır; sonraki çalışma ikinci e-postayı göndermez", async () => {
    const { service, delivery, notifier } = build({ poas: [poa({ lawyers: [link(lawyer())] })], dispatch: "UNCERTAIN" });
    expect(await service.sendExpiringPoaNotifications(NOW)).toMatchObject({ sent: 0, failed: 1 });
    const stored = delivery.update.mock.calls[0][0].data as any;
    expect(stored).toEqual({ status: "FAILED", attempts: 3, nextRetryAt: null, lastError: "Delivery uncertain; automatic resend suppressed" });

    // İki saat sonraki çalışma aynı kaydı bulur (bekleme süresi 60 dakikadır).
    delivery.create.mockRejectedValueOnce(p2002());
    delivery.findUnique
      .mockResolvedValueOnce({ id: "delivery-1", attempts: 1, ...stored })
      .mockResolvedValueOnce({ id: "delivery-1", attempts: 2, status: "PENDING" });
    delivery.updateMany.mockResolvedValueOnce({ count: 1 });
    expect(await service.sendExpiringPoaNotifications(new Date(NOW.getTime() + 2 * 3_600_000))).toMatchObject({ sent: 0, failed: 0, skipped: 1 });
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("K-EK-23: gönderim anahtarı kapalıyken rezervasyon ve deneme hakkı harcanmaz; açılınca uyarı gider", async () => {
    const { service, delivery, notifier } = build({ poas: [poa({ lawyers: [link(lawyer())] })] });
    process.env.OUTBOUND_MESSAGING_DISABLED = "1";
    try {
      expect(await service.sendExpiringPoaNotifications(NOW)).toMatchObject({ sent: 0, failed: 0, skipped: 1 });
    } finally {
      delete process.env.OUTBOUND_MESSAGING_DISABLED;
    }
    expect(delivery.create).not.toHaveBeenCalled();
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(await service.sendExpiringPoaNotifications(NOW)).toMatchObject({ sent: 1 });
  });

  it("büro poaExpiryNotificationEnabled=false ise o büronun POA'ları atlanır, mail gitmez", async () => {
    const { service, notifier } = build({
      poas: [poa({ lawyers: [link(lawyer())] })],
      officeSettings: [{ tenantId: "t1", poaExpiryNotificationEnabled: false, poaExpiryThresholdDays: 30, poaExpiryRecipientLawyerIds: [] }],
    });

    const result = await service.sendExpiringPoaNotifications(NOW);

    expect(result.skipped).toBe(1);
    expect(result.sent).toBe(0);
    expect(notifier.sendEmail).not.toHaveBeenCalled();
  });

  it("büronun özel eşiği (thresholdDays) mevcut vadeyi kapsamıyorsa POA atlanır", async () => {
    // EXPIRY = 2026-07-20, NOW = 2026-06-27 → ~23 gün kaldı; eşik 10 gün olursa dışarıda kalır.
    const { service, notifier } = build({
      poas: [poa({ lawyers: [link(lawyer())] })],
      officeSettings: [{ tenantId: "t1", poaExpiryNotificationEnabled: true, poaExpiryThresholdDays: 10, poaExpiryRecipientLawyerIds: [] }],
    });

    const result = await service.sendExpiringPoaNotifications(NOW);

    expect(result.skipped).toBe(1);
    expect(notifier.sendEmail).not.toHaveBeenCalled();
  });

  it("büronun özel eşiği genişse (60 gün) 23 gün kalan POA dahil edilir ve windowKey eşiği yansıtır", async () => {
    const { service, notifier, delivery } = build({
      poas: [poa({ lawyers: [link(lawyer())] })],
      officeSettings: [{ tenantId: "t1", poaExpiryNotificationEnabled: true, poaExpiryThresholdDays: 60, poaExpiryRecipientLawyerIds: [] }],
    });

    const result = await service.sendExpiringPoaNotifications(NOW);

    expect(result.sent).toBe(1);
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
    expect(delivery.create.mock.calls[0][0].data.windowKey).toBe("D60");
    expect(delivery.create.mock.calls[0][0].data.dedupeKey).toContain(":D60");
  });

  it.each(["bağı kaldırılan", "kapatılan"])("rezervasyondan sonra %s vekâletin eski alıcısına teslim etmez", async kind => {
    const original = poa({ lawyers: [link(lawyer(), { isPrimary: true })] });
    const { service, notifier, delivery, prisma } = build({ poas: [original] });
    delivery.create.mockImplementation(async ({ data }) => {
      prisma.clientPowerOfAttorney.findFirst.mockResolvedValue(kind === "kapatılan" ? null : poa());
      return { id: "delivery", ...data };
    });
    const result = await service.sendExpiringPoaNotifications(NOW);
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(result).toMatchObject({ failed: 1, sent: 0 });
    expect(prisma.clientPowerOfAttorney.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        tenantId: "t1", id: original.id, clientId: original.client.id, isLimited: true, isActive: true,
        status: "ACTIVE", validUntil: original.validUntil,
      }),
    }));
    expect(delivery.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", lastError: "Recipient not confirmed" }),
    }));
  });

  it("rezervasyon sırasında iptal edilen kişisel seçime teslim etmez", async () => {
    const managers = ["first", "second"].map(id => lawyer({ id, email: id + "@example.test" }));
    const office = { tenantId: "t1", poaExpiryRecipientLawyerIds: ["first", "second"] };
    const { service, notifier, delivery } = build({ poas: [poa()], managers, officeSettings: [office] });
    delivery.create.mockImplementation(async ({ data }) => {
      if (data.recipientEmail === "second@example.test") office.poaExpiryRecipientLawyerIds = ["first"];
      return { id: "delivery", ...data };
    });
    await service.sendExpiringPoaNotifications(NOW);
    expect(notifier.sendEmail.mock.calls.map((call: any[]) => call[1])).toEqual(["first@example.test"]);
  });

  it("büronun poaExpiryRecipientLawyerIds override'ı geçerliyse waterfall'ı atlar, OFFICE_OVERRIDE kullanılır", async () => {
    const overrideLawyer = lawyer({ id: "override-1", email: "override@law.test" });
    const primary = lawyer({ id: "law-primary", email: "primary@law.test", userId: "user-primary" });
    const { service, prisma, notifier, delivery } = build({
      poas: [poa({ lawyers: [link(primary, { isPrimary: true })] })],
      officeSettings: [{ tenantId: "t1", poaExpiryNotificationEnabled: true, poaExpiryThresholdDays: 30, poaExpiryRecipientLawyerIds: ["override-1"] }],
      managers: [overrideLawyer],
    });

    await service.sendExpiringPoaNotifications(NOW);

    expect(prisma.lawyer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: "t1", id: { in: ["override-1"] }, isActive: true }),
    }));
    expect(notifier.sendEmail.mock.calls[0][1]).toBe("override@law.test");
    expect(delivery.create.mock.calls[0][0].data.recipientSource).toBe("OFFICE_OVERRIDE");
  });

  it("override tanımlı ama geçerli avukat bulunamazsa mevcut waterfall'a (primary) düşer", async () => {
    const primary = lawyer({ id: "law-primary", email: "primary@law.test", userId: "user-primary" });
    const { service, notifier, delivery } = build({
      poas: [poa({ lawyers: [link(primary, { isPrimary: true })] })],
      officeSettings: [{ tenantId: "t1", poaExpiryNotificationEnabled: true, poaExpiryThresholdDays: 30, poaExpiryRecipientLawyerIds: ["missing-1"] }],
      managers: [], // override id çözülemez (silinmiş/pasif)
    });

    await service.sendExpiringPoaNotifications(NOW);

    expect(notifier.sendEmail.mock.calls[0][1]).toBe("primary@law.test");
    expect(delivery.create.mock.calls[0][0].data.recipientSource).toBe("PRIMARY_ATTORNEY");
  });

  it("office kaydı hiç yoksa (findMany boş) DEFAULT (enabled, 30 gün) davranış korunur", async () => {
    const { service, notifier, delivery } = build({
      poas: [poa({ lawyers: [link(lawyer())] })],
      officeSettings: [],
    });

    const result = await service.sendExpiringPoaNotifications(NOW);

    expect(result.sent).toBe(1);
    expect(notifier.sendEmail).toHaveBeenCalledTimes(1);
    expect(delivery.create.mock.calls[0][0].data.windowKey).toBe("D30");
  });
});

describe("AutomationService POA queue bypass", () => {
  const originalFlag = process.env.POA_EXPIRY_NOTIFICATION_ENABLED;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.POA_EXPIRY_NOTIFICATION_ENABLED;
    else process.env.POA_EXPIRY_NOTIFICATION_ENABLED = originalFlag;
  });

  it("sendExpiringPoaNotifications NotificationQueue yazmaz, PoaExpiryDeliveryService'e delege eder (flag ON)", async () => {
    process.env.POA_EXPIRY_NOTIFICATION_ENABLED = "true";
    const prisma: any = { notificationQueue: { create: jest.fn() } };
    const poaDelivery: any = {
      sendExpiringPoaNotifications: jest.fn().mockResolvedValue({ scanned: 1, recipients: 1, sent: 1, failed: 0, skipped: 0 }),
    };
    const service = new AutomationService(prisma, {} as any, poaDelivery, {} as any, {} as any);

    await service.sendExpiringPoaNotifications();

    expect(poaDelivery.sendExpiringPoaNotifications).toHaveBeenCalledTimes(1);
    expect(prisma.notificationQueue.create).not.toHaveBeenCalled();
  });
});