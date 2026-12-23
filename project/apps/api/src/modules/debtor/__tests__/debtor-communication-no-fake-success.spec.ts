import { DebtorCommunicationService } from "../communication.service";

/**
 * FINAL R03 K-EK-23 — borçluya SMS / e-posta: bağlı bir sağlayıcı yokken canlı kipte "gönderildi" kaydı üretilmez.
 * Taklit taşıyıcı yalnız geliştirme ve testte çalışır; "gönderim kapalı" anahtarı her kipte geçerlidir.
 */
describe("K-EK-23 — borçlu iletişimi sahte başarı üretmez", () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, OUTBOUND_MESSAGING_DISABLED: process.env.OUTBOUND_MESSAGING_DISABLED };
  let rows: Array<Record<string, unknown>>;
  let service: DebtorCommunicationService;
  let printed: jest.SpyInstance;

  const setEnv = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  beforeEach(() => {
    rows = [];
    printed = jest.spyOn(console, "log").mockImplementation(() => undefined);
    setEnv({ OUTBOUND_MESSAGING_DISABLED: undefined });
    service = new DebtorCommunicationService({
      debtor: { findFirst: async ({ where }: any) => (where.tenantId === "t1" ? { id: "d1", tenantId: "t1", phone: "5550000000", email: "borclu@ornek.test" } : null) },
      debtorCommunication: {
        create: async ({ data }: any) => { const row = { id: `c${rows.length + 1}`, ...data }; rows.push(row); return row; },
        update: async ({ where, data }: any) => Object.assign(rows.find((row) => row.id === where.id)!, data),
        findUnique: async ({ where }: any) => rows.find((row) => row.id === where.id) ?? null,
      },
    } as any);
  });
  afterEach(() => {
    printed.mockRestore();
    setEnv(saved);
  });

  const senders: Array<[string, (tenantId: string) => Promise<unknown>]> = [
    ["SMS", (tenantId) => service.sendSms(tenantId, "d1", { content: "Sentetik ileti" } as any)],
    ["e-posta", (tenantId) => service.sendEmail(tenantId, "d1", { subject: "Sentetik konu", content: "Sentetik ileti" } as any)],
  ];
  const refusalOf = async (work: Promise<unknown>) => {
    const error: any = await work.then((value) => { throw new Error(`reddedilmedi: ${JSON.stringify(value)}`); }, (reason) => reason);
    return [error.getStatus?.(), error.getResponse?.()?.code ?? error.message];
  };

  it.each(senders)("canlı kipte %s: 503, iletişim kaydı yazılmaz, alıcı ve ileti günlüğe düşmez", async (_name, send) => {
    setEnv({ NODE_ENV: "production" });
    expect(await refusalOf(send("t1"))).toEqual([503, "DEBTOR_MESSAGING_NOT_AVAILABLE"]);
    expect([rows, printed.mock.calls]).toEqual([[], []]);
  });

  it.each(senders)("gönderim anahtarı kapalıyken %s: her kipte 503, iletişim kaydı yazılmaz", async (_name, send) => {
    setEnv({ OUTBOUND_MESSAGING_DISABLED: "1" });
    expect(await refusalOf(send("t1"))).toEqual([503, "OUTBOUND_MESSAGING_DISABLED"]);
    expect(rows).toEqual([]);
  });

  it.each(senders)("canlı kipte başka büronun borçlusu için %s: ret nedeni sızmaz, mevcut 404 sürer", async (_name, send) => {
    setEnv({ NODE_ENV: "production" });
    expect((await refusalOf(send("t2")))[0]).toBe(404);
  });

  it("geliştirme ve testte taklit taşıyıcı sürer; elle yazılan telefon görüşmesi kaydı canlı kipte de çalışır", async () => {
    for (const [, send] of senders) expect(await send("t1")).toMatchObject({ status: "SENT" });
    setEnv({ NODE_ENV: "production" });
    expect(await service.logPhoneCall("t1", "d1", { callNotes: "Sentetik görüşme notu" } as any)).toMatchObject({ channel: "PHONE_CALL", status: "SENT" });
    expect(rows).toHaveLength(3);
  });
});
