// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));
// YALNIZ dış taşıyıcı taklittir: gerçek alıcıya e-posta gitmez. Dağıtıcı, şablon, bildirim satırı ve kesinlik kuralı gerçektir.
const mockSendMail = jest.fn();
jest.mock("nodemailer", () => ({ createTransport: () => ({ sendMail: (message: unknown) => mockSendMail(message) }) }));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld } from "../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../test/test-db-env";
import { AuditModule } from "../audit/audit.module";
import { ClientModule } from "../client/client.module";
import { ClientIntakePublicModule } from "../client-intake-public/client-intake-public.module";
import { PublicIntakeRateLimitStore } from "../client-intake-public/public-intake-rate-limit.store";
import { ClientIntakeLinkModule } from "./client-intake-link.module";
import { ClientIntakeLinkService } from "./client-intake-link.service";

/**
 * FINAL-R03 K-EK-16 (1) — e-posta KESİN reddedilince form bağlantısı iptal edilir (bilgi talebindeki davranışla aynı).
 *
 * Kabul ölçütü (karar metni): "Kesin retten sonra bağlantı 404; belirsiz sonuçta etkin kalır."
 *
 * Kesinlik kalıcı bildirim satırından okunur (ClientNotificationService.sendEmail): kalıcı SMTP yanıtı (5xx) FAILED yazar;
 * zaman aşımı, bağlantı kopması ve geçici 4xx PENDING bırakır (sonuç belirsiz).
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Intake link email rejection requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const smtpError = (responseCode: number) => Object.assign(new Error(`${responseCode} sentetik sunucu yaniti`), { responseCode });
/** Büronun kendi SMTP oturumu reddedilir: ileti müvekkilin e-posta sunucusuna hiç ulaşmaz (nodemailer kimlik hatası biçimi). */
const officeAuthError = () => Object.assign(smtpError(535), { code: "EAUTH", command: "AUTH PLAIN" });
const DEFINITIVE: Array<[string, () => Error]> = [
  ["alıcı reddi 550", () => smtpError(550)],
  ["büro SMTP oturumu reddi 535 EAUTH", officeAuthError],
];
const UNCERTAIN: Array<[string, () => Error]> = [
  ["zaman aşımı", () => Object.assign(new Error("sentetik zaman asimi"), { code: "ETIMEDOUT" })],
  ["bağlantı kopması", () => Object.assign(new Error("sentetik kopma"), { code: "ECONNRESET" })],
  ["geçici 4xx yanıtı", () => smtpError(450)],
];

