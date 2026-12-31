// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { allowCaseTaskCreate } from "../../../../test/case-task-permission";
import { ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ExpenseRequestModule } from "../expense-request.module";
import { proveTestIdentities } from "../../office-approval/__tests__/synthetic-tckn.fixture";
import { correctExpensePayment } from "./expense-correction.fixture";
import { ExpenseRequestService } from "../expense-request.service";
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from "../../../../test/finance-access";
import { useTariff2026 } from "../../tariff/__tests__/tariff-2026.fixture";

useTariff2026();

/**
 * FINAL R03 — K-EK-01 (= F06R03-S9-168) ve K-EK-08: masrafın BÜTÜN yazma uçları, okuma uçlarıyla aynı masraf görünüm kapsamını
 * (OFFICE_EXPENSE_VIEW_SCOPE_ENABLED; `office.expenses.view_all`) ister.
 *  - K-EK-01: kapsam dışı aktör 404 alır ve hiçbir satır yazılmaz; kapsam içi vade / not değişikliği eski ve yeni değerle
 *    denetime yazılır.
 *  - K-EK-08: ödeme (ve politika kapısı taşıyan diğer uçlar) var olmayan, başka büroya ait ve kapsam dışı talepte AYNI 404'ü döner;
 *    politika karar kaydı da yazılmaz.
 * Gerçek modül grafiği (gerçek politika kapısı dahil) + gerçek HTTP + tek kullanımlık PostgreSQL. Bütün kayıtlar sentetiktir.
 *
 * Dünya: c4 = `link` (CaseLawyer) ve `partnerIn` (CaseLawyer, PARTNER); c5 = `staff`; c6 = ilişkisiz; b1 = başka büro.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R03 K-EK-01 / K-EK-08 — masraf yazma uçlarında görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  const p3 = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);

  const REQ_NOT_FOUND = { statusCode: 404, message: "Masraf talebi bulunamadı", error: "Not Found" } as const;
  const CASE_NOT_FOUND = { statusCode: 404, message: "Takip bulunamadı", error: "Not Found" } as const;
  const DUE = "2026-02-01T00:00:00.000Z";
  const NOTE = "Sentetik ilk not";

  const client = {} as Record<string, string>;
  let expAll = ""; // büro geneli masraf izni (ALLOW)
  let partnerIn = ""; // PARTNER + c4 dosya bağı
  let partnerOut = ""; // PARTNER, dosya bağı / izin yok
  let outside: { id: string; paymentId: string }; // c6 (kapsam dışı)
  let foreign: { id: string; paymentId: string }; // b1 (başka büro)

  const key = (label: string) => `kek01-${label}-${randomUUID().slice(0, 12)}`;
  const items = [{ type: "TEBLIGAT", description: "Sentetik tebligat gideri", amount: 120 }];
  const packageItems = [{ itemCode: "TEBLIGAT", label: "Sentetik tebligat", suggestedAmount: 300, finalAmount: 120 }];

  type RequestTarget = { id: string; paymentId: string };
  /** Tek talebe yazan bütün uçlar (kontrolörün POST / PUT rotaları). */
  const REQUEST_WRITES: Array<[string, (actor: string, target: RequestTarget) => request.Test]> = [
    ["PUT :id", (a, t) => put(a, `/expense-requests/${t.id}`, { dueDate: "2026-09-01T00:00:00.000Z", notes: "Kapsam dışı değişiklik" })],
    ["POST :id/cancel", (a, t) => http.post(a, `/expense-requests/${t.id}/cancel`, { reason: "Sentetik iptal gerekçesi" })],
    ["POST :id/payment", (a, t) => http.post(a, `/expense-requests/${t.id}/payment`, { amount: 10, paymentDate: "2026-01-05T10:00:00.000Z", method: "BANK_TRANSFER", idempotencyKey: key("pay") })],
    ["POST :id/receive", (a, t) => http.post(a, `/expense-requests/${t.id}/receive`, { paidAmount: 10, paymentDate: "2026-01-05T10:00:00.000Z", method: "BANK_TRANSFER", idempotencyKey: key("recv") })],
    ["POST :id/payments/:paymentId/reverse", (a, t) => http.post(a, `/expense-requests/${t.id}/payments/${t.paymentId}/reverse`, { reason: "Sentetik ters kayıt gerekçesi" })],
    ["POST :id/approve", (a, t) => http.post(a, `/expense-requests/${t.id}/approve`)],
    ["POST :id/reject", (a, t) => http.post(a, `/expense-requests/${t.id}/reject`, { note: "Sentetik ret gerekçesi" })],
    ["POST :id/send-email", (a, t) => http.post(a, `/expense-requests/${t.id}/send-email`)],
    ["POST :id/send-reminder", (a, t) => http.post(a, `/expense-requests/${t.id}/send-reminder`)],
    ["POST :id/create-overdue-task", (a, t) => http.post(a, `/expense-requests/${t.id}/create-overdue-task`)],
  ];
  /** Dosya hedefli bütün yazma uçları. */
  const CASE_WRITES: Array<[string, (actor: string, caseId: string) => request.Test]> = [
    ["POST expense-requests", (a, c) => http.post(a, "/expense-requests", { caseId: c, items, idempotencyKey: key("manual") })],
    ["POST from-package", (a, c) => http.post(a, "/expense-requests/from-package", { caseId: c, packageCode: "KEK01-SENTETIK", items: packageItems, idempotencyKey: key("package") })],
    ["POST case/:caseId/opening", (a, c) => http.post(a, `/expense-requests/case/${c}/opening`)],
    ["POST case/:caseId/stage/:stageCode", (a, c) => http.post(a, `/expense-requests/case/${c}/stage/RE_NOTIFICATION`, { idempotencyKey: key("stage") })],
    ["POST case/:caseId/stage/:stageCode (automationTransitionId)", (a, c) => http.post(a, `/expense-requests/case/${c}/stage/RE_NOTIFICATION`, { automationTransitionId: "sentetik-gecis" })],
  ];

  async function createRequest(tenantId: string, caseId: string, createdById: string, options: { paid?: boolean; data?: Record<string, unknown> } = {}): Promise<RequestTarget> {
    const id = (await db.expenseRequest.create({
      data: {
        tenantId, caseId, clientId: client[tenantId], createdById, totalAmount: 500, status: "SENT", dueDate: new Date(DUE), notes: NOTE,
        sentAt: new Date("2026-01-01T00:00:00.000Z"), ...(options.data ?? {}),
      } as never,
    })).id;
    if (!options.paid) return { id, paymentId: w.missing };
    const paymentId = (await db.expensePayment.create({ data: { expenseRequestId: id, amount: 50, paymentDate: new Date("2026-01-03T00:00:00.000Z"), method: "BANK_TRANSFER" } as never })).id;
    return { id, paymentId };
  }

  /** İki büronun masrafla ilgili bütün satırları (içerikleriyle): tek alan değişse ya da tek satır eklense fark görünür. */
  async function footprint() {
    const inTenants = { tenantId: { in: [w.tA, w.tB] } };
    const orderBy = { id: "asc" } as const;
    const rows = {
      requests: await db.expenseRequest.findMany({ where: inTenants, orderBy }),
      items: await db.expenseRequestItem.findMany({ where: { expenseRequest: inTenants }, orderBy }),
      audits: await db.expenseAuditLog.findMany({ where: { expenseRequest: inTenants }, orderBy }),
      payments: await db.expensePayment.findMany({ where: { expenseRequest: inTenants }, orderBy }),
      reversals: await db.expensePaymentReversal.findMany({ where: inTenants, orderBy }),
      balances: await db.caseBalance.findMany({ where: inTenants, orderBy }),
      ledger: await db.balanceLedger.findMany({ where: inTenants, orderBy }),
      journals: await db.accountingJournalEntry.findMany({ where: inTenants, orderBy }),
      tasks: await db.task.findMany({ where: inTenants, orderBy }),
      approvals: await db.officeApprovalRequest.findMany({ where: inTenants, orderBy }),
      notifications: await db.clientNotification.findMany({ where: inTenants, orderBy }),
      auditLogs: await db.auditLog.findMany({ where: inTenants, orderBy }),
      policyDecisions: await db.cpeDecisionLog.findMany({ where: { case: inTenants }, orderBy }),
    };
    return JSON.parse(JSON.stringify(rows)) as typeof rows;
  }

  /** Kapsam dışı aktörler (bayrak açıkken c6 talebini / dosyasının masraflarını göremeyenler). */
  const OUTSIDERS: Array<[string, () => string]> = [
    ["ilişkisiz kullanıcı", () => w.u.nobody],
    ["başka dosyanın avukatı (CaseLawyer c4)", () => w.u.link],
    ["CaseStaff canView=false (c6)", () => w.u.noView],
    ["büro geneli DOSYA izni (masraf izni değil)", () => w.u.allow],
    ["ADMIN rolü (izin / ilişki yok)", () => w.u.admin],
    ["kapsam dışı büro ortağı (PARTNER)", () => partnerOut],
  ];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule]);
    w = await createScopeWorld(db, "expw");
    const mkUser = async (name: string) =>
      (await db.user.create({ data: { tenantId: w.tA, email: `expw-${name}-${w.suffix}@example.test`, name, surname: "P3", role: "USER" } })).id;
    const mkPartner = async (userId: string) =>
      (await db.lawyer.create({ data: { tenantId: w.tA, userId, name: "Av", surname: "Ortak", isActive: true, lawyerRank: "PARTNER" } })).id;
    expAll = await mkUser("expall");
    partnerIn = await mkUser("partner-in");
    partnerOut = await mkUser("partner-out");
    await mkPartner(partnerOut);
    await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: await mkPartner(partnerIn) } });
    await allowCaseTaskCreate(db, w.tA, ...Object.values(w.u), partnerIn, partnerOut); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    await proveTestIdentities(db, w.tA, [w.u.resp, partnerIn, partnerOut]);
    await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: expAll, permissionKey: "office.expenses.view_all", effect: "ALLOW", scope: "GLOBAL" } as never });
    for (const [tenantId, caseIds] of [[w.tA, [w.c.c4, w.c.c5, w.c.c6]], [w.tB, [w.c.b1]]] as Array<[string, string[]]>) {
      client[tenantId] = (await db.client.create({ data: { tenantId, type: "COMPANY", name: `MUVEKKIL-${w.suffix}` } as never })).id;
      for (const caseId of caseIds) {
        await db.caseClient.create({ data: { caseId, clientId: client[tenantId], role: "ALACAKLI" } as never });
        await db.caseBalance.create({ data: { tenantId, caseId, balance: 0, currency: "TRY" } });
      }
    }
    // Soru 17 (B): her aktör kendi bürosunun müvekkilini görür; ölçülen ret yalnız masraf / dosya kapsamındandır. Soru 51 (B): onayı partnerIn verir.
    for (const actor of [...Object.values(w.u), expAll, partnerIn, partnerOut]) await grantClientFinance(db, w.tA, actor, client[w.tA]);
    await appointFinanceManager(db, w.tA, partnerIn);
    await appointSecondFinanceApprover(db, w.tA, partnerOut);
    outside = await createRequest(w.tA, w.c.c6, w.u.resp, { paid: true });
    foreign = await createRequest(w.tB, w.c.b1, w.v.allow, { paid: true });
  });

  afterAll(async () => {
    flag.restore();
    p3.restore();
    await w?.cleanup(async (tenantIds) => {
      const quiet = (work: Promise<unknown>) => work.catch(() => undefined);
      for (const tenantId of tenantIds) {
        await quiet(db.expensePaymentReversal.deleteMany({ where: { tenantId } }));
        await quiet(db.accountingJournalLine.deleteMany({ where: { tenantId } }));
        await quiet(db.accountingJournalEntry.deleteMany({ where: { tenantId } }));
        await quiet(db.clientNotification.deleteMany({ where: { tenantId } }));
        await quiet(db.officeApprovalRequest.deleteMany({ where: { tenantId } }));
        await quiet(db.expenseRequest.deleteMany({ where: { tenantId } }));
        await quiet(db.caseBalance.deleteMany({ where: { tenantId } }));
        await quiet(db.taskHistoryEvent.deleteMany({ where: { tenantId } }));
        await quiet(db.task.deleteMany({ where: { tenantId } }));
        await quiet(db.case.deleteMany({ where: { tenantId } }));
        await quiet(db.client.deleteMany({ where: { tenantId } }));
      }
    });
    await app?.close();
    await db?.$disconnect();
  });

  describe("masraf kapsamı AÇIK — kapsam dışı aktör hiçbir yazma ucunda satır yazamaz", () => {
    beforeAll(() => {
      flag.on();
      p3.off(); // P3 dosya bayrağından bağımsız: masraf uçları masraf bayrağına bağlıdır (owner S2 09.11.2026)
    });
    afterAll(() => flag.off());

    it.each(REQUEST_WRITES)("%s: kapsam dışı talep = başka büronun talebi = var olmayan talep (aynı 404); hiçbir satır değişmez", async (_name, call) => {
      const before = await footprint();
      for (const [label, actor] of OUTSIDERS) {
        const hidden = await call(actor(), outside);
        expect([label, hidden.status]).toEqual([label, 404]);
        expectHiddenResponse(hidden, REQ_NOT_FOUND, [outside.id, w.fileNo("c6"), "500"]);
        expect([label, (await call(actor(), { id: w.missing, paymentId: w.missing })).body]).toEqual([label, hidden.body]);
        expect([label, (await call(actor(), foreign)).body]).toEqual([label, hidden.body]);
      }
      // büro geneli masraf izni başka büroya uzanmaz
      expect((await call(expAll, foreign)).body).toEqual(REQ_NOT_FOUND);
      expect((await call(expAll, { id: w.missing, paymentId: w.missing })).body).toEqual(REQ_NOT_FOUND);
      expect(await footprint()).toEqual(before);
    });

    it.each(CASE_WRITES)("%s: kapsam dışı dosya = başka büronun dosyası = var olmayan dosya (aynı 404); talep oluşmaz", async (_name, call) => {
      const before = await footprint();
      for (const [label, actor] of OUTSIDERS) {
        const hidden = await call(actor(), w.c.c6);
        expect([label, hidden.status]).toEqual([label, 404]);
        expectHiddenResponse(hidden, CASE_NOT_FOUND, [w.fileNo("c6"), w.c.c6]);
        expect([label, (await call(actor(), w.missing)).body]).toEqual([label, hidden.body]);
        expect([label, (await call(actor(), w.c.b1)).body]).toEqual([label, hidden.body]);
      }
      // büro geneli masraf izni başka büroya uzanmaz: başka büronun dosyası var olmayan dosyayla aynı yanıtı alır
      const foreignCase = await call(expAll, w.c.b1);
      expect(foreignCase.status).toBe(404);
      expect((await call(expAll, w.missing)).body).toEqual(foreignCase.body);
      expect(await footprint()).toEqual(before);
    });

    it("yalnız kendi oluşturduğu talebi gören aktör: talebini günceller, dosyaya yeni talep açamaz (dosyanın bütününü görmez)", async () => {
      const own = await createRequest(w.tA, w.c.c6, w.u.creator);
      expect((await put(w.u.creator, `/expense-requests/${own.id}`, { notes: "Kendi talebim" })).status).toBe(200);
      const before = await footprint();
      expect((await http.post(w.u.creator, "/expense-requests", { caseId: w.c.c6, items, idempotencyKey: key("own") })).body).toEqual(CASE_NOT_FOUND);
      expect(await footprint()).toEqual(before);
    });

    it("kapsam içi erişim korunur: dosyanın avukatı, dosya personeli ve büro geneli izinli kullanıcı oluşturur, günceller ve ödeme kaydeder", async () => {
      for (const [label, actor, caseId] of [["CaseLawyer", w.u.link, w.c.c4], ["CaseStaff canView", w.u.staff, w.c.c5], ["büro geneli masraf izni", expAll, w.c.c6]] as const) {
        for (const [name, call] of CASE_WRITES.slice(0, 2)) {
          const created = await call(actor, caseId);
          expect([label, name, created.status, created.body.status]).toEqual([label, name, 201, "PENDING"]);
        }
        const target = await createRequest(w.tA, caseId, w.u.resp);
        const updated = await put(actor, `/expense-requests/${target.id}`, { notes: "Kapsam içi değişiklik" });
        expect([label, updated.status, updated.body.notes]).toEqual([label, 200, "Kapsam içi değişiklik"]);
        const paid = await http.post(actor, `/expense-requests/${target.id}/payment`, { amount: 10, paymentDate: "2026-01-05T10:00:00.000Z", method: "BANK_TRANSFER", idempotencyKey: key("in") });
        expect([label, paid.status, paid.body.status]).toEqual([label, 201, "PARTIAL"]);
      }
    });

    it("kapsam içi büro ortağı: dağıtım kararı, gecikme işareti, iptal ve ödeme ters kaydı çalışır", async () => {
      const approve = await createRequest(w.tA, w.c.c4, w.u.resp);
      expect((await http.post(partnerIn, `/expense-requests/${approve.id}/approve`)).body.expenseApprovalStatus).toBe("APPROVED");
      const reject = await createRequest(w.tA, w.c.c4, w.u.resp);
      expect((await http.post(partnerIn, `/expense-requests/${reject.id}/reject`, { note: "Sentetik ret" })).body.expenseApprovalStatus).toBe("REJECTED");
      const overdue = await createRequest(w.tA, w.c.c4, w.u.resp, { data: { dueDate: new Date("2026-01-02T00:00:00.000Z") } });
      await db.clientNotification.create({
        data: { tenantId: w.tA, clientId: client[w.tA], caseId: w.c.c4, channel: "EMAIL", type: "MASRAF_ISTEK", body: "Sentetik", status: "SENT", sentById: w.u.resp, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${overdue.id}:1` },
      });
      expect((await http.post(partnerIn, `/expense-requests/${overdue.id}/create-overdue-task`)).status).toBe(201);
      const cancelled = await createRequest(w.tA, w.c.c4, w.u.resp);
      expect((await http.post(partnerIn, `/expense-requests/${cancelled.id}/cancel`, { reason: "Sentetik iptal" })).body.status).toBe("CANCELLED");
      const reversed = await createRequest(w.tA, w.c.c4, w.u.resp);
      const paid = await http.post(partnerIn, `/expense-requests/${reversed.id}/payment`, { amount: 10, paymentDate: "2026-01-05T10:00:00.000Z", method: "BANK_TRANSFER", idempotencyKey: key("rev") });
      expect(paid.status).toBe(201);
      const paymentId = paid.body.payments[0].id;
      // Kapsam içindeki ortak da tek başına düzeltemez; belge ve ikinci kişinin onayı gerekir (owner kararı 27.12.2026, soru 80).
      const alone = await http.post(partnerIn, `/expense-requests/${reversed.id}/payments/${paymentId}/reverse`, { reason: "Sentetik ters kayıt" });
      expect([alone.status, alone.body.code]).toEqual([409, "EXPENSE_PAYMENT_CORRECTION_APPROVAL_REQUIRED"]);
      const reversal = await correctExpensePayment(db, app.get(ExpenseRequestService), { tenantId: w.tA, requestId: reversed.id, paymentId, actorId: partnerIn });
      expect(reversal.status).toBe("COMPLETED");
    });
  });

  describe("masraf kapsamı KAPALI — büro geneli davranış sürer; büro sınırı ve K-EK-08 bayraktan bağımsızdır", () => {
    beforeAll(() => {
      flag.off();
      p3.off();
    });

    it.each(REQUEST_WRITES)("%s: başka büronun talebi ile var olmayan talep aynı 404'ü alır; hiçbir satır değişmez", async (_name, call) => {
      const before = await footprint();
      for (const actor of [w.u.nobody, partnerOut]) {
        const missing = await call(actor, { id: w.missing, paymentId: w.missing });
        expectHiddenResponse(missing, REQ_NOT_FOUND, [w.missing]);
        expect((await call(actor, foreign)).body).toEqual(missing.body);
      }
      expect(await footprint()).toEqual(before);
    });

    it.each(CASE_WRITES)("%s: başka büronun dosyası ile var olmayan dosya aynı 404'ü alır; talep oluşmaz", async (_name, call) => {
      const before = await footprint();
      const missing = await call(w.u.nobody, w.missing);
      const foreignCase = await call(w.u.nobody, w.c.b1);
      expect([missing.status, foreignCase.status]).toEqual([404, 404]);
      expect(foreignCase.body).toEqual(missing.body);
      expect(JSON.stringify(foreignCase.body)).not.toContain(w.fileNo("b1"));
      expect(await footprint()).toEqual(before);
    });

    it("kapsam uygulanmaz: ilişkisiz büro kullanıcısı bugünkü gibi talep açar ve günceller", async () => {
      const created = await http.post(w.u.nobody, "/expense-requests", { caseId: w.c.c6, items, idempotencyKey: key("off") });
      expect(created.status).toBe(201);
      expect((await put(w.u.nobody, `/expense-requests/${created.body.id}`, { notes: "Büro geneli değişiklik" })).status).toBe(200);
    });
  });

  /**
   * R03 §3 K-EK-09: yazma, masraf görünüm kapsamı ile dosya görünüm kapsamını BİRLİKTE arar; her biri kendi bayrağıyla.
   * c6 = ekipsiz dosya (talebin sahibi önce ekipteydi, sonra çıkarıldı); c3 = `creator`ın açtığı, ekibinde olmadığı dosya.
   */
  describe("masraf kapsamı × dosya kapsamı — yazma kapısı ikisini birlikte uygular", () => {
    let former = "";
    let bothAll = "";
    beforeAll(async () => {
      const mkUser = async (name: string) =>
        (await db.user.create({ data: { tenantId: w.tA, email: `expw-${name}-${w.suffix}@example.test`, name, surname: "P3", role: "USER" } })).id;
      former = await mkUser("former");
      bothAll = await mkUser("bothall");
      for (const actor of [former, bothAll]) await grantClientFinance(db, w.tA, actor, client[w.tA]);
      const lawyerId = (await db.lawyer.create({ data: { tenantId: w.tA, userId: former, name: "Av", surname: "Ayrilan", isActive: true } })).id;
      const link = await db.caseLawyer.create({ data: { caseId: w.c.c6, lawyerId } });
      await db.caseLawyer.delete({ where: { id: link.id } });
      for (const permissionKey of ["office.expenses.view_all", "office.cases.view_all"]) {
        await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: bothAll, permissionKey, effect: "ALLOW", scope: "GLOBAL" } as never });
      }
      await db.caseClient.create({ data: { caseId: w.c.c3, clientId: client[w.tA], role: "ALACAKLI" } as never });
      await db.caseBalance.create({ data: { tenantId: w.tA, caseId: w.c.c3, balance: 0, currency: "TRY" } });
    });
    afterEach(() => {
      flag.off();
      p3.off();
    });

    type Expected = Record<"former" | "opener" | "openerOwn" | "expAll" | "bothAll" | "team" | "nobody", [update: boolean, payment: boolean, create: boolean]>;
    const ALL: [boolean, boolean, boolean] = [true, true, true];
    const NONE: [boolean, boolean, boolean] = [false, false, false];
    const MATRIX: Array<[string, boolean, boolean, Expected]> = [
      // Dosyayı açan ama ekipte olmayan kişi YENİ talep açar; başkasının göremediği talebine yazamaz, kendi talebine yazar.
      ["iki bayrak açık", true, true, { former: NONE, opener: [false, false, true], openerOwn: ALL, expAll: NONE, bothAll: ALL, team: ALL, nobody: NONE }],
      // Yalnız masraf bayrağı: bugünkü masraf kuralı (talep sahibi kendi talebine yazar; yeni talebi dosyaya bağlı olan ya da dosyayı açan oluşturur).
      ["yalnız masraf bayrağı", true, false, { former: [true, true, false], opener: [false, false, true], openerOwn: ALL, expAll: ALL, bothAll: ALL, team: ALL, nobody: NONE }],
      ["yalnız dosya bayrağı", false, true, { former: NONE, opener: ALL, openerOwn: ALL, expAll: NONE, bothAll: ALL, team: ALL, nobody: NONE }],
      ["ikisi kapalı", false, false, { former: ALL, opener: ALL, openerOwn: ALL, expAll: ALL, bothAll: ALL, team: ALL, nobody: ALL }],
    ];
    it.each(MATRIX)("%s: güncelleme, ödeme ve yeni talep; ret aynı 404 ve hiçbir satır değişmez", async (_name, expenseOn, caseOn, expected) => {
      const actors: Record<keyof Expected, [actor: string, caseId: string, requesterId: string]> = {
        former: [former, w.c.c6, former],
        opener: [w.u.creator, w.c.c3, w.u.resp],
        openerOwn: [w.u.creator, w.c.c3, w.u.creator],
        expAll: [expAll, w.c.c6, w.u.resp],
        bothAll: [bothAll, w.c.c6, w.u.resp],
        team: [w.u.link, w.c.c4, w.u.resp],
        nobody: [w.u.nobody, w.c.c6, w.u.resp],
      };
      const actual = {} as Expected;
      for (const [label, [actor, caseId, requesterId]] of Object.entries(actors) as Array<[keyof Expected, [string, string, string]]>) {
        const target = await createRequest(w.tA, caseId, requesterId);
        if (expenseOn) flag.on(); else flag.off();
        if (caseOn) p3.on(); else p3.off();
        const calls: Array<[() => request.Test, number, object]> = [
          [() => put(actor, `/expense-requests/${target.id}`, { notes: "Matris değişikliği" }), 200, REQ_NOT_FOUND],
          [() => http.post(actor, `/expense-requests/${target.id}/payment`, { amount: 10, paymentDate: "2026-01-05T10:00:00.000Z", method: "BANK_TRANSFER", idempotencyKey: key("mx") }), 201, REQ_NOT_FOUND],
          [() => http.post(actor, "/expense-requests", { caseId, items, idempotencyKey: key("mx") }), 201, CASE_NOT_FOUND],
        ];
        const outcome: boolean[] = [];
        for (const [call, success, hidden] of calls) {
          const before = await footprint();
          const res = await call();
          if (res.status !== success) {
            expect([label, res.status, res.body]).toEqual([label, 404, hidden]);
            expect(await footprint()).toEqual(before);
          }
          outcome.push(res.status === success);
        }
        actual[label] = outcome as [boolean, boolean, boolean];
      }
      expect(actual).toEqual(expected);
    });

    it("yalnız dosya bayrağı açıkken dosyayı göremeyen aktör hiçbir masraf yazma ucunda satır yazamaz", async () => {
      p3.on();
      const before = await footprint();
      for (const [name, call] of REQUEST_WRITES) {
        const hidden = await call(expAll, outside);
        expect([name, hidden.status, hidden.body]).toEqual([name, 404, REQ_NOT_FOUND]);
      }
      for (const [name, call] of CASE_WRITES) {
        const hidden = await call(expAll, w.c.c6);
        expect([name, hidden.status, hidden.body]).toEqual([name, 404, CASE_NOT_FOUND]);
      }
      expect(await footprint()).toEqual(before);
    });

    it("okuma uçları değişmez: yalnız dosya bayrağı masraf okumasını daraltmaz; iki bayrak açıkken dosyayı açmak okuma vermez", async () => {
      const own = await createRequest(w.tA, w.c.c6, former);
      const opened = await createRequest(w.tA, w.c.c3, w.u.resp);
      p3.on();
      expect((await http.get(expAll, `/expense-requests/${outside.id}`)).status).toBe(200);
      flag.on();
      expect((await http.get(former, `/expense-requests/${own.id}`)).status).toBe(200);
      expect((await http.get(w.u.creator, `/expense-requests/${opened.id}`)).body).toEqual(REQ_NOT_FOUND);
    });
  });

  describe("K-EK-08 — ödeme ve dağıtım kararı uçları: kapsam dışı ile var olmayan talep ayırt edilemez", () => {
    afterAll(() => flag.off());

    it.each([["AÇIK"], ["KAPALI"]])("bayrak %s: dört politika kapılı uçta aynı durum kodu ve gövde; politika karar kaydı yazılmaz", async (state) => {
      if (state === "AÇIK") flag.on(); else flag.off();
      const decisions = () => db.cpeDecisionLog.count({ where: { case: { tenantId: { in: [w.tA, w.tB] } } } });
      const before = await decisions();
      for (const name of ["POST :id/payment", "POST :id/receive", "POST :id/approve", "POST :id/reject"]) {
        const call = REQUEST_WRITES.find(([n]) => n === name)![1];
        const missing = await call(w.u.nobody, { id: w.missing, paymentId: w.missing });
        const targets = state === "AÇIK" ? [outside, foreign] : [foreign];
        for (const target of targets) {
          const res = await call(w.u.nobody, target);
          expect([name, res.status, res.body]).toEqual([name, missing.status, missing.body]);
        }
        expect([name, missing.status, missing.body]).toEqual([name, 404, REQ_NOT_FOUND]);
      }
      expect(await decisions()).toBe(before);
    });
  });

  describe("K-EK-01 — kapsam içi vade / not değişikliği eski ve yeni değerle denetime yazılır", () => {
    beforeAll(() => flag.on());
    afterAll(() => flag.off());
    const audits = (id: string) => db.expenseAuditLog.findMany({ where: { expenseRequestId: id }, orderBy: { createdAt: "asc" }, select: { action: true, userId: true, details: true } });

    it("iki alan birden değişince tek denetim satırı eski / yeni değerleri ve işlemi yapanı taşır", async () => {
      const target = await createRequest(w.tA, w.c.c4, w.u.resp);
      const res = await put(w.u.link, `/expense-requests/${target.id}`, { dueDate: "2026-03-15T00:00:00.000Z", notes: "Sentetik yeni not" });
      expect([res.status, res.body.dueDate, res.body.notes]).toEqual([200, "2026-03-15T00:00:00.000Z", "Sentetik yeni not"]);
      expect(await audits(target.id)).toEqual([{
        action: "UPDATED", userId: w.u.link,
        details: { dueDateBefore: DUE, dueDateAfter: "2026-03-15T00:00:00.000Z", notesBefore: NOTE, notesAfter: "Sentetik yeni not" },
      }]);
    });

    it("yalnız değişen alan yazılır; boşaltma eski değerle iz bırakır; değişmeyen değer iz üretmez", async () => {
      const target = await createRequest(w.tA, w.c.c4, w.u.resp);
      expect((await put(w.u.link, `/expense-requests/${target.id}`, { dueDate: null, notes: NOTE })).status).toBe(200);
      expect(await audits(target.id)).toEqual([{ action: "UPDATED", userId: w.u.link, details: { dueDateBefore: DUE, dueDateAfter: null } }]);
      for (const unchanged of [{}, { notes: NOTE }, { dueDate: null }, { dueDate: "" }]) {
        expect((await put(w.u.link, `/expense-requests/${target.id}`, unchanged)).status).toBe(200);
      }
      expect(await audits(target.id)).toHaveLength(1);
      expect((await put(w.u.link, `/expense-requests/${target.id}`, { notes: null })).status).toBe(200);
      expect((await audits(target.id))[1]).toEqual({ action: "UPDATED", userId: w.u.link, details: { notesBefore: NOTE, notesAfter: null } });
    });

    it("eşzamanlı iki değişiklik: denetim zinciri kopmaz (ikincinin eski değeri birincinin yeni değeridir)", async () => {
      const target = await createRequest(w.tA, w.c.c4, w.u.resp);
      const results = await Promise.all(["Birinci not", "İkinci not"].map((notes) => put(w.u.link, `/expense-requests/${target.id}`, { notes })));
      expect(results.map((res) => res.status)).toEqual([200, 200]);
      const rows = (await audits(target.id)).map((row) => row.details as { notesBefore: string; notesAfter: string });
      const first = rows.find((row) => row.notesBefore === NOTE);
      const second = rows.find((row) => row !== first);
      expect(rows).toHaveLength(2);
      expect(second?.notesBefore).toBe(first?.notesAfter);
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: target.id } })).notes).toBe(second?.notesAfter);
    });

    it("reddedilen güncelleme (durum / tutar) ne kaydı değiştirir ne iz bırakır", async () => {
      const target = await createRequest(w.tA, w.c.c4, w.u.resp, { data: { items } });
      const before = await footprint();
      for (const [body, code] of [
        [{ notes: "Birlikte gönderilen not", status: "PAID" }, "EXPENSE_REQUEST_LIFECYCLE_COMMAND_REQUIRED"],
        [{ notes: "Birlikte gönderilen not", items: [{ ...items[0], amount: 1 }] }, "EXPENSE_REQUEST_FINANCIAL_EDIT_FORBIDDEN"],
      ] as const) {
        const res = await put(w.u.link, `/expense-requests/${target.id}`, body);
        expect([res.status, res.body.code]).toEqual([409, code]);
      }
      expect(await footprint()).toEqual(before);
    });
  });
});
