// CaseBalanceModule grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, ScopeWorld } from "../../../../test/p3-scope-world";
import { grantClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { CaseBalanceModule } from "../case-balance.module";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı" — masraf avansı YAZIM uçları
 * (`POST /cases/:caseId/balance/{credit,debit,expense-actual}`). Gerçek HTTP + tek kullanımlık PostgreSQL; JWT yerine DB kimliği.
 *
 *  - İşlem yetkisi (kredi / düşüm: PARTNER / MANAGER; gerçekleşen masraf: ADMIN) aynen kalır; bayrak açıkken yanına dosya kapsamı
 *    eklenir. 05.10.2026'da ayrı karara bırakılan "dosya üyesi olmayan personelin yazma yetkisi" bununla kapanır.
 *  - Kapsam dışı = var olmayan = AYNI 404; avans satırı, defter, yevmiye ve müvekkil bildirimi oluşmaz.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Case balance write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Target = CaseKey | "missing";
type Path = "credit" | "debit" | "expense-actual";

describeDb("K-EK-09 — masraf avansı yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  /** ADMIN rolü + c4'te CaseLawyer: gerçekleşen masrafın hem yetkisi hem kapsamı olan aktörü. */
  let adminLink: string;
  const flag = scopeFlag();
  const write = (actor: string, k: Target, path: Path, body: Record<string, unknown> = {}) =>
    request(app.getHttpServer())
      .post(`/cases/${k === "missing" ? w.missing : w.c[k]}/balance/${path}`)
      .set({ "x-test-user-id": actor, "Idempotency-Key": randomUUID() })
      .send({ amount: 10, currency: "TRY", ...(path === "expense-actual" ? { postingKey: `kapsam-${randomUUID()}` } : { source: "manual" }), ...body });
  const footprint = async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    return {
      balances: await db.caseBalance.findMany({ where, orderBy: { id: "asc" } }),
      ledger: await db.balanceLedger.count({ where }),
      journal: await db.accountingJournalEntry.count({ where }),
      notifications: await db.clientNotification.count({ where }),
    };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseBalanceModule]);
    w = await createScopeWorld(db, "avansyaz");
    // İşlem yetkisi herkeste VAR (büro yönetimi kapasitesi): kalan tek fark dosya kapsamıdır.
    await db.lawyer.updateMany({ where: { tenantId: w.tA }, data: { lawyerRank: "PARTNER" } });
    for (const userId of [w.u.nobody, w.u.admin, w.u.allow, w.u.creator]) await db.lawyer.create({ data: { tenantId: w.tA, userId, name: "Av", surname: "P3", lawyerRank: "PARTNER" } });
    await db.lawyer.create({ data: { tenantId: w.tB, userId: w.v.allow, name: "Av", surname: "P3", lawyerRank: "PARTNER" } });
    // Gider yalnız müvekkili bağlı dosyada yazılır (R06b A4): her dosyanın bir müvekkili vardır.
    const clients: Record<string, string> = {};
    for (const tenantId of [w.tA, w.tB]) {
      const { id: clientId } = await db.client.create({ data: { tenantId, type: "INDIVIDUAL", firstName: "Synthetic", lastName: "Alacakli" } });
      await db.case.updateMany({ where: { tenantId, clientId: null }, data: { clientId } });
      clients[tenantId] = clientId;
    }
    adminLink = (await db.user.create({ data: { tenantId: w.tA, email: `avansyaz-adminlink-${w.suffix}@example.test`, name: "adminlink", surname: "P3", role: "ADMIN" } })).id;
    const card = await db.lawyer.create({ data: { tenantId: w.tA, userId: adminLink, name: "Av", surname: "P3", lawyerRank: "PARTNER" } });
    await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: card.id } });
    // Soru 17-B: mali izin de herkeste vardır (kendi bürosunun müvekkili); ölçülen fark dosya kapsamıdır.
    for (const userId of [...Object.values(w.u), adminLink]) await grantClientFinance(db, w.tA, userId, clients[w.tA]);
    for (const userId of Object.values(w.v)) await grantClientFinance(db, w.tB, userId, clients[w.tB]);
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.accountingJournalLine.deleteMany({ where }).catch(() => undefined);
      await db.accountingJournalEntry.deleteMany({ where }).catch(() => undefined);
      await db.balanceLedger.deleteMany({ where }).catch(() => undefined);
      await db.caseBalance.deleteMany({ where }).catch(() => undefined);
      await db.clientNotification.deleteMany({ where });
      await db.case.updateMany({ where, data: { clientId: null } });
      await db.client.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz PARTNER C6'ya avans yazar, düşer; ilişkisiz ADMIN gerçekleşen masraf yazar; olmayan dosya 404", async () => {
    flag.off();
    expect((await write(w.u.nobody, "c6", "credit", { amount: 100 })).status).toBe(201);
    expect((await write(w.u.nobody, "c6", "debit")).status).toBe(201);
    expect((await write(w.u.admin, "c6", "expense-actual")).status).toBe(201);
    expect((await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.c.c6 } })).balance.toString()).toBe("80");
    for (const path of ["credit", "debit"] as Path[]) expect((await write(w.u.nobody, "missing", path)).status).toBe(404);
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it.each(["credit", "debit"] as Path[])("%s: kapsam dışı dosya = olmayan dosya = aynı 404; avans / defter / yevmiye satırı değişmez", async (path) => {
      const before = await footprint();
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow]) {
        expectHiddenResponse(await write(actor, "c6", path), CASE_NOT_FOUND, [w.fileNo("c6"), w.c.c6]);
        // Geçersiz komut da aynı 404'ü alır: tutar / para birimi denetimi dosyanın varlığını ele vermez.
        expectHiddenResponse(await write(actor, "c6", path, { amount: -1, currency: "" }), CASE_NOT_FOUND, [w.c.c6]);
      }
      expectHiddenResponse(await write(w.u.allow, "missing", path), CASE_NOT_FOUND, []);
      expectHiddenResponse(await write(w.u.link, "b1", path), CASE_NOT_FOUND, [w.c.b1]);
      expect(await footprint()).toEqual(before);
    });

    it("expense-actual: ADMIN rolü tek başına kapsam üretmez (404); ADMIN olmayan her dosyada aynı 403'ü alır; bildirim oluşmaz", async () => {
      const before = await footprint();
      for (const k of ["c6", "c1", "missing"] as Target[]) expectHiddenResponse(await write(w.u.admin, k, "expense-actual"), CASE_NOT_FOUND, [w.c.c6, w.c.c1]);
      expectHiddenResponse(await write(adminLink, "c6", "expense-actual"), CASE_NOT_FOUND, [w.c.c6]);
      const denied: request.Response[] = [];
      for (const k of ["c4", "c6", "missing"] as Target[]) denied.push(await write(w.u.link, k, "expense-actual"));
      expect(new Set(denied.map((res) => JSON.stringify([res.status, res.body]))).size).toBe(1);
      expect([denied[0].status, denied[0].body.message]).toEqual([403, "Bu işlem için ADMIN yetkisi gerekir"]);
      expect(await footprint()).toEqual(before);
    });

    it("dosyayı gören ve yetkisi olan yazar (Dosya Sorumlusu / oluşturan / CaseLawyer / DENY + ilişki / büro geneli izin); bakiye ve defter doğru", async () => {
      const visible: Array<[string, CaseKey]> = [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.deny, "c4"], [w.u.allow, "c5"]];
      for (const [actor, k] of visible) {
        const credit = await write(actor, k, "credit", { amount: 100 });
        const debit = await write(actor, k, "debit", { amount: 40 });
        expect([k, credit.status, debit.status]).toEqual([k, 201, 201]);
      }
      const actual = await write(adminLink, "c4", "expense-actual", { amount: 20 });
      expect([actual.status, actual.body.success]).toEqual([201, true]);
      const balances = Object.fromEntries((await db.caseBalance.findMany({ where: { tenantId: w.tA } })).map((row) => [row.caseId, row.balance.toString()]));
      expect([balances[w.c.c1], balances[w.c.c3], balances[w.c.c4], balances[w.c.c5]]).toEqual(["60", "60", "100", "60"]);
    });

    it("kapsam işlem yetkisinin yerine geçmez: dosyayı gören ama PARTNER / MANAGER olmayan personel bugünkü 403'ü alır", async () => {
      const before = await footprint();
      for (const path of ["credit", "debit"] as Path[]) {
        const res = await write(w.u.staff, "c5", path);
        expect([res.status, res.body.code]).toEqual([403, "ADVANCE_WRITE_FORBIDDEN"]);
      }
      expect(await footprint()).toEqual(before);
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili dosyada, kapsam dışında ve olmayan dosyada aynı 403", async () => {
      const before = await footprint();
      for (const path of ["credit", "debit", "expense-actual"] as Path[]) {
        for (const k of ["c4", "c6", "missing"] as Target[]) expect((await write(w.u.viewer, k, path)).body.code).toBe("VIEWER_WRITE_DENIED");
      }
      expect(await footprint()).toEqual(before);
    });
  });
});
