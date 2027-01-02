// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { bindScopeWorldClients } from "../../../../test/scope-world-finance";
import { grantClientFinance, revokeClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { CaseCollateralModule } from "../../case-collateral/case-collateral.module";
import { CaseJudgmentModule } from "../../case-judgment/case-judgment.module";
import { CaseLeaseModule } from "../../case-lease/case-lease.module";
import { CaseInstrumentModule } from "../case-instrument.module";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı" — dosya kayıtlarının (teminat, çek / senet,
 * ilam, kira sözleşmesi) YAZIM uçları. Gerçek HTTP (dört modül + ValidationPipe) + tek kullanımlık PostgreSQL; JWT yerine DB kimliği.
 *
 *  - `POST /` → dosya gövdeden; `PUT :id` ve `DELETE :id` → dosya SUNUCUDAKİ kayıt satırından çözülür (gövdedeki dosya kimliği
 *    yetki üretmez ve kaydı başka dosyaya taşımaz).
 *  - Kapsam dışı = var olmayan = AYNI 404 gövdesi; hiçbir satır oluşmaz, değişmez, silinmez. Dosya kimliği hiç yazılmamış istek de öyle.
 *  - VIEWER yazma reddi (403) kapsamdan ÖNCE ve ayrıca korunur. Bayrak kapalı: bugünkü davranış aynen.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Case record write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Delegate = { create: (a: object) => Promise<{ id: string }>; findMany: (a: object) => Promise<unknown[]>; findUnique: (a: object) => Promise<{ caseId: string; notes: string | null } | null>; deleteMany: (a: object) => Promise<unknown> };
type RecordKind = { path: string; model: "caseCollateral" | "caseInstrument" | "caseJudgment" | "caseLease"; notFound: string; body: (mark: string) => Record<string, unknown> };

const RECORDS: RecordKind[] = [
  { path: "/case-collaterals", model: "caseCollateral", notFound: "Teminat bulunamadi", body: (m) => ({ collateralType: "IPOTEK", description: m, collateralAmount: 1000 }) },
  { path: "/case-instruments", model: "caseInstrument", notFound: "Kambiyo senedi bulunamadi", body: (m) => ({ instrumentType: "CEK", serialNo: m, issueDate: "2026-01-15T00:00:00.000Z", amount: 500 }) },
  { path: "/case-judgments", model: "caseJudgment", notFound: "Ilam bulunamadi", body: (m) => ({ courtName: m, decisionDate: "2026-02-01T00:00:00.000Z", judgmentAmount: 750 }) },
  { path: "/case-leases", model: "caseLease", notFound: "Kira sozlesmesi bulunamadi", body: (m) => ({ propertyType: "KONUT", propertyAddress: m, startDate: "2026-03-01T00:00:00.000Z", monthlyRent: 100 }) },
];
const EACH = RECORDS.map((r) => [r.path, r] as const);

