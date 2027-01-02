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
import { cleanupOffices, createActor, createCase, createClient, createOffice, officeFootprint } from "./expense-office-world.fixture";
import { grantClientFinance } from "../../../../test/finance-access";

/**
 * R06b S8 — ileri tarihli ödeme gerçekleşmiş kaydedilmez (iki ödeme ucu aynı komut); planlanan tutar bakiyeyi değiştirmez.
 * Gün Türkiye takvimine göredir: ekran seçilen günü 12:00Z (15:00 TSİ) yolladığı için bugünün ödemesi sabah da geçmelidir.
 * Gerçek modül grafiği + gerçek HTTP + tek kullanımlık PostgreSQL; yalnız `Date` sabitlenir. Bütün kayıtlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense payment future date requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06b S8 — ileri tarihli masraf ödemesi reddi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  let db: PrismaClient;
  let app: INestApplication;
  let tenantId = "";
  let actorId = "";
  let requestId = "";
  let caseId = "";

  const clock = (iso: string) => jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const send = (endpoint: "payment" | "receive", paymentDate: string, idempotencyKey: string = randomUUID()) =>
    request(app.getHttpServer()).post(`/expense-requests/${requestId}/${endpoint}`).set({ "x-test-user-id": actorId })
      .send({ [endpoint === "payment" ? "amount" : "paidAmount"]: 100, paymentDate, method: "BANK_TRANSFER", idempotencyKey });
  const footprint = () => officeFootprint(db, tenantId);

  beforeAll(async () => {
    flag.off();
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule]);
  });
  beforeEach(async () => {
    tenantId = await createOffice(db, "r06b-s8");
    const actor = await createActor(db, tenantId, { rank: "PARTNER" });
    actorId = actor.userId;
    const clientId = await createClient(db, tenantId);
    await grantClientFinance(db, tenantId, actorId, clientId);
    caseId = await createCase(db, tenantId, [[clientId, "ALACAKLI"]]);
    await db.caseLawyer.create({ data: { caseId, lawyerId: actor.lawyerId! } });
    requestId = (await db.expenseRequest.create({
      data: { tenantId, caseId, clientId, createdById: actorId, totalAmount: 1000, currency: "TRY", status: "SENT" },
    })).id;
  });
  afterEach(async () => {
    jest.useRealTimers();
    await cleanupOffices(db, [tenantId]);
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  it.each(["payment", "receive"] as const)("%s: yarının ödemesi 400; ödeme, avans, yevmiye, denetim yazılmaz ve talep değişmez", async (endpoint) => {
    clock("2026-06-10T09:00:00.000Z");
    const before = await footprint();
    const res = await send(endpoint, "2026-06-11T12:00:00.000Z");
    expect([res.status, res.body.code]).toEqual([400, "EXPENSE_PAYMENT_DATE_IN_FUTURE"]);
    expect(res.body.message).toBe("İleri tarihli ödeme kaydedilemez. Ödeme tarihi bugün ya da geçmiş bir gün olmalıdır.");
    expect(await footprint()).toEqual(before);
    expect(await db.caseBalance.count({ where: { caseId } })).toBe(0);
    expect(await db.expenseRequest.findUnique({ where: { id: requestId } })).toMatchObject({ status: "SENT", paidAt: null });
  });

  it.each([
    ["00:00 TSİ", "2026-06-09T21:00:00.000Z"], ["02:59 TSİ (UTC günü hâlâ dün)", "2026-06-09T23:59:59.000Z"],
    ["08:00 TSİ", "2026-06-10T05:00:00.000Z"], ["23:59 TSİ", "2026-06-10T20:59:59.000Z"],
  ])("bugünün ödemesi %s saatinde de kaydedilir", async (_label, now) => {
    clock(now);
    const res = await send("payment", "2026-06-10T12:00:00.000Z");
    expect([res.status, res.body.status, res.body.paidTotal]).toEqual([201, "PARTIAL", "100"]);
    expect((await db.caseBalance.findUnique({ where: { caseId } }))?.balance.toFixed(2)).toBe("100.00");
  });

  it("gün Türkiye'ye göre değişir: 23:59 TSİ'de yarın reddedilir, bir dakika sonra aynı istek geçer", async () => {
    const key = randomUUID();
    clock("2026-06-10T20:59:59.000Z");
    expect((await send("payment", "2026-06-11T12:00:00.000Z", key)).status).toBe(400);
    clock("2026-06-10T21:00:00.000Z");
    expect((await send("payment", "2026-06-11T12:00:00.000Z", key)).status).toBe(201);
    expect((await footprint()).payments).toHaveLength(1);
  });

  it("önceden yazılmış ileri tarihli ödemenin aynı anahtarla tekrarı eski kaydı döndürür; yeni satır yazılmaz", async () => {
    const key = randomUUID();
    clock("2026-06-11T09:00:00.000Z");
    expect((await send("payment", "2026-06-11T12:00:00.000Z", key)).status).toBe(201);
    const before = await footprint();
    clock("2026-06-10T09:00:00.000Z");
    const replay = await send("payment", "2026-06-11T12:00:00.000Z", key);
    expect([replay.status, replay.body.idempotentReplay]).toEqual([201, true]);
    expect(await footprint()).toEqual(before);
  });
});
