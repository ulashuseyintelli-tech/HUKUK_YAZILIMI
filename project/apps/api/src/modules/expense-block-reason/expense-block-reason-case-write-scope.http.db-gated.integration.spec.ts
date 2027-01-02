// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../test/test-db-env";
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from "../expense-request/expense-view-scope";
import { ExpenseBlockReasonModule } from "./expense-block-reason.module";
import { grantClientFinance } from "../../../test/finance-access";

/**
 * K-EK-09 (owner 23.12.2026): masraf blok gerekçesi (savunma defteri) YAZIM uçları dosya kapsamı ister. Oluşturmada dosya yoldan,
 * çözme / iptalde SUNUCUDAKİ kayıttan çözülür. Gerçek HTTP + tek kullanımlık PostgreSQL.
 * Kapsam dışı = var olmayan = AYNI 404. Gövdedeki masraf talebi görünmeyen bir dosyaya aitse olmayan taleple aynı yanıtı alır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense block reason write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Target = CaseKey | "missing";

describeDb("K-EK-09 — masraf blok gerekçesi yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const request = {} as Record<CaseKey, string>;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const REASON_NOT_FOUND = { statusCode: 404, message: "Blok gerekçesi bulunamadı", error: "Not Found" };
  const REQUEST_NOT_FOUND = { statusCode: 404, message: "Masraf talebi bulunamadı", error: "Not Found" };
  const create = (actor: string, k: Target, body: object = {}) =>
    http.post(actor, `/expense-block-reasons/case/${k === "missing" ? w.missing : w.c[k]}`, { blockedActionCode: "SALE_REQUEST", reasonCode: "OTHER", ...body });
  const move = (actor: string, id: string, step: "resolve" | "cancel") => http.post(actor, `/expense-block-reasons/${id}/${step}`, { note: "not" });
  const seed = async (k: CaseKey) =>
    (await db.expenseBlockReason.create({ data: { tenantId: k === "b1" ? w.tB : w.tA, caseId: w.c[k], blockedActionCode: "SALE_REQUEST", reasonCode: "OTHER", note: `GEREKCE-${k}-${w.suffix}`, createdById: w.u.nobody } })).id;
  const rows = () => db.expenseBlockReason.findMany({ where: { tenantId: { in: [w.tA, w.tB] } }, orderBy: { id: "asc" } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseBlockReasonModule]);
    w = await createScopeWorld(db, "blok");
    const clientId = (await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", firstName: "Sentetik", lastName: "Müvekkil" } })).id;
    // Soru 17 (B): müvekkili yazılı olmayan dosya herkese kapalıdır; dünyanın dosyalarına müvekkil yazılır ve dünyanın aktörleri onu görür. Ret yalnız kapsamdandır.
    await db.case.updateMany({ where: { tenantId: w.tA }, data: { clientId } });
    for (const actor of Object.values(w.u)) await grantClientFinance(db, w.tA, actor, clientId);
    for (const k of ["c1", "c4", "c6"] as CaseKey[]) request[k] = (await db.expenseRequest.create({ data: { tenantId: w.tA, caseId: w.c[k], clientId, totalAmount: 10, createdById: w.u.nobody } })).id;
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await db.expenseBlockReason.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.expenseRequest.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.client.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz kişi C6'da gerekçe açar, çözer, iptal eder; olmayan dosya / kayıt 404", async () => {
    flag.off();
    const created = await create(w.u.nobody, "c6");
    expect([created.status, created.body.caseId]).toEqual([201, w.c.c6]);
    expect((await move(w.u.nobody, created.body.id, "resolve")).body.status).toBe("RESOLVED");
    expect((await move(w.u.nobody, await seed("c6"), "cancel")).body.status).toBe("CANCELLED");
    expect((await create(w.u.nobody, "missing")).status).toBe(404);
    expectHiddenResponse(await move(w.u.nobody, w.missing, "resolve"), REASON_NOT_FOUND, []);
    // Başka dosyanın masraf talebi "var ama bu takibe ait değil" (400) yanıtıyla ayırt edilebiliyordu; olmayan taleple aynı yanıttır.
    expectHiddenResponse(await create(w.u.link, "c4", { expenseRequestId: request.c6 }), REQUEST_NOT_FOUND, [w.c.c6]);
    expectHiddenResponse(await create(w.u.link, "c4", { expenseRequestId: w.missing }), REQUEST_NOT_FOUND, []);
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it("oluşturma: kapsam dışı dosya = olmayan dosya = aynı 404 (eksik gövdede de); satır oluşmaz", async () => {
      const before = await rows();
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow]) {
        for (const body of [{}, { expenseRequestId: request.c6 }, { blockedActionCode: "" }]) expectHiddenResponse(await create(actor, "c6", body), CASE_NOT_FOUND, [w.fileNo("c6"), w.c.c6]);
      }
      expectHiddenResponse(await create(w.u.allow, "missing"), CASE_NOT_FOUND, []);
      expectHiddenResponse(await create(w.u.link, "b1"), CASE_NOT_FOUND, [w.c.b1]);
      expect(await rows()).toEqual(before);
    });

    it("çözme / iptal: kapsam dışı kayıt = olmayan kayıt = aynı 404 (kapalı kayıtta da); kayıt değişmez", async () => {
      const [open, closed, foreign] = [await seed("c6"), await seed("c6"), await seed("b1")];
      await db.expenseBlockReason.update({ where: { id: closed }, data: { status: "RESOLVED" } });
      const before = await rows();
      for (const step of ["resolve", "cancel"] as const) {
        for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow]) {
          for (const id of [open, closed]) expectHiddenResponse(await move(actor, id, step), REASON_NOT_FOUND, [w.c.c6, `GEREKCE-c6-${w.suffix}`, "RESOLVED"]);
        }
        expectHiddenResponse(await move(w.u.allow, w.missing, step), REASON_NOT_FOUND, []);
        expectHiddenResponse(await move(w.u.link, foreign, step), REASON_NOT_FOUND, [w.c.b1]);
      }
      expect(await rows()).toEqual(before);
    });

    it("gövdedeki masraf talebi: görünmeyen dosyanınki = olmayan talep = aynı 404; görünen başka dosyanınki de aynı 404", async () => {
      const before = await rows();
      expectHiddenResponse(await create(w.u.link, "c4", { expenseRequestId: request.c6 }), REQUEST_NOT_FOUND, [w.c.c6]);
      expectHiddenResponse(await create(w.u.link, "c4", { expenseRequestId: w.missing }), REQUEST_NOT_FOUND, []);
      expectHiddenResponse(await create(w.u.allow, "c4", { expenseRequestId: request.c6 }), REQUEST_NOT_FOUND, [w.c.c6]);
      expect(await rows()).toEqual(before);
    });

    it("dosyayı gören oluşturur, çözer, iptal eder (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async () => {
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const [a, b] = [await create(actor, k, request[k] ? { expenseRequestId: request[k] } : {}), await create(actor, k)];
        expect([k, a.status, a.body.caseId, b.status]).toEqual([k, 201, w.c[k], 201]);
        expect([k, (await move(actor, a.body.id, "resolve")).body.status, (await move(actor, b.body.id, "cancel")).body.status]).toEqual([k, "RESOLVED", "CANCELLED"]);
      }
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili dosyada, kapsam dışında ve olmayan kimlikte aynı 403", async () => {
      const [own, hidden] = [await seed("c4"), await seed("c6")];
      const before = await rows();
      for (const k of ["c4", "c6", "missing"] as Target[]) expect((await create(w.u.viewer, k)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const id of [own, hidden, w.missing]) for (const step of ["resolve", "cancel"] as const) expect((await move(w.u.viewer, id, step)).body.code).toBe("VIEWER_WRITE_DENIED");
      expect(await rows()).toEqual(before);
    });
  });

  // Okuma ucu masraf görünüm kapısını arıyordu (S2, owner 09.11.2026), yazma uçları aramıyordu; yazma yanıtı kaydın içeriğini de döndürür.
  describe("masraf görünüm bayrağı da AÇIK — yazma, okuma ucunun masraf kapısını arar", () => {
    const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
    const EXPENSES_NOT_FOUND = { statusCode: 404, message: "Takip bulunamadı", error: "Not Found" };
    const list = (actor: string, k: CaseKey) => http.get(actor, `/expense-block-reasons/case/${w.c[k]}`);
    beforeAll(() => {
      flag.on();
      expenseFlag.on();
    });
    afterAll(() => expenseFlag.restore());

    it("dosyayı gören ama masraflarını göremeyen (Dosya Sorumlusu / oluşturan / büro geneli dosya izni) okuyamadığı gerekçeyi açamaz, çözemez, iptal edemez", async () => {
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const id = await seed(k);
        const before = await rows();
        expectHiddenResponse(await list(actor, k), EXPENSES_NOT_FOUND, []);
        expectHiddenResponse(await create(actor, k), EXPENSES_NOT_FOUND, []);
        for (const step of ["resolve", "cancel"] as const) {
          expectHiddenResponse(await move(actor, id, step), REASON_NOT_FOUND, [w.c[k], `GEREKCE-${k}-${w.suffix}`]);
          expectHiddenResponse(await move(actor, w.missing, step), REASON_NOT_FOUND, []);
        }
        expect([k, await rows()]).toEqual([k, before]);
      }
    });

    it("masrafları gören yazar (CaseLawyer / CaseStaff / büro geneli masraf izni); gövdedeki talep de iki kapsamda aranır", async () => {
      await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: w.u.allow, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });
      for (const [actor, k] of [[w.u.link, "c4"], [w.u.staff, "c5"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const [a, b] = [await create(actor, k, request[k] ? { expenseRequestId: request[k] } : {}), await create(actor, k)];
        expect([k, a.status, b.status]).toEqual([k, 201, 201]);
        expect([k, (await move(actor, a.body.id, "resolve")).body.status, (await move(actor, b.body.id, "cancel")).body.status]).toEqual([k, "RESOLVED", "CANCELLED"]);
      }
      expectHiddenResponse(await create(w.u.allow, "c4", { expenseRequestId: request.c6 }), REQUEST_NOT_FOUND, [w.c.c6]);
    });

    it("dosya görünümü bayrağı KAPALIYKEN de aynı: ilişkisiz kişi yazamaz; görünmeyen dosyanın talebi olmayan taleple aynı 404", async () => {
      flag.off();
      try {
        const id = await seed("c6");
        const before = await rows();
        expectHiddenResponse(await create(w.u.nobody, "c6"), EXPENSES_NOT_FOUND, []);
        expectHiddenResponse(await create(w.u.nobody, "missing"), EXPENSES_NOT_FOUND, []);
        for (const step of ["resolve", "cancel"] as const) expectHiddenResponse(await move(w.u.nobody, id, step), REASON_NOT_FOUND, [w.c.c6, `GEREKCE-c6-${w.suffix}`]);
        for (const expenseRequestId of [request.c6, w.missing]) expectHiddenResponse(await create(w.u.link, "c4", { expenseRequestId }), REQUEST_NOT_FOUND, [w.c.c6]);
        expect(await rows()).toEqual(before);
      } finally {
        flag.on();
      }
    });
  });
});