describeDb("FINAL-R03 K-EK-16 — kesin reddedilen form bağlantısı e-postası (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(240_000);
  const oldBase = process.env.PUBLIC_INTAKE_BASE_URL;
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientId: string;
  let noEmailClientId: string;

  const agent = () => request(app.getHttpServer());
  const body = (extra: object = {}) => ({ scope: ["ADDRESS"], maxUses: 1, ...extra });
  /** Dosya ekranı: bağlantı adresi yanıtta bir kez döner. */
  const create = (client = clientId) =>
    agent().post(`/client-intake-links/case/${w.c.c4}`).set("x-test-user-id", w.u.link).send(body({ clientId: client }));
  /** Müvekkil ekranı: adres yanıtta HİÇ dönmez; yalnız e-postayla gider. */
  const createAndDeliver = (key: string, client = clientId) =>
    agent()
      .post(`/clients/${client}/cases/${w.c.c4}/intake-links/create-and-deliver`)
      .set("x-test-user-id", w.u.link)
      .set("Idempotency-Key", key)
      .send(body());
  /** Müvekkilin e-postadaki adresle form açması ve göndermesi. */
  const openForm = (token: string) => agent().get(`/public/intake/${token}`);
  const submitForm = (token: string) => agent().post(`/public/intake/${token}`).send({ fields: [{ category: "ADDRESS", value: "Sentetik adres" }] });

  const mailedToken = () => {
    const html = String((mockSendMail.mock.calls.at(-1)?.[0] as { html?: string })?.html ?? "");
    const token = /\/intake\/([A-Za-z0-9_-]{43})/.exec(html)?.[1];
    if (!token) throw new Error("e-postada bağlantı yok");
    return token;
  };
  const links = () => db.clientIntakeLink.findMany({ where: { tenantId: w.tA }, orderBy: { createdAt: "asc" } });
  const deliveries = () => db.clientIntakeLinkDelivery.findMany({ where: { tenantId: w.tA }, orderBy: { createdAt: "asc" } });
  const revokeAudits = () => db.auditLog.findMany({ where: { tenantId: w.tA, action: "CLIENT_INTAKE_LINK_REVOKE" } });
  const INVALID = { statusCode: 404, message: "Bağlantı geçersiz veya süresi dolmuş.", error: "Not Found" };

  async function expectDead(token: string) {
    const opened = await openForm(token);
    expect([opened.status, opened.body]).toEqual([404, INVALID]);
    const submitted = await submitForm(token);
    expect([submitted.status, submitted.body]).toEqual([404, INVALID]);
    expect(await db.clientIntakeSubmission.count({ where: { tenantId: w.tA } })).toBe(0);
  }

  beforeAll(async () => {
    process.env.PUBLIC_INTAKE_BASE_URL = "https://form.test.invalid";
    jest.spyOn(PublicIntakeRateLimitStore.prototype, "consume").mockResolvedValue({ allowed: true, ipCount: 1, tokenCount: 1, retryAfterMs: 0 });
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientModule, ClientIntakeLinkModule, ClientIntakePublicModule]);
    w = await createScopeWorld(db, "form-ret");
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { lawyerRank: "PARTNER" } }); // işlem yetkisi
    await db.office.create({ data: { tenantId: w.tA, name: "Sentetik Büro", smtpHost: "smtp.test.invalid", smtpUser: "gonderen@test.invalid" } });
    await db.messageTemplate.create({
      data: { tenantId: w.tA, code: "INTAKE_LINK", name: "Form", category: "CLIENT_INFO", channel: "EMAIL", subject: "Form", body: "Sayın {{clientName}} {{intakeUrl}}" },
    });
    const mkClient = async (email: string | null) => {
      const row = await db.client.create({ data: { tenantId: w.tA, type: "COMPANY", name: `Sentetik Müvekkil ${randomUUID()}`, email } as never });
      await db.caseClient.create({ data: { caseId: w.c.c4, clientId: row.id } });
      return row.id;
    };
    clientId = await mkClient("muvekkil@test.invalid");
    noEmailClientId = await mkClient(null);
  });

  beforeEach(() => {
    mockSendMail.mockReset();
    mockSendMail.mockResolvedValue({ messageId: "sentetik" });
  });

  afterEach(async () => {
    const where = { tenantId: w.tA };
    await db.clientIntakeLinkDelivery.deleteMany({ where });
    await db.clientIntakeSubmission.deleteMany({ where });
    await db.clientIntakeLink.deleteMany({ where });
    await db.clientNotification.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
  });

  afterAll(async () => {
    if (oldBase === undefined) delete process.env.PUBLIC_INTAKE_BASE_URL;
    else process.env.PUBLIC_INTAKE_BASE_URL = oldBase;
    await w?.cleanup(async (tenantIds) => {
      const where = { tenantId: { in: tenantIds } };
      await db.caseClient.deleteMany({ where: { case: where } });
      await db.client.deleteMany({ where });
      await db.messageTemplate.deleteMany({ where });
      await db.office.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  describe("dosya ekranından bağlantı üretme (POST /client-intake-links/case/:caseId)", () => {
    it.each(DEFINITIVE)("kesin ret (%s): bağlantı iptal edilir ve 404 verir; yanıt iki olası nedeni ve ne yapılacağını söyler, ölü adresi dönmez", async (_name, error) => {
      mockSendMail.mockRejectedValue(error());
      const res = await create();
      expect(mockSendMail).toHaveBeenCalledTimes(1);
      const token = mailedToken();
      expect((await links()).map((l) => l.status)).toEqual(["REVOKED"]);
      await expectDead(token);

      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ reasonCode: "CLIENT_INTAKE_LINK_EMAIL_REJECTED", intakeLinkRevoked: true });
      expect(res.body.message).toBe(
        "Form bağlantısının e-postası gönderilemedi: e-posta sunucusu tarafından reddedildi; bağlantı iptal edildi. Müvekkilin e-posta adresini ve büronun e-posta ayarlarını kontrol edip yeni bağlantı oluşturun.",
      );
      expect(res.text).not.toContain(token);
      expect(res.text).not.toContain("sentetik sunucu yaniti");
    });

    it("iptal tek denetim kaydıyla ve nedeniyle yazılır", async () => {
      mockSendMail.mockRejectedValue(smtpError(554));
      await create();
      const [link] = await links();
      const audits = await revokeAudits();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ entityId: link.id, userId: w.u.link, newValues: { status: "REVOKED", reason: "EMAIL_NOT_DELIVERED" } });
      expect(JSON.stringify(audits)).not.toMatch(/muvekkil@test\.invalid|form\.test\.invalid|sentetik sunucu/);
    });

    it.each(UNCERTAIN)("belirsiz sonuç (%s): bağlantı etkin kalır ve form açılır", async (_name, error) => {
      mockSendMail.mockRejectedValue(error());
      const res = await create();
      expect([res.status, res.body.link?.status, res.body.emailDispatchStatus]).toEqual([201, "ACTIVE", "failed"]);
      expect((await links()).map((l) => l.status)).toEqual(["ACTIVE"]);
      expect(await revokeAudits()).toEqual([]);
      expect((await openForm(mailedToken())).status).toBe(200);
    });

    it("kabul edilen gönderim: bağlantı etkindir ve form açılır", async () => {
      const res = await create();
      expect([res.status, res.body.link.status, res.body.emailDispatchStatus]).toEqual([201, "ACTIVE", "sent"]);
      expect((await openForm(res.body.rawToken)).status).toBe(200);
      expect(await revokeAudits()).toEqual([]);
    });

    it("e-posta hiç denenmediyse (müvekkilin adresi yok) ret yoktur: ekranda gösterilen bağlantı elle paylaşılabilir", async () => {
      const res = await create(noEmailClientId);
      expect(mockSendMail).not.toHaveBeenCalled();
      expect([res.status, res.body.link.status, res.body.emailDispatchStatus]).toEqual([201, "ACTIVE", "failed"]);
      expect((await openForm(res.body.rawToken)).status).toBe(200);
      expect(await revokeAudits()).toEqual([]);
    });

    it("büronun e-posta sunucusuna ulaşılamadıysa (K-EK-21) ret yoktur: ekranda gösterilen bağlantı elle paylaşılabilir", async () => {
      mockSendMail.mockRejectedValue(Object.assign(new Error("sentetik bağlantı reddi"), { code: "ECONNREFUSED" }));
      const res = await create();
      expect([res.status, res.body.link?.status, res.body.emailDispatchStatus]).toEqual([201, "ACTIVE", "failed"]);
      expect((await openForm(res.body.rawToken)).status).toBe(200);
      expect(await revokeAudits()).toEqual([]);
    });

    it("gönderim kapalıysa (K-EK-23) ret yoktur: taşıyıcıya gidilmez, bağlantı elle paylaşılabilir", async () => {
      process.env.OUTBOUND_MESSAGING_DISABLED = "1";
      try {
        const res = await create();
        expect(mockSendMail).not.toHaveBeenCalled();
        expect([res.status, res.body.link?.status, res.body.emailDispatchStatus]).toEqual([201, "ACTIVE", "failed"]);
        expect((await openForm(res.body.rawToken)).status).toBe(200);
        expect(await revokeAudits()).toEqual([]);
      } finally {
        delete process.env.OUTBOUND_MESSAGING_DISABLED;
      }
    });

    it("iptal yazılamazsa sonuç gizlenmez: yanıt bağlantının etkin kaldığını ve elle iptal gerektiğini söyler", async () => {
      mockSendMail.mockRejectedValue(smtpError(550));
      const revoke = jest.spyOn(app.get(ClientIntakeLinkService), "revoke").mockRejectedValueOnce(new Error("sentetik kesinti"));
      const res = await create();
      revoke.mockRestore();
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ reasonCode: "CLIENT_INTAKE_LINK_EMAIL_REJECTED", intakeLinkRevoked: false });
      expect(res.body.message).toMatch(/reddedildi/);
      expect(res.body.message).toMatch(/iptal edilemedi; bağlantıyı listeden elle iptal edin/);
      expect((await links()).map((l) => l.status)).toEqual(["ACTIVE"]);
    });
  });

  describe("müvekkil ekranından oluştur ve gönder (POST …/intake-links/create-and-deliver)", () => {
    it("kesin ret: bağlantı iptal edilir ve 404 verir; teslim kaydı başarısızdır", async () => {
      mockSendMail.mockRejectedValue(smtpError(550));
      const res = await createAndDeliver("anahtar-ret");
      expect(res.status).toBe(201);
      expect([res.body.data.link.status, res.body.data.delivery.status]).toEqual(["REVOKED", "failed"]);
      expect((await deliveries()).map((d) => d.status)).toEqual(["FAILED"]);
      await expectDead(mailedToken());
      expect(await revokeAudits()).toHaveLength(1);
    });

    it("aynı komutun tekrarı aynı sonucu döner: ikinci bağlantı, e-posta ve iptal kaydı oluşmaz", async () => {
      mockSendMail.mockRejectedValue(smtpError(550));
      const first = await createAndDeliver("anahtar-tekrar");
      const replay = await createAndDeliver("anahtar-tekrar");
      expect([replay.status, replay.body]).toEqual([201, first.body]);
      expect(mockSendMail).toHaveBeenCalledTimes(1);
      expect(await links()).toHaveLength(1);
      expect(await revokeAudits()).toHaveLength(1);
    });

    it.each(UNCERTAIN)("belirsiz sonuç (%s): bağlantı etkin kalır, form açılır, yeniden gönderim yapılmaz", async (_name, error) => {
      mockSendMail.mockRejectedValue(error());
      const res = await createAndDeliver("anahtar-belirsiz");
      expect([res.body.data.link.status, res.body.data.delivery.status]).toEqual(["ACTIVE", "failed"]);
      expect((await openForm(mailedToken())).status).toBe(200);
      expect(await revokeAudits()).toEqual([]);
      expect(mockSendMail).toHaveBeenCalledTimes(1);
    });

    it("e-posta hiç gönderilemediyse adres kimseye ulaşmamıştır: bağlantı iptal edilir", async () => {
      const res = await createAndDeliver("anahtar-adressiz", noEmailClientId);
      expect(mockSendMail).not.toHaveBeenCalled();
      expect([res.body.data.link.status, res.body.data.delivery.status]).toEqual(["REVOKED", "failed"]);
      expect(await revokeAudits()).toHaveLength(1);
    });

    it("büronun e-posta sunucusuna ulaşılamadıysa (K-EK-21) adres kimseye ulaşmamıştır: bağlantı iptal edilir", async () => {
      mockSendMail.mockRejectedValue(Object.assign(new Error("sentetik bağlantı reddi"), { code: "ECONNREFUSED" }));
      const res = await createAndDeliver("anahtar-ulasilamadi");
      expect([res.body.data.link.status, res.body.data.delivery.status]).toEqual(["REVOKED", "failed"]);
      expect(await revokeAudits()).toHaveLength(1);
    });

    it("iptal yazılamazsa teslim kaydı yine başarısız yazılır ve yanıt bağlantının etkin kaldığını gösterir", async () => {
      mockSendMail.mockRejectedValue(smtpError(550));
      const revoke = jest.spyOn(app.get(ClientIntakeLinkService), "revoke").mockRejectedValueOnce(new Error("sentetik kesinti"));
      const res = await createAndDeliver("anahtar-iptalsiz");
      revoke.mockRestore();
      expect([res.status, res.body.data.link.status, res.body.data.delivery.status]).toEqual([201, "ACTIVE", "failed"]);
      expect((await deliveries()).map((d) => d.status)).toEqual(["FAILED"]);
    });
  });
});
