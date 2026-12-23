// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomBytes, randomUUID } from "node:crypto";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { ClientIntakeLinkModule } from "../../client-intake-link/client-intake-link.module";
import { CLIENT_SPECIAL_CATEGORY_KEY_ENV, encryptSpecialContent } from "../client-special-category.service";
import { K73_KEYS } from "../client-special-category-access";
import { ClientModule } from "../client.module";

/**
 * FINAL-R03 F09 Y-19 — kendi kimliğiyle OKUNAN iki müvekkil nesnesi: form bağlantısı ve özel nitelikli kayıt.
 *
 * Ölçüt: kapsam dışındaki kimlik ile var olmayan kimlik AYNI yanıtı alır (durum + gövde); özel nitelikli kayıtta yetki
 * reddi (403) yalnız kaydı kapsamında olan kişiye gösterilir. Salt okuma rolü her ikisinde 403 alır. Reddedilen okuma
 * hiçbir satır (denetim izi dahil) yazmaz. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client owned-object read scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL-R03 F09 Y-19 — kendi kimliğiyle okunan müvekkil nesneleri (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const originalKey = process.env[CLIENT_SPECIAL_CATEGORY_KEY_ENV];
  const key = randomBytes(32).toString("base64");
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientId: string;
  const ids: Record<string, string> = {};

  const get = async (actor: string, path: string) => request(app.getHttpServer()).get(path).set("x-test-user-id", actor);
  const audits = () => db.auditLog.count({ where: { tenantId: { in: [w.tA, w.tB] } } });
  const OBJECTS = [
    ["form bağlantısı", "/client-intake-links/", "İntake linki bulunamadı"],
    ["özel nitelikli kayıt", "/clients/special-category-records/", "Kayıt bulunamadı"],
  ] as const;

  beforeAll(async () => {
    process.env[CLIENT_SPECIAL_CATEGORY_KEY_ENV] = key;
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientModule, ClientIntakeLinkModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "nesne-okuma");
    clientId = (await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `GIZLI-${w.suffix}`, displayName: `GIZLI-${w.suffix}` } })).id;
    await db.caseClient.create({ data: { caseId: w.c.c4, clientId } });
    // Özel veri yetki eşiği (PARTNER kartı): c4'ü gören `link`, c4'ü görmeyen `resp`.
    await db.lawyer.updateMany({ where: { id: { in: [w.lawyer.link, w.lawyer.resp] } }, data: { lawyerRank: "PARTNER" } });
    const own = { tenantId: w.tA, clientId };
    ids["/client-intake-links/"] = (await db.clientIntakeLink.create({
      data: { ...own, caseId: w.c.c4, tokenHash: randomUUID(), createdById: w.u.link, expiresAt: new Date(Date.now() + 86_400_000) },
    })).id;
    ids["/clients/special-category-records/"] = (await db.clientSpecialCategoryRecord.create({
      data: { ...own, category: "HEALTH", contentEncrypted: encryptSpecialContent(key, "sentetik korunan içerik"), createdByUserId: w.u.link },
    })).id;
    const permission = await db.permissionGrant.create({
      data: { tenantId: w.tA, subjectUserId: w.u.link, permissionKey: K73_KEYS.READ, effect: "ALLOW", scope: "GLOBAL", validUntil: new Date(Date.now() + 86_400_000), reason: "Sentetik" },
    });
    await db.clientSpecialCategoryGrantScope.create({ data: { ...own, permissionGrantId: permission.id } });
  });

  afterAll(async () => {
    if (originalKey === undefined) delete process.env[CLIENT_SPECIAL_CATEGORY_KEY_ENV];
    else process.env[CLIENT_SPECIAL_CATEGORY_KEY_ENV] = originalKey;
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.clientSpecialCategoryGrantScope.deleteMany({ where });
      await db.clientSpecialCategoryRecord.deleteMany({ where });
      await db.clientIntakeLink.deleteMany({ where });
      await db.caseClient.deleteMany({ where: { case: where } });
      await db.client.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
  });

  it.each(OBJECTS)("%s: kapsam dışındaki kimlik var olmayan kimlikle aynı 404ü alır; iz yazılmaz", async (_name, path, message) => {
    const before = await audits();
    for (const actor of [w.u.resp, w.u.nobody, w.u.admin, w.u.staff, w.v.allow]) {
      for (const id of [ids[path], w.missing]) {
        expectHiddenResponse(await get(actor, path + id), { statusCode: 404, message, error: "Not Found" }, [w.suffix, clientId, ids[path]]);
      }
    }
    expect(await audits()).toBe(before);
  });

  it.each(OBJECTS)("%s: salt okuma rolü var olan ve olmayan kimlikte aynı 403ü alır", async (_name, path) => {
    const [existing, missing] = [await get(w.u.viewer, path + ids[path]), await get(w.u.viewer, path + w.missing)];
    expect(existing.status).toBe(403);
    expect([existing.status, existing.body]).toEqual([missing.status, missing.body]);
  });

  it.each(OBJECTS)("%s: kaydı kapsamında olan yetkili kişi okur", async (_name, path) => {
    const res = await get(w.u.link, path + ids[path]);
    expect([res.status, res.body.id]).toEqual([200, ids[path]]);
  });

  it("özel nitelikli kayıt: kaydı kapsamında olan yetkisiz kişinin yetki reddi (403) değişmez", async () => {
    const path = "/clients/special-category-records/";
    const res = await get(w.u.deny, path + ids[path]);
    expect([res.status, res.body.code]).toEqual([403, "SPECIAL_DATA_ELEVATED_REQUIRED"]);
  });
});