describeDb("K-EK-09 — dosya kayıtları (teminat, çek / senet, ilam, kira) yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientA: string;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);
  const del = (actor: string, path: string) => request(app.getHttpServer()).delete(path).set("x-test-user-id", actor);
  const table = (r: RecordKind) => (db as unknown as Record<string, Delegate>)[r.model];
  const nf = (r: RecordKind) => ({ statusCode: 404, message: r.notFound, error: "Not Found" });
  const mark = (k: CaseKey) => `KAYIT-${k}-${w.suffix}`;
  const seed = async (r: RecordKind, k: CaseKey) => (await table(r).create({ data: { tenantId: k === "b1" ? w.tB : w.tA, caseId: w.c[k], ...r.body(mark(k)) } })).id;
  /** İki büronun bu türdeki bütün satırları (yazım izi). */
  const rows = (r: RecordKind) => table(r).findMany({ where: { tenantId: { in: [w.tA, w.tB] } }, orderBy: { id: "asc" } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseCollateralModule, CaseInstrumentModule, CaseJudgmentModule, CaseLeaseModule]);
    w = await createScopeWorld(db, "kayityaz");
    // Kalıcı silme büronun bütün müvekkillerinin mali iznini ister (soru 68-B); bu testin konusu dosya kapsamıdır.
    const { admin, resp, creator, link, staff, noView, allow, deny, nobody } = w.u;
    clientA = (await bindScopeWorldClients(db, w, [admin, resp, creator, link, staff, noView, allow, deny, nobody, w.v.allow])).A;
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      for (const r of RECORDS) await table(r).deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await db?.$disconnect();
  });

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeAll(() => flag.off());

    it.each(EACH)("%s: ilişkisiz kişi C6'da kayıt oluşturur, değiştirir ve siler (kapı yok); olmayan dosya / kayıt 404", async (path, r) => {
      const created = await http.post(w.u.nobody, path, { caseId: w.c.c6, ...r.body(mark("c6")) });
      expect([created.status, created.body.caseId]).toEqual([201, w.c.c6]);
      expect((await put(w.u.nobody, `${path}/${created.body.id}`, { notes: "degisti" })).body.notes).toBe("degisti");
      expect((await del(w.u.nobody, `${path}/${created.body.id}`)).status).toBe(200);
      expect((await http.post(w.u.nobody, path, { caseId: w.missing, ...r.body(mark("c6")) })).status).toBe(404);
      for (const res of [await put(w.u.nobody, `${path}/${w.missing}`, { notes: "x" }), await del(w.u.nobody, `${path}/${w.missing}`)]) expect([res.status, res.body]).toEqual([404, nf(r)]);
    });
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it.each(EACH)("%s: kapsam dışı dosya / kayıt = olmayan = aynı 404; hiçbir satır oluşmaz, değişmez, silinmez", async (path, r) => {
      const id = await seed(r, "c6");
      const before = await rows(r);
      const leaks = [w.fileNo("c6"), w.c.c6, mark("c6")];
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin]) {
        expectHiddenResponse(await http.post(actor, path, { caseId: w.c.c6, ...r.body("yeni") }), CASE_NOT_FOUND, leaks);
        expectHiddenResponse(await put(actor, `${path}/${id}`, { notes: "degisti" }), nf(r), leaks);
        expectHiddenResponse(await del(actor, `${path}/${id}`), nf(r), leaks);
      }
      // Var olmayan ve hiç yazılmamış dosya kimliği: büro geneli izinlide bile kapsam dışıyla birebir aynı yanıt.
      expectHiddenResponse(await http.post(w.u.allow, path, { caseId: w.missing, ...r.body("yeni") }), CASE_NOT_FOUND, []);
      expectHiddenResponse(await http.post(w.u.allow, path, r.body("yeni")), CASE_NOT_FOUND, []);
      expectHiddenResponse(await put(w.u.allow, `${path}/${w.missing}`, { notes: "x" }), nf(r), []);
      expectHiddenResponse(await del(w.u.allow, `${path}/${w.missing}`), nf(r), []);
      expect(await rows(r)).toEqual(before);
    });

    it.each(EACH)("%s: dosyayı gören herkes oluşturur, değiştirir, siler (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async (path, r) => {
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const created = await http.post(actor, path, { caseId: w.c[k], ...r.body(mark(k)) });
        expect([k, created.status, created.body.caseId]).toEqual([k, 201, w.c[k]]);
        const updated = await put(actor, `${path}/${created.body.id}`, { notes: "degisti" });
        expect([k, updated.status, updated.body.notes]).toEqual([k, 200, "degisti"]);
        expect([k, (await del(actor, `${path}/${created.body.id}`)).status]).toEqual([k, 200]);
        expect(await table(r).findUnique({ where: { id: created.body.id } })).toBeNull();
      }
    });

    it.each(EACH)("%s: soru 68-B: mali izni olmayan kişi dosyayı görse de kaydı kalıcı silemez; görmediği kayıt var olmayanla aynı yanıtı alır", async (path, r) => {
      const [own, hidden] = [await seed(r, "c4"), await seed(r, "c6")];
      const before = await rows(r);
      await revokeClientFinance(db, w.tA, w.u.link);
      try {
        const seen = await del(w.u.link, `${path}/${own}`);
        expect([seen.status, seen.body.code]).toEqual([403, "PERMANENT_DELETE_FINANCE_SCOPE_DENIED"]);
        for (const id of [hidden, w.missing]) expectHiddenResponse(await del(w.u.link, `${path}/${id}`), nf(r), [w.c.c6]);
      } finally {
        await grantClientFinance(db, w.tA, w.u.link, clientA);
      }
      expect(await rows(r)).toEqual(before);
    });

    it.each(EACH)("%s: gövdedeki dosya kimliği yetki üretmez; görünmeyen kaydı açmaz, görünen kaydı başka dosyaya taşımaz", async (path, r) => {
      const hidden = await seed(r, "c6");
      expectHiddenResponse(await put(w.u.link, `${path}/${hidden}`, { caseId: w.c.c4, notes: "degisti" }), nf(r), [w.c.c6]);
      const own = await seed(r, "c4");
      expect((await put(w.u.link, `${path}/${own}`, { caseId: w.c.c6, notes: "degisti" })).status).toBe(200);
      expect(await table(r).findUnique({ where: { id: own } })).toMatchObject({ caseId: w.c.c4, notes: "degisti" });
      expect(await table(r).findUnique({ where: { id: hidden } })).toMatchObject({ caseId: w.c.c6, notes: null });
    });

    it.each(EACH)("%s: iki büro ve ilişki–dosya uyuşmazlığı: öteki büronun kaydı, büro geneli izinle de karşı bürodaki avukat satırıyla da açılmaz", async (path, r) => {
      const [a, b] = [await seed(r, "c4"), await seed(r, "b1")];
      const before = await rows(r);
      for (const [actor, id, k] of [[w.v.allow, a, "c4"], [w.u.link, b, "b1"]] as Array<[string, string, CaseKey]>) {
        expectHiddenResponse(await http.post(actor, path, { caseId: w.c[k], ...r.body("yeni") }), CASE_NOT_FOUND, [w.c[k]]);
        expectHiddenResponse(await put(actor, `${path}/${id}`, { notes: "degisti" }), nf(r), [w.c[k]]);
        expectHiddenResponse(await del(actor, `${path}/${id}`), nf(r), [w.c[k]]);
      }
      expect(await rows(r)).toEqual(before);
      expect((await put(w.v.allow, `${path}/${b}`, { notes: "b" })).status).toBe(200);
    });

    it.each(EACH)("%s: işlem yetkisi ayrıca korunur: VIEWER ilişkili olduğu dosyada da yazamaz (403); kapsam dışında da 403 (varlık sızmaz)", async (path, r) => {
      const id = await seed(r, "c4");
      const before = await rows(r);
      for (const res of [
        await http.post(w.u.viewer, path, { caseId: w.c.c4, ...r.body("yeni") }),
        await http.post(w.u.viewer, path, { caseId: w.c.c6, ...r.body("yeni") }),
        await put(w.u.viewer, `${path}/${id}`, { notes: "degisti" }),
        await put(w.u.viewer, `${path}/${w.missing}`, { notes: "degisti" }),
        await del(w.u.viewer, `${path}/${id}`),
        await del(w.u.viewer, `${path}/${w.missing}`),
      ]) expect([res.status, res.body.code]).toEqual([403, "VIEWER_WRITE_DENIED"]);
      expect(await rows(r)).toEqual(before);
    });

    it("çek ibraz günü: görünmeyen kayıt = olmayan = aynı 404; VIEWER 403; dosyayı gören ve mali izinli kişi yazar", async () => {
      const r = RECORDS[1];
      const [own, hidden] = [await seed(r, "c4"), await seed(r, "c6")];
      const body = { presentmentDate: "2026-02-02", sourceReference: "Sentetik şerh" };
      const before = await rows(r);
      for (const id of [hidden, w.missing]) expectHiddenResponse(await put(w.u.link, `${r.path}/${id}/presentment-day`, body), nf(r), [w.c.c6]);
      expect((await put(w.u.viewer, `${r.path}/${own}/presentment-day`, body)).body.code).toBe("VIEWER_WRITE_DENIED");
      expect(await rows(r)).toEqual(before);
      expect((await put(w.u.link, `${r.path}/${own}/presentment-day`, body)).status).toBe(200);
    });

    it("saf kambiyo zinciri analizi dosyaya bağlı değildir: ilişkisiz kişiye ve VIEWER'a açık kalır, satır yazmaz", async () => {
      const before = await rows(RECORDS[1]);
      const chain = { nodes: [{ role: "DRAWER", party: { name: "Sentetik", type: "INDIVIDUAL" }, position: 0, provenance: { source: "MANUAL", confidence: 1 } }] };
      const seen = await http.post(w.u.allow, "/case-instruments/chain/analyze", chain);
      expect(seen.status).toBe(201);
      for (const actor of [w.u.nobody, w.u.viewer]) {
        const res = await http.post(actor, "/case-instruments/chain/analyze", chain);
        expect([res.status, res.body]).toEqual([seen.status, seen.body]);
      }
      expect(await rows(RECORDS[1])).toEqual(before);
    });
  });
});
