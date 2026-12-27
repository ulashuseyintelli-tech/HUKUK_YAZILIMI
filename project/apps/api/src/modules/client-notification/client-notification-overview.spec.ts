import { ClientNotificationService } from "./client-notification.service";
import { notificationFinanceWhere } from "../work-scope-permission/notification-finance-scope";

/**
 * Bildirim Kontrol Merkezi overview — birim testi (PR-N2/P2 POA delivery).
 * Dogrular: tenant-scope her sorguda; yalniz gercek kaynaklar; simule NotificationQueue yok;
 * POA karti yeni PoaExpiryNotificationDelivery logundan beslenir.
 */
describe("ClientNotificationService.getNotificationOverview", () => {
  const tenantId = "t1";
  const savedPoaFlag = process.env.POA_EXPIRY_NOTIFICATION_ENABLED;
  beforeEach(() => { process.env.POA_EXPIRY_NOTIFICATION_ENABLED = "true"; });
  afterEach(() => {
    if (savedPoaFlag === undefined) delete process.env.POA_EXPIRY_NOTIFICATION_ENABLED;
    else process.env.POA_EXPIRY_NOTIFICATION_ENABLED = savedPoaFlag;
  });

  function buildService(overrides?: { prisma?: any; office?: any }) {
    const prisma: any = {
      clientNotification: {
        groupBy: jest.fn().mockResolvedValue([
          { status: "SENT", _count: { _all: 5 } },
          { status: "FAILED", _count: { _all: 2 } },
          { status: "PENDING", _count: { _all: 1 } },
        ]),
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              id: "n1",
              createdAt: new Date("2026-06-26T09:00:00.000Z"),
              channel: "EMAIL",
              type: "HATIRLATMA",
              status: "SENT",
              subject: "Konu",
              errorMessage: null,
              client: { displayName: "Ada Lovelace", firstName: null, lastName: null, companyName: null },
            },
          ])
          .mockResolvedValueOnce([
            { errorMessage: "SMTP auth failed", channel: "EMAIL", createdAt: new Date("2026-06-25T10:00:00.000Z") },
            { errorMessage: "SMTP auth failed", channel: "EMAIL", createdAt: new Date("2026-06-26T08:00:00.000Z") },
            { errorMessage: "Telefon yok", channel: "SMS", createdAt: new Date("2026-06-24T10:00:00.000Z") },
          ]),
      },
      escalationEvent: {
        groupBy: jest.fn().mockResolvedValue([
          { deliveryStatus: "SENT", _count: { _all: 3 } },
          { deliveryStatus: "FAILED", _count: { _all: 1 } },
        ]),
      },
      poaExpiryNotificationDelivery: {
        groupBy: jest.fn().mockResolvedValue([
          { status: "PENDING", _count: { _all: 1 } },
          { status: "SENT", _count: { _all: 2 } },
          { status: "FAILED", _count: { _all: 1 } },
        ]),
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              id: "poa-delivery-1",
              createdAt: new Date("2026-06-24T09:00:00.000Z"),
              status: "SENT",
              recipientEmail: "lawyer@example.com",
              recipientSource: "PRIMARY_ATTORNEY",
              lastError: null,
              client: { displayName: "POA Client", firstName: null, lastName: null, companyName: null },
            },
          ])
          .mockResolvedValueOnce([
            { lastError: "SMTP POA failed", updatedAt: new Date("2026-06-26T07:00:00.000Z") },
          ]),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ sentAt: new Date("2026-06-24T09:00:00.000Z"), updatedAt: new Date("2026-06-24T09:00:00.000Z") })
          .mockResolvedValueOnce({ updatedAt: new Date("2026-06-26T07:00:00.000Z") }),
      },
      notificationQueue: { groupBy: jest.fn(), findMany: jest.fn(), count: jest.fn() },
      ...overrides?.prisma,
    };

    const officeService: any = {
      getSmtpSettings: jest
        .fn()
        .mockResolvedValue({ smtpHost: "smtp.x", smtpUser: "u", smtpPass: "********", smtpFromEmail: "a@b.com" }),
      getSmsSettings: jest
        .fn()
        .mockResolvedValue({ smsProvider: "NETGSM", smsApiKey: "********", smsApiSecret: "********", smsSender: "BURO" }),
      getGreetingSettings: jest.fn().mockResolvedValue({ autoGreetingEnabled: true, autoGreetingTime: "09:00" }),
      getPoaExpirySettings: jest.fn().mockResolvedValue({ poaExpiryNotificationEnabled: true, poaExpiryRecipientLawyerIds: ["private-poa-lawyer"] }),
      getEscalationSettings: jest.fn().mockResolvedValue({
        opReminderDays: 3,
        opFounderDays: 6,
        opEmailEnabled: true,
        opSmsEnabled: true,
        escalationManagerLawyerIds: ["a", "b"],
        escalationFounderLawyerIds: ["c"],
      }),
      ...overrides?.office,
    };

    const service = new ClientNotificationService(prisma, officeService);
    return { service, prisma, officeService };
  }

  it("gercek ClientNotification + EscalationEvent sayaclarini uretir ve tenant-scope uygular", async () => {
    const { service, prisma } = buildService();
    const out = await service.getNotificationOverview(tenantId);

    expect(out.stats.last24hSent).toBe(5);
    expect(out.stats.last24hFailed).toBe(2);
    expect(out.stats.last24hPending).toBe(1);
    expect(out.stats.last24hEscalationSent).toBe(3);
    expect(out.stats.last24hEscalationFailed).toBe(1);

    expect(prisma.clientNotification.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId }) })
    );
    expect(prisma.escalationEvent.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId }) })
    );
    expect(prisma.poaExpiryNotificationDelivery.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId }) })
    );
    // Owner kararı 27.12.2026, soru 17-B: aktör verilmediği için hiçbir müvekkilin mali bildirimi sayılmaz ve listelenmez.
    const financeClosed = notificationFinanceWhere([]);
    expect(prisma.clientNotification.groupBy.mock.calls[0][0].where.AND).toEqual([financeClosed]);
    for (const [{ where }] of prisma.clientNotification.findMany.mock.calls) {
      const parts = [where, ...where.AND];
      expect(parts).toContainEqual(expect.objectContaining({ tenantId }));
      expect(parts).toContainEqual(financeClosed);
    }
    for (const call of prisma.poaExpiryNotificationDelivery.findMany.mock.calls) {
      expect(call[0].where).toEqual(expect.objectContaining({ tenantId }));
    }
  });

  it("K-EK-21: teslimi dogrulanamayan (UNCERTAIN) eskalasyon 'gonderildi' degil, basarisiz sayimindadir", async () => {
    const { service } = buildService({
      prisma: {
        escalationEvent: {
          groupBy: jest.fn().mockResolvedValue([
            { deliveryStatus: "SENT", _count: { _all: 3 } },
            { deliveryStatus: "FAILED", _count: { _all: 1 } },
            { deliveryStatus: "UNCERTAIN", _count: { _all: 2 } },
          ]),
        },
      },
    });
    const { stats } = await service.getNotificationOverview(tenantId);
    expect(stats.last24hEscalationSent).toBe(3);
    expect(stats.last24hEscalationFailed).toBe(3);
  });

  it("K-EK-23: gonderim anahtarini ve sistem e-postasinin ayarli olup olmadigini bildirir; ayar adi ya da degeri vermez", async () => {
    const keys = ["OUTBOUND_MESSAGING_DISABLED", "EMAIL_PROVIDER", "SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const;
    const saved = keys.map((key) => [key, process.env[key]] as const);
    const outbound = async (values: Partial<Record<(typeof keys)[number], string>>) => {
      for (const key of keys) {
        if (values[key] === undefined) delete process.env[key];
        else process.env[key] = values[key];
      }
      return (await buildService().service.getNotificationOverview(tenantId)).outbound;
    };
    const smtp = { EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.test.invalid", SMTP_USER: "sentetik", SMTP_PASS: "sentetik" };
    try {
      expect(await outbound({})).toEqual({ disabled: false, systemEmailConfigured: false });
      expect(await outbound({ ...smtp, EMAIL_PROVIDER: "mock" })).toEqual({ disabled: false, systemEmailConfigured: false });
      expect(await outbound({ ...smtp, SMTP_PASS: undefined })).toEqual({ disabled: false, systemEmailConfigured: false });
      expect(await outbound(smtp)).toEqual({ disabled: false, systemEmailConfigured: true });
      expect(await outbound({ ...smtp, OUTBOUND_MESSAGING_DISABLED: "true" })).toEqual({ disabled: true, systemEmailConfigured: true });
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("simule NotificationQueue'ya ASLA dokunmaz", async () => {
    const { service, prisma } = buildService();
    await service.getNotificationOverview(tenantId);
    expect(prisma.notificationQueue.groupBy).not.toHaveBeenCalled();
    expect(prisma.notificationQueue.findMany).not.toHaveBeenCalled();
    expect(prisma.notificationQueue.count).not.toHaveBeenCalled();
  });

  it("sir sizdirmaz; kanal hazir-mi bilgisini dogru verir", async () => {
    const { service } = buildService();
    const out = await service.getNotificationOverview(tenantId);
    const json = JSON.stringify(out);

    expect(json).not.toContain("********");
    expect(json.toLowerCase()).not.toContain("smtppass");
    expect(json.toLowerCase()).not.toContain("apisecret");

    expect(out.channels.email.configured).toBe(true);
    expect(out.channels.email.sender).toBe("a@b.com");
    expect(out.channels.sms.configured).toBe(true);
    expect(out.channels.sms.provider).toBe("NETGSM");
    expect(out.channels.sms.title).toBe("BURO");
  });

  it("basarisizlari sebebe gore gruplar", async () => {
    const { service } = buildService();
    const out = await service.getNotificationOverview(tenantId);

    expect(out.failureGroups.find((f) => f.reason === "SMTP auth failed")?.count).toBe(2);
    expect(out.failureGroups.find((f) => f.reason === "Telefon yok")?.count).toBe(1);
    expect(out.failureGroups.find((f) => f.reason === "SMTP POA failed")?.count).toBe(1);
  });

  it("POA motorunu yeni delivery logdan ACTIVE ve sayili besler", async () => {
    const { service } = buildService();
    const out = await service.getNotificationOverview(tenantId);

    expect(out.engines.poa.status).toBe("ACTIVE");
    expect(out.engines.poa.reason).toBe("DELIVERY_WIRED");
    expect(out.engines.poa.poaExpiry).toMatchObject({ pending: 1, sent: 2, failed: 1 });
    expect(out.engines.poa.poaExpiry.lastSentAt).toBe(new Date("2026-06-24T09:00:00.000Z").toISOString());
    expect(out.engines.poa.poaExpiry.lastFailureAt).toBe(new Date("2026-06-26T07:00:00.000Z").toISOString());
    expect(out.stats.activeEngines).toBe(3);
    expect(out.stats.attentionEngines).toBe(0);
  });

  it("son gonderimlerde client ve POA delivery satirlarini birlikte gosterir", async () => {
    const { service } = buildService();
    const out = await service.getNotificationOverview(tenantId);

    expect(out.recentDeliveries).toHaveLength(2);
    const clientDelivery = out.recentDeliveries.find((d) => d.id === "n1");
    const poaDelivery = out.recentDeliveries.find((d) => d.id === "poa-delivery-1");
    expect(clientDelivery?.recipientName).toBe("Ada Lovelace");
    expect(clientDelivery?.status).toBe("SENT");
    expect(poaDelivery).toMatchObject({ type: "POA_EXPIRY", channel: "EMAIL", status: "SENT" });
  });

  it.each([undefined, "false", "true", "TRUE"].flatMap(flag => [false, true].map(officeEnabled => [flag, officeEnabled] as const)))(
    "POA flag=%s office=%s reports current gates independently of historical delivery",
    async (flag, officeEnabled) => {
      if (flag === undefined) delete process.env.POA_EXPIRY_NOTIFICATION_ENABLED;
      else process.env.POA_EXPIRY_NOTIFICATION_ENABLED = flag;
      const { service, officeService } = buildService({ office: {
        getPoaExpirySettings: jest.fn().mockResolvedValue({ poaExpiryNotificationEnabled: officeEnabled, poaExpiryRecipientLawyerIds: ["private-poa-lawyer"] }),
      } });
      const out = await service.getNotificationOverview(tenantId);
      const globallyEnabled = flag?.toLowerCase() === "true";
      const enabled = globallyEnabled && officeEnabled;
      expect(out.engines.poa.status).toBe(enabled ? "ACTIVE" : "OFF");
      expect(out.engines.poa.reason).toBe(!globallyEnabled ? "GLOBAL_DISABLED" : officeEnabled ? "DELIVERY_WIRED" : "OFFICE_DISABLED");
      expect(officeService.getPoaExpirySettings).toHaveBeenCalledWith(tenantId);
      expect(out.stats.activeEngines).toBe(enabled ? 3 : 2);
      expect(out.engines.poa.poaExpiry).toMatchObject({ pending: 1, sent: 2, failed: 1, lastSentAt: "2026-06-24T09:00:00.000Z" });
      expect(out.recentDeliveries.find(row => row.id === "poa-delivery-1")?.status).toBe("SENT");
      expect(JSON.stringify(out)).not.toContain("private-poa-lawyer");
      expect(JSON.stringify(out)).not.toContain("poaExpiryRecipientLawyerIds");
    },
  );
});
