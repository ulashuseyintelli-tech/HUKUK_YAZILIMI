// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { ACaseKey, buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { CLIENT_TOTAL_SCOPE_DENIED } from "../../case/case-view-scope.service";
import { ClientStatementModule } from "../client-statement.module";

/**
 * K-EK-09 (owner 23.12.2026) — ekstre YAZIM uçları okumayla AYNI kapsamı ister. Rota envanteri kapanışında ölçüldü: dosyayı görmeyen kişi
 * o dosyanın ekstresini üretip tutarlarını yanıtta alabiliyor, var olan ekstreyi yenileyebiliyor ve geçersiz kılabiliyordu.
 * Dosya ekstresi → dosyanın kapsamı (kapsam dışı = var olmayan = aynı 404). Müvekkil düzeyi ekstre → müvekkilin bütün dosyaları
 * (okuma ucuyla aynı 403). Aylık teslim uçları önceden aranan onay yetkisinin YANINDA bu kapsamı da ister.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client statement write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("K-EK-09 — ekstre yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const client = {} as Record<"own" | "mixed" | "b", string>;
  const STATEMENT_NOT_FOUND = { statusCode: 404, message: "Ekstre bulunamadı", error: "Not Found" };
  let day = 0;
  /** Her çağrıda ayrı dönem: aynı dönem için ikinci etkin ekstre 409 alır. */
  const period = () => {
    const start = new Date(Date.UTC(2024, 0, ++day));
    return { periodStart: start.toISOString(), periodEnd: new Date(start.getTime() + 3_600_000).toISOString() };
  };
  const clientOf = (k: CaseKey) => (k === "b1" ? client.b : k === "c4" ? client.own : client.mixed);
  const statement = (k: CaseKey | null, clientId = clientOf(k ?? "c6")) =>
    db.clientStatement.create({
      data: { tenantId: k === "b1" ? w.tB : w.tA, caseId: k ? w.c[k] : null, clientId, ...period(), openingBalance: 0, closingBalance: "123.45", generatedById: w.u.admin },
    });
  const createCase = (actor: string, caseId: string, clientId: string) => http.post(actor, `/client-statements/case/${caseId}`, { clientId, ...period() });
  const supersede = (actor: string, id: string) => http.post(actor, `/client-statements/${id}/supersede`, period());
  const voidIt = (actor: string, id: string) => http.post(actor, `/client-statements/${id}/void`, { note: "sentetik" });
  const recover = (actor: string, id: string, verb: string) => http.post(actor, `/client-statements/${id}/monthly-delivery/${verb}`);
  const footprint = () => db.clientStatement.findMany({ where: { tenantId: { in: [w.tA, w.tB] } }, orderBy: { id: "asc" } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ClientStatementModule]);
    w = await createScopeWorld(db, "ekstre-yazim");
    const mk = async (tenantId: string, name: string) => (await db.client.create({ data: { tenantId, type: "COMPANY", displayName: `${name}-${w.suffix}` } as never })).id;
    Object.assign(client, { own: await mk(w.tA, "TEK"), mixed: await mk(w.tA, "KARMA"), b: await mk(w.tB, "B") });
    for (const k of ["c1", "c3", "c4", "c5", "c6", "b1"] as CaseKey[]) await db.caseClient.create({ data: { caseId: w.c[k], clientId: clientOf(k), role: "ALACAKLI" } as never });
    await db.lawyer.updateMany({ where: { id: { in: [w.lawyer.link, w.lawyer.resp] } }, data: { lawyerRank: "PARTNER" } });
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.clientStatementLine.deleteMany({ where: { statement: where } });
      await db.clientStatement.deleteMany({ where });
      await db.caseClient.deleteMany({ where: { case: where } });
      await db.auditLog.deleteMany({ where });
      await db.client.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI: ilişkisiz kişinin bugünkü yanıtları değişmez", async () => {
    flag.off();
    expect((await createCase(w.u.nobody, w.c.c6, client.mixed)).status).toBe(201);
    expect((await http.post(w.u.nobody, `/client-statements/client/${client.mixed}`, period())).status).toBe(201);
    expect((await supersede(w.u.nobody, (await statement("c6")).id)).status).toBe(201);
    expect((await voidIt(w.u.nobody, (await statement("c6")).id)).status).toBe(201);
  });

  describe("bayrak AÇIK", () => {
    beforeAll(() => flag.on());

    it("üretim: kapsam dışı dosya = olmayan dosya = başka büro = aynı 404; satır yazılmaz, tutar dönmez", async () => {
      const before = await footprint();
      for (const actor of [w.u.nobody, w.u.noView, w.u.admin, w.u.link])
        for (const caseId of [w.c.c6, w.c.b1, w.missing]) expectHiddenResponse(await createCase(actor, caseId, client.mixed), CASE_NOT_FOUND, [w.suffix]);
      expect(await footprint()).toEqual(before);
    });

    it("yenileme ve geçersiz kılma: görünmeyen dosyanın ekstresi = olmayan ekstre = aynı 404; satır değişmez", async () => {
      const ids = [(await statement("c6")).id, (await statement("b1")).id, w.missing];
      const before = await footprint();
      for (const actor of [w.u.nobody, w.u.admin, w.u.link]) for (const id of ids) for (const call of [supersede, voidIt]) expectHiddenResponse(await call(actor, id), STATEMENT_NOT_FOUND, [w.suffix, "123.45"]);
      expect(await footprint()).toEqual(before);
    });

    it("müvekkil düzeyi ekstre: müvekkilin bir dosyasını bile görmeyen üretemez, yenileyemez, geçersiz kılamaz (okumayla aynı 403)", async () => {
      const general = await statement(null, client.mixed);
      const before = await footprint();
      for (const actor of [w.u.resp, w.u.nobody]) {
        for (const res of [await http.post(actor, `/client-statements/client/${client.mixed}`, period()), await supersede(actor, general.id), await voidIt(actor, general.id), await http.get(actor, `/client-statements/${general.id}`)])
          expect([res.status, res.body]).toEqual([403, { ...CLIENT_TOTAL_SCOPE_DENIED }]);
      }
      expect(await footprint()).toEqual(before);
    });

    it("dosyayı gören üretir, yeniler, geçersiz kılar; bütün dosyaları gören müvekkil düzeyi ekstre üretir", async () => {
      for (const [, actor, keys] of w.visibility)
        for (const k of keys as ACaseKey[]) {
          const made = await createCase(actor, w.c[k], clientOf(k));
          expect([made.status, made.body.caseId]).toEqual([201, w.c[k]]);
          const next = await supersede(actor, made.body.id);
          expect([next.status, next.body.caseId]).toEqual([201, w.c[k]]);
          expect((await voidIt(actor, next.body.id)).status).toBe(201);
        }
      expect((await http.post(w.u.link, `/client-statements/client/${client.own}`, period())).status).toBe(201);
      expect((await http.post(w.u.allow, `/client-statements/client/${client.mixed}`, period())).status).toBe(201);
    });

    it("aylık teslim tekrar / yeniden açma: onay yetkisi olan da göremediği ekstrede olmayan ekstreyle aynı 404'ü alır", async () => {
      const hidden = (await statement("c6")).id;
      const general = (await statement(null, client.mixed)).id;
      const own = (await statement("c4")).id;
      for (const verb of ["retry", "reopen"]) {
        for (const id of [hidden, w.missing]) expectHiddenResponse(await recover(w.u.link, id, verb), STATEMENT_NOT_FOUND, [w.suffix]);
        expect((await recover(w.u.link, general, verb)).status).toBe(403);
        expect((await recover(w.u.link, own, verb)).body).toEqual({ enabled: false, target: null }); // aylık teslim bayrağı kapalı: hiçbir şey gönderilmez
        expect((await recover(w.u.nobody, own, verb)).status).toBe(403); // onay yetkisi yok
      }
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili, kapsam dışı ve olmayan kimlikte aynı 403", async () => {
      const own = (await statement("c4")).id;
      for (const caseId of [w.c.c4, w.c.c6, w.missing]) expect((await createCase(w.u.viewer, caseId, client.own)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const id of [own, w.missing]) for (const call of [supersede, voidIt]) expect((await call(w.u.viewer, id)).body.code).toBe("VIEWER_WRITE_DENIED");
    });
  });
});
