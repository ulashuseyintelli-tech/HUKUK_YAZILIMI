// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, ScopeWorld } from "../../../../test/p3-scope-world";
import { bindScopeWorldClients } from "../../../../test/scope-world-finance";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { PrecautionaryOrderModule } from "../precautionary-order.module";

/**
 * K-EK-09 (owner 23.12.2026): ihtiyati haciz kararı ve masraf kalemi YAZIM uçları (8) dosya kapsamı ister. Oluşturmada dosya
 * gövdeden; değiştirme / uygulama / kaldırma / silme / masraf ekleme KARARDAN, masraf değiştirme / silme KALEMDEN çözülür.
 * Gerçek HTTP + tek kullanımlık PostgreSQL. Kapsam dışı = var olmayan = AYNI 404; karar, masraf, alacak kalemi ve dosyanın
 * `hasPrecautionaryOrder` işareti değişmez.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Precautionary order write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Method = "post" | "put" | "delete";
type Op = readonly [name: string, method: Method, path: (id: string) => string, body: object];

describeDb("K-EK-09 — ihtiyati haciz kararı ve masrafı yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const ORDER_NOT_FOUND = { statusCode: 404, message: "İhtiyati haciz kararı bulunamadı", error: "Not Found" };
  const COST_NOT_FOUND = { statusCode: 404, message: "Masraf kalemi bulunamadı", error: "Not Found" };
  const ORDERS = "/precautionary-orders";
  const ORDER_OPS: readonly Op[] = [
    ["PUT :id", "put", (id) => `${ORDERS}/${id}`, { notes: "değişti" }],
    ["POST :id/apply", "post", (id) => `${ORDERS}/${id}/apply`, {}],
    ["POST :id/lift", "post", (id) => `${ORDERS}/${id}/lift`, { reason: "neden" }],
    ["POST :id/costs (takipte istenen)", "post", (id) => `${ORDERS}/${id}/costs`, { costType: "HARC", amount: 5 }],
    ["POST :id/costs (desteklenmeyen tür)", "post", (id) => `${ORDERS}/${id}/costs`, { costType: "DIGER", amount: 5 }],
    ["DELETE :id", "delete", (id) => `${ORDERS}/${id}`, {}],
  ];
  const COST_OPS: readonly Op[] = [
    ["PUT costs/:costId", "put", (id) => `${ORDERS}/costs/${id}`, { amount: 9 }],
    ["DELETE costs/:costId", "delete", (id) => `${ORDERS}/costs/${id}`, {}],
  ];
  const send = (actor: string, method: Method, path: string, body: object = {}) => request(app.getHttpServer())[method](path).set("x-test-user-id", actor).send(body);
  const run = (actor: string, [, method, path, body]: Op, id: string) => send(actor, method, path(id), body);
  const court = (k: string) => `MAHKEME-${k}-${w.suffix}`;
  const create = (actor: string, caseId: string, body: object = {}) => send(actor, "post", ORDERS, { caseId, courtName: court("yeni"), decisionDate: "2026-01-10", securedAmount: 1000, ...body });
  const seed = async (k: string, caseId: string, tenantId = w.tA) => {
    const order = await db.precautionaryOrder.create({ data: { tenantId, caseId, courtName: court(k), decisionDate: new Date("2026-01-05"), securedAmount: 100, status: "DECIDED" } });
    const cost = await db.precautionaryCost.create({ data: { tenantId, precautionaryOrderId: order.id, costType: "HARC", amount: 3, isClaimedInEnforcement: false, label: `KALEM-${k}-${w.suffix}` } });
    return { order: order.id, cost: cost.id };
  };
  const footprint = async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    return {
      orders: await db.precautionaryOrder.findMany({ where, orderBy: { id: "asc" } }),
      costs: await db.precautionaryCost.findMany({ where, orderBy: { id: "asc" } }),
      claims: await db.claimItem.count({ where }),
      flags: await db.case.findMany({ where, select: { id: true, hasPrecautionaryOrder: true }, orderBy: { id: "asc" } }),
    };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [PrecautionaryOrderModule]);
    w = await createScopeWorld(db, "ihtiyati");
    // Kalıcı silme büronun bütün müvekkillerinin mali iznini ister (soru 68-B): kararı ve masrafı silen kişi izinlidir, ötekiler izinsizdir.
    await bindScopeWorldClients(db, w, [w.u.nobody]);
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.precautionaryCost.deleteMany({ where }).catch(() => undefined);
      await db.precautionaryOrder.deleteMany({ where }).catch(() => undefined);
      await db.claimItem.deleteMany({ where }).catch(() => undefined);
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz kişi C6'da karar açar, değiştirir, masraf ekler, siler; olmayan dosya / karar / kalem 404", async () => {
    flag.off();
    const created = await create(w.u.nobody, w.c.c6);
    expect([created.status, created.body.caseId]).toEqual([201, w.c.c6]);
    const id = created.body.id as string;
    expect((await run(w.u.nobody, ORDER_OPS[0], id)).body.notes).toBe("değişti");
    const refused = await run(w.u.link, ORDER_OPS[5], id); // mali izni olmayan kişi silemez
    expect([refused.status, refused.body.code]).toEqual([403, "PERMANENT_DELETE_FINANCE_SCOPE_DENIED"]);
    const cost = await send(w.u.nobody, "post", `${ORDERS}/${id}/costs`, { costType: "POSTA", amount: 4, isClaimedInEnforcement: false });
    expect(cost.status).toBe(201);
    expect((await run(w.u.nobody, COST_OPS[0], cost.body.id)).status).toBe(200);
    expect((await run(w.u.nobody, COST_OPS[1], cost.body.id)).body).toEqual({ success: true });
    expect((await run(w.u.nobody, ORDER_OPS[1], id)).body.status).toBe("APPLIED");
    expect((await run(w.u.nobody, ORDER_OPS[2], id)).body.status).toBe("LIFTED");
    expect((await run(w.u.nobody, ORDER_OPS[5], id)).body).toEqual({ success: true });
    expectHiddenResponse(await create(w.u.nobody, w.missing), CASE_NOT_FOUND, []);
    expectHiddenResponse(await run(w.u.nobody, ORDER_OPS[0], w.missing), ORDER_NOT_FOUND, []);
    expectHiddenResponse(await run(w.u.nobody, COST_OPS[0], w.missing), COST_NOT_FOUND, []);
  });

  it("Y-47 — bayrak KAPALI: dosya kimliği olmayan / geçersiz gövde rastgele bir dosya bulmaz; 400 ve açık ileti, hiçbir satır değişmez", async () => {
    flag.off();
    const before = await footprint();
    for (const caseId of [undefined, null, "", "  ", { not: "" }, [w.c.c4]]) {
      const res = await create(w.u.link, caseId as never);
      expect([caseId, res.status, res.body.message]).toEqual([caseId, 400, "İhtiyati haciz kararı için dosya seçilmelidir."]);
    }
    expect(await footprint()).toEqual(before);
  });

  it("masraf ekleme: tutar yazılmamış / sayı değil / sütuna sığmıyor ya da talep işareti evet / hayır değilse 400 ve açık ileti; hiçbir satır oluşmaz", async () => {
    flag.off();
    const { order } = await seed("gecersiz-ekleme", w.c.c4);
    const before = await footprint();
    const post = (body: object) => send(w.u.link, "post", `${ORDERS}/${order}/costs`, { costType: "POSTA", ...body });
    for (const isClaimedInEnforcement of [undefined, false]) {
      for (const amount of [undefined, null, "", "abc", "9,5", true, {}, [9], 1e13, 9999999999999.999, "9999999999999.995"]) {
        const res = await post({ amount, isClaimedInEnforcement });
        expect([amount, res.status, res.body.message]).toEqual([amount, 400, "Masraf tutarı geçerli bir sayı olmalıdır."]);
      }
    }
    for (const isClaimedInEnforcement of [null, "false", "", 0]) {
      const res = await post({ amount: 7.43, isClaimedInEnforcement });
      expect([isClaimedInEnforcement, res.status, res.body.message]).toEqual([isClaimedInEnforcement, 400, "Masrafın takipte istenip istenmediği evet ya da hayır olarak belirtilmelidir."]);
    }
    expect(await footprint()).toEqual(before);
    const added = await post({ amount: "7.43", isClaimedInEnforcement: false });
    expect([added.status, Number(added.body.amount)]).toEqual([201, 7.43]);
  });

  it("masraf güncelleme: tutar sayı, talep işareti evet / hayır değilse 400 ve açık ileti; hiçbir satır değişmez", async () => {
    flag.off();
    const { cost } = await seed("gecersiz", w.c.c4);
    const before = await footprint();
    const put = (body: object) => send(w.u.link, "put", `${ORDERS}/costs/${cost}`, body);
    for (const amount of [null, "", "abc", "9,5", true, {}, [9], 1e13, 9999999999999.999, "9999999999999.995"]) {
      const res = await put({ amount });
      expect([amount, res.status, res.body.message]).toEqual([amount, 400, "Masraf tutarı geçerli bir sayı olmalıdır."]);
    }
    for (const isClaimedInEnforcement of [null, "false", "", 0]) {
      const res = await put({ isClaimedInEnforcement });
      expect([isClaimedInEnforcement, res.status, res.body.message]).toEqual([isClaimedInEnforcement, 400, "Masrafın takipte istenip istenmediği evet ya da hayır olarak belirtilmelidir."]);
    }
    expect(await footprint()).toEqual(before);
    expect((await put({ amount: 7.43, isClaimedInEnforcement: false })).status).toBe(200);
    expect(Number((await db.precautionaryCost.findUniqueOrThrow({ where: { id: cost } })).amount)).toBe(7.43);
  });

  it("masraf ekleme ve güncelleme: para birimi, tür, açıklama ya da etiket bozuksa 400 ve nedeni; hiçbir satır değişmez, geçerli istek yazılır", async () => {
    flag.off();
    const { order, cost } = await seed("gecersiz-alan", w.c.c4);
    const before = await footprint();
    const post = (body: object) => send(w.u.link, "post", `${ORDERS}/${order}/costs`, { costType: "POSTA", amount: 7.43, isClaimedInEnforcement: false, ...body });
    const put = (body: object) => send(w.u.link, "put", `${ORDERS}/costs/${cost}`, body);
    const CURRENCY = "Masrafın para birimi üç harfli kod olmalıdır (örneğin TRY).";
    const UNSUPPORTED = "Masrafın para birimi TRY, USD, EUR, GBP ya da CHF olmalıdır.";
    const TYPE = "Masraf türü geçerli değil.";
    const TEXT = "Masrafın açıklaması ve etiketi metin olmalıdır.";
    const broken: Array<[object, string]> = [
      ...[5, true, {}, ["TRY"], "TL", "TRYY", "try", "Try"].map((currency): [object, string] => [{ currency }, CURRENCY]),
      ...["ZZZ", "JPY"].map((currency): [object, string] => [{ currency }, UNSUPPORTED]),
      ...["YOK", 5, {}].map((costType): [object, string] => [{ costType }, TYPE]),
      ...[5, {}, ["a"]].flatMap((text): Array<[object, string]> => [[{ description: text }, TEXT], [{ label: text }, TEXT]]),
    ];
    const seen: unknown[] = [];
    for (const [body] of broken) for (const res of [await post(body), await put(body)]) seen.push([body, res.status, res.body.message]);
    expect(seen).toEqual(broken.flatMap(([body, message]) => [[body, 400, message], [body, 400, message]]));
    // Takipte istenen masraf: alacak kalemi yazılmadan aynı ret
    for (const [currency, message] of [[5, CURRENCY], ["try", CURRENCY], ["ZZZ", UNSUPPORTED]]) {
      const res = await post({ currency, isClaimedInEnforcement: undefined });
      expect([currency, res.status, res.body.message]).toEqual([currency, 400, message]);
    }
    expect(await footprint()).toEqual(before);
    for (const currency of [undefined, null, "", "TRY"]) expect([currency, (await post({ currency })).body.currency]).toEqual([currency, "TRY"]);
    expect((await put({ currency: "USD", costType: "DIGER", description: null, label: null })).body).toMatchObject({ currency: "USD", costType: "DIGER", label: null });
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it("oluşturma: kapsam dışı dosya = olmayan dosya = dosyasız gövde = aynı 404; karar oluşmaz, dosya işareti değişmez", async () => {
      const before = await footprint();
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow]) expectHiddenResponse(await create(actor, w.c.c6), CASE_NOT_FOUND, [w.fileNo("c6"), w.c.c6]);
      expectHiddenResponse(await create(w.u.allow, w.missing), CASE_NOT_FOUND, []);
      expectHiddenResponse(await create(w.u.link, w.c.b1), CASE_NOT_FOUND, [w.c.b1]);
      for (const caseId of [undefined, null, "", { not: "" }, [w.c.c4]]) expectHiddenResponse(await create(w.u.link, caseId as never), CASE_NOT_FOUND, [w.c.c4]);
      expect(await footprint()).toEqual(before);
    });

    it("kendi kimliğiyle gelen 7 uç: görünmeyen dosyanın / başka büronun / uyuşmaz satırın kararı ve kalemi = olmayan kimlik = aynı 404; hiçbir satır değişmez", async () => {
      const hidden = await seed("c6", w.c.c6);
      const applied = await seed("c6-uygulandi", w.c.c6);
      await db.precautionaryOrder.update({ where: { id: applied.order }, data: { status: "APPLIED" } });
      const foreign = await seed("b1", w.c.b1, w.tB);
      const mismatch = await seed("uyusmaz", w.c.b1); // satır büro A'da, dosya büro B'de
      const before = await footprint();
      const targets: Array<[string, { order: string; cost: string }]> = [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow].flatMap((actor) => [hidden, applied].map((t) => [actor, t] as [string, typeof t]));
      targets.push([w.u.link, foreign], [w.u.link, mismatch], [w.u.allow, mismatch], [w.v.allow, mismatch], [w.u.allow, { order: w.missing, cost: w.missing }]);
      for (const [actor, target] of targets) {
        for (const op of ORDER_OPS) expectHiddenResponse(await run(actor, op, target.order), ORDER_NOT_FOUND, [w.c.c6, w.c.b1, "MAHKEME-"]);
        for (const op of COST_OPS) expectHiddenResponse(await run(actor, op, target.cost), COST_NOT_FOUND, [w.c.c6, w.c.b1, "KALEM-"]);
      }
      expect(await footprint()).toEqual(before);
    });

    it("dosyayı gören bütün akışı yürütür (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async () => {
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const created = await create(actor, w.c[k]);
        expect([k, created.status, created.body.caseId]).toEqual([k, 201, w.c[k]]);
        const id = created.body.id as string;
        expect((await db.case.findUniqueOrThrow({ where: { id: w.c[k] } })).hasPrecautionaryOrder).toBe(true);
        const cost = await run(actor, ORDER_OPS[3], id);
        expect([k, cost.status]).toEqual([k, 201]);
        // Takipte istenen masrafın alacak kalemi AYNI dosyada doğar.
        expect(await db.claimItem.findMany({ where: { sourceProcessId: id }, select: { caseId: true } })).toEqual([{ caseId: w.c[k] }]);
        const statuses = [];
        for (const res of [await run(actor, ORDER_OPS[0], id), await run(actor, ORDER_OPS[1], id), await run(actor, ORDER_OPS[2], id), await send(actor, "put", `${ORDERS}/costs/${cost.body.id}`, { description: "değişti" })]) statuses.push(res.status);
        expect([k, statuses]).toEqual([k, [200, 201, 201, 200]]);
        // Takipte istenen masrafın tutarı alacak kaleminden ayrı değişmez (U-MALI-3)
        const amount = await run(actor, COST_OPS[0], cost.body.id);
        expect([k, amount.status, amount.body.code]).toEqual([k, 409, "PRECAUTIONARY_COST_CLAIM_MISMATCH"]);
      }
    });

    it("gövdedeki dosya kimliği kararı taşımaz ve yetki üretmez", async () => {
      const own = await seed("c4", w.c.c4);
      const hidden = await seed("c6-govde", w.c.c6);
      expectHiddenResponse(await send(w.u.link, "put", `${ORDERS}/${hidden.order}`, { caseId: w.c.c4, notes: "x" }), ORDER_NOT_FOUND, [w.c.c6]);
      expect((await send(w.u.link, "put", `${ORDERS}/${own.order}`, { caseId: w.c.c6, notes: "aynı dosyada" })).status).toBe(200);
      expect((await db.precautionaryOrder.findUniqueOrThrow({ where: { id: own.order } })).caseId).toBe(w.c.c4);
      const added = await send(w.u.link, "post", `${ORDERS}/${own.order}/costs`, { costType: "HARC", amount: 2, isClaimedInEnforcement: false, precautionaryOrderId: hidden.order });
      expect([added.status, added.body.precautionaryOrderId]).toEqual([201, own.order]);
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili dosyada, kapsam dışında ve olmayan kimlikte aynı 403", async () => {
      const [own, hidden] = [await seed("c4-viewer", w.c.c4), await seed("c6-viewer", w.c.c6)];
      const before = await footprint();
      for (const caseId of [w.c.c4, w.c.c6, w.missing]) expect((await create(w.u.viewer, caseId)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const target of [own, hidden, { order: w.missing, cost: w.missing }]) {
        for (const op of ORDER_OPS) expect((await run(w.u.viewer, op, target.order)).body.code).toBe("VIEWER_WRITE_DENIED");
        for (const op of COST_OPS) expect((await run(w.u.viewer, op, target.cost)).body.code).toBe("VIEWER_WRITE_DENIED");
      }
      expect(await footprint()).toEqual(before);
    });
  });
});
