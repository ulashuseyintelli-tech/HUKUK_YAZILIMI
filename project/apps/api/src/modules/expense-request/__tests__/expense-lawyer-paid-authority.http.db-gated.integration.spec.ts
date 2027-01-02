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
import { grantClientFinance } from "../../../../test/finance-access";
import { useTariff2026 } from "../../tariff/__tests__/tariff-2026.fixture";

useTariff2026();

/**
 * FINAL R03 — F07 K5 (b), yalnız İLK ADIM: "avukat karşıladı" işaretli masraf talebi müvekkil avansına kredi yazar; bu ilk
 * krediyi yalnız büro ortağı / yöneticisi yazabilir.
 *  - yetkisiz aktör elle ve paket talebinde AYNI kod ve metinle reddedilir; talep, kredi, avans hesabı ve denetim oluşmaz;
 *  - aynı aktör işareti olmayan talebi bugünkü gibi oluşturur; avansa hareket yazılmaz;
 *  - bu talebin ödeme / iptal reddi ve bu redlerde değişmeyen avans KORUNUR (K5'in sonraki adımı karar bekliyor).
 * Gerçek modül grafiği + gerçek HTTP + tek kullanımlık PostgreSQL. Bütün kayıtlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense lawyer-paid authority requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R03 F07 K5 — avukatın karşıladığı masrafın ilk kredisi ortak / yönetici yetkisi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  let db: PrismaClient;
  let app: INestApplication;
  let tenantId = "";
  let otherTenantId = "";
  let caseId = "";
  let clientId = "";

  const post = (actorId: string, path: string, body: object) => request(app.getHttpServer()).post(path).set("x-test-user-id", actorId).send(body);
  const newKey = () => `f07k5-${randomUUID()}`;
  /** Avans kredisini yazan iki uç: elle talep ve paket talebi (ikisi de 150,00 TRY). */
  const manual = (actorId: string, extra: object = {}) => post(actorId, "/expense-requests", {
    caseId, items: [{ type: "TEBLIGAT", description: "Sentetik tebligat gideri", amount: 150 }], idempotencyKey: newKey(), paidByLawyer: true, ...extra,
  });
  const fromPackage = (actorId: string, extra: object = {}) => post(actorId, "/expense-requests/from-package", {
    caseId, packageCode: "F07-K5-SENTETIK", idempotencyKey: newKey(), paidByLawyer: true,
    items: [{ itemCode: "TEBLIGAT_GIDERI", label: "Sentetik tebligat", suggestedAmount: 300, finalAmount: 150 }], ...extra,
  });
  const ROUTES = { "elle talep": manual, "paket talebi": fromPackage };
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
    tenantId = await createOffice(db, "f07k5");
    otherTenantId = await createOffice(db, "f07k5-b");
    clientId = await createClient(db, tenantId);
    caseId = await createCase(db, tenantId, [[clientId, "ALACAKLI"]]);
  });
  afterEach(() => cleanupOffices(db, [tenantId, otherTenantId]));
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  const expectSameRefusal = (responses: request.Response[]) => {
    const [{ body }] = responses;
    expect(body).toMatchObject({ code: "EXPENSE_LAWYER_PAID_FORBIDDEN", message: expect.stringMatching(/yalnız büro ortağı ya da yöneticisi.*isteyin/) });
    expect(responses.map((res) => [res.status, res.body])).toEqual(responses.map(() => [403, body]));
  };

  it.each(Object.entries(INELIGIBLE_ACTORS))("%s: iki uçta da kredi yazamaz, hiçbir satır oluşmaz; işaretsiz talebi oluşturabilir ve avans hareketi yazılmaz", async (_label, actor) => {
    const { userId } = await linkedActor(actor);
    const before = await footprint();
    // İşaret yazımda doğruluk değeriyle okunur: `true` dışındaki biçimi de aynı yetkiyi ister.
    expectSameRefusal([await manual(userId), await fromPackage(userId), await manual(userId, { paidByLawyer: 1 }), await fromPackage(userId, { paidByLawyer: "true" })]);
    expect(await footprint()).toEqual(before);

    for (const create of Object.values(ROUTES)) {
      const res = await create(userId, { paidByLawyer: false });
      expect([res.status, res.body.status]).toEqual([201, "PENDING"]);
    }
    const after = await footprint();
    expect([after.requests.length, after.balances, after.ledger]).toEqual([2, [], []]);
  });

  it.each(Object.entries(ELIGIBLE_ACTORS))("%s: iki uçta da talebi ve tek avans kredisini aktörüyle yazar", async (_label, actor) => {
    const { userId } = await linkedActor(actor);
    const created = [await manual(userId), await fromPackage(userId)];
    expect(created.map((res) => [res.status, res.body.status])).toEqual([[201, "LAWYER_PAID"], [201, "LAWYER_PAID"]]);
    const after = await footprint();
    const ids = created.map((res) => res.body.id).sort();
    expect(after.ledger.map((row) => [row.type, Number(row.amount), row.createdById])).toEqual([["CREDIT", 150, userId], ["CREDIT", 150, userId]]);
    expect(after.ledger.map((row) => row.sourceId).sort()).toEqual(ids);
    expect(after.balances.map((row) => Number(row.balance))).toEqual([300]);
    expect(after.audits.map((row) => [row.action, row.userId])).toEqual([["CREATED", userId], ["CREATED", userId]]);
  });

  it("korunan davranış: avukatın karşıladığı talebe ödeme ve iptal 409'dur; avans ve talep değişmez", async () => {
    const { userId } = await linkedActor(ELIGIBLE_ACTORS.ortak);
    const id = (await manual(userId)).body.id as string;
    const before = await footprint();
    const payment = await post(userId, `/expense-requests/${id}/payment`, {
      amount: 150, paymentDate: "2026-02-01T10:00:00.000Z", method: "CASH", idempotencyKey: newKey(),
    });
    const cancelled = await post(userId, `/expense-requests/${id}/cancel`, { reason: "Sentetik iptal gerekçesi" });
    expect([[payment.status, payment.body.code], [cancelled.status, cancelled.body.code]]).toEqual([
      [409, "EXPENSE_PAYMENT_LAWYER_PAID_BLOCKED"], [409, "EXPENSE_CANCEL_LAWYER_PAID_BLOCKED"],
    ]);
    expect(await footprint()).toEqual(before);
    expect(before.balances.map((row) => Number(row.balance))).toEqual([150]);
  });

  it.each(Object.entries(ROUTES))("%s: istek anahtarının tekrarı da yetki ister; yetkisiz aktör ortağın talebini alamaz", async (_label, create) => {
    const { userId: partnerId } = await linkedActor(ELIGIBLE_ACTORS.ortak);
    const { userId } = await linkedActor(INELIGIBLE_ACTORS.avukat);
    const idempotencyKey = newKey();
    expect((await create(partnerId, { idempotencyKey })).status).toBe(201);
    const before = await footprint();
    expectSameRefusal([await create(userId, { idempotencyKey })]);
    const replay = await create(partnerId, { idempotencyKey });
    expect([replay.status, replay.body.idempotentReplay]).toEqual([201, true]);
    expect(await footprint()).toEqual(before);
  });

  it("yetki işlem anında okunur: unvanı düşürülen yönetici sonraki istekte reddedilir", async () => {
    const { userId, lawyerId } = await linkedActor(ELIGIBLE_ACTORS["yönetici avukat"]);
    expect((await manual(userId)).status).toBe(201);
    await db.lawyer.update({ where: { id: lawyerId }, data: { lawyerRank: "LAWYER" } });
    const before = await footprint();
    expectSameRefusal([await manual(userId), await fromPackage(userId)]);
    expect(await footprint()).toEqual(before);
  });

  it("görünmeyen dosya yetkiden önce 404'tür (başka büronun ortağı, kapsam dışı avukat); dosyaya bağlı yetkisiz avukat 403 alır; hiçbir satır yazılmaz", async () => {
    flag.on();
    const { userId: foreignPartnerId } = await createActor(db, otherTenantId, ELIGIBLE_ACTORS.ortak);
    const { userId: outsiderId } = await createActor(db, tenantId, INELIGIBLE_ACTORS.avukat);
    await grantClientFinance(db, tenantId, outsiderId, clientId); // 404 dosya kapsamındandır
    const { userId: linkedId } = await linkedActor(INELIGIBLE_ACTORS.avukat);
    const before = [await footprint(), await officeFootprint(db, otherTenantId)];
    for (const create of Object.values(ROUTES)) {
      expectSameRefusal([await create(linkedId)]);
      const missing = await create(linkedId, { caseId: randomUUID() });
      expect(missing.status).toBe(404);
      for (const res of [await create(foreignPartnerId), await create(outsiderId)]) expect([res.status, res.body]).toEqual([404, missing.body]);
    }
    expect([await footprint(), await officeFootprint(db, otherTenantId)]).toEqual(before);
  });
});
