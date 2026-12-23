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
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { StorageModule } from "../../../common/storage/storage.module";
import { PrismaService } from "../../../prisma/prisma.service";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { ErrorLogModule } from "../../error-log/error-log.module";
import { EXPENSE_VIEW_SCOPE_FLAG } from "../../expense-request/expense-view-scope";
import { MetricsRegistryModule } from "../../metrics-registry/metrics-registry.module";
import { CpeRequiredGuard } from "../../policy-engine";
import { CaseModule } from "../case.module";
import { CASE_VIEW_SCOPE_FLAG } from "../case-view-scope";

/**
 * B02-EK-5 (owner kararı: b) — dosya listesi ve müvekkilin dosyalarındaki masraf ölçüsü: iptal edilmiş talep "toplam
 * masraf" dışında; "tahsil edilen" = kayıtlı ödemeler toplamı (kısmi ödeme görünür, ters kayıt düşülür). Farklı para
 * birimleri tek toplamda birleşmez. Ölçüt: iki listenin değeri, dosya ekranının okuduğu talep satırlarının
 * (`GET /expense-requests/case/:caseId/finance-items`) toplamına eşittir.
 *
 * Ölçülen katman: gerçek HTTP (CaseModule grafiği: dosya listesi, müvekkilin dosyaları, masraf ödeme / ters kayıt / iptal
 * komutları) + tek kullanımlık PostgreSQL. Ödeme politikası (CPE) "izinli" ikamesidir. Bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("B02-EK-5 case list expense summary requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type CurrencyTotal = { currency: string; total: number; collected: number };
type ExpenseFields = { totalExpense: number | null; expenseCollected: number | null; expenseTotals: CurrencyTotal[] | null };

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
  const listed = async (key: string, actorId = adminId) => {
    const cases = await http("get", "/cases?limit=100", actorId);
    expect(cases.status).toBe(200);
    const ofClient = await http("get", `/clients/${clientId}/cases?limit=100`, actorId);
    expect(ofClient.status).toBe(200);
    return { cases: expenseFields(rowOf(cases.body.data, key)), ofClient: expenseFields(rowOf(ofClient.body.cases, key)) };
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

  const mkCase = async (key: string, currency: "TRY" | "USD" = "TRY") => {
    const { id } = await db.case.create({ data: { tenantId: T, fileNumber: `${key}-${suffix}`, type: "GENERAL_EXECUTION", clientId, currency, principalAmount: 1000 } });
    await db.caseClient.create({ data: { caseId: id, clientId, role: "ALACAKLI" } });
    await db.caseLawyer.create({ data: { caseId: id, lawyerId: adminLawyerId } });
    await db.caseBalance.create({ data: { tenantId: T, caseId: id, balance: 0, currency } });
    caseIds[key] = id;
    return id;
  };
  const addRequest = async (key: string, totalAmount: number, data: Record<string, unknown> = {}) =>
    (await db.expenseRequest.create({
      data: { tenantId: T, caseId: caseIds[key], clientId, createdById: adminId, totalAmount, status: "SENT", expenseApprovalStatus: "APPROVED", ...data } as never,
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
  });

  afterAll(async () => {
    flags.forEach((flag, index) => {
      if (originalFlags[index] === undefined) delete process.env[flag];
      else process.env[flag] = originalFlags[index];
    });
    if (db) {
      const where = { tenantId: T };
      await db.expensePaymentReversal.deleteMany({ where }).catch(() => undefined);
      await db.accountingJournalLine.deleteMany({ where }).catch(() => undefined);
      await db.accountingJournalEntry.deleteMany({ where }).catch(() => undefined);
      await db.balanceLedger.deleteMany({ where }).catch(() => undefined);
      await db.expenseRequest.deleteMany({ where }).catch(() => undefined);
      await db.caseBalance.deleteMany({ where }).catch(() => undefined);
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
      const reversed = await http("post", `/expense-requests/${expenseRequestId}/payments/${payment.id}/reverse`, adminId, { reason: "Sentetik düzeltme gerekçesi" });
      expect({ status: reversed.status, message: reversed.body?.message }).toEqual({ status: 201, message: undefined });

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

    it("okuma mali kayıt yazmaz ve dosya sayısından bağımsız TEK masraf sorgusu yapar", async () => {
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
        expect(groupBy).toHaveBeenCalledTimes(1);
        expect(aggregate).not.toHaveBeenCalled();
      } finally {
        groupBy.mockRestore();
        aggregate.mockRestore();
      }
      expect(await footprint()).toEqual(before);
    });
  });
});
