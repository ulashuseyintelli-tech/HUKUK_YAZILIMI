// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { LegalCaseStatus, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { buildScopeApp, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ExpenseRequestModule } from "../expense-request.module";
import { cleanupOffices, createActor, createCase, createClient, createOffice, ELIGIBLE_ACTORS, officeFootprint } from "./expense-office-world.fixture";
import { grantClientFinance } from "../../../../test/finance-access";
import { useTariff2026 } from "../../tariff/__tests__/tariff-2026.fixture";

useTariff2026();

/**
 * FINAL R03 — K-EK-07 (2): kapalı ya da arşivdeki dosyada yeni masraf talebi yalnız GEREKÇEYLE açılır.
 *  - dört yazım yolu (elle, paket, açılış seti, aşama seti) gerekçesiz isteği aynı kod ve metinle reddeder; hiçbir satır oluşmaz;
 *  - gerekçe, dosyanın o andaki durumuyla birlikte talebin CREATED denetim satırında görünür;
 *  - açık dosyada gerekçe istenmez, denetim satırının biçimi değişmez;
 *  - reddedilen istek istek anahtarını tüketmez; anahtar tekrarı yeni talep yazmadığı için gerekçe istemez;
 *  - karar dosya satırının kilidi altında okunur: kapanışla yarışan istek kapanmış dosyayı görür.
 * Otomasyonun aşama seti ve Finans bölümü uyarısı `automatic-stage-expense-set` takımındadır.
 * Gerçek modül grafiği + gerçek HTTP + tek kullanımlık PostgreSQL. Bütün kayıtlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense closed-case reason requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const REASON = "Kapanıştan sonra gelen tebligat faturası";
const CODE = "EXPENSE_CLOSED_CASE_REASON_REQUIRED";

describeDb("FINAL R03 K-EK-07 — kapalı dosyada masraf talebi gerekçe ister (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  let db: PrismaClient;
  let app: INestApplication;
  let tenantId = "";
  let otherTenantId = "";
  let caseId = "";
  let actorId = "";
  let clientId = "";

  const post = (path: string, body: object, userId = actorId) => request(app.getHttpServer()).post(path).set("x-test-user-id", userId).send(body);
  const newKey = () => `kek07-${randomUUID()}`;
  const manual = (extra: object = {}, userId?: string) => post("/expense-requests", {
    caseId, items: [{ type: "TEBLIGAT", description: "Sentetik tebligat gideri", amount: 150 }], idempotencyKey: newKey(), ...extra,
  }, userId);
  const fromPackage = (extra: object = {}, userId?: string) => post("/expense-requests/from-package", {
    caseId, packageCode: "K-EK-07-SENTETIK", idempotencyKey: newKey(),
    items: [{ itemCode: "TEBLIGAT_GIDERI", label: "Sentetik tebligat", suggestedAmount: 300, finalAmount: 150 }], ...extra,
  }, userId);
  const opening = (extra: object = {}, userId?: string) => post(`/expense-requests/case/${caseId}/opening`, extra, userId);
  const stage = (extra: object = {}, userId?: string) => post(`/expense-requests/case/${caseId}/stage/RE_NOTIFICATION`, extra, userId);
  const ROUTES = { "elle talep": manual, "paket talebi": fromPackage, "açılış masraf seti": opening, "aşama masraf seti": stage };
  const footprint = () => officeFootprint(db, tenantId);
  const setCase = (data: { caseStatus?: LegalCaseStatus; isArchived?: boolean }) => db.case.update({ where: { id: caseId }, data });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule]);
  });
  beforeEach(async () => {
    flag.off();
    tenantId = await createOffice(db, "kek07");
    otherTenantId = await createOffice(db, "kek07-b");
    clientId = await createClient(db, tenantId);
    caseId = await createCase(db, tenantId, [[clientId, "ALACAKLI"]]);
    await db.case.update({ where: { id: caseId }, data: { principalAmount: 10_000 } }); // açılış seti asıl alacak ister
    actorId = (await createActor(db, tenantId, ELIGIBLE_ACTORS.ortak, caseId)).userId;
    await grantClientFinance(db, tenantId, actorId, clientId);
  });
  afterEach(() => cleanupOffices(db, [tenantId, otherTenantId]));
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  it.each(Object.entries(ROUTES))("%s: gerekçesiz istek reddedilir ve hiçbir satır oluşmaz; gerekçeli istek talebi açar, gerekçe denetimde görünür", async (_label, create) => {
    await setCase({ caseStatus: "HITAM" });
    const before = await footprint();
    for (const closedCaseReason of [undefined, null, "", "   ", 42]) {
      const res = await create({ closedCaseReason });
      expect([res.status, res.body.code]).toEqual([409, CODE]);
      expect(res.body.message).toMatch(/^Dosya kapalı; masraf talebi oluşturulmadı\..*gerekçe/);
    }
    expect(await footprint()).toEqual(before);

    const created = await create({ closedCaseReason: `  ${REASON}  ` });
    expect([created.status, created.body.status]).toEqual([201, "PENDING"]);
    const after = await footprint();
    expect(after.requests.map((row) => row.id)).toEqual([created.body.id]);
    expect(after.audits.map((row) => [row.expenseRequestId, row.action, row.userId, row.details])).toEqual([
      [created.body.id, "CREATED", actorId, expect.objectContaining({ closedCaseReason: REASON, caseStatus: "HITAM", caseArchived: false })],
    ]);
  });

  it("gerekçe isteyen durumlar: kapanmış bütün hukuki durumlar ve arşiv; açık durumlar istemez", async () => {
    const outcome: Record<string, string> = {};
    for (const caseStatus of Object.values(LegalCaseStatus)) {
      for (const isArchived of [false, true]) {
        await setCase({ caseStatus, isArchived });
        const res = await manual();
        outcome[`${caseStatus}${isArchived ? "+arşiv" : ""}`] = res.status === 201 ? "açıldı" : `${res.status} ${res.body.code}`;
      }
    }
    const refused = `409 ${CODE}`;
    const closed = ["HITAM", "INFAZ", "MUVEKKILE_IADE", "ACIZ", "BATAK", "MAHSUP", "TEMLIK", "AZIL", "FERAGAT", "SULH"];
    expect(outcome).toEqual({
      ...Object.fromEntries(["DERDEST", "ISLEMDE", "DERKENAR"].flatMap((status) => [[status, "açıldı"], [`${status}+arşiv`, refused]])),
      ...Object.fromEntries(closed.flatMap((status) => [[status, refused], [`${status}+arşiv`, refused]])),
    });
  });

  it("arşivdeki açık dosya: ret metni arşivi söyler; gerekçe arşiv bilgisiyle denetimde görünür", async () => {
    await setCase({ isArchived: true });
    const refused = await manual();
    expect([refused.status, refused.body.code]).toEqual([409, CODE]);
    expect(refused.body.message).toMatch(/^Dosya arşivde; masraf talebi oluşturulmadı\..*gerekçe/);
    expect((await manual({ closedCaseReason: REASON })).status).toBe(201);
    expect((await footprint()).audits.map((row) => row.details)).toEqual([
      { source: "MANUAL", itemCount: 1, totalAmount: 150, closedCaseReason: REASON, caseStatus: "DERDEST", caseArchived: true },
    ]);
  });

  it("açık dosya: dört yol da gerekçesiz çalışır; gönderilen gerekçe yazılmaz, denetim satırının biçimi değişmez", async () => {
    for (const create of Object.values(ROUTES)) {
      expect((await create({ closedCaseReason: REASON })).status).toBe(201);
    }
    const details = (await footprint()).audits.map((row) => row.details as Record<string, unknown>);
    expect(details).toHaveLength(4);
    expect(details).toContainEqual({ source: "MANUAL", itemCount: 1, totalAmount: 150 });
    expect(details).toContainEqual({ source: "PACKAGE", packageCode: "K-EK-07-SENTETIK", itemCount: 1, totalAmount: 150 });
    for (const row of details) {
      for (const field of ["closedCaseReason", "caseStatus", "caseArchived"]) expect(row).not.toHaveProperty(field);
    }
  });

  it("avukatın karşıladığı masraf: gerekçesiz istek avansa kredi yazmaz; gerekçeyle tek kredi yazılır", async () => {
    await setCase({ caseStatus: "INFAZ" });
    const before = await footprint();
    expect((await manual({ paidByLawyer: true })).body.code).toBe(CODE);
    expect(await footprint()).toEqual(before);

    const created = await manual({ paidByLawyer: true, closedCaseReason: REASON });
    expect([created.status, created.body.status]).toEqual([201, "LAWYER_PAID"]);
    const after = await footprint();
    expect(after.ledger.map((row) => [row.type, Number(row.amount), row.sourceId])).toEqual([["CREDIT", 150, created.body.id]]);
    expect(after.audits.map((row) => row.details)).toEqual([expect.objectContaining({ closedCaseReason: REASON, caseStatus: "INFAZ" })]);
  });

  describe("istek anahtarı", () => {
    const KEYED = { "elle talep": manual, "paket talebi": fromPackage, "aşama masraf seti": stage };

    it.each(Object.entries(KEYED))("%s: reddedilen istek anahtarı tüketmez; tekrar tek talebi döner, ilk gerekçe değişmez", async (_label, create) => {
      await setCase({ caseStatus: "HITAM" });
      const idempotencyKey = newKey();
      expect((await create({ idempotencyKey })).body.code).toBe(CODE);
      const created = await create({ idempotencyKey, closedCaseReason: REASON });
      expect([created.status, created.body.idempotentReplay]).toEqual([201, false]);
      const before = await footprint();

      const replays = [await create({ idempotencyKey }), await create({ idempotencyKey, closedCaseReason: "Sonradan yazılan başka gerekçe" })];
      expect(replays.map((res) => [res.status, res.body.id, res.body.idempotentReplay])).toEqual(replays.map(() => [201, created.body.id, true]));
      expect(await footprint()).toEqual(before);
      expect(before.audits.map((row) => row.details)).toEqual([expect.objectContaining({ closedCaseReason: REASON })]);
    });

    it("dosya açıkken oluşan talebin yanıtı kaybolur ve dosya kapanırsa tekrar aynı talebi gerekçesiz döner", async () => {
      const idempotencyKey = newKey();
      const created = await manual({ idempotencyKey });
      await setCase({ caseStatus: "HITAM" });
      const before = await footprint();
      const replay = await manual({ idempotencyKey });
      expect([replay.status, replay.body.id, replay.body.idempotentReplay]).toEqual([201, created.body.id, true]);
      expect(await footprint()).toEqual(before);
    });
  });

  it.each(Object.entries(ROUTES))("kapanışla yarış (%s): dosya kapatılırken gelen gerekçesiz istek kapanmış dosyayı görür ve reddedilir", async (_label, create) => {
    const before = await footprint();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: (pid: number) => void;
    const holding = new Promise<number>((resolve) => { held = resolve; });
    const closing = db.$transaction(async (tx) => {
      await tx.case.update({ where: { id: caseId }, data: { caseStatus: "HITAM" } });
      held((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid);
      await released;
    }, { timeout: 60_000, maxWait: 20_000 });
    const holderPid = await holding;
    let pending: Promise<request.Response> | undefined;
    try {
      pending = Promise.resolve(create()); // istek burada yola çıkar
      const deadline = Date.now() + 6_000;
      const waiting = async () => (await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`)[0].n;
      while ((await waiting()) === 0) {
        if (Date.now() > deadline) throw new Error("istek dosya kilidinde beklemedi");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    } finally {
      release();
      await closing;
    }
    const res = await pending;
    expect([res.status, res.body.code]).toEqual([409, CODE]);
    expect(await footprint()).toEqual(before);
  });

  it("kapsam: başka büro ve dosyayı göremeyen aktör kapalı dosyada da var olmayan dosyayla aynı 404'ü alır; kapanış bilgisi sızmaz", async () => {
    await setCase({ caseStatus: "HITAM" });
    const foreignId = (await createActor(db, otherTenantId, ELIGIBLE_ACTORS.ortak)).userId;
    const unlinkedId = (await createActor(db, tenantId, { rank: "LAWYER" })).userId;
    const before = await footprint();
    const attempts = async (userId: string) => Promise.all(Object.values(ROUTES).map(async (create) => {
      const res = await create({ closedCaseReason: REASON }, userId);
      return [res.status, res.body.message];
    }));
    const missing = [404, "Takip bulunamadı"];
    expect(await attempts(foreignId)).toEqual([missing, missing, missing, missing]);
    flag.on();
    expect(await attempts(unlinkedId)).toEqual([missing, missing, missing, missing]);
    expect(await footprint()).toEqual(before);
  });
});
