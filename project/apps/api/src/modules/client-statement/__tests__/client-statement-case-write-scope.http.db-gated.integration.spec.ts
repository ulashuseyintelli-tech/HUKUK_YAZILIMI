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
import { CLIENT_STATEMENT_EXPENSE_SCOPE_DENIED } from "../../client-settlement/expense-visibility";
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from "../../expense-request/expense-view-scope";
import { ClientStatementModule } from "../client-statement.module";
import { grantClientFinance } from "../../../../test/finance-access";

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
  const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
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
    // Soru 17-B: büro A'nın bütün aktörleri iki müvekkilde de mali izinlidir; ölçülen ret dosya / masraf kapsamından, rolden ya da onay yetkisinden gelir.
    for (const userId of Object.values(w.u)) await grantClientFinance(db, w.tA, userId, client.own, client.mixed);
    await db.lawyer.updateMany({ where: { id: { in: [w.lawyer.link, w.lawyer.resp] } }, data: { lawyerRank: "PARTNER" } });
  });

  afterAll(async () => {
    flag.restore();
    expenseFlag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.clientStatementLine.deleteMany({ where: { statement: where } });
      await db.clientStatement.deleteMany({ where });
      await db.expenseRequest.deleteMany({ where });
      await db.permissionGrant.deleteMany({ where });
      await db.caseClient.deleteMany({ where: { case: where } });
      await db.auditLog.deleteMany({ where });
      // Dövizli set değişmez kayıttır (silinemez): sahibi pasife alınır, tek kullanımlık veritabanıyla gider (native-e2 testiyle aynı).
      const kept = (await db.clientStatementNativeSet.findMany({ where, select: { clientId: true } })).map((set) => set.clientId);
      await db.client.updateMany({ where: { id: { in: kept } }, data: { isActive: false } });
      await db.client.deleteMany({ where: { ...where, id: { notIn: kept } } });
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

    /** Y-73 — ekstre masraf tutarı taşır: dosyayı gören ama masrafını görmeyen kişi ekstreden de öğrenemez, değiştiremez. */
    describe("masraf görünüm bayrağı da AÇIK", () => {
      const DENIED = { ...CLIENT_STATEMENT_EXPENSE_SCOPE_DENIED };
      const expense = (caseId: string, clientId: string, at = new Date()) =>
        db.expenseRequest.create({ data: { tenantId: w.tA, caseId, clientId, totalAmount: "987.65", paidTotal: 0, currency: "TRY", status: "SENT", gateType: "BLOCKING", createdById: w.u.admin, createdAt: at } as never });
      const month = { periodStart: "2025-02-28T21:00:00.000Z", periodEnd: "2025-03-31T20:59:59.999Z" };
      const sets = (actor: string) => http.get(actor, `/client-statement-sets/client/${client.own}`);
      beforeAll(async () => { expenseFlag.on(); await expense(w.c.c6, client.mixed); await expense(w.c.c4, client.own, new Date("2025-03-10T09:00:00.000Z")); });
      afterAll(() => expenseFlag.off());

      it("dosya görünür, masrafı görünmez: okuma ve yazma aynı nedenli 403; satır yazılmaz, tutar dönmez; masraf izniyle açılır", async () => {
        const own = (await statement("c6")).id;
        const general = (await statement(null, client.mixed)).id;
        const calls = () => [
          () => http.get(w.u.allow, `/client-statements/${own}`), () => http.get(w.u.allow, `/client-statements/${general}`),
          () => http.get(w.u.allow, `/client-statements/case/${w.c.c6}`), () => http.get(w.u.allow, `/client-statements/client/${client.mixed}`),
          () => createCase(w.u.allow, w.c.c6, client.mixed), () => http.post(w.u.allow, `/client-statements/client/${client.mixed}`, period()),
          () => supersede(w.u.allow, own), () => voidIt(w.u.allow, general),
        ];
        const before = await footprint();
        for (const call of calls()) {
          const res = await call();
          expect([res.status, res.body]).toEqual([403, DENIED]);
        }
        expect(await footprint()).toEqual(before);

        await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: w.u.allow, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } as never });
        for (const call of calls()) expect((await call()).status).toBeLessThan(300);
      });

      it("dosya ekstresi dosyanın bütün masraflarını taşır: öteki müvekkilin gizli masrafı da kapatır; müvekkil düzeyi ekstreyi kapatmaz", async () => {
        const grants = { tenantId: w.tA, subjectUserId: w.u.allow, permissionKey: EXPENSE_VIEW_ALL_KEY };
        await db.permissionGrant.deleteMany({ where: grants });
        const clean = (await db.client.create({ data: { tenantId: w.tA, type: "COMPANY", displayName: `TEMIZ-${w.suffix}` } as never })).id;
        for (const userId of [w.u.allow, w.u.link, w.u.nobody]) await grantClientFinance(db, w.tA, userId, clean); // bütün müvekkillere izinli kişi olmayan kayıtta 404 alır
        await db.caseClient.create({ data: { caseId: w.c.c6, clientId: clean, role: "ALACAKLI" } as never }); // c6'da masraf yalnız öteki müvekkilin
        const res = await createCase(w.u.allow, w.c.c6, clean);
        expect([res.status, res.body]).toEqual([403, DENIED]);
        expect((await http.post(w.u.allow, `/client-statements/client/${clean}`, period())).status).toBe(201);
      });

      it("K6-A: kayıtlı dosya ekstresinde de dosyanın bütün masrafları aranır; öteki müvekkilin gizli masrafı okuma, yenileme ve geçersiz kılmayı kapatır", async () => {
        await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, subjectUserId: w.u.allow, permissionKey: EXPENSE_VIEW_ALL_KEY } });
        const clean = (await db.client.create({ data: { tenantId: w.tA, type: "COMPANY", displayName: `KAYITLI-${w.suffix}` } as never })).id; // kendi masrafı yok
        for (const userId of [w.u.allow, w.u.link, w.u.nobody]) await grantClientFinance(db, w.tA, userId, clean); // bütün müvekkillere izinli kişi olmayan kayıtta 404 alır
        const id = (await statement("c6", clean)).id;
        const before = await footprint();
        for (const call of [() => http.get(w.u.allow, `/client-statements/${id}`), () => supersede(w.u.allow, id), () => voidIt(w.u.allow, id)]) {
          const res = await call();
          expect([res.status, res.body]).toEqual([403, DENIED]);
        }
        expect(await footprint()).toEqual(before);
        expenseFlag.off(); // bayrak kapalı: aynı kişi aynı belgeyi okur ve değiştirir
        try {
          expect((await http.get(w.u.allow, `/client-statements/${id}`)).status).toBe(200);
          expect((await voidIt(w.u.allow, id)).status).toBe(201);
        } finally {
          expenseFlag.on();
        }
      });

      it("dosya kapsamı önce konuşur: görünmeyen dosya ve olmayan ekstre bugünkü 404'ü alır; dosyaya bağlı kişi çalışmayı sürdürür", async () => {
        expectHiddenResponse(await http.get(w.u.nobody, `/client-statements/${(await statement("c6")).id}`), STATEMENT_NOT_FOUND, ["123.45"]);
        expectHiddenResponse(await http.get(w.u.link, `/client-statements/${w.missing}`), STATEMENT_NOT_FOUND, [w.suffix]);
        expect((await createCase(w.u.link, w.c.c4, client.own)).status).toBe(201);
      });

      it("para birimi başına set: gizli masraf doğunca liste, ayrıntı, PDF ve yazma 403 alır; set değişmez", async () => {
        const made = await http.post(w.u.link, `/client-statement-sets/client/${client.own}`, month);
        expect(made.status).toBe(201);
        const id = made.body.id;
        expect((await sets(w.u.link)).body).toHaveLength(1);
        const hidden = await expense(w.c.c6, client.own); // bağlı kişinin görmediği dosyada aynı müvekkilin masrafı
        const before = await db.clientStatementNativeSet.findMany({ where: { tenantId: w.tA } });
        const at = `/client-statement-sets/${id}`;
        for (const call of [
          () => sets(w.u.link), () => http.get(w.u.link, at), () => http.get(w.u.link, `${at}/pdf/TRY`), () => http.post(w.u.link, `/client-statement-sets/client/${client.own}`, month),
          () => http.post(w.u.link, `${at}/supersede`), () => http.post(w.u.link, `${at}/void`, { note: "sentetik" }),
          () => http.post(w.u.link, `${at}/monthly-delivery/retry`), () => http.post(w.u.link, `${at}/monthly-delivery/reopen`),
        ]) {
          const res = await call();
          expect([res.status, res.body]).toEqual([403, DENIED]);
        }
        expect(await db.clientStatementNativeSet.findMany({ where: { tenantId: w.tA } })).toEqual(before);
        // Müvekkil kapsamı önce konuşur: ilgisiz kişi masraf nedenini görmez.
        expect((await sets(w.u.nobody)).body.code).not.toBe(DENIED.code);
        expect((await http.get(w.u.nobody, at)).body.code).not.toBe(DENIED.code);

        expenseFlag.off();
        expect((await sets(w.u.link)).status).toBe(200); // bayrak kapalı: bugünkü davranış
        expenseFlag.on();
        await db.expenseRequest.delete({ where: { id: hidden.id } });
        expect((await http.post(w.u.link, `${at}/void`, { note: "sentetik" })).status).toBe(201);
      });
    });
  });
});
