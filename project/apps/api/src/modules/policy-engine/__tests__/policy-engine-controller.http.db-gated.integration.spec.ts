// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { CASE_NOT_FOUND, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { PolicyEngineModule } from "../policy-engine.module";

/**
 * FINAL-R03 M — `PolicyEngineController` dosya uçları; `integration.spec.ts` içindeki atlanan yer tutucunun yerini alır.
 *
 * Ölçütler: kimliksiz istek 401; başka büronun, görülemeyen ve var olmayan dosya aynı 404; VIEWER yazamaz (403); istemci karar bağlamı
 * (`context`) 400; geçerli okuma 200. Reddedilen hiçbir istek dosyayı, karar günlüğünü ya da yürütme kaydını değiştirmez.
 * Gerçek HTTP + üretimdeki doğrulama kipi + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Policy engine HTTP acceptance requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("PolicyEngineController — dosya uçları (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;

  const EXECUTED = { actionCode: "REQUEST_EXPENSE", executionId: "cpe-http-1", result: { success: true } };
  const ROUTES: ReadonlyArray<readonly ["get" | "post", string, object | undefined]> = [
    ["post", "can-perform-action", { actionCode: "UYAP_QUERY" }],
    ["get", "next-actions", undefined],
    ["post", "action-executed", EXECUTED],
    ["get", "decision-history", undefined],
  ];
  const send = (method: "get" | "post", caseId: string, path: string, actor?: string, body?: object) => {
    const pending = request(app.getHttpServer())[method](`/policy-engine/cases/${caseId}/${path}`);
    if (actor) pending.set("x-test-user-id", actor);
    return body ? pending.send(body) : pending;
  };
  const state = async () => ({
    cases: await db.case.findMany({ where: { tenantId: { in: [w.tA, w.tB] } }, orderBy: { id: "asc" } }),
    decisions: await db.cpeDecisionLog.count({ where: { case: { tenantId: { in: [w.tA, w.tB] } } } }),
    executions: await db.cpeExecutionRecord.count({ where: { tenantId: { in: [w.tA, w.tB] } } }),
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, PolicyEngineModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "cpe-http");
    flag.on();
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup();
    await db?.$disconnect();
  });

  it.each(ROUTES)("%s %s: kimliksiz 401; başka büro, kapsam dışı ve var olmayan dosya aynı 404; hiçbir şey yazılmaz", async (method, path, body) => {
    const before = await state();
    expect((await send(method, w.c.c4, path, undefined, body)).status).toBe(401);
    for (const caseId of [w.c.b1, w.c.c6, w.missing]) {
      expectHiddenResponse(await send(method, caseId, path, w.u.link, body), CASE_NOT_FOUND, [w.fileNo("b1"), w.fileNo("c6")]);
    }
    expect(await state()).toEqual(before);
  });

  it("VIEWER gördüğü dosyada okur ve değerlendirme sorar; eylem yürütüldü bildirimi 403 alır ve yazmaz", async () => {
    const before = await state();
    expect((await send("post", w.c.c4, "action-executed", w.u.viewer, EXECUTED)).status).toBe(403);
    expect(await state()).toEqual(before);
    for (const path of ["next-actions", "decision-history"]) expect((await send("get", w.c.c4, path, w.u.viewer)).status).toBe(200);
  });

  it("istemci karar bağlamı göndererek kimlik ya da büro beyan edemez: 400, karar üretilmez", async () => {
    const { id: lawyerId } = await db.lawyer.create({ data: { tenantId: w.tA, userId: w.u.admin, name: "Av", surname: "Yönetici" } });
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId } });
    const before = await state();
    const context = { authenticatedUserId: w.v.allow, tenantId: w.tB };
    const res = await send("post", w.c.c4, "can-perform-action", w.u.link, { actionCode: "UYAP_QUERY", context });
    expect([res.status, JSON.stringify(res.body)]).toEqual([400, expect.stringContaining("context")]);
    // Y-46: bu uç yalnız ADMIN'e açıktır; öteki kullanıcı gövdeye bakılmadan 403 alır, ADMIN'in gönderdiği bağlam da 400'dür.
    expect((await send("post", w.c.c4, "action-executed", w.u.link, { ...EXECUTED, context })).status).toBe(403);
    const admin = await send("post", w.c.c1, "action-executed", w.u.admin, { ...EXECUTED, context });
    expect([admin.status, JSON.stringify(admin.body)]).toEqual([400, expect.stringContaining("context")]);
    expect(await state()).toEqual(before);
  });

  // İki POST ucunun geçerli gövdeyle 200 ölçümü `validation-gate/__tests__/case-decision-write-scope…spec` içindedir (Y-46).
  it("geçerli okuma 200: öneriler sayısıyla döner; geçmiş yalnız istenen dosyanın kararını gösterir", async () => {
    const decide = (caseId: string, reason: string) =>
      db.cpeDecisionLog.create({ data: { caseId, actionCode: "UYAP_QUERY", scope: "CASE", allowed: true, code: "OK", reason, factsUsedKeys: [] } });
    const own = await decide(w.c.c4, "Sentetik karar");
    await decide(w.c.c1, "GIZLI-KARAR");

    const next = await send("get", w.c.c4, "next-actions", w.u.link);
    expect(next.status).toBe(200);
    expect(next.body).toEqual({ success: true, data: expect.any(Array), meta: { count: next.body.data.length, scope: "ALL", debtUnavailableReason: expect.stringMatching(/görme izniniz olmadığı için/) } });

    const history = await send("get", w.c.c4, "decision-history", w.u.link);
    expect(history.status).toBe(200);
    expect(history.body).toMatchObject({ success: true, data: [{ id: own.id, caseId: w.c.c4, reason: "Sentetik karar" }], meta: { count: 1 } });
    expect(JSON.stringify(history.body)).not.toContain("GIZLI-KARAR");
  });
});
