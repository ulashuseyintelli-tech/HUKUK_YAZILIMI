// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { EmailProviderService } from "../../notification/email-provider.service";
import { AddressDiscoveryModule } from "../address-discovery.module";

/**
 * FINAL-R03 F08 K3 (B) — bilgi talebi yalnız müvekkilin KAYITLI e-posta adresine gider.
 *
 * Kayıtlı adres: müvekkil kartının e-posta satırları ve müvekkilin kendi e-posta alanı. Kayıtlı olmayan adresle yapılan istek
 * reddedilir; talep, form bağlantısı, bildirim, dosya notu, denetim satırı ve e-posta 0'dır. Kayıtlı adres kartta yazıldığı
 * biçimiyle kullanılır. Aynı kural hatırlatmada da aranır: talep, adresi artık kayıtlı olmayan bir alıcıya yeniden yazmaz.
 * Gerçek HTTP + gerçek modül grafiği + tek kullanımlık PostgreSQL; e-posta sağlayıcısının `send` ucu taklittir (gönderim yok).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client info request recipient rule requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const NOT_REGISTERED = "CLIENT_INFO_REQUEST_RECIPIENT_NOT_REGISTERED";
const CREATE = "/address-discovery/client-info-request";

describeDb("FINAL-R03 F08 K3 — bilgi talebi yalnız kayıtlı adrese gider (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const savedBaseUrl = process.env.PUBLIC_INTAKE_BASE_URL;
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let boss = ""; // ADMIN + etkin avukat kartı + dosyada görevli: gönderebilen aktör
  let clientId = "", otherClientId = "";
  let sent: Array<{ to: string }> = [];
  const http = scopeHttp(() => app);
  const mail = (label: string) => `${label}-${w.suffix}@example.test`;

  /** İsteğin dokunabileceği her satır + sağlayıcı çağrısı. */
  const ledger = async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    return {
      requests: await db.clientInfoRequest.findMany({ where, orderBy: { id: "asc" } }),
      links: await db.clientIntakeLink.count({ where }),
      notifications: await db.clientNotification.count({ where }),
      notes: await db.addressAuditLog.count({ where }),
      audits: await db.auditLog.count({ where }),
      mails: sent.length,
    };
  };
  const EMPTY = { requests: [], links: 0, notifications: 0, notes: 0, audits: 0, mails: 0 };
  const create = (emailTo: string | undefined, extra: object = {}) =>
    http.post(boss, CREATE, { caseId: w.c.c4, clientId, ...(emailTo === undefined ? {} : { emailTo }), ...extra });

  /** Ret: kod + ne yapılacağı; kayıtlı adreslerin hiçbiri yanıtta yok. */
  const expectRejected = (res: request.Response, status: number) => {
    expect([res.status, res.body.reasonCode]).toEqual([status, NOT_REGISTERED]);
    expect(res.body.message).toContain("müvekkil kartı");
    for (const label of ["birincil", "ikincil", "duz", "komsu"]) expect(JSON.stringify(res.body)).not.toContain(mail(label));
  };

  beforeAll(async () => {
    process.env.PUBLIC_INTAKE_BASE_URL = "https://form.example.test";
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, AddressDiscoveryModule]);
    app.useLogger(false);
    jest.spyOn(app.get(EmailProviderService, { strict: false }), "send").mockImplementation(async (options: { to: string }) => {
      sent.push({ to: options.to });
      return { success: true, provider: "sentetik", deliveryOutcome: "ACCEPTED" as const };
    });
    w = await createScopeWorld(db, "k3-alici");
    boss = (await db.user.create({ data: { tenantId: w.tA, email: mail("boss"), name: "Yetkili", surname: "K3", role: "ADMIN" } })).id;
    const card = await db.lawyer.create({ data: { tenantId: w.tA, userId: boss, name: "Yetkili", surname: "K3", isActive: true } });
    await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: card.id } });
    clientId = (await db.client.create({
      data: {
        tenantId: w.tA, type: "PERSON", displayName: "Sentetik Müvekkil", email: mail("duz"),
        contacts: { create: [
          { type: "EMAIL", value: mail("birincil"), isPrimary: true },
          { type: "EMAIL", value: mail("ikincil"), isPrimary: false },
          { type: "MOBILE", value: mail("telefon-satiri"), isPrimary: true }, // e-posta satırı değil → kayıtlı adres sayılmaz
        ] },
        caseClients: { create: [{ caseId: w.c.c4 }] },
      },
    })).id;
    otherClientId = (await db.client.create({
      data: { tenantId: w.tA, type: "PERSON", displayName: "Komşu Müvekkil", email: mail("komsu"), caseClients: { create: [{ caseId: w.c.c4 }] } },
    })).id;
  });

  const clear = async (tenants: string[]) => {
    const where = { tenantId: { in: tenants } };
    await db.clientInfoRequest.deleteMany({ where });
    await db.clientIntakeLink.deleteMany({ where });
    await db.clientNotification.deleteMany({ where });
    await db.addressAuditLog.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
  };

  beforeEach(async () => {
    sent = [];
    await clear([w.tA, w.tB]);
  });

  afterAll(async () => {
    if (savedBaseUrl === undefined) delete process.env.PUBLIC_INTAKE_BASE_URL;
    else process.env.PUBLIC_INTAKE_BASE_URL = savedBaseUrl;
    await w?.cleanup(async (tenants) => {
      await clear(tenants);
      await db.caseClient.deleteMany({ where: { case: { tenantId: { in: tenants } } } });
      await db.client.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await app?.close();
    await db?.$disconnect();
  });

  describe("yeni talep", () => {
    it.each([
      ["hiç kayıtlı olmayan adres", "yabanci"],
      ["aynı dosyadaki başka müvekkilin adresi", "komsu"],
      ["e-posta satırı olmayan iletişim satırındaki değer", "telefon-satiri"],
      ["kayıtlı adresi içeren ama ona eşit olmayan adres", "x-birincil"],
    ])("%s → 400; talep 0, e-posta 0, bağlantı / bildirim / not / denetim 0", async (_label, label) => {
      expectRejected(await create(mail(label), { attachIntakeLink: true }), 400);
      expect(await ledger()).toEqual(EMPTY);
    });

    it.each([["birincil e-posta satırı", "birincil"], ["ikincil e-posta satırı", "ikincil"], ["müvekkilin kendi e-posta alanı", "duz"]])(
      "%s kayıtlıdır → gönderilir ve kaydedilir",
      async (_label, label) => {
        const res = await create(mail(label));
        expect([res.status, res.body.emailTo]).toEqual([201, mail(label)]);
        const after = await ledger();
        expect([after.requests.map((row) => row.emailTo), sent.map((m) => m.to)]).toEqual([[mail(label)], [mail(label)]]);
      },
    );

    it("harf büyüklüğü farkı adresi değiştirmez: kartta YAZILI biçim kullanılır", async () => {
      const res = await create(mail("ikincil").toUpperCase());
      expect([res.status, res.body.emailTo, sent.map((m) => m.to)]).toEqual([201, mail("ikincil"), [mail("ikincil")]]);
    });

    it("adres müvekkil kartına eklenince aynı istek kabul edilir; karttan silinince yeniden reddedilir", async () => {
      expectRejected(await create(mail("sonradan")), 400);
      expect(await ledger()).toEqual(EMPTY);
      const row = await db.clientContact.create({ data: { clientId, type: "EMAIL", value: mail("sonradan"), isPrimary: false } });
      expect((await create(mail("sonradan"))).status).toBe(201);
      expect(sent.map((m) => m.to)).toEqual([mail("sonradan")]);
      await db.clientContact.delete({ where: { id: row.id } });
      expectRejected(await create(mail("sonradan")), 400);
      expect([sent.length, (await ledger()).requests.length]).toEqual([1, 1]);
    });

    it("adres verilmezse bugünkü davranış: birincil e-posta satırı", async () => {
      expect((await create(undefined)).status).toBe(201);
      expect(sent.map((m) => m.to)).toEqual([mail("birincil")]);
    });

    it("yetki reddi alıcı denetiminden ÖNCEDİR: gönderemeyen kullanıcı adresin kayıtlı olup olmadığını öğrenemez", async () => {
      const bodyOf = async (actor: string, label: string) => {
        const res = await http.post(actor, CREATE, { caseId: w.c.c4, clientId, emailTo: mail(label) });
        return [res.status, res.body];
      };
      for (const actor of [w.u.link, w.u.viewer, w.u.admin]) {
        const [registered, unknown] = [await bodyOf(actor, "birincil"), await bodyOf(actor, "yabanci")];
        expect(registered).toEqual(unknown);
        expect(registered[0]).toBe(actor === w.u.admin ? 404 : 403);
      }
      expect(await ledger()).toEqual(EMPTY);
    });
  });

  describe("hatırlatma", () => {
    const seed = (emailTo: string, client = clientId) =>
      db.clientInfoRequest.create({
        data: { tenantId: w.tA, caseId: w.c.c4, clientId: client, emailTo, emailSubject: "Sentetik konu", emailBody: "Sentetik metin", status: "SENT" },
      });
    const remind = (id: string) => http.post(boss, `${CREATE}/${id}/reminder`);

    it("talebin adresi artık kayıtlı değilse → 409; e-posta 0, sayaç değişmez, denetim 0", async () => {
      const row = await seed(mail("eski"));
      expectRejected(await remind(row.id), 409);
      expect(await ledger()).toEqual({ ...EMPTY, requests: [row] });
    });

    it("başka müvekkilin adresi kayıtlı sayılmaz", async () => {
      const row = await seed(mail("birincil"), otherClientId);
      expectRejected(await remind(row.id), 409);
      expect(await ledger()).toEqual({ ...EMPTY, requests: [row] });
    });

    it("adres kayıtlıysa hatırlatma bugünkü gibi gider", async () => {
      const row = await seed(mail("ikincil"));
      const res = await remind(row.id);
      expect([res.status, res.body.reminderCount, sent.map((m) => m.to)]).toEqual([201, 1, [mail("ikincil")]]);
    });
  });
});
