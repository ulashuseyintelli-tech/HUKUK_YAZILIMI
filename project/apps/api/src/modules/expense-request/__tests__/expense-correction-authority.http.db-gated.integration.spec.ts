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
import { buildScopeApp, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ExpenseRequestModule } from "../expense-request.module";
import {
  cleanupOffices, createActor, createCase, createClient, createOffice, ELIGIBLE_ACTORS, INELIGIBLE_ACTORS, OfficeActor, officeFootprint,
} from "./expense-office-world.fixture";
import { syntheticTckn } from "../../office-approval/__tests__/synthetic-tckn.fixture";
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from "../../../../test/finance-access";

/**
 * FINAL R03 — F07 K12 (b): masraf talebinin iptali ile ödemesinin ters kaydı yalnız büro ortağına / yöneticisine açıktır.
 *  - yetkisiz aktör iki işlemde de AYNI kod ve metinle reddedilir; mali kayıt, denetim ve görev değişmez;
 *  - ortak ve yönetici iki işlemi de bugünkü gibi yapar;
 *  - görünmeyen talep yetkiden önce 404'tür: yetkisiz aktör 403 / 404 farkından talebin varlığını öğrenemez.
 * Gerçek modül grafiği + gerçek HTTP + tek kullanımlık PostgreSQL. Bütün kayıtlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense correction authority requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const CANCEL_REASON = "Sentetik iptal gerekçesi";
const REVERSAL_REASON = "Sentetik ters kayıt gerekçesi";

describeDb("FINAL R03 F07 K12 — iptal ve ters kayıt ortak / yönetici yetkisi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  let db: PrismaClient;
  let app: INestApplication;
  let tenantId = "";
  let caseId = "";
  let clientId = "";
  /** Ödenmemiş, açık görevi olan talep (iptal hedefi). */
  let unpaidId = "";
  /** 600,00 TRY ödemesi kayıtlı talep (ters kayıt hedefi). */
  let paidId = "";
  let paymentId = "";

  const post = (actorId: string, path: string, body: object) => request(app.getHttpServer()).post(path).set("x-test-user-id", actorId).send(body);
  const cancel = (actorId: string, reason = CANCEL_REASON) => post(actorId, `/expense-requests/${unpaidId}/cancel`, { reason });
  const reverse = (actorId: string) => post(actorId, `/expense-requests/${paidId}/payments/${paymentId}/reverse`, { reason: REVERSAL_REASON });
  /** Belgeli talep + farklı ikinci kişinin onayı (owner kararı 27.12.2026, soru 80); tek kişilik istek yetkiliden de gelse yazmaz. */
  const correct = async (actorId: string) => {
    const alone = await reverse(actorId);
    expect([alone.status, alone.body.code]).toEqual([409, "EXPENSE_PAYMENT_CORRECTION_APPROVAL_REQUIRED"]);
    const { userId: approverId } = await createActor(db, tenantId, { rank: "PARTNER" });
    await grantClientFinance(db, tenantId, approverId, clientId);
    await db.lawyer.updateMany({ where: { userId: actorId }, data: { tckn: syntheticTckn(1) } });
    await db.lawyer.updateMany({ where: { userId: approverId }, data: { tckn: syntheticTckn(2) } });
    // Soru 51 (B): onayı yalnız mali yetki sahibi ya da ikinci mali yetkili verir.
    await appointFinanceManager(db, tenantId, actorId);
    await appointSecondFinanceApprover(db, tenantId, approverId);
    const { id: documentId } = await db.caseDocument.create({ data: { caseId, documentType: "OTHER", title: "Sentetik dekont" } });
    const asked = await post(actorId, `/expense-requests/${paidId}/payments/${paymentId}/reverse`, { reason: REVERSAL_REASON, documentId });
    expect([asked.status, asked.body.status]).toEqual([201, "PENDING_APPROVAL"]);
    const approved = await post(approverId, `/office-approvals/${asked.body.officeApprovalRequestId}/approve`, {});
    expect([approved.status, approved.body.message]).toEqual([201, undefined]);
    return reverse(actorId); // yazılmış düzeltmenin tekrarı
  };
  const reversalOptions = (actorId: string) =>
    request(app.getHttpServer()).get(`/expense-requests/${paidId}/payments/reversal-options`).set("x-test-user-id", actorId);
  const footprint = () => officeFootprint(db, tenantId);
  /** Kartı dosyaya bağlı, mali izinli aktör: ret yalnız yetkiden doğar, dosya ilişkisinin ya da mali iznin yokluğundan değil. */
  const linkedActor = async (actor: OfficeActor) => {
    const created = await createActor(db, tenantId, actor, caseId);
    await grantClientFinance(db, tenantId, created.userId, clientId);
    return created;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule]);
  });
  beforeEach(async () => {
    flag.off();
    tenantId = await createOffice(db, "f07k12");
    const { userId: partnerId } = await createActor(db, tenantId, { rank: "PARTNER" });
    clientId = await createClient(db, tenantId);
    await grantClientFinance(db, tenantId, partnerId, clientId);
    caseId = await createCase(db, tenantId, [[clientId, "ALACAKLI"]]);
    const taskId = (await db.task.create({ data: { tenantId, caseId, title: "Sentetik masraf takibi", createdById: partnerId } })).id;
    const base = { tenantId, caseId, clientId, createdById: partnerId, totalAmount: 1000, currency: "TRY", status: "SENT" } as const;
    unpaidId = (await db.expenseRequest.create({ data: { ...base, taskId } })).id;
    paidId = (await db.expenseRequest.create({ data: base })).id;
    const paid = await post(partnerId, `/expense-requests/${paidId}/payment`, {
      amount: 600, paymentDate: "2026-02-01T10:00:00.000Z", method: "CASH", idempotencyKey: randomUUID(),
    });
    expect(paid.status).toBe(201);
    paymentId = paid.body.payments[0].id;
  });
  afterEach(() => cleanupOffices(db, [tenantId]));
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  const expectSameRefusal = (responses: request.Response[]) => {
    const [{ body }] = responses;
    expect(body).toMatchObject({ code: "EXPENSE_CORRECTION_FORBIDDEN", message: expect.stringMatching(/yalnız büro ortağı ya da yöneticisi.*isteyin/) });
    expect(responses.map((res) => [res.status, res.body])).toEqual(responses.map(() => [403, body]));
  };

  it.each(Object.entries(INELIGIBLE_ACTORS))("%s: iptal ve ters kayıt aynı kod ve metinle reddedilir; mali kayıt, denetim ve görev değişmez", async (_label, actor) => {
    const { userId } = await linkedActor(actor);
    const before = await footprint();
    expectSameRefusal([await cancel(userId), await reverse(userId), await reversalOptions(userId)]);
    expect(await footprint()).toEqual(before);
  });

  it.each(Object.entries(ELIGIBLE_ACTORS))("%s: iptal bağlı açık görevi kapatır, ters kayıt avansı geri alır; ikisi de aktörüyle denetime yazılır", async (_label, actor) => {
    const { userId } = await linkedActor(actor);
    const cancelled = await cancel(userId);
    expect([cancelled.status, cancelled.body.status]).toEqual([201, "CANCELLED"]);
    const reversed = await correct(userId);
    expect([reversed.status, reversed.body.status, reversed.body.originalAmount]).toEqual([201, "REPLAYED", "600.00"]);

    const after = await footprint();
    expect(after.tasks.map((task) => [task.status, task.resolutionType])).toEqual([["COMPLETED", "AUTO_SYSTEM"]]);
    expect(after.balances.map((row) => Number(row.balance))).toEqual([0]);
    expect(after.reversals).toHaveLength(1);
    expect(after.audits.filter((row) => row.expenseRequestId === unpaidId).map((row) => [row.action, row.userId])).toEqual([["CANCELLED", userId]]);
    expect(after.audits.filter((row) => row.action !== "PAYMENT_RECORDED").every((row) => row.userId === userId)).toBe(true);
  });

  it("tamamlanmış işlemin tekrarı da yetki ister: yetkisiz aktör iptal ya da ters kayıt sonucunu alamaz", async () => {
    const { userId: managerId } = await linkedActor(ELIGIBLE_ACTORS["yönetici avukat"]);
    expect([(await cancel(managerId)).status, (await correct(managerId)).status]).toEqual([201, 201]);
    const { userId } = await linkedActor(INELIGIBLE_ACTORS.avukat);
    const before = await footprint();
    expectSameRefusal([await cancel(userId), await reverse(userId)]);
    expect(await footprint()).toEqual(before);
  });

  it("yetki işlem anında okunur: unvanı düşürülen yönetici sonraki istekte reddedilir", async () => {
    const { userId, lawyerId } = await linkedActor(ELIGIBLE_ACTORS["yönetici avukat"]);
    expect((await reversalOptions(userId)).status).toBe(200);
    await db.lawyer.update({ where: { id: lawyerId }, data: { lawyerRank: "AUTHORIZED" } });
    const before = await footprint();
    expectSameRefusal([await cancel(userId), await reverse(userId)]);
    expect(await footprint()).toEqual(before);
  });

  it("masraf kapsamı açıkken görünmeyen talep yetkiden önce 404'tür; dosyaya bağlı yetkisiz avukat 403 alır; hiçbir satır yazılmaz", async () => {
    flag.on();
    const { userId: linkedId } = await linkedActor(INELIGIBLE_ACTORS.avukat);
    const { userId: outsiderId } = await createActor(db, tenantId, INELIGIBLE_ACTORS.avukat);
    await grantClientFinance(db, tenantId, outsiderId, clientId); // 404 dosya kapsamındandır
    const before = await footprint();
    expectSameRefusal([await cancel(linkedId), await reverse(linkedId)]);
    for (const res of [await cancel(outsiderId), await reverse(outsiderId)]) {
      expect([res.status, res.body.code]).toEqual([404, undefined]);
    }
    expect(await footprint()).toEqual(before);
  });
});
