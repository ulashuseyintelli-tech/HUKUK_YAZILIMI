// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ClientNotificationModule } from "../client-notification.module";

/**
 * K-EK-09 (owner 23.12.2026) — toplu e-postanın BORÇLU alıcıları borçlu yazma kapsamını ister. Rota envanteri kapanışında ölçüldü:
 * müvekkil alıcılar nesne kapsamından geçiyor, borçlu alıcılar geçmiyordu. SMTP ayarı YOKTUR: kapsamdan geçen istek 400 "SMTP ayarları
 * yapılandırılmamış" ile durur, hiçbir ileti çıkmaz.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Bulk email debtor scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("K-EK-09 — toplu e-posta borçlu alıcı kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const debtor = {} as Record<"c4" | "c6" | "b1" | "free", string>;
  const DEBTOR_NOT_FOUND = { statusCode: 404, message: "Borçlu bulunamadı", error: "Not Found" };
  const send = (actor: string, recipients: string[]) => http.post(actor, "/client-notifications/bulk-email", { recipients, subject: "sentetik", message: "sentetik", type: "debtors" });
  const passed = (res: { status: number; body: { message?: unknown } }) => expect([res.status, res.body.message]).toEqual([400, "SMTP ayarları yapılandırılmamış"]);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ClientNotificationModule]);
    w = await createScopeWorld(db, "toplu-eposta");
    for (const k of ["c4", "c6", "b1", "free"] as const) {
      const row = await db.debtor.create({ data: { tenantId: k === "b1" ? w.tB : w.tA, type: "INDIVIDUAL", name: `BORCLU-${k}-${w.suffix}`, email: `${k}@example.test` } as never });
      debtor[k] = row.id;
      if (k !== "free") await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: row.id } as never });
    }
    // Dosyasız borçlunun kaydını `link` açtı (R06b S25: başkasının açtığı dosyasız kayıt görünmez).
    await db.auditLog.create({ data: { tenantId: w.tA, userId: w.u.link, action: "DEBTOR_CREATE", entityType: "DEBTOR", entityId: debtor.free } as never });
    await db.lawyer.updateMany({ where: { id: w.lawyer.link }, data: { lawyerRank: "PARTNER" } });
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.caseDebtor.deleteMany({ where: { case: where } });
      await db.debtor.deleteMany({ where });
      await db.auditLog.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI: bugünkü yanıt değişmez", async () => {
    flag.off();
    passed(await send(w.u.link, [debtor.c6]));
  });

  it("bayrak AÇIK: yalnız görünmeyen dosyanın borçlusu = olmayan = başka büronun borçlusu = aynı 404; karışık listede de gönderim başlamaz", async () => {
    flag.on();
    for (const recipients of [[debtor.c6], [debtor.b1], [w.missing], [debtor.c4, debtor.c6], [debtor.free, w.missing]])
      expectHiddenResponse(await send(w.u.link, recipients), DEBTOR_NOT_FOUND, [w.suffix, "@example.test"]);
  });

  it("bayrak AÇIK: görünen dosyanın borçlusu ve kendi açtığı dosyasız borçlu alıcı olabilir; başkasının açtığı dosyasız borçlu 404 (R06b S25)", async () => {
    flag.on();
    passed(await send(w.u.link, [debtor.c4, debtor.free]));
    await db.auditLog.updateMany({ where: { entityId: debtor.free }, data: { userId: w.u.allow } });
    expectHiddenResponse(await send(w.u.link, [debtor.free]), DEBTOR_NOT_FOUND, [w.suffix, "@example.test"]);
  });
});
