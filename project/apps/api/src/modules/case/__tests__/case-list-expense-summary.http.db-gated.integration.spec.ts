// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in tests");
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { AuthGuard } from "@nestjs/passport";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { grantClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { StorageModule } from "../../../common/storage/storage.module";
import { PrismaService } from "../../../prisma/prisma.service";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { ErrorLogModule } from "../../error-log/error-log.module";
import { ClientCasesReadService } from "../../client/client-cases-read.service";
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from "../../expense-request/expense-view-scope";
import { MetricsRegistryModule } from "../../metrics-registry/metrics-registry.module";
import { CpeRequiredGuard } from "../../policy-engine";
import { CaseModule } from "../case.module";
import { CaseService } from "../case.service";
import { CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_FLAG } from "../case-view-scope";
import { correctExpensePayment } from "../../expense-request/__tests__/expense-correction.fixture";
import { ExpenseRequestService } from "../../expense-request/expense-request.service";

/**
 * B02-EK-5 (owner kararı: b) — dosya listesi ve müvekkilin dosyalarındaki masraf ölçüsü: iptal edilmiş talep "toplam
 * masraf" dışında; "tahsil edilen" = kayıtlı ödemeler toplamı (kısmi ödeme görünür, ters kayıt düşülür). Farklı para
 * birimleri tek toplamda birleşmez. Ölçüt: iki listenin değeri, dosya ekranının okuduğu talep satırlarının
 * (`GET /expense-requests/case/:caseId/finance-items`) toplamına eşittir.
 *
 * Y-4 — masraf görünüm bayrağı açıkken aynı alanlar yalnız aktörün masraf kapsamındaki taleplerden hesaplanır; kapsamda talep
 * yok ama dosyada kapsam dışı talep varsa değer `null`'dır (sıfır yazılmaz). Bayrak kapalıyken yanıt değişmez.
 *
 * F07 EK-2 (owner kararı: c) — "Masraf Süresi Geçti" tek sunucu kuralıdır: kayıtlı `OVERDUE` ya da okuma anında vadesi geçmiş
 * açık talep (`GET /expense-requests/case-buckets` → `overdue`). Ölçüt: işaretli dosyalar, dosya ekranının okuduğu üç görünümde
 * gecikme taşıyan dosyalarla aynıdır.
 *
 * Ölçülen katman: gerçek HTTP (CaseModule grafiği: dosya listesi, müvekkilin dosyaları, masraf ödeme / ters kayıt / iptal
 * komutları) + tek kullanımlık PostgreSQL. Ödeme politikası (CPE) "izinli" ikamesidir. Bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("B02-EK-5 case list expense summary requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type CurrencyTotal = { currency: string; total: number; collected: number };
type ExpenseFields = { totalExpense: number | null; expenseCollected: number | null; expenseTotals: CurrencyTotal[] | null };
type ListRow = ExpenseFields & { id: string };

describeDb("Dosya listesi masraf ölçüsü (HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const T = `test-b02ek5-${suffix}`;
  const flags = [CASE_VIEW_SCOPE_FLAG, EXPENSE_VIEW_SCOPE_FLAG] as const;
  const originalFlags = flags.map((flag) => process.env[flag]);
  let db: PrismaService;
  let app: INestApplication;
  let adminId = "";
  let adminLawyerId = "";
  let clientId = "";
  const caseIds: Record<string, string> = {};

  const http = (method: "get" | "post", path: string, actorId: string, body?: object) => {
    const req = request(app.getHttpServer())[method](path).set("x-test-user-id", actorId);
    return method === "post" ? req.send(body ?? {}) : req;
  };
  const expenseFields = (row: ExpenseFields): ExpenseFields => ({
    totalExpense: row.totalExpense,
    expenseCollected: row.expenseCollected,
    expenseTotals: row.expenseTotals,
  });
  const rowOf = <R extends { id: string }>(rows: R[], key: string): R => {
    const row = rows.find((item) => item.id === caseIds[key]);
    if (!row) throw new Error(`${key} listede yok`);
    return row;
  };
  /** Aynı dosyanın iki listedeki masraf alanları. */
  const listed = async (key: string, actorId = adminId, ownerId = clientId) => {
    const cases = await http("get", "/cases?limit=100", actorId);
    expect(cases.status).toBe(200);
    const ofClient = await http("get", `/clients/${ownerId}/cases?limit=100`, actorId);
    expect(ofClient.status).toBe(200);
    return { cases: expenseFields(rowOf<ListRow>(cases.body.data, key)), ofClient: expenseFields(rowOf<ListRow>(ofClient.body.cases, key)) };
  };
  /** Dosya ekranının "Masraf Talebi" kart kuralı: iptal satırı hariç, para birimi başına satır toplamı. */
  const dossierTotals = async (key: string): Promise<CurrencyTotal[]> => {
    const res = await http("get", `/expense-requests/case/${caseIds[key]}/finance-items`, adminId);
    expect(res.status).toBe(200);
    const totals = new Map<string, CurrencyTotal>();
    for (const item of res.body as Array<{ status: string; currency: string; totalAmount: number; paidAmount: number }>) {
      if (item.status === "CANCELLED") continue;
      const line = totals.get(item.currency) ?? { currency: item.currency, total: 0, collected: 0 };
      line.total += item.totalAmount;
      line.collected += item.paidAmount;
      totals.set(item.currency, line);
    }
    return [...totals.values()].sort((a, b) => (a.currency < b.currency ? -1 : 1));
  };

  const mkCase = async (key: string, currency: "TRY" | "USD" = "TRY", ownerId = clientId) => {
    const { id } = await db.case.create({ data: { tenantId: T, fileNumber: `${key}-${suffix}`, type: "GENERAL_EXECUTION", clientId: ownerId, currency, principalAmount: 1000 } });
    await db.caseClient.create({ data: { caseId: id, clientId: ownerId, role: "ALACAKLI" } });
    await db.caseLawyer.create({ data: { caseId: id, lawyerId: adminLawyerId } });
    await db.caseBalance.create({ data: { tenantId: T, caseId: id, balance: 0, currency } });
    caseIds[key] = id;
    return id;
  };
  /** Dosyadaki müvekkil bağının kimliği; mahsup payı gerçek bağı taşır (bağı silinmiş pay ayrı kuraldır, soru 14-A / 17-B). */
  const linkOf = async (key: string) => (await db.caseClient.findFirstOrThrow({ where: { caseId: caseIds[key] } })).id;
  const addRequest = async (key: string, totalAmount: number, data: Record<string, unknown> = {}) =>
    (await db.expenseRequest.create({
      data: { tenantId: T, caseId: caseIds[key], clientId: (await db.case.findUniqueOrThrow({ where: { id: caseIds[key] } })).clientId, createdById: adminId, totalAmount, status: "SENT", expenseApprovalStatus: "APPROVED", ...data } as never,
    })).id;
  const pay = async (expenseRequestId: string, amount: number) => {
    const res = await http("post", `/expense-requests/${expenseRequestId}/payment`, adminId, {
      idempotencyKey: `b02ek5-${randomUUID()}`, amount, paymentDate: "2026-01-05T10:00:00.000Z", method: "BANK_TRANSFER", reference: "SENTETIK",
    });
    expect({ status: res.status, message: res.body?.message }).toEqual({ status: 201, message: undefined });
  };

  beforeAll(async () => {
    for (const flag of flags) delete process.env[flag];
    class Identity implements CanActivate {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers["x-test-user-id"] ?? "") } });
        if (!user?.isActive) throw new UnauthorizedException();
        req.user = user;
        return true;
      }
    }
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule],
    })
      .overrideProvider(PrismaService)
      .useValue(new PrismaService({ datasources: { db: { url: TEST_DB_URL } } }))
      .overrideGuard(JwtAuthGuard)
      .useValue(new Identity())
      .overrideGuard(AuthGuard("jwt")) // masraf uçları kimlik kapısını doğrudan kullanır
      .useValue(new Identity())
      .overrideGuard(CpeRequiredGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    db = app.get(PrismaService);

    await db.tenant.create({ data: { id: T, slug: T, name: "Sentetik B02-EK-5 bürosu" } });
    adminId = (await db.user.create({ data: { tenantId: T, role: "ADMIN", email: `b02ek5-${suffix}@example.test`, name: "Sentetik", surname: "Yönetici" } })).id;
    // Ters kayıt yetkisi dosyaya bağlı, ortak rütbeli avukat ister.
    adminLawyerId = (await db.lawyer.create({ data: { tenantId: T, name: "Sentetik", surname: "Ortak", lawyerRank: "PARTNER", userId: adminId } })).id;
    clientId = (await db.client.create({ data: { tenantId: T, type: "INDIVIDUAL", name: `B02-EK-5 müvekkil ${suffix}` } })).id;
    await grantClientFinance(db, T, adminId, clientId); // masraf tutarları müvekkilin mali iznini ister (soru 17-B)
  });

  afterAll(async () => {
    flags.forEach((flag, index) => {
      if (originalFlags[index] === undefined) delete process.env[flag];
      else process.env[flag] = originalFlags[index];
    });
    if (db) {
      const where = { tenantId: T };
      await db.expensePaymentReversal.deleteMany({ where }).catch(() => undefined);
      await db.clientOffset.deleteMany({ where }).catch(() => undefined);
      await db.accountingJournalLine.deleteMany({ where }).catch(() => undefined);
      await db.accountingJournalEntry.deleteMany({ where }).catch(() => undefined);
      await db.balanceLedger.deleteMany({ where }).catch(() => undefined);
      await db.expenseRequest.deleteMany({ where }).catch(() => undefined);
      await db.caseBalance.deleteMany({ where }).catch(() => undefined);
      await db.permissionGrant.deleteMany({ where }).catch(() => undefined);
      await db.case.deleteMany({ where }).catch(() => undefined);
      await db.client.deleteMany({ where }).catch(() => undefined);
      await db.lawyer.deleteMany({ where }).catch(() => undefined);
      await db.tenant.deleteMany({ where: { id: T } }).catch(() => undefined);
    }
    await app?.close();
  });

  describe("B02-EK-5 — iptal toplam dışında, tahsil edilen = kayıtlı ödemeler", () => {
    it("kısmi ödenmiş ve iptal edilmiş talepli dosyada iki listenin değeri, dosya ekranındaki talep satırlarının toplamına eşit", async () => {
      await mkCase("karma-durum");
      await pay(await addRequest("karma-durum", 1000), 1000); // tam ödeme
      await pay(await addRequest("karma-durum", 500), 200); // kısmi ödeme
      await addRequest("karma-durum", 300); // ödeme yok
      await addRequest("karma-durum", 120, { status: "LAWYER_PAID" });
      const cancelled = await addRequest("karma-durum", 700);
      const cancel = await http("post", `/expense-requests/${cancelled}/cancel`, adminId, { reason: "Sentetik iptal gerekçesi" });
      expect(cancel.status).toBe(201);

      const dossier = await dossierTotals("karma-durum");
      expect(dossier).toEqual([{ currency: "TRY", total: 1920, collected: 1200 }]);
      const expected = { totalExpense: 1920, expenseCollected: 1200, expenseTotals: dossier };
      expect(await listed("karma-durum")).toEqual({ cases: expected, ofClient: expected });
    });

    it("ters kayıt düşülür: geri alınan ödeme tahsil edilen sayılmaz", async () => {
      await mkCase("ters-kayit");
      const expenseRequestId = await addRequest("ters-kayit", 400);
      await pay(expenseRequestId, 150);
      await pay(expenseRequestId, 50);
      expect((await listed("ters-kayit")).cases.expenseCollected).toBe(200);

      const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId, amount: 150 } });
      await correctExpensePayment(db, app.get(ExpenseRequestService, { strict: false }), { tenantId: T, requestId: expenseRequestId, paymentId: payment.id, actorId: adminId });

      const expected = { totalExpense: 400, expenseCollected: 50, expenseTotals: [{ currency: "TRY", total: 400, collected: 50 }] };
      expect(await listed("ters-kayit")).toEqual({ cases: expected, ofClient: expected });
      expect(await dossierTotals("ters-kayit")).toEqual(expected.expenseTotals);
    });

    it("eski 'alındı' kaydının ödenen alanı ödeme sayılmaz (dosya ekranıyla aynı)", async () => {
      await mkCase("eski-alindi");
      await addRequest("eski-alindi", 80, { status: "RECEIVED", paidAmount: 80 });
      const expected = { totalExpense: 80, expenseCollected: 0, expenseTotals: [{ currency: "TRY", total: 80, collected: 0 }] };
      expect(await listed("eski-alindi")).toEqual({ cases: expected, ofClient: expected });
      expect(await dossierTotals("eski-alindi")).toEqual(expected.expenseTotals);
    });

    it("farklı para birimleri tek toplamda birleşmez: her para birimi ayrı satır, tek sayı yazılmaz", async () => {
      await mkCase("iki-para-birimi");
      await pay(await addRequest("iki-para-birimi", 250), 50);
      await addRequest("iki-para-birimi", 40, { currency: "USD", paidTotal: 10, status: "PARTIAL" });
      await addRequest("iki-para-birimi", 5, { currency: " usd" }); // aynı para biriminin farklı yazımı ayrı satır açmaz
      const totals = [{ currency: "TRY", total: 250, collected: 50 }, { currency: "USD", total: 45, collected: 10 }];
      expect(await dossierTotals("iki-para-birimi")).toEqual(totals);
      const expected = { totalExpense: null, expenseCollected: null, expenseTotals: totals };
      expect(await listed("iki-para-birimi")).toEqual({ cases: expected, ofClient: expected });
    });

    it("dövizli dosyanın TL masrafı dosyanın para biriminde yazılmaz", async () => {
      await mkCase("dovizli-dosya", "USD");
      await addRequest("dovizli-dosya", 90);
      const expected = { totalExpense: null, expenseCollected: null, expenseTotals: [{ currency: "TRY", total: 90, collected: 0 }] };
      expect(await listed("dovizli-dosya")).toEqual({ cases: expected, ofClient: expected });
      expect(await dossierTotals("dovizli-dosya")).toEqual(expected.expenseTotals);
    });

    it("talebi olmayan ya da yalnız iptal edilmiş talebi olan dosyada toplam sıfırdır", async () => {
      await mkCase("talepsiz");
      await mkCase("yalniz-iptal");
      await addRequest("yalniz-iptal", 60, { status: "CANCELLED" });
      const expected = { totalExpense: 0, expenseCollected: 0, expenseTotals: [] };
      expect(await listed("talepsiz")).toEqual({ cases: expected, ofClient: expected });
      expect(await listed("yalniz-iptal")).toEqual({ cases: expected, ofClient: expected });
    });

    it("okuma mali kayıt yazmaz; masraf sorgusu sayısı dosya sayısından bağımsızdır (bir toplam + soru 17-B gizli talep için iki sayım)", async () => {
      const footprint = async () => ({
        requests: await db.expenseRequest.findMany({ where: { tenantId: T }, orderBy: { id: "asc" } }),
        payments: await db.expensePayment.findMany({ where: { expenseRequest: { tenantId: T } }, orderBy: { id: "asc" } }),
        ledger: await db.balanceLedger.findMany({ where: { tenantId: T }, orderBy: { id: "asc" } }),
      });
      const before = await footprint();
      const groupBy = jest.spyOn(db.expenseRequest, "groupBy");
      const aggregate = jest.spyOn(db.expenseRequest, "aggregate");
      try {
        const res = await http("get", "/cases?limit=100", adminId);
        expect(res.body.data.length).toBeGreaterThan(3);
        expect(groupBy).toHaveBeenCalledTimes(3);
        expect(aggregate).not.toHaveBeenCalled();
      } finally {
        groupBy.mockRestore();
        aggregate.mockRestore();
      }
      expect(await footprint()).toEqual(before);
    });
  });

  describe("Y-4 — masraf görünüm kapsamı (bayrak açık)", () => {
    const actors = {} as Record<"scoped" | "denied" | "allowed", string>;
    const requests: Record<string, string> = {};
    let ownerId = "";
    const HIDDEN_AMOUNT = 700.77;
    const nothing: ExpenseFields = { totalExpense: null, expenseCollected: null, expenseTotals: null };
    const tryTotals = (total: number, collected = 0): ExpenseFields => ({ totalExpense: total, expenseCollected: collected, expenseTotals: [{ currency: "TRY", total, collected }] });
    /** Dosya listesi satırının son talep alanları. */
    const latest = async (key: string, actorId: string, query = "") => {
      const res = await http("get", `/cases?limit=100${query}`, actorId);
      expect(res.status).toBe(200);
      const row = rowOf<{ id: string; latestExpenseRequest: { id: string } | null; expenseRequestStatus: string | null }>(res.body.data, key);
      return { id: row.latestExpenseRequest?.id ?? null, status: row.expenseRequestStatus };
    };

    beforeAll(async () => {
      ownerId = (await db.client.create({ data: { tenantId: T, type: "INDIVIDUAL", name: `Y-4 müvekkil ${suffix}` } })).id;
      for (const key of ["y4-bagli", "y4-kapsam-disi", "y4-kendi", "y4-onayladigi", "y4-talepsiz", "y4-gorunen-iptal"]) await mkCase(key, "TRY", ownerId);
      // Ölçülen kural masraf görünüm kapsamıdır; üç aktör de müvekkilin mali iznini taşır (soru 17-B).

      // Bütün aktörler dosyaları büro geneli izinle görür; yalnız "y4-bagli" dosyasına avukat olarak bağlıdır.
      for (const key of ["scoped", "denied", "allowed"] as const) {
        const { id } = await db.user.create({ data: { tenantId: T, role: "USER", email: `y4-${key}-${suffix}@example.test`, name: "Sentetik", surname: key } });
        actors[key] = id;
        await grantClientFinance(db, T, id, ownerId);
        const card = await db.lawyer.create({ data: { tenantId: T, name: "Sentetik", surname: `Y4 ${key}`, userId: id } });
        await db.caseLawyer.create({ data: { caseId: caseIds["y4-bagli"], lawyerId: card.id } });
        await db.permissionGrant.create({ data: { tenantId: T, subjectUserId: id, permissionKey: CASE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });
      }
      await db.permissionGrant.create({ data: { tenantId: T, subjectUserId: actors.allowed, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });
      await db.permissionGrant.create({ data: { tenantId: T, subjectUserId: actors.denied, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: "DENY", scope: "GLOBAL" } });

      const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
      requests.linked = await addRequest("y4-bagli", 500, { paidTotal: 200, status: "PARTIAL" });
      requests.hidden = await addRequest("y4-kapsam-disi", HIDDEN_AMOUNT, { paidTotal: 100, status: "PARTIAL" });
      requests.own = await addRequest("y4-kendi", 120, { createdById: actors.scoped, createdAt: at(-10) });
      requests.newerHidden = await addRequest("y4-kendi", HIDDEN_AMOUNT, { status: "OVERDUE", createdAt: at(-5) });
      requests.approved = await addRequest("y4-onayladigi", 60, { approvedById: actors.scoped, createdAt: at(-10) });
      await addRequest("y4-onayladigi", HIDDEN_AMOUNT, { createdAt: at(-5) });
      requests.ownCancelled = await addRequest("y4-gorunen-iptal", 15, { createdById: actors.scoped, status: "CANCELLED", createdAt: at(-10) });
      await addRequest("y4-gorunen-iptal", HIDDEN_AMOUNT, { createdAt: at(-5) });
    });
    beforeEach(() => {
      for (const flag of flags) process.env[flag] = "true";
    });
    afterAll(() => {
      for (const flag of flags) delete process.env[flag];
    });

    it("kapsam dışı talep: son talep, durum ve toplamlar null — sıfır yazılmaz, gizli tutar ya da kimlik yanıtta geçmez", async () => {
      for (const actorId of [actors.scoped, actors.denied]) {
        expect(await listed("y4-kapsam-disi", actorId, ownerId)).toEqual({ cases: nothing, ofClient: nothing });
        expect(await latest("y4-kapsam-disi", actorId)).toEqual({ id: null, status: null });
        for (const path of ["/cases?limit=100", `/clients/${ownerId}/cases?limit=100`]) {
          const text = (await http("get", path, actorId)).text;
          expect(text).not.toContain(String(HIDDEN_AMOUNT));
          expect(text).not.toContain(requests.hidden);
          expect(text).not.toContain(requests.newerHidden);
        }
      }
    });

    it("dosya bağı: dosyaya bağlı aktör dosyanın bütün taleplerini okur", async () => {
      expect(await listed("y4-bagli", actors.scoped, ownerId)).toEqual({ cases: tryTotals(500, 200), ofClient: tryTotals(500, 200) });
      expect(await latest("y4-bagli", actors.scoped)).toEqual({ id: requests.linked, status: "PARTIAL" });
    });

    it("yalnız oluşturduğu ya da onayladığı talebi gören aktör: değerler yalnız o taleplerden; daha yeni gizli talep 'son talep' olmaz", async () => {
      expect(await listed("y4-kendi", actors.scoped, ownerId)).toEqual({ cases: tryTotals(120), ofClient: tryTotals(120) });
      expect(await latest("y4-kendi", actors.scoped)).toEqual({ id: requests.own, status: "SENT" });
      expect(await listed("y4-onayladigi", actors.scoped, ownerId)).toEqual({ cases: tryTotals(60), ofClient: tryTotals(60) });
      expect(await latest("y4-onayladigi", actors.scoped)).toEqual({ id: requests.approved, status: "SENT" });
    });

    it("kapsamdaki tek talep iptal edilmişse toplam sıfır yazılmaz: dosyada kapsam dışı talep var → null", async () => {
      expect(await listed("y4-gorunen-iptal", actors.scoped, ownerId)).toEqual({ cases: nothing, ofClient: nothing });
      expect(await latest("y4-gorunen-iptal", actors.scoped)).toEqual({ id: requests.ownCancelled, status: "CANCELLED" });
    });

    it("karşı örnek: hiç talebi olmayan dosyada toplam sıfırdır (null değil)", async () => {
      const none = { totalExpense: 0, expenseCollected: 0, expenseTotals: [] };
      expect(await listed("y4-talepsiz", actors.scoped, ownerId)).toEqual({ cases: none, ofClient: none });
      expect(await latest("y4-talepsiz", actors.scoped)).toEqual({ id: null, status: null });
    });

    it("masraf durumu süzgeci kapsam dışı talebin durumunu söylemez (satır ve toplam sayı)", async () => {
      const filtered = async (status: string, actorId: string) => {
        const res = await http("get", `/cases?limit=100&clientId=${ownerId}&expenseRequestStatus=${status}`, actorId);
        expect(res.status).toBe(200);
        const keys = (res.body.data as Array<{ id: string }>).map((row) => Object.keys(caseIds).find((key) => caseIds[key] === row.id));
        expect(res.body.meta.total).toBe(keys.length);
        return keys.sort();
      };
      expect(await filtered("PARTIAL", actors.scoped)).toEqual(["y4-bagli"]);
      expect(await filtered("OVERDUE", actors.scoped)).toEqual([]);
      expect(await filtered("PARTIAL", actors.allowed)).toEqual(["y4-bagli", "y4-kapsam-disi"]);
      expect(await filtered("OVERDUE", actors.allowed)).toEqual(["y4-kendi"]);
    });

    it("büro geneli masraf izni: bütün talepler okunur; bayrak kapalıyken kapsam dışı aktörün yanıtı da bununla birebir aynıdır", async () => {
      const read = async (actorId: string) => ({
        cases: (await http("get", `/cases?limit=100&clientId=${ownerId}`, actorId)).body,
        ofClient: (await http("get", `/clients/${ownerId}/cases?limit=100`, actorId)).body,
      });
      const full = await read(actors.allowed);
      expect(expenseFields(rowOf<ListRow>(full.cases.data, "y4-kapsam-disi"))).toEqual(tryTotals(HIDDEN_AMOUNT, 100));
      expect(await latest("y4-kendi", actors.allowed)).toEqual({ id: requests.newerHidden, status: "OVERDUE" });

      for (const flag of flags) delete process.env[flag];
      const grants = jest.spyOn(db.permissionGrant, "findMany");
      const groupBy = jest.spyOn(db.expenseRequest, "groupBy");
      try {
        expect(await read(actors.scoped)).toEqual(full);
        // Bayrak kapalıyken yalnız müvekkil mali izni okunur (soru 17-B: her zaman açık); masraf ve dosya kapsamı izni sorulmaz.
        expect(grants).toHaveBeenCalled();
        expect(JSON.stringify(grants.mock.calls)).not.toMatch(new RegExp(`${EXPENSE_VIEW_ALL_KEY}|${CASE_VIEW_ALL_KEY}`));
        expect(groupBy).toHaveBeenCalledTimes(6); // liste başına bir toplam + iki sayım
      } finally {
        grants.mockRestore();
        groupBy.mockRestore();
      }
    });

    it("dosya ayrıntısı masraf talebi durumu ya da tutarı taşımaz", async () => {
      const res = await http("get", `/cases/${caseIds["y4-kapsam-disi"]}`, actors.scoped);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(caseIds["y4-kapsam-disi"]);
      for (const field of ["latestExpenseRequest", "expenseRequestStatus", "totalExpense", "expenseCollected", "expenseTotals", "expenseRequests"]) {
        expect(res.body).not.toHaveProperty(field);
      }
      expect(res.text).not.toContain(String(HIDDEN_AMOUNT));
      expect(res.text).not.toContain(requests.hidden);
    });

    it("aktör ya da kapsam servisi yoksa 403; liste sorgusu kurulmaz", async () => {
      const unresolved = { response: { code: "EXPENSE_VIEW_SCOPE_UNRESOLVED" }, status: 403 };
      delete process.env[CASE_VIEW_SCOPE_FLAG];
      const list = jest.spyOn(db.case, "findMany");
      try {
        await expect(app.get(CaseService, { strict: false }).findAll(T, {}, undefined)).rejects.toMatchObject(unresolved);
        await expect(new ClientCasesReadService(db).listClientCases(ownerId, T, actors.scoped)).rejects.toMatchObject(unresolved);
        expect(list).not.toHaveBeenCalled();
      } finally {
        list.mockRestore();
      }
    });
  });

  describe("F07 EK-2 — 'Masraf Süresi Geçti' tek sunucu kuralı", () => {
    type BucketRow = { caseId: string; statuses: string[]; overdue: boolean };
    const DAY = 86_400_000;
    const due = (days: number) => new Date(Date.now() + days * DAY);
    const keyOf = (caseId: string) => Object.keys(caseIds).find((key) => caseIds[key] === caseId);
    const buckets = async (keys: string[], actorId = adminId) => {
      const res = await http("get", `/expense-requests/case-buckets?caseIds=${keys.map((key) => caseIds[key]).join(",")}`, actorId);
      expect(res.status).toBe(200);
      return res.body as BucketRow[];
    };
    /** Dosya ekranı bu dosyada gecikme gösteriyor mu: "Gecikmiş" rozeti ya da "Vadesi geçti" işareti taşıyan satır. */
    const dossierShowsOverdue = async (key: string) => {
      const res = await http("get", `/expense-requests/case/${caseIds[key]}/three-view`, adminId);
      expect(res.status).toBe(200);
      return (res.body as Array<{ finance: { status: string; pastDue: boolean } }>).some((row) => row.finance.status === "OVERDUE" || row.finance.pastDue);
    };

    it("işaretli dosyalar, dosya ekranında gecikme taşıyan dosyalarla birebir aynıdır; kayıtlı durum değişmez", async () => {
      // [anahtar, talepler, gecikmiş mi]
      const files: Array<[string, Array<Record<string, unknown>>, boolean]> = [
        ["ek2-kayitli", [{ status: "OVERDUE", dueDate: due(-3) }], true],
        ["ek2-kayitli-vadesiz", [{ status: "OVERDUE" }], true],
        ["ek2-gonderilmis", [{ status: "SENT", dueDate: due(-3) }], true],
        ["ek2-hatirlatilmis", [{ status: "REMINDED", dueDate: due(-3) }], true],
        ["ek2-bekleyen", [{ status: "PENDING", dueDate: due(-3) }], true],
        ["ek2-kismi", [{ status: "PARTIAL", paidTotal: 40, dueDate: due(-3) }], true],
        ["ek2-cok-talepli", [{ status: "PAID", paidTotal: 100, dueDate: due(-9) }, { status: "SENT", dueDate: due(-3) }, { status: "SENT", dueDate: due(-2) }, { status: "PENDING", dueDate: due(5) }], true],
        ["ek2-vade-gunu", [{ status: "SENT", dueDate: new Date() }], false], // vade günü tümüyle ödenebilir
        ["ek2-vadesi-gelmemis", [{ status: "SENT", dueDate: due(5) }], false],
        ["ek2-vadesiz", [{ status: "SENT" }], false],
        ["ek2-odenmis", [{ status: "PAID", paidTotal: 100, dueDate: due(-3) }], false],
        ["ek2-avukat", [{ status: "LAWYER_PAID", dueDate: due(-3) }], false],
        ["ek2-iptal", [{ status: "CANCELLED", dueDate: due(-3) }], false],
        ["ek2-eski-alindi", [{ status: "RECEIVED", dueDate: due(-3) }], false],
        ["ek2-mahsuplu", [{ status: "SENT", dueDate: due(-3) }], false], // aşağıda tamamı mahsup edilir
      ];
      for (const [key, requests] of files) {
        await mkCase(key);
        for (const data of requests) await addRequest(key, 100, data);
      }
      const offsetRequest = await db.expenseRequest.findFirstOrThrow({ where: { tenantId: T, caseId: caseIds["ek2-mahsuplu"] } });
      await db.clientOffset.create({
        data: {
          tenantId: T, clientId, amount: 100, kind: "APPLY", payableCaseId: offsetRequest.caseId, payableCaseClientId: await linkOf("ek2-mahsuplu"),
          expenseCaseId: offsetRequest.caseId, expenseRequestId: offsetRequest.id, idempotencyKey: `ek2-${suffix}`, createdById: adminId,
        },
      });
      const keys = files.map(([key]) => key);
      const stored = () => db.expenseRequest.findMany({ where: { tenantId: T, caseId: { in: keys.map((key) => caseIds[key]) } }, orderBy: { id: "asc" } });
      const before = await stored();

      const rows = await buckets(keys);
      const marked = rows.filter((row) => row.overdue).map((row) => keyOf(row.caseId));
      expect(marked).toEqual(files.filter(([, , overdue]) => overdue).map(([key]) => key));

      const shown: string[] = [];
      for (const key of keys) if (await dossierShowsOverdue(key)) shown.push(key);
      expect(marked).toEqual(shown);

      // Durum kümesi kayıtlı durumdur; işaret onu değiştirmez.
      expect(rows.find((row) => keyOf(row.caseId) === "ek2-gonderilmis")).toEqual({ caseId: caseIds["ek2-gonderilmis"], statuses: ["SENT"], overdue: true });
      expect(await stored()).toEqual(before);
    });

    it("mahsubun ters kaydı kalanı açınca işaret yeniden doğar; başka büronun mahsubu işareti kaldırmaz", async () => {
      await mkCase("ek2-mahsup-donusu");
      const expenseRequestId = await addRequest("ek2-mahsup-donusu", 100, { dueDate: due(-3) });
      const payableCaseClientId = await linkOf("ek2-mahsup-donusu");
      const offset = (kind: "APPLY" | "REVERSAL", tenantId: string, reversesOffsetId?: string) => db.clientOffset.create({
        data: {
          tenantId, clientId, amount: 100, kind, payableCaseId: caseIds["ek2-mahsup-donusu"], payableCaseClientId, reversesOffsetId,
          expenseCaseId: caseIds["ek2-mahsup-donusu"], expenseRequestId, idempotencyKey: randomUUID(), createdById: adminId,
        },
      });
      const isOverdue = async () => (await buckets(["ek2-mahsup-donusu"]))[0].overdue;
      const foreign = await offset("APPLY", `${T}-baska`);
      try {
        expect(await isOverdue()).toBe(true);
        const applied = await offset("APPLY", T);
        expect(await isOverdue()).toBe(false);
        await offset("REVERSAL", T, applied.id);
        expect(await isOverdue()).toBe(true);
      } finally {
        await db.clientOffset.delete({ where: { id: foreign.id } });
      }
    });

    it("kapsam dışı talebin gecikmesi sızmaz: görünmeyen talep ne satır ne işaret üretir", async () => {
      const { id: outsider } = await db.user.create({ data: { tenantId: T, role: "USER", email: `ek2-${suffix}@example.test`, name: "Sentetik", surname: "Kapsam dışı" } });
      await grantClientFinance(db, T, outsider, clientId);
      await mkCase("ek2-gizli");
      await addRequest("ek2-gizli", 100, { dueDate: due(-3) });
      await mkCase("ek2-yarisi-gizli");
      await addRequest("ek2-yarisi-gizli", 100, { dueDate: due(-3) });
      await addRequest("ek2-yarisi-gizli", 100, { createdById: outsider, dueDate: due(5) });
      await mkCase("ek2-kendi");
      await addRequest("ek2-kendi", 100, { createdById: outsider, dueDate: due(-3) });
      const read = async (actorId: string) => (await buckets(["ek2-gizli", "ek2-yarisi-gizli", "ek2-kendi"], actorId)).map((row) => [keyOf(row.caseId), row.statuses, row.overdue]);

      expect(await read(outsider)).toEqual([["ek2-gizli", ["SENT"], true], ["ek2-yarisi-gizli", ["SENT"], true], ["ek2-kendi", ["SENT"], true]]);
      process.env[EXPENSE_VIEW_SCOPE_FLAG] = "true";
      try {
        expect(await read(outsider)).toEqual([["ek2-yarisi-gizli", ["SENT"], false], ["ek2-kendi", ["SENT"], true]]);
        expect(await read(adminId)).toEqual([["ek2-gizli", ["SENT"], true], ["ek2-yarisi-gizli", ["SENT"], true], ["ek2-kendi", ["SENT"], true]]);
      } finally {
        delete process.env[EXPENSE_VIEW_SCOPE_FLAG];
      }
    });
  });
});
