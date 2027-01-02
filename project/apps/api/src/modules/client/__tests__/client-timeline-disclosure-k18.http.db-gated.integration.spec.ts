// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { ACaseKey, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import {
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
  CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION,
} from "../../client-financial-disclosure/client-financial-disclosure-publication.contract";
import { ClientModule } from "../client.module";
import { grantClientFinance } from "../../../../test/finance-access";

/**
 * FINAL-R03 F09 K18 (A) — mali bildirim olayları müvekkil kartının Etkinlik sekmesinde yalnız DURUM olarak görünür.
 *
 * Ölçütler: (1) hazırlandı / yayımlandı / geri alındı / iptal olayları döner; (2) satır tutar, alıcı adresi ve gerekçe
 * taşımaz; (3) kapatılan gönderim iptal gibi gösterilmez (`SEND_CLOSED`); (4) görünmeyen dosyanın bildirimi satır üretmez;
 * müvekkili görmeyen 404, salt okuma rolü 403 alır; (5) sayfalama olay kaybetmez ve yinelemez; (6) istenmedikçe kaynak dönmez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client timeline disclosure events require TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL-R03 F09 K18 — Etkinlik sekmesinde mali bildirim olayları (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientId: string;
  let otherClientId: string;
  const link = {} as Record<ACaseKey, string>;
  const SOURCE = "client_financial_disclosure";

  const timeline = (actor: string, query = `sources=${SOURCE}`, client = clientId) =>
    request(app.getHttpServer()).get(`/clients/${client}/timeline?${query}`).set("x-test-user-id", actor);
  const events = async (actor: string) => (await timeline(actor).expect(200)).body.data.map((item: any) => [item.eventType, item.occurredAt.slice(0, 10), item.caseId]);
  const at = (day: string) => new Date(`${day}T09:00:00Z`);

  /** Bir dosyada bildirim kökü + sürüm; gizli kalması gereken bütün alanlar ayırt edici sentetik değer taşır. */
  const version = async (k: ACaseKey, data: Record<string, unknown>, caseClientId = link[k]) => {
    const collection = await db.collection.create({
      data: { tenantId: w.tA, caseId: w.c[k], amount: "7431.29", currency: "TRY", type: "TAHSILAT", date: at("2026-01-01"), status: "CONFIRMED", idempotencyKey: randomUUID() },
    });
    const disposition = await db.collectionDisposition.create({
      data: { tenantId: w.tA, caseId: w.c[k], collectionId: collection.id, beneficiaryScope: "SINGLE_CASE_CLIENT", caseClientId, status: "POSTED", totalAmount: "7431.29", postedAt: at("2026-01-02") },
    });
    const root = await db.clientFinancialDisclosure.create({ data: { tenantId: w.tA, caseId: w.c[k], caseClientId, collectionDispositionId: disposition.id } });
    return db.clientFinancialDisclosureVersion.create({
      data: {
        tenantId: w.tA, disclosureId: root.id, version: 1, sourceCollectionId: collection.id, sourceCollectionAmount: "7431.29", sourceCollectionDate: at("2026-01-01"),
        dispositionTotalAmount: "7431.29", dispositionPostedAt: at("2026-01-02"), totalCollected: "7431.29", clientNetAmount: "5218.47", snapshotHash: "gizli-ozet", sourceFingerprint: "gizli-iz",
        sendIdempotencyKey: randomUUID(), approvedRecipientEmail: "gizli-alici@example.test", notificationContent: "gizli-icerik", correctionReason: "gizli-gerekce", sendFailureDetail: "gizli-hata", ...data,
      } as never,
    });
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "etkinlik-fd");
    const client = async () => (await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `GIZLI-${w.suffix}`, displayName: `GIZLI-${w.suffix}` } })).id;
    clientId = await client();
    otherClientId = await client();
    // Soru 17-B: okuyan kişinin dosyaların bütün müvekkillerinde mali izni vardır; ilişkisiz ve salt okuma kişisi ayrı nedenle reddedilir.
    for (const userId of [w.u.link, w.u.nobody, w.u.viewer]) await grantClientFinance(db, w.tA, userId, clientId, otherClientId);
    for (const k of ["c4", "c6"] as const) link[k] = (await db.caseClient.create({ data: { caseId: w.c[k], clientId } })).id;
    const otherLink = (await db.caseClient.create({ data: { caseId: w.c.c4, clientId: otherClientId } })).id;

    await version("c4", { status: "REVERSED", createdAt: at("2026-02-01"), publishedAt: at("2026-02-05"), reversedAt: at("2026-02-09") });
    await version("c4", { status: "CANCELLED", createdAt: at("2026-02-02"), cancelledAt: at("2026-02-06") });
    const closed = await version("c4", { status: "CANCELLED", createdAt: at("2026-02-03"), cancelledAt: at("2026-02-07") });
    await db.auditLog.create({
      data: { tenantId: w.tA, entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY, entityId: closed.id, action: CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION, metadata: { reason: "gizli-kapatma" } },
    });
    await version("c6", { status: "DRAFT", createdAt: at("2026-02-04") });
    await version("c4", { status: "DRAFT", createdAt: at("2026-02-08") }, otherLink); // aynı dosyanın öteki müvekkili
  });
  beforeEach(() => flag.on());
  afterAll(async () => {
    flag.restore();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.clientFinancialDisclosureVersion.deleteMany({ where });
      await db.clientFinancialDisclosure.deleteMany({ where });
      await db.collectionDisposition.deleteMany({ where });
      await db.collection.deleteMany({ where });
      await db.caseClient.deleteMany({ where: { case: where } });
      await db.client.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
  });

  const C4 = () => [
    ["FINANCIAL_DISCLOSURE_REVERSED", "2026-02-09", w.c.c4],
    ["FINANCIAL_DISCLOSURE_SEND_CLOSED", "2026-02-07", w.c.c4],
    ["FINANCIAL_DISCLOSURE_CANCELLED", "2026-02-06", w.c.c4],
    ["FINANCIAL_DISCLOSURE_PUBLISHED", "2026-02-05", w.c.c4],
    ["FINANCIAL_DISCLOSURE_PREPARED", "2026-02-03", w.c.c4],
    ["FINANCIAL_DISCLOSURE_PREPARED", "2026-02-02", w.c.c4],
    ["FINANCIAL_DISCLOSURE_PREPARED", "2026-02-01", w.c.c4],
  ];

  it("olaylar yeniden eskiye döner; kapatılan gönderim iptal gibi gösterilmez; görünmeyen dosyanın ve öteki müvekkilin olayı yoktur", async () => {
    expect(await events(w.u.link)).toEqual(C4());
  });

  it("ayar kapalıyken müvekkilin bütün dosyalarının olayları döner (bildirim ekranıyla aynı kural)", async () => {
    flag.off();
    const all = await events(w.u.link);
    expect(all).toHaveLength(8);
    expect(all).toContainEqual(["FINANCIAL_DISCLOSURE_PREPARED", "2026-02-04", w.c.c6]);
  });

  it("satır yalnız durum taşır: tutar, para birimi, alıcı adresi, gerekçe ve içerik yanıtta yoktur", async () => {
    const { body } = await timeline(w.u.link).expect(200);
    for (const item of body.data) {
      expect(Object.keys(item).sort()).toEqual(["caseId", "eventType", "id", "occurredAt", "source", "status", "summary", "title"]);
      expect(item).toMatchObject({ source: SOURCE, title: "Mali bildirim" });
    }
    // Rastgele kimlikte "try" ya da "7431" geçebilir; kimlikler bilinen kayıtlarındır, geri kalan her alan aranır.
    for (const item of body.data) expect([typeof item.id, item.caseId]).toEqual(["string", w.c.c4]);
    expect(JSON.stringify(body, (key, value) => (key === "id" || key === "caseId" ? undefined : value))).not.toMatch(/gizli|7431|5218|TRY|@example|reason|amount/i);
    expect(JSON.stringify(body)).not.toMatch(/gizli|@example|reason|amount/i);
    expect(new Set(body.data.map((item: any) => item.id)).size).toBe(body.data.length);
    expect(body.data.find((item: any) => item.status === "SEND_CLOSED").summary).toBe("Mali bildirimin gönderimi kapatıldı.");
  });

  it("sayfalama aynı sürümün olaylarını kaybetmez ve yinelemez", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { body }: { body: any } = await timeline(w.u.link, `sources=${SOURCE}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`).expect(200);
      seen.push(...body.data.map((item: any) => item.eventType));
      cursor = body.pageInfo.nextCursor;
    } while (cursor && seen.length < 20);
    expect(seen).toEqual(C4().map(([type]) => type));
  });

  it("müvekkili görmeyen kişi var olmayan müvekkille aynı 404ü, salt okuma rolü 403 alır; istenmeyen kaynak dönmez", async () => {
    for (const client of [clientId, w.missing]) {
      expectHiddenResponse(await timeline(w.u.nobody, undefined, client), { statusCode: 404, message: "Müvekkil bulunamadı", error: "Not Found" }, [w.suffix]);
    }
    await timeline(w.u.viewer).expect(403);
    const { body } = await timeline(w.u.link, "limit=100").expect(200);
    expect(body.data.some((item: any) => item.source === SOURCE)).toBe(false);
  });
});
