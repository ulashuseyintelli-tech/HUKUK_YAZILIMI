// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { A_CASE_KEYS, buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AssetQueryModule } from "../asset-query.module";
import { AssetQueryService } from "../asset-query.service";

/**
 * K-EK-09 (owner 23.12.2026): mal varlığı sorgusu YAZIM uçları (4) dosya kapsamı ister. Sorgu açmada dosya DOSYA BORÇLUSUNDAN,
 * sonuç / işleniyor / iptal uçlarında SORGUDAN çözülür. Gerçek HTTP + tek kullanımlık PostgreSQL. Kapsam dışı = var olmayan =
 * AYNI 404; sorgu satırı ve borçlunun mal varlığı alanları değişmez.
 *
 * Y-45: sorgu açma ucu isteyen kullanıcıyı kayda yazar ve 201 döner (önceden her çağrıda 500 verirdi).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Asset query write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Method = "post" | "put" | "delete";
type Op = readonly [name: string, method: Method, path: (id: string) => string, body: object];

describeDb("K-EK-09 — mal varlığı sorgusu yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const cd = {} as Record<CaseKey, string>;
  const QUERY_NOT_FOUND = { statusCode: 404, message: "Sorgu bulunamadı", error: "Not Found" };
  const RUN: Op = ["POST debtor/:caseDebtorId/run", "post", (id) => `/asset-queries/debtor/${id}/run`, { types: ["BANK"], reason: "sentetik" }];
  const QUERY_OPS: readonly Op[] = [
    ["PUT :queryId/processing", "put", (id) => `/asset-queries/${id}/processing`, {}],
    ["PUT :queryId/result", "put", (id) => `/asset-queries/${id}/result`, { result: "YES" }],
    ["DELETE :queryId", "delete", (id) => `/asset-queries/${id}`, {}],
  ];
  const run = (actor: string, [, method, path, body]: Op, id: string) => request(app.getHttpServer())[method](path(id)).set("x-test-user-id", actor).send(body);
  const query = (k: CaseKey, extra: object = {}) =>
    db.assetQuery.create({ data: { tenantId: k === "b1" ? w.tB : w.tA, caseDebtorId: cd[k], queryType: "VEHICLE", requestedBy: k === "b1" ? w.v.allow : w.u.admin, reason: `NEDEN-${k}-${w.suffix}`, ...extra } as never });
  const footprint = async () => ({
    queries: await db.assetQuery.findMany({ where: { tenantId: { in: [w.tA, w.tB] } }, orderBy: { id: "asc" } }),
    debtors: await db.caseDebtor.findMany({ where: { case: { tenantId: { in: [w.tA, w.tB] } } }, select: { id: true, assetVehicle: true, assetBank: true, assetLastQueryAt: true }, orderBy: { id: "asc" } }),
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AssetQueryModule]);
    w = await createScopeWorld(db, "malvarlik");
    for (const k of [...A_CASE_KEYS, "b1"] as CaseKey[]) {
      const debtor = await db.debtor.create({ data: { tenantId: k === "b1" ? w.tB : w.tA, type: "COMPANY", name: `BORCLU-${k}-${w.suffix}` } as never });
      cd[k] = (await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor.id } as never })).id;
    }
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.assetQuery.deleteMany({ where }).catch(() => undefined);
      await db.caseDebtor.deleteMany({ where: { case: where } }).catch(() => undefined);
      await db.debtor.deleteMany({ where }).catch(() => undefined);
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz kişi C6'nın sorgusunu işler, sonuç yazar, iptal eder; olmayan kimlikte bugünkü yanıtlar", async () => {
    flag.off();
    for (const op of QUERY_OPS) expect([op[0], (await run(w.u.nobody, op, (await query("c6")).id)).status]).toEqual([op[0], 200]);
    expect((await db.caseDebtor.findUniqueOrThrow({ where: { id: cd.c6 } })).assetVehicle).toBe("YES");
    const opened = await run(w.u.nobody, RUN, cd.c6);
    expect([opened.status, opened.body.queries.length]).toEqual([201, 1]);
    expect(await db.assetQuery.findUniqueOrThrow({ where: { id: opened.body.jobId } })).toMatchObject({ tenantId: w.tA, caseDebtorId: cd.c6, queryType: "BANK", status: "QUEUED", requestedBy: w.u.nobody });
    expect((await run(w.u.nobody, RUN, w.missing)).status).toBe(404);
    expect((await run(w.u.nobody, QUERY_OPS[0], w.missing)).body).toEqual({ success: true }); // bugün: olmayan sorguda sessiz başarı
    expectHiddenResponse(await run(w.u.nobody, QUERY_OPS[1], w.missing), QUERY_NOT_FOUND, []);
    expect((await run(w.u.nobody, QUERY_OPS[2], w.missing)).status).toBe(400);
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it("görünmeyen dosyanın / başka büronun borçlusu ve sorgusu = uyuşmaz satır = olmayan kimlik = aynı 404; hiçbir satır değişmez, servis çağrılmaz", async () => {
      const opened = jest.spyOn(app.get(AssetQueryService, { strict: false }), "runQueries");
      try {
        const hidden = await query("c6");
        const foreign = await query("b1");
        const mismatch = await query("b1", { tenantId: w.tA, requestedBy: w.u.admin }); // satır büro A'da, dosya büro B'de
        const before = await footprint();
        const strangers = [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow];
        for (const [actor, id] of [...strangers.map((a) => [a, cd.c6]), [w.u.link, cd.b1], [w.u.allow, cd.b1], [w.u.allow, w.missing]]) expectHiddenResponse(await run(actor, RUN, id), CASE_NOT_FOUND, [w.c.c6, w.c.b1, "BORCLU-"]);
        for (const [actor, id] of [...strangers.map((a) => [a, hidden.id]), [w.u.link, foreign.id], [w.u.link, mismatch.id], [w.u.allow, mismatch.id], [w.v.allow, mismatch.id], [w.u.allow, w.missing]]) {
          for (const op of QUERY_OPS) expectHiddenResponse(await run(actor, op, id), QUERY_NOT_FOUND, [w.c.c6, w.c.b1, "NEDEN-"]);
        }
        expect(await footprint()).toEqual(before);
        expect(opened).not.toHaveBeenCalled();
      } finally {
        opened.mockRestore();
      }
    });

    it("dosyayı gören bugünkü yanıtı alır; sonuç aynı dosyanın borçlusuna yazılır (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async () => {
      const opened = jest.spyOn(app.get(AssetQueryService, { strict: false }), "runQueries");
      try {
        for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
          for (const op of QUERY_OPS) expect([k, op[0], (await run(actor, op, (await query(k)).id)).status]).toEqual([k, op[0], 200]);
          expect((await db.caseDebtor.findUniqueOrThrow({ where: { id: cd[k] } })).assetVehicle).toBe("YES");
          await db.assetQuery.deleteMany({ where: { caseDebtorId: cd[k] } }); // saatlik üst sınır (5) bu ölçümün konusu değil
          const calls = opened.mock.calls.length;
          const open = await run(actor, RUN, cd[k]);
          expect([k, open.status, opened.mock.calls.length, opened.mock.calls[calls][1], open.body.queries[0].requestedBy]).toEqual([k, 201, calls + 1, cd[k], actor]);
        }
      } finally {
        opened.mockRestore();
      }
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili dosyada, kapsam dışında ve olmayan kimlikte aynı 403", async () => {
      const [own, hidden] = [await query("c4"), await query("c6")];
      const before = await footprint();
      for (const id of [cd.c4, cd.c6, w.missing]) expect((await run(w.u.viewer, RUN, id)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const id of [own.id, hidden.id, w.missing]) for (const op of QUERY_OPS) expect((await run(w.u.viewer, op, id)).body.code).toBe("VIEWER_WRITE_DENIED");
      expect(await footprint()).toEqual(before);
    });
  });
});
