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
import { ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ExpenseRequestModule } from "../expense-request.module";

/**
 * FINAL R03 — K-EK-08: ödeme (ve politika kapısı taşıyan diğer uçlar) var olmayan, başka büroya ait ve masraf kapsamı dışındaki
 * talepte AYNI 404'ü döner; politika karar kaydı da yazılmaz.
 * Gerçek modül grafiği (gerçek politika kapısı dahil) + gerçek HTTP + tek kullanımlık PostgreSQL. Bütün kayıtlar sentetiktir.
 *
 * Dünya: c6 = aktörlerin ilişkisiz olduğu dosya; b1 = başka büro.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R03 K-EK-08 — masraf yazma uçlarında görünmeyen talep (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  const p3 = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);

  const REQ_NOT_FOUND = { statusCode: 404, message: "Masraf talebi bulunamadı", error: "Not Found" } as const;
  const DUE = "2026-02-01T00:00:00.000Z";
  const NOTE = "Sentetik ilk not";

  const client = {} as Record<string, string>;
  let partnerOut = ""; // PARTNER, dosya bağı / izin yok
  let outside: { id: string; paymentId: string }; // c6 (kapsam dışı)
  let foreign: { id: string; paymentId: string }; // b1 (başka büro)

  const key = (label: string) => `kek01-${label}-${randomUUID().slice(0, 12)}`;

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

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule]);
    w = await createScopeWorld(db, "expw");
    const mkUser = async (name: string) =>
      (await db.user.create({ data: { tenantId: w.tA, email: `expw-${name}-${w.suffix}@example.test`, name, surname: "P3", role: "USER" } })).id;
    const mkPartner = async (userId: string) =>
      (await db.lawyer.create({ data: { tenantId: w.tA, userId, name: "Av", surname: "Ortak", isActive: true, lawyerRank: "PARTNER" } })).id;
    partnerOut = await mkUser("partner-out");
    await mkPartner(partnerOut);
    for (const [tenantId, caseIds] of [[w.tA, [w.c.c4, w.c.c5, w.c.c6]], [w.tB, [w.c.b1]]] as Array<[string, string[]]>) {
      client[tenantId] = (await db.client.create({ data: { tenantId, type: "COMPANY", name: `MUVEKKIL-${w.suffix}` } as never })).id;
      for (const caseId of caseIds) {
        await db.caseClient.create({ data: { caseId, clientId: client[tenantId], role: "ALACAKLI" } as never });
        await db.caseBalance.create({ data: { tenantId, caseId, balance: 0, currency: "TRY" } });
      }
    }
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
});
