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
import { correctExpensePayment } from "./expense-correction.fixture";
import { ExpenseRequestService } from "../expense-request.service";
import { grantClientFinance } from "../../../../test/finance-access";

/**
 * FINAL R03 — K-EK-02 (= F07 K9): avans hesabı olmayan dosyada İLK masraf ödemesi hesabı AYNI işlemde açar.
 *  - ilk ödeme 201; tek hesap, talebin para biriminde; ödeme, avans hareketi, yevmiye ve denetim birlikte yazılır;
 *  - eşzamanlı iki ödemede tek hesap ve doğru bakiye; mükerrer ödeme yok;
 *  - alacaklı bağı yoksa, talebin müvekkili dosyanın alacaklısı değilse ya da dosyada birden çok alacaklı varsa bugünkü güvenli
 *    ret (409 EXPENSE_PAYMENT_ADVANCE_MISSING) sürer: hesap dosyaya aittir, kimin avansı olduğu belirsizken kendiliğinden açılmaz.
 * Gerçek modül grafiği + gerçek HTTP + tek kullanımlık PostgreSQL. Bütün kayıtlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense first payment requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R03 K-EK-02 — ilk ödemede avans hesabı aynı işlemde açılır (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  let db: PrismaClient;
  let app: INestApplication;
  let tenantId = "";
  let otherTenantId = "";
  let actorId = "";
  let lawyerId = "";
  let clientId = "";

  const post = (path: string, body: object, headers: Record<string, string> = {}) =>
    request(app.getHttpServer()).post(path).set({ "x-test-user-id": actorId, ...headers }).send(body);
  const pay = (requestId: string, amount: number, key: string = randomUUID()) =>
    post(`/expense-requests/${requestId}/payment`, { amount, paymentDate: "2026-02-01T10:00:00.000Z", method: "BANK_TRANSFER", idempotencyKey: key });

  const newClient = () => createClient(db, tenantId);
  /** Avans hesabı OLMAYAN dosya; aktör dosyanın avukatıdır. `links`: dosya–müvekkil bağları (müvekkil, rol). */
  async function newCase(links: Array<[string, string]> = [[clientId, "ALACAKLI"]], extra: { clientId?: string } = {}): Promise<string> {
    const caseId = await createCase(db, tenantId, links, extra);
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    return caseId;
  }
  const newRequest = async (caseId: string, options: { currency?: "TRY" | "USD" | "EUR"; total?: number } = {}) =>
    (await db.expenseRequest.create({
      data: { tenantId, caseId, clientId, createdById: actorId, totalAmount: options.total ?? 1000, currency: options.currency ?? "TRY", status: "SENT" },
    })).id;
  const accounts = (caseId: string) => db.caseBalance.findMany({ where: { caseId } });

  const footprint = () => officeFootprint(db, tenantId);

  beforeAll(async () => {
    flag.off();
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule]); // kalıcı dinler: eşzamanlı istekler aynı dinleyiciyi paylaşır
  });
  beforeEach(async () => {
    tenantId = await createOffice(db, "kek02");
    otherTenantId = await createOffice(db, "kek02-diger");
    const actor = await createActor(db, tenantId, { rank: "PARTNER" });
    [actorId, lawyerId] = [actor.userId, actor.lawyerId!];
    clientId = await newClient();
    await grantClientFinance(db, tenantId, actorId, clientId);
  });
  afterEach(() => cleanupOffices(db, [tenantId, otherTenantId]));
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  describe("ilk ödeme", () => {
    it.each(["TRY", "USD", "EUR"] as const)("%s: 201; tek hesap talebin para biriminde açılır; ödeme, avans hareketi, yevmiye ve denetim birlikte yazılır", async (currency) => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId, { currency });
      const res = await pay(requestId, 600);
      expect([res.status, res.body.status, res.body.paidTotal, res.body.idempotentReplay]).toEqual([201, "PARTIAL", "600", false]);

      const [account, ...rest] = await accounts(caseId);
      expect(rest).toEqual([]);
      expect([account.tenantId, account.currency, account.balance.toFixed(2), account.lowThreshold?.toFixed(2)]).toEqual([tenantId, currency, "600.00", "500.00"]);
      const after = await footprint();
      const [payment] = after.payments;
      expect(after.payments).toHaveLength(1);
      expect(after.ledger).toHaveLength(1);
      expect(after.ledger[0]).toMatchObject({ caseBalanceId: account.id, type: "CREDIT", currency, source: `expense_payment:${payment.id}`, sourceId: payment.id });
      expect(after.journals).toHaveLength(1);
      expect(after.journals[0]).toMatchObject({ entryType: "EXPENSE_PAYMENT_RECORDED", sourceId: payment.id, currency });
      // Hesabın bu ödemeyle açıldığı, ödeme denetim satırında görünür.
      expect(after.audits).toHaveLength(1);
      expect(after.audits[0]).toMatchObject({ action: "PAYMENT_RECORDED", userId: actorId, details: { paymentId: payment.id, advanceAccountOpened: true } });
    });

    it("alındı işaretleme (receive) de aynı komuttur: ilk ödeme hesabı açar", async () => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId);
      const res = await post(`/expense-requests/${requestId}/receive`, { paidAmount: 1000, paymentDate: "2026-02-01T10:00:00.000Z", method: "CASH", idempotencyKey: randomUUID() });
      expect([res.status, res.body.status]).toEqual([201, "PAID"]);
      expect((await accounts(caseId)).map((row) => row.balance.toFixed(2))).toEqual(["1000.00"]);
    });

    it("sonraki ödeme aynı hesabı kullanır; aynı anahtarla tekrar yeni ödeme, hareket ya da hesap yazmaz", async () => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId);
      const key = randomUUID();
      expect((await pay(requestId, 600, key)).status).toBe(201);
      const before = await footprint();
      const replay = await pay(requestId, 600, key);
      expect([replay.status, replay.body.idempotentReplay]).toEqual([201, true]);
      expect(await footprint()).toEqual(before);

      expect((await pay(requestId, 400)).body.status).toBe("PAID");
      expect((await accounts(caseId)).map((row) => [row.id, row.balance.toFixed(2)])).toEqual([[before.balances[0].id, "1000.00"]]);
      const opened = (await footprint()).audits.filter((row) => (row.details as Record<string, unknown>).advanceAccountOpened !== undefined);
      expect(opened).toHaveLength(1);
    });

    it("var olan hesap olduğu gibi kullanılır: yeni hesap açılmaz, uyarı eşiği ve geçmiş bakiye değişmez", async () => {
      const caseId = await newCase();
      const existing = await db.caseBalance.create({ data: { tenantId, caseId, currency: "TRY", balance: 200, lowThreshold: 50 } });
      const requestId = await newRequest(caseId);
      expect((await pay(requestId, 600)).status).toBe(201);
      const rows = await accounts(caseId);
      expect(rows.map((row) => [row.id, row.balance.toFixed(2), row.lowThreshold?.toFixed(2)])).toEqual([[existing.id, "800.00", "50.00"]]);
      expect((await footprint()).audits[0].details).not.toHaveProperty("advanceAccountOpened");
    });

    it("ilk ödemeyle açılan hesapta ödeme ters kaydı ve yeni ödeme çalışır; hesap tek kalır", async () => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId);
      const paid = await pay(requestId, 600);
      const reversal = await correctExpensePayment(db, app.get(ExpenseRequestService), { tenantId, requestId, paymentId: paid.body.payments[0].id, actorId });
      expect(reversal.status).toBe("COMPLETED");
      expect((await accounts(caseId)).map((row) => row.balance.toFixed(2))).toEqual(["0.00"]);
      expect((await pay(requestId, 1000)).body.status).toBe("PAID");
      expect((await accounts(caseId)).map((row) => row.balance.toFixed(2))).toEqual(["1000.00"]);
    });

    it("yalnız ödemenin dosyasında hesap açılır: büronun başka dosyasına ve başka büroya hesap yazılmaz", async () => {
      const caseId = await newCase();
      const neighbour = await newCase();
      const foreignCaseId = await createCase(db, otherTenantId, []);
      expect((await pay(await newRequest(caseId), 600)).status).toBe(201);
      expect([await accounts(neighbour), await accounts(foreignCaseId)]).toEqual([[], []]);
      expect(await db.caseBalance.count({ where: { tenantId: { in: [tenantId, otherTenantId] } } })).toBe(1);
    });
  });

  describe("eşzamanlı ilk ödemeler", () => {
    /**
     * Hesabın açılış kilidi ayrı bağlantıda tutulur; istekler SIRAYLA başlatılır ve her birinin veritabanında beklediği (doğrudan ya da
     * öndeki isteğin ardında) ölçülür → çakışma gerçektir, sıra bellidir. Ödeme aynı kilidi almazsa bekleme oluşmaz ve test düşer.
     */
    async function raceAtAccountLock(caseId: string, ...starts: Array<() => request.Test>): Promise<request.Response[]> {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let held!: (pid: number) => void;
      const holding = new Promise<number>((resolve) => { held = resolve; });
      const holder = db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`advance-currency|${tenantId}|${caseId}`}, 0))`;
        held((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid);
        await released;
      }, { timeout: 60_000, maxWait: 20_000 });
      const holderPid = await holding;
      const waiting = async () => (await db.$queryRaw<Array<{ n: number }>>`
        WITH RECURSIVE blocked(pid) AS (
          SELECT pid FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*)::int AS n FROM blocked`)[0].n;
      const results: Array<Promise<request.Response>> = [];
      try {
        for (const start of starts) {
          results.push(Promise.resolve(start())); // istek burada yola çıkar
          const deadline = Date.now() + 4_000;
          while ((await waiting()) < results.length) {
            if (Date.now() > deadline) throw new Error(`${results.length}. istek hesap kilidinde beklemedi`);
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
        }
      } finally {
        release();
        await holder;
      }
      return Promise.all(results);
    }

    it.each([1, 2, 3])("iki ayrı talebin ilk ödemesi (tur %i): ikisi de 201, tek hesap, bakiye toplamdır", async () => {
      const caseId = await newCase();
      const [first, second] = [await newRequest(caseId), await newRequest(caseId)];
      const results = await Promise.all([pay(first, 600), pay(second, 250)]);
      expect(results.map((res) => res.status)).toEqual([201, 201]);
      const rows = await accounts(caseId);
      expect(rows.map((row) => row.balance.toFixed(2))).toEqual(["850.00"]);
      const after = await footprint();
      expect([after.payments.length, after.ledger.length, after.journals.length]).toEqual([2, 2, 2]);
      expect(after.ledger.every((row) => row.caseBalanceId === rows[0].id)).toBe(true);
      expect(after.audits.filter((row) => (row.details as Record<string, unknown>).advanceAccountOpened === true)).toHaveLength(1);
    });

    it("aynı anahtarla eşzamanlı iki istek: tek ödeme, tek hesap (mükerrer ödeme yok)", async () => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId);
      const key = randomUUID();
      const results = await Promise.all([pay(requestId, 600, key), pay(requestId, 600, key)]);
      expect(results.map((res) => [res.status, res.body.idempotentReplay]).sort()).toEqual([[201, false], [201, true]]);
      expect((await accounts(caseId)).map((row) => row.balance.toFixed(2))).toEqual(["600.00"]);
      expect((await footprint()).payments).toHaveLength(1);
    });

    it("aynı talebin kalanını aşan eşzamanlı iki ödeme: biri 201, diğeri 400; tek hesap ve yalnız kabul edilen tutar", async () => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId);
      const results = await Promise.all([pay(requestId, 1000), pay(requestId, 1000)]);
      expect(results.map((res) => res.status).sort()).toEqual([201, 400]);
      expect((await accounts(caseId)).map((row) => row.balance.toFixed(2))).toEqual(["1000.00"]);
      expect((await footprint()).payments).toHaveLength(1);
    });

    it("farklı para biriminde eşzamanlı iki ilk ödeme: biri hesabı açar; diğeri 409 alır ve hiçbir satır yazmaz", async () => {
      const caseId = await newCase();
      const requests = { TRY: await newRequest(caseId), USD: await newRequest(caseId, { currency: "USD" }) };
      const results = await Promise.all([pay(requests.TRY, 600), pay(requests.USD, 600)]);
      expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
      expect(results.find((res) => res.status === 409)?.body.code).toBe("EXPENSE_PAYMENT_CURRENCY_MISMATCH");
      const rows = await accounts(caseId);
      expect(rows.map((row) => row.balance.toFixed(2))).toEqual(["600.00"]);
      const after = await footprint();
      expect([after.payments.length, after.ledger.length, after.audits.length]).toEqual([1, 1, 1]);
      expect(after.requests.find((row) => row.currency === rows[0].currency)?.status).toBe("PARTIAL");
      expect(after.requests.find((row) => row.currency !== rows[0].currency)?.status).toBe("SENT");
    });

    it("iki ilk ödeme hesap kilidinde üst üste bindiğinde de tek hesap açılır, bakiye toplamdır", async () => {
      const caseId = await newCase();
      const [first, second] = [await newRequest(caseId), await newRequest(caseId)];
      const results = await raceAtAccountLock(caseId, () => pay(first, 600), () => pay(second, 250));
      expect(results.map((res) => res.status)).toEqual([201, 201]);
      expect((await accounts(caseId)).map((row) => row.balance.toFixed(2))).toEqual(["850.00"]);
    });

    it("farklı para biriminde iki ilk ödeme üst üste bindiğinde ilki hesabı açar, ikincisi 409 alır ve hiçbir satır yazmaz", async () => {
      const caseId = await newCase();
      const [first, second] = [await newRequest(caseId, { currency: "USD" }), await newRequest(caseId)];
      const results = await raceAtAccountLock(caseId, () => pay(first, 600), () => pay(second, 600));
      expect(results.map((res) => [res.status, res.body.code])).toEqual([[201, undefined], [409, "EXPENSE_PAYMENT_CURRENCY_MISMATCH"]]);
      expect((await accounts(caseId)).map((row) => [row.currency, row.balance.toFixed(2)])).toEqual([["USD", "600.00"]]);
      const after = await footprint();
      expect([after.payments.length, after.ledger.length, after.journals.length, after.audits.length]).toEqual([1, 1, 1, 1]);
    });

    /** Avans hesabını açan diğer iki yazıcı; ödemeyle her iki sırada da karşılıklı kilitlenme ya da ikinci hesap oluşmamalıdır. */
    const otherWriters: Record<string, [number, (caseId: string) => request.Test]> = {
      "doğrudan avans kaydı": [150, (caseId) =>
        post(`/cases/${caseId}/balance/credit`, { amount: 150, currency: "TRY", source: "manuel" }, { "Idempotency-Key": randomUUID() })],
      "avukatın karşıladığı talebin oluşturulması": [120, (caseId) => post("/expense-requests", {
        caseId, items: [{ type: "TEBLIGAT", description: "Sentetik tebligat gideri", amount: 120 }], paidByLawyer: true, idempotencyKey: `kek02-${randomUUID()}`,
      })],
    };
    it.each(Object.keys(otherWriters).flatMap((writer) => [[writer, "önce ödeme"], [writer, "sonra ödeme"]]))(
      "%s ile ilk ödeme aynı anda (%s): ikisi de 201, tek hesap, bakiye toplamdır", async (writer, order) => {
        const [amount, start] = otherWriters[writer];
        const caseId = await newCase();
        const requestId = await newRequest(caseId);
        const starts = [() => pay(requestId, 600), () => start(caseId)];
        const results = await raceAtAccountLock(caseId, ...(order === "önce ödeme" ? starts : starts.reverse()));
        expect(results.map((res) => res.status)).toEqual([201, 201]);
        expect((await accounts(caseId)).map((row) => row.balance.toFixed(2))).toEqual([(600 + amount).toFixed(2)]);
      });
  });

  describe("güvenli ret korunur: hesabın kime ait olacağı belirsizse kendiliğinden açılmaz", () => {
    it.each<[string, () => Promise<string>]>([
      ["dosyada alacaklı bağı yok", () => newCase([])],
      ["yalnız eski Case.clientId alanı dolu, alacaklı bağı yok", () => newCase([], { clientId })],
      ["dosya–müvekkil bağının rolü alacaklı değil", () => newCase([[clientId, "KEFIL"]])],
      ["dosyanın tek alacaklısı talebin müvekkili değil", async () => newCase([[await newClient(), "ALACAKLI"]])],
      ["iki alacaklı var; talebin müvekkili bunlardan biri", async () => newCase([[clientId, "ALACAKLI"], [await newClient(), "ORTAK_ALACAKLI"]])],
    ])("%s: 409 EXPENSE_PAYMENT_ADVANCE_MISSING, hiçbir satır yazılmaz; hesap açıkça tanımlanınca ödeme kaydedilir", async (_label, build) => {
      const caseId = await build();
      const requestId = await newRequest(caseId);
      const before = await footprint();
      const res = await pay(requestId, 600);
      expect([res.status, res.body.code]).toEqual([409, "EXPENSE_PAYMENT_ADVANCE_MISSING"]);
      expect(await footprint()).toEqual(before);

      await db.caseBalance.create({ data: { tenantId, caseId, currency: "TRY", balance: 0 } });
      expect((await pay(requestId, 600)).status).toBe(201);
    });
  });

  describe("ödeme reddedilirse hesap da açılmaz (tek işlem)", () => {
    const refused = async (requestId: string, amount: number, status: number) => {
      const before = await footprint();
      expect((await pay(requestId, amount)).status).toBe(status);
      expect(await footprint()).toEqual(before);
      expect(before.balances).toEqual([]);
    };

    it("tutar kalanı aşıyor (400), talep iptal edilmiş ya da avukatça karşılanmış (409)", async () => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId);
      await refused(requestId, 1000.01, 400);
      for (const status of ["CANCELLED", "LAWYER_PAID", "RECEIVED"] as const) {
        await db.expenseRequest.update({ where: { id: requestId }, data: { status } });
        await refused(requestId, 600, 409);
      }
    });

    it("hesap açıldıktan sonraki adım düşerse (görev bağı başka büroda, 409) hesap, ödeme ve hareket geri alınır", async () => {
      const caseId = await newCase();
      const requestId = await newRequest(caseId);
      const { userId: foreignUserId } = await createActor(db, otherTenantId, { rank: "PARTNER" });
      const foreignCaseId = await createCase(db, otherTenantId, []);
      const task = await db.task.create({ data: { tenantId: otherTenantId, caseId: foreignCaseId, title: "Sentetik yabancı görev", createdById: foreignUserId } });
      await db.expenseRequest.update({ where: { id: requestId }, data: { taskId: task.id } });
      await refused(requestId, 1000, 409);
    });
  });
});
