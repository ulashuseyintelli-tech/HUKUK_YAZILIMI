// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { ACaseKey, A_CASE_KEYS, ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { EmailProviderService } from "../../notification/email-provider.service";
import { AddressDiscoveryModule } from "../address-discovery.module";
import { ClientInfoRequestService } from "../client-info-request.service";

/**
 * FINAL-R03 F08 K4 (B) + EK-1 (C) — bilgi talebi içeriği okuyucuya göre daralır; KİMİN okuyabildiği değişmez.
 *
 *                                    alıcı adresi | e-posta metni | yanıt notu
 *   görevli + gönderim yetkili       açık           açık            açık     (bugünküyle birebir aynı yanıt)
 *   görevli, gönderim yetkisi yok    maskeli        açık            gizli    (K4)
 *   dosyada görevli değil            maskeli        gizli           gizli    (EK-1; ADMIN unvanı, dosyayı oluşturma, büro
 *                                                                             geneli görme izni ve salt okuyucu görevli saymaz)
 *
 * Yüzeyler: dosya listesi, tek kayıt, araştırma zaman çizelgesi ve durum yazma yanıtları. Saklanan kayıt değişmez.
 * Gerçek HTTP + gerçek modül grafiği + tek kullanımlık PostgreSQL; e-posta sağlayıcısının `send` ucu taklittir (gönderim yok).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client info request reader content requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const BASE = "/address-discovery/client-info-request";
const json = (value: unknown) => JSON.parse(JSON.stringify(value));

describeDb("FINAL-R03 F08 K4 + EK-1 — bilgi talebi içeriği okuyucuya göre (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let boss = "", partner = ""; // c4'te görevli + gönderim yetkili (ADMIN · avukat kartı PARTNER olan USER)
  let clientId = "";
  let address = "", masked = "";
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object = {}) =>
    request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);

  const debtorOf = {} as Record<ACaseKey, string>;
  const responded = {} as Record<ACaseKey, string>;
  const mark = (name: string) => `${name}-${w.suffix}`;

  const clear = async (tenants: string[]) => {
    const where = { tenantId: { in: tenants } };
    await db.clientInfoRequest.deleteMany({ where });
    await db.clientNotification.deleteMany({ where });
    await db.addressAuditLog.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, AddressDiscoveryModule]);
    app.useLogger(false);
    jest.spyOn(app.get(EmailProviderService, { strict: false }), "send")
      .mockImplementation(async () => ({ success: true, provider: "sentetik", deliveryOutcome: "ACCEPTED" as const }));
    w = await createScopeWorld(db, "k4-icerik");
    const sender = async (key: string, role: "ADMIN" | "USER", lawyerRank: "LAWYER" | "PARTNER") => {
      const id = (await db.user.create({ data: { tenantId: w.tA, email: `${key}-${w.suffix}@example.test`, name: key, surname: "K4", role } })).id;
      const card = await db.lawyer.create({ data: { tenantId: w.tA, userId: id, name: key, surname: "K4", isActive: true, lawyerRank } });
      await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: card.id } });
      return id;
    };
    boss = await sender("boss", "ADMIN", "LAWYER");
    partner = await sender("partner", "USER", "PARTNER");
    address = `muvekkil-adresi-${w.suffix}@example.test`;
    masked = "mu****@example.test";
    clientId = (await db.client.create({
      data: {
        tenantId: w.tA, type: "PERSON", displayName: "Sentetik Müvekkil", email: address,
        caseClients: { create: A_CASE_KEYS.map((key) => ({ caseId: w.c[key] })) },
      },
    })).id;
    for (const key of A_CASE_KEYS) {
      const debtorId = (await db.debtor.create({ data: { tenantId: w.tA, name: `Borçlu ${key}`, type: "INDIVIDUAL" } })).id;
      debtorOf[key] = (await db.caseDebtor.create({ data: { caseId: w.c[key], debtorId } })).id;
    }
  });

  beforeEach(async () => {
    flag.off();
    await clear([w.tA, w.tB]);
    for (const key of A_CASE_KEYS) {
      responded[key] = (await db.clientInfoRequest.create({
        data: {
          tenantId: w.tA, caseId: w.c[key], clientId, emailTo: address,
          // Konu ve metin, alıcı adresini (harf farkıyla da) içerebilir.
          emailSubject: `${mark("KONU")} ${address.toUpperCase()}`, emailBody: `${mark("METIN")} alıcı: ${address}.`,
          status: "RESPONDED", sentAt: new Date("2026-05-01T09:00:00.000Z"),
          respondedAt: new Date("2026-05-02T09:00:00.000Z"), responseNotes: mark("NOT"),
        },
      })).id;
    }
  });

  afterEach(() => flag.restore());

  afterAll(async () => {
    await w?.cleanup(async (tenants) => {
      await clear(tenants);
      await db.caseDebtor.deleteMany({ where: { case: { tenantId: { in: tenants } } } });
      await db.debtor.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.caseClient.deleteMany({ where: { case: { tenantId: { in: tenants } } } });
      await db.client.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await app?.close();
    await db?.$disconnect();
  });

  /** Üç okuma yüzeyi: dosya listesi · tek kayıt · araştırma zaman çizelgesi. */
  const readAll = async (actor: string, key: ACaseKey) => {
    const [list, one, timeline] = [
      await http.get(actor, `${BASE}/case/${w.c[key]}`),
      await http.get(actor, `${BASE}/${responded[key]}`),
      await http.get(actor, `/address-discovery/research/${debtorOf[key]}/timeline`),
    ];
    expect([list.status, one.status, timeline.status]).toEqual([200, 200, 200]);
    return { list: list.body, one: one.body, descriptions: timeline.body.map((item: { description: string }) => item.description), all: JSON.stringify([list.body, one.body, timeline.body]) };
  };
  /** Bugünkü (daraltılmamış) yanıt: saklanan satır + ilişki alanları. */
  const today = async (key: ACaseKey) => {
    const row = await db.clientInfoRequest.findUniqueOrThrow({
      where: { id: responded[key] },
      include: { client: { select: { id: true, displayName: true } }, debtor: { select: { id: true, name: true } } },
    });
    const actions = { canSendReminder: false, canMarkResponded: false, canMarkNoResponse: false }; // sonuçlanmış talep
    return { list: [{ ...json(row), actions }], one: { ...json(row), case: { id: w.c[key], fileNumber: w.fileNo(key) } } };
  };
  const narrow = <T extends object>(row: T, change: object) => ({ ...row, emailTo: masked, responseNotes: null, emailSubject: `${mark("KONU")} ${masked}`, ...change });

  describe("K4 — gönderim yetkisi olmayan okuyucu", () => {
    it.each<[string, () => string]>([["ADMIN + dosyada avukat", () => boss], ["onaycı (PARTNER) avukat", () => partner]])(
      "gönderim yetkili görevli (%s): liste, tek kayıt ve zaman çizelgesi bugünküyle birebir aynıdır",
      async (_label, actor) => {
        const seen = await readAll(actor(), "c4");
        const before = await today("c4");
        expect(seen.list).toEqual(before.list);
        expect(seen.one).toEqual(before.one);
        expect(seen.descriptions).toEqual([mark("NOT"), `E-posta gönderildi: ${address}`]);
      },
    );

    it.each<[string, () => string, ACaseKey]>([["dosyanın avukatı", () => w.u.link, "c4"], ["dosyanın personeli", () => w.u.staff, "c5"]])(
      "gönderim yetkisi olmayan görevli (%s): adres maskeli, yanıt notu gizli; metin ve öteki alanlar aynı",
      async (_label, actor, key) => {
        const seen = await readAll(actor(), key);
        const before = await today(key);
        const body = { emailBody: `${mark("METIN")} alıcı: ${masked}.` };
        expect(seen.list).toEqual(before.list.map((row) => narrow(row, body)));
        expect(seen.one).toEqual(narrow(before.one, body));
        expect(seen.descriptions).toEqual(["Yanıt alındı", `E-posta gönderildi: ${masked}`]);
        // Hiçbir yüzeyde ham adres (harf farkıyla da) ya da yanıt notu yok.
        expect(seen.all.toLowerCase()).not.toContain(address);
        expect(seen.all).not.toContain(mark("NOT"));
      },
    );

    it("müvekkil sekmesinin okuması (clientId ile) aynı kurala uyar", async () => {
      const path = `${BASE}/case/${w.c.c4}?clientId=${clientId}`;
      const [full, narrowed] = [await http.get(boss, path), await http.get(w.u.link, path)];
      expect([full.status, full.body[0].emailTo, full.body[0].responseNotes]).toEqual([200, address, mark("NOT")]);
      expect([narrowed.status, narrowed.body[0].emailTo, narrowed.body[0].responseNotes]).toEqual([200, masked, null]);
    });

    it.each([["respond", "RESPONDED"], ["no-response", "NO_RESPONSE"]])(
      "durum yazma yanıtı (%s) da aynı kurala uyar; saklanan kayıt değişmez",
      async (path, status) => {
        const seed = () => db.clientInfoRequest.create({
          data: { tenantId: w.tA, caseId: w.c.c4, clientId, emailTo: address, emailSubject: mark("KONU"), emailBody: mark("METIN"), status: "SENT" },
        });
        const [mine, theirs] = [await seed(), await seed()];
        const full = await put(boss, `${BASE}/${mine.id}/${path}`, { notes: mark("NOT") });
        const narrowed = await put(w.u.link, `${BASE}/${theirs.id}/${path}`, { notes: mark("NOT") });
        expect([full.status, full.body.status, full.body.emailTo]).toEqual([200, status, address]);
        expect([narrowed.status, narrowed.body.status, narrowed.body.emailTo, narrowed.body.responseNotes]).toEqual([200, status, masked, null]);
        expect(JSON.stringify(narrowed.body)).not.toContain(address);
        const stored = await db.clientInfoRequest.findUniqueOrThrow({ where: { id: theirs.id } });
        expect([stored.emailTo, stored.emailBody, stored.responseNotes]).toEqual([address, mark("METIN"), status === "RESPONDED" ? mark("NOT") : null]);
      },
    );

    it("dosya notu (dosyayı gören herkese açık) adresi maskeli taşır; tam adres yalnız talep kaydındadır", async () => {
      const created = await http.post(boss, BASE, { caseId: w.c.c4, clientId });
      expect([created.status, created.body.emailTo]).toEqual([201, address]);
      const note = await db.addressAuditLog.findFirstOrThrow({ where: { tenantId: w.tA, action: "CLIENT_NOTIFICATION_SENT" } });
      expect(JSON.stringify(note)).not.toContain(address);
      expect(note.noteText).toContain(`Alıcı: ${masked}`);
      expect(note.details).toMatchObject({ requestId: created.body.id, emailTo: masked });
      expect((await db.clientInfoRequest.findUniqueOrThrow({ where: { id: created.body.id } })).emailTo).toBe(address);
    });
  });

  describe("EK-1 — dosyada görevli olmayan okuyucu", () => {
    const expectNarrowed = async (actor: string, key: ACaseKey) => {
      const seen = await readAll(actor, key);
      const before = await today(key);
      expect(seen.list).toEqual(before.list.map((row) => narrow(row, { emailBody: null })));
      expect(seen.one).toEqual(narrow(before.one, { emailBody: null }));
      expect(seen.descriptions).toEqual(["Yanıt alındı", `E-posta gönderildi: ${masked}`]);
      expect(seen.all.toLowerCase()).not.toContain(address);
      for (const hidden of ["METIN", "NOT"]) expect(seen.all).not.toContain(mark(hidden));
    };

    it.each<[string, () => string, ACaseKey]>([
      ["ADMIN unvanı (gönderim eşiğini aşsa da dosyada görevli değil)", () => w.u.admin, "c4"],
      ["ilişkisiz kullanıcı", () => w.u.nobody, "c4"],
      ["yalnız dosyayı oluşturan", () => w.u.creator, "c3"],
      ["yalnız büro geneli görme izinli", () => w.u.allow, "c4"],
      ["salt okuyucu (VIEWER; dosyada avukat satırı olsa da)", () => w.u.viewer, "c4"],
      ["görme izni kapalı dosya personeli", () => w.u.noView, "c6"],
    ])("görünüm kapsamı ayarı kapalı — %s: satırı görür; adres maskeli, metin ve yanıt notu gizli", async (_label, actor, key) => {
      await expectNarrowed(actor(), key);
    });

    it("görünüm kapsamı ayarı açık: dosyayı görebilen ama görevli olmayan aynı dar içeriği alır; göremeyen 404 (erişim değişmedi)", async () => {
      flag.on();
      await expectNarrowed(w.u.allow, "c4");
      await expectNarrowed(w.u.creator, "c3");
      await expectNarrowed(w.u.viewer, "c4");
      for (const actor of [w.u.nobody, w.u.admin]) {
        const statuses = [
          (await http.get(actor, `${BASE}/case/${w.c.c4}`)).status,
          (await http.get(actor, `${BASE}/${responded.c4}`)).status,
          (await http.get(actor, `/address-discovery/research/${debtorOf.c4}/timeline`)).status,
        ];
        expect(statuses).toEqual([404, 404, 404]);
      }
    });

    it("görev ilişkisi kalkınca aynı kullanıcının yanıtı daralır, kurulunca açılır (anlık ilişki okunur)", async () => {
      const card = await db.lawyer.findFirstOrThrow({ where: { userId: boss } });
      const link = await db.caseLawyer.findFirstOrThrow({ where: { caseId: w.c.c4, lawyerId: card.id } });
      await db.caseLawyer.delete({ where: { id: link.id } });
      await expectNarrowed(boss, "c4");
      await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: card.id } });
      expect((await readAll(boss, "c4")).one).toEqual((await today("c4")).one);
    });

    it("aktörsüz ya da başka büronun aktörüyle iç çağrı kapalı davranır", async () => {
      const service = app.get(ClientInfoRequestService, { strict: false });
      for (const actor of [undefined, { userId: boss, tenantId: w.tB, role: "ADMIN" }]) {
        const [row] = await service.getRequestsForCase(w.tA, w.c.c4, actor);
        expect([row.emailTo, row.emailBody, row.responseNotes]).toEqual([masked, null, null]);
      }
    });
  });
});
