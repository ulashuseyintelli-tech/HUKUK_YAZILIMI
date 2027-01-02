// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { linkClient } from "../../../../test/client-currency-fixture";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { CaseViewScopeModule } from "../../case/case-view-scope.module";
import { ClientSettlementModule } from "../../client-settlement/client-settlement.module";
import { ExpenseRequestModule } from "../expense-request.module";
import { grantClientFinance } from "../../../../test/finance-access";

/**
 * F06 R03 PR-4 — dağıtım kararındaki masraf iadesi satırına bağlanabilecek masraf talepleri (sunucu taraflı seçici):
 * `GET /expense-requests/case/:caseId/reimbursable?currency=&caseClientId=`.
 *
 * Liste yalnız şu şartların HEPSİNİ sağlayan talepleri verir: aynı büro, aynı dosya, iptal değil, dağıtım için onaylı,
 * para birimi eşit, kalan > 0 (ödeme / mahsup / önceki iade uygulaması düşülmüş), alacaklı verildiyse müvekkili eşit.
 * Aynı dosyada gerçek `POST /collection-dispositions/:id/recommend` çağrısıyla uçtan uca: seçiciden gelen kimlik kabul edilir;
 * seçicinin vermediği her talep kararlı kodla 400 alır ve onay isteği OLUŞMAZ.
 * Gerçek HTTP + tek kullanımlık PostgreSQL. Veriler sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Expense reimbursable candidates require TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("F06 R03 PR-4 — iade satırına bağlanabilir masraf talepleri (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag("OFFICE_EXPENSE_VIEW_SCOPE_ENABLED");
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const D = (value: string | number) => new Prisma.Decimal(value);
  const req = {} as Record<string, string>;
  const cl = {} as Record<string, string>; // müvekkiller
  const cc = {} as Record<string, string>; // dosya müvekkilleri (CaseClient)
  let collectionSeq = 0;
  const CASE_NOT_FOUND = { statusCode: 404, message: "Takip bulunamadı", error: "Not Found" } as const;
  const url = (caseId: string, query: string) => `/expense-requests/case/${caseId}/reimbursable${query}`;
  const ids = (res: request.Response) => (res.body as Array<{ expenseRequestId: string }>).map((x) => x.expenseRequestId);
  const keysOf = (res: request.Response) => ids(res).map((id) => Object.keys(req).find((k) => req[k] === id) ?? id);

  /** Seçicinin VERMEMESİ gereken talepler: [anahtar, neden]. */
  const EXCLUDED: Array<[string, string]> = [
    ["cancelled", "iptal edilmiş"],
    ["pending", "onay bekliyor (PENDING_APPROVAL)"],
    ["rejected", "reddedilmiş (REJECTED)"],
    ["usd", "başka para birimi"],
    ["otherCase", "başka dosya"],
    ["paidFull", "kalan 0 — ödeme ile"],
    ["offsetFull", "kalan 0 — mahsup ile"],
    ["appliedFull", "kalan 0 — önceki iade uygulaması ile"],
    ["foreign", "başka büro"],
  ];

  const mkExpense = async (
    key: string,
    over: { tenantId?: string; caseId?: string; clientId?: string; total?: number; paid?: number; currency?: string; status?: string; approval?: string; stageCode?: string | null; notes?: string | null; createdById?: string } = {},
  ) => {
    const row = await db.expenseRequest.create({
      data: {
        tenantId: over.tenantId ?? w.tA,
        caseId: over.caseId ?? w.c.c4,
        clientId: over.clientId ?? cl.a,
        totalAmount: D(over.total ?? 300),
        paidTotal: D(over.paid ?? 0),
        currency: over.currency ?? "TRY",
        status: over.status ?? "SENT",
        expenseApprovalStatus: over.approval ?? "APPROVED",
        stageCode: over.stageCode === undefined ? "OPENING" : over.stageCode,
        notes: over.notes ?? null,
        createdById: over.createdById ?? w.u.admin,
        createdAt: new Date(Date.UTC(2026, 0, 1 + Object.keys(req).length)),
      } as never,
    });
    req[key] = row.id;
    return row.id;
  };

  const mkCollection = async (amount: number) =>
    (
      await db.collection.create({
        data: { tenantId: w.tA, caseId: w.c.c4, idempotencyKey: `p4-reimb-${w.suffix}-${++collectionSeq}`, amount: D(amount), currency: "TRY", type: "TAHSILAT", channel: "BANKA", sourceType: "MANUAL", status: "CONFIRMED", confirmedAt: new Date(), date: new Date(), createdById: w.u.admin } as never,
      })
    ).id;

  const mkDisposition = async (over: { status?: string; scope?: string; caseClientId?: string | null; total?: number } = {}) => {
    const total = over.total ?? 1000;
    const collectionId = await mkCollection(total);
    return (
      await db.collectionDisposition.create({
        data: {
          tenantId: w.tA, caseId: w.c.c4, collectionId,
          caseClientId: over.caseClientId === undefined ? cc.a : over.caseClientId,
          beneficiaryScope: over.scope ?? "SINGLE_CASE_CLIENT",
          status: over.status ?? "HELD_PENDING_DISTRIBUTION",
          totalAmount: D(total), currency: "TRY", createdById: w.u.admin,
        } as never,
      })
    ).id;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule, CaseViewScopeModule]);
    w = await createScopeWorld(db, "reimb");
    const mkClient = async (key: string, tenantId: string) =>
      (cl[key] = (await db.client.create({ data: { tenantId, type: "COMPANY", name: `MUVEKKIL-${key}-${w.suffix}`, displayName: `Müvekkil ${key} ${w.suffix}` } as never })).id);
    await mkClient("a", w.tA);
    await mkClient("b", w.tA);
    await mkClient("x", w.tA); // dosyada alacaklı OLMAYAN rol
    await mkClient("f", w.tB);
    // Soru 17 (B): dosyanın avukatı, ilişkisiz kişi ve görüntüleyici dosyadaki müvekkilleri görür; ret yalnız dosya kapsamı ya da rolden doğar
    for (const actor of [w.u.link, w.u.nobody, w.u.viewer]) await grantClientFinance(db, w.tA, actor, cl.a, cl.b, cl.x, cl.f);
    cc.a = await linkClient(db, w.c.c4, cl.a, w.u.admin);
    cc.b = await linkClient(db, w.c.c4, cl.b, w.u.admin, "ORTAK_ALACAKLI");
    cc.x = (await db.caseClient.create({ data: { caseId: w.c.c4, clientId: cl.x, role: "DIGER", assignedById: w.u.admin } })).id;
    cc.otherCase = await linkClient(db, w.c.c6, cl.a, w.u.admin);
    cc.foreign = await linkClient(db, w.c.b1, cl.f, w.v.allow);

    // Seçicinin vermesi gerekenler
    await mkExpense("ok", { total: 1000, notes: "Bilirkişi ücreti" });
    await mkExpense("partial", { total: 500, paid: 200, status: "PARTIAL" });
    await mkExpense("otherClient", { clientId: cl.b, total: 400, stageCode: null });
    // Seçicinin vermemesi gerekenler
    await mkExpense("cancelled", { status: "CANCELLED" });
    await mkExpense("pending", { approval: "PENDING_APPROVAL" });
    await mkExpense("rejected", { approval: "REJECTED" });
    await mkExpense("usd", { currency: "USD" });
    await mkExpense("otherCase", { caseId: w.c.c6 });
    await mkExpense("paidFull", { total: 300, paid: 300, status: "PAID" });
    await mkExpense("offsetFull", { total: 300 });
    await mkExpense("appliedFull", { total: 300 });
    await mkExpense("foreign", { tenantId: w.tB, caseId: w.c.b1, clientId: cl.f, createdById: w.v.allow });

    const offset = (expenseRequestId: string, amount: number, key: string) =>
      db.clientOffset.create({
        data: { tenantId: w.tA, clientId: cl.a, amount: D(amount), currency: "TRY", kind: "APPLY", payableCaseId: w.c.c4, payableCaseClientId: cc.a, expenseCaseId: w.c.c4, expenseRequestId, idempotencyKey: `p4-reimb-${key}-${w.suffix}`, createdById: w.u.admin },
      });
    await offset(req.partial, 100, "partial"); // 500 − 200 ödeme − 100 mahsup = 200
    await offset(req.offsetFull, 300, "full");

    // Önceki iade uygulaması: POSTED dağıtımın satırı talebin tamamını kapatmış
    const posted = await mkDisposition({ status: "POSTED", total: 300 });
    const line = await db.collectionDispositionLine.create({ data: { dispositionId: posted, type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: D(300), caseClientId: cc.a, expenseRequestId: req.appliedFull } });
    await db.collectionDispositionExpenseApplication.create({
      data: { tenantId: w.tA, caseId: w.c.c4, expenseRequestId: req.appliedFull, collectionDispositionId: posted, collectionDispositionLineId: line.id, kind: "APPLY", amount: D(300), currency: "TRY", reimbursementScope: "CLIENT_FRONTED", createdById: w.u.admin },
    });
  });

  afterAll(async () => {
    flag.restore();
    await w.cleanup(async (tenantIds) => {
      for (const tenantId of tenantIds) {
        await db.collectionDispositionExpenseApplication.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.collectionDispositionLine.deleteMany({ where: { disposition: { tenantId } } }).catch(() => undefined);
        await db.collectionDisposition.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.officeApprovalRequest.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.collection.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.clientOffset.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.expenseRequest.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseClient.deleteMany({ where: { client: { tenantId } } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await app?.close();
    await db.$disconnect();
  });

  describe("liste — süzgeçler", () => {
    beforeAll(() => flag.on());
    afterAll(() => flag.off());

    it("alacaklı verilmeden: dosyanın onaylı, aynı para birimli, kalanı olan talepleri — en eski önce, sözleşmedeki alanlarla", async () => {
      const res = await http.get(w.u.link, url(w.c.c4, "?currency=TRY"));
      expect([res.status, keysOf(res)]).toEqual([200, ["ok", "partial", "otherClient"]]);
      const [ok, partial, otherClient] = res.body;
      expect(ok).toEqual({
        expenseRequestId: req.ok,
        description: "Bilirkişi ücreti",
        stageCode: "OPENING",
        clientId: cl.a,
        clientName: `Müvekkil a ${w.suffix}`,
        currency: "TRY",
        totalAmount: "1000",
        remaining: "1000",
        commonRemaining: "1000.00",
        reservedForDistribution: "0.00",
        createdAt: expect.stringMatching(/^2026-01-\d\dT00:00:00\.000Z$/),
      });
      // notu olmayan talepte açıklama aşama adıdır; aşamasız talepte sabit etiket
      expect([partial.description, partial.totalAmount, partial.remaining]).toEqual(["Takip Açılış Masrafları", "500", "200"]);
      expect([otherClient.description, otherClient.stageCode, otherClient.clientId]).toEqual(["Manuel Masraf Talebi", null, cl.b]);
    });

    it("alacaklı verilince yalnız o alacaklının müvekkilinin talepleri (başka müvekkil süzülür)", async () => {
      expect(keysOf(await http.get(w.u.link, url(w.c.c4, `?currency=TRY&caseClientId=${cc.a}`)))).toEqual(["ok", "partial"]);
      expect(keysOf(await http.get(w.u.link, url(w.c.c4, `?currency=TRY&caseClientId=${cc.b}`)))).toEqual(["otherClient"]);
    });

    it.each(EXCLUDED)("%s (%s) listede yok — alacaklı verilse de verilmese de", async (key) => {
      for (const query of ["?currency=TRY", `?currency=TRY&caseClientId=${cc.a}`]) {
        const res = await http.get(w.u.link, url(w.c.c4, query));
        expect([query, res.status, ids(res).includes(req[key])]).toEqual([query, 200, false]);
        expect(JSON.stringify(res.body)).not.toContain(req[key]);
      }
    });

    it("para birimi süzgeci: USD okuması yalnız USD talebi verir; talebi olmayan para biriminde liste boş", async () => {
      expect(keysOf(await http.get(w.u.link, url(w.c.c4, "?currency=USD")))).toEqual(["usd"]);
      const eur = await http.get(w.u.link, url(w.c.c4, "?currency=EUR"));
      expect([eur.status, eur.body]).toEqual([200, []]);
    });

    it("uygulaması ters kayıtla geri alınan talep yeniden bağlanabilir (kalan aynı hesapla geri gelir)", async () => {
      const application = await db.collectionDispositionExpenseApplication.findFirstOrThrow({ where: { tenantId: w.tA, expenseRequestId: req.appliedFull, kind: "APPLY" } });
      const reversal = await db.collectionDispositionExpenseApplication.create({
        data: { tenantId: w.tA, caseId: w.c.c4, expenseRequestId: req.appliedFull, collectionDispositionId: application.collectionDispositionId, collectionDispositionLineId: application.collectionDispositionLineId, kind: "REVERSAL", amount: D(300), currency: "TRY", reimbursementScope: "CLIENT_FRONTED", createdById: w.u.admin, reversesApplicationId: application.id, reason: "PR-4 ters kayıt fikstürü" },
      });
      try {
        const res = await http.get(w.u.link, url(w.c.c4, `?currency=TRY&caseClientId=${cc.a}`));
        expect(keysOf(res)).toEqual(["ok", "partial", "appliedFull"]);
        expect(res.body[2].remaining).toBe("300");
      } finally {
        await db.collectionDispositionExpenseApplication.delete({ where: { id: reversal.id } });
      }
    });

    it("okuma hiçbir şey yazmaz", async () => {
      const count = async () => [await db.expenseRequest.count({ where: { tenantId: w.tA } }), await db.auditLog.count({ where: { tenantId: w.tA } }), await db.officeApprovalRequest.count({ where: { tenantId: w.tA } })];
      const before = await count();
      await http.get(w.u.link, url(w.c.c4, `?currency=TRY&caseClientId=${cc.a}`));
      expect(await count()).toEqual(before);
    });
  });

  describe("kapı ve girdi doğrulaması", () => {
    beforeAll(() => flag.on());
    afterAll(() => flag.off());

    it("başka büronun dosyası ve kapsam dışı dosya: var olmayan dosyayla aynı 404", async () => {
      const foreign = await http.get(w.u.link, url(w.c.b1, "?currency=TRY")); // link kartı b1'de CaseLawyer satırı taşır (büro uyuşmazlığı)
      const fromOtherOffice = await http.get(w.v.nobody, url(w.c.c4, "?currency=TRY"));
      const unrelated = await http.get(w.u.nobody, url(w.c.c4, "?currency=TRY"));
      const missing = await http.get(w.u.link, url(w.missing, "?currency=TRY"));
      for (const res of [foreign, fromOtherOffice, unrelated, missing]) expect([res.status, res.body]).toEqual([404, CASE_NOT_FOUND]);
    });

    it("kapsam bayrağı kapalıyken de başka büronun talebi dönmez (uç kendi büro sınırını taşır)", async () => {
      flag.off();
      try {
        const res = await http.get(w.v.nobody, url(w.c.c4, "?currency=TRY"));
        expect([res.status, res.body]).toEqual([200, []]);
        const own = await http.get(w.u.nobody, url(w.c.b1, "?currency=TRY"));
        expect([own.status, own.body]).toEqual([200, []]);
      } finally {
        flag.on();
      }
    });

    it("VIEWER okuyabilir (salt okuma ucu)", async () => {
      const res = await http.get(w.u.viewer, url(w.c.c4, `?currency=TRY&caseClientId=${cc.a}`));
      expect([res.status, keysOf(res)]).toEqual([200, ["ok", "partial"]]);
    });

    it.each(["", "?currency=", "?currency=try", "?currency=TRYX", "?currency=T1Y", "?currency=TRY&currency=USD"])("geçersiz / eksik para birimi %p → 400 EXPENSE_REIMBURSABLE_CURRENCY_INVALID", async (query) => {
      const res = await http.get(w.u.link, url(w.c.c4, query));
      expect([res.status, res.body.code]).toEqual([400, "EXPENSE_REIMBURSABLE_CURRENCY_INVALID"]);
      expect(typeof res.body.message).toBe("string");
    });

    it.each([
      ["başka dosyanın alacaklısı", () => cc.otherCase],
      ["başka büronun alacaklısı", () => cc.foreign],
      ["alacaklı rolünde olmayan dosya müvekkili", () => cc.x],
      ["var olmayan kimlik", () => w.missing],
      ["boş değer", () => ""],
    ])("yabancı caseClientId (%s) → 400 EXPENSE_REIMBURSABLE_CASE_CLIENT_INVALID; liste dönmez", async (_n, id) => {
      const res = await http.get(w.u.link, url(w.c.c4, `?currency=TRY&caseClientId=${id()}`));
      expect([res.status, res.body.code]).toEqual([400, "EXPENSE_REIMBURSABLE_CASE_CLIENT_INVALID"]);
      expect(JSON.stringify(res.body)).not.toContain(req.ok);
    });
  });

  describe("uçtan uca — seçici ile gerçek `recommend`", () => {
    let dispositionId: string;
    const recommend = (lines: object[], id = dispositionId) => http.post(w.u.link, `/collection-dispositions/${id}/recommend`, { lines });
    const state = async (id = dispositionId) => ({
      status: (await db.collectionDisposition.findUniqueOrThrow({ where: { id } })).status,
      lines: await db.collectionDispositionLine.count({ where: { dispositionId: id } }),
      approvals: await db.officeApprovalRequest.count({ where: { tenantId: w.tA } }),
    });

    beforeAll(async () => {
      flag.off();
      dispositionId = await mkDisposition({ total: 1000 });
    });

    const REJECTED: Array<[string, () => object[], string]> = [
      ["başka müvekkilin onaylı talebi", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "1000", expenseRequestId: req.otherClient }], "EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH"],
      ["başka müvekkilin talebi — firma masraf mahsubu (tek alacaklı kapsamı)", () => [{ type: "FIRM_EXPENSE_REIMBURSEMENT", amount: "400", expenseRequestId: req.otherClient }, { type: "CLIENT_PAYABLE", amount: "600" }], "EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH"],
      ["tek alacaklı kapsamında satıra BAŞKA alacaklı yazılan firma mahsubu (etkin alacaklı dağıtımınkidir)", () => [{ type: "FIRM_EXPENSE_REIMBURSEMENT", amount: "400", caseClientId: cc.b, expenseRequestId: req.otherClient }, { type: "CLIENT_PAYABLE", amount: "600" }], "EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH"],
      ["dizge olmayan expenseRequestId", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: { id: req.partial } }, { type: "CLIENT_PAYABLE", amount: "900" }], undefined as unknown as string],
      ["iptal edilmiş talep", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.cancelled }, { type: "CLIENT_PAYABLE", amount: "900" }], "EXPENSE_REIMBURSEMENT_CANCELLED"],
      ["onay bekleyen talep", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.pending }, { type: "CLIENT_PAYABLE", amount: "900" }], "EXPENSE_REIMBURSEMENT_NOT_APPROVED"],
      ["reddedilmiş talep", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.rejected }, { type: "CLIENT_PAYABLE", amount: "900" }], "EXPENSE_REIMBURSEMENT_NOT_APPROVED"],
      ["başka para birimli talep", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.usd }, { type: "CLIENT_PAYABLE", amount: "900" }], "EXPENSE_REIMBURSEMENT_CURRENCY_MISMATCH"],
      ["başka dosyanın talebi", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.otherCase }, { type: "CLIENT_PAYABLE", amount: "900" }], "EXPENSE_REIMBURSEMENT_NOT_FOUND"],
      ["başka büronun talebi", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.foreign }, { type: "CLIENT_PAYABLE", amount: "900" }], "EXPENSE_REIMBURSEMENT_NOT_FOUND"],
      ["kalanı ödemeyle bitmiş talep", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.paidFull }, { type: "CLIENT_PAYABLE", amount: "900" }], "EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING"],
      ["kalanı aşan tutar", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "200.01", expenseRequestId: req.partial }, { type: "CLIENT_PAYABLE", amount: "799.99" }], "EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING"],
      ["aynı talebe iki satır — toplamı kalanı aşıyor", () => [{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "150", expenseRequestId: req.partial }, { type: "FIRM_EXPENSE_REIMBURSEMENT", amount: "100", expenseRequestId: req.partial }, { type: "CLIENT_PAYABLE", amount: "750" }], "EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING"],
    ];

    it.each(REJECTED)("%s → 400 kararlı kod; onay isteği OLUŞMAZ, dağıtım bekliyor kalır, satır yazılmaz", async (_n, lines, code) => {
      const before = await state();
      const res = await recommend(lines());
      expect([res.status, res.body.code, res.body.statusCode, res.body.error]).toEqual([400, code, 400, "Bad Request"]);
      expect(typeof res.body.message).toBe("string");
      expect(await state()).toEqual(before);
      expect(before).toMatchObject({ status: "HELD_PENDING_DISTRIBUTION", lines: 0 });
    });

    it("reddedilen taleplerin hiçbiri seçicide yoktu; seçiciden gelen kimlikle öneri kabul edilir ve onay isteği oluşur", async () => {
      const picker = await http.get(w.u.link, url(w.c.c4, `?currency=TRY&caseClientId=${cc.a}`));
      expect(keysOf(picker)).toEqual(["ok", "partial"]);
      const picked = picker.body[1] as { expenseRequestId: string; remaining: string };
      const before = await state();
      const res = await recommend([
        { type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "120", expenseRequestId: picked.expenseRequestId },
        { type: "FIRM_EXPENSE_REIMBURSEMENT", amount: "80", expenseRequestId: picked.expenseRequestId }, // toplam = kalan (200)
        { type: "CLIENT_PAYABLE", amount: "800" },
      ]);
      expect([res.status, res.body.data?.recommended, res.body.data?.lineCount]).toEqual([201, true, 3]);
      expect(await state()).toEqual({ status: "DISTRIBUTION_RECOMMENDED", lines: 3, approvals: before.approvals + 1 });
      const stored = await db.collectionDispositionLine.findMany({ where: { dispositionId, expenseRequestId: { not: null } }, select: { type: true, expenseRequestId: true, caseClientId: true }, orderBy: { amount: "desc" } });
      expect(stored).toEqual([
        { type: "CLIENT_EXPENSE_REIMBURSEMENT", expenseRequestId: req.partial, caseClientId: cc.a },
        { type: "FIRM_EXPENSE_REIMBURSEMENT", expenseRequestId: req.partial, caseClientId: null },
      ]);
      // öneri finansal etki doğurmaz (uygulama kaydı yok); ama açık dağıtımın AYIRDIĞI tutar seçicide kalandan düşer:
      // kalanın tamamı ayrıldığı için talep artık seçicide yok
      expect(keysOf(await http.get(w.u.link, url(w.c.c4, `?currency=TRY&caseClientId=${cc.a}`)))).toEqual(["ok"]);
    });

    it("açık (post edilmemiş) dağıtımın ayırdığı kalan ikinci dağıtıma yeniden önerilemez; ilk dağıtım kapanmadan onaylı durumda takılma oluşmaz", async () => {
      const second = await mkDisposition({ total: 300 });
      const before = await state(second);
      const res = await recommend([{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "0.01", expenseRequestId: req.partial }, { type: "CLIENT_PAYABLE", amount: "299.99" }], second);
      expect([res.status, res.body.code]).toEqual([400, "EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING"]);
      expect(await state(second)).toEqual(before);
      // ayrılmamış talep ikinci dağıtıma bağlanabilir
      const ok = await recommend([{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "50", expenseRequestId: req.ok }, { type: "CLIENT_PAYABLE", amount: "250" }], second);
      expect([ok.status, ok.body.data?.recommended]).toEqual([201, true]);
    });

    it("çoklu alacaklı (CLUSTER) kapsamı: alacaklısı verilen satırda eşleşme aranır; alacaklısız firma satırı kaydedilmez (D05-1)", async () => {
      const cluster = await mkDisposition({ scope: "CASE_CREDITOR_CLUSTER", caseClientId: null, total: 500 });
      const before = await state(cluster);
      const mismatch = await recommend([{ type: "CLIENT_EXPENSE_REIMBURSEMENT", amount: "400", caseClientId: cc.a, expenseRequestId: req.otherClient }, { type: "CLIENT_PAYABLE", amount: "100", caseClientId: cc.a }], cluster);
      expect([mismatch.status, mismatch.body.code]).toEqual([400, "EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH"]);
      const firmMismatch = await recommend([{ type: "FIRM_EXPENSE_REIMBURSEMENT", amount: "400", caseClientId: cc.a, expenseRequestId: req.otherClient }, { type: "CLIENT_PAYABLE", amount: "100", caseClientId: cc.a }], cluster);
      expect([firmMismatch.status, firmMismatch.body.code]).toEqual([400, "EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH"]);
      expect(await state(cluster)).toEqual(before);
      const unselected = await recommend([{ type: "FIRM_EXPENSE_REIMBURSEMENT", amount: "400", expenseRequestId: req.otherClient }, { type: "CLIENT_PAYABLE", amount: "100", caseClientId: cc.a }], cluster);
      expect([unselected.status, unselected.body.code]).toEqual([400, "EXPENSE_REIMBURSEMENT_CREDITOR_REQUIRED"]);
      expect(await state(cluster)).toEqual(before);
      // Aynı satır, talebin kendi alacaklısı seçilince kaydedilir.
      const res = await recommend([{ type: "FIRM_EXPENSE_REIMBURSEMENT", amount: "400", caseClientId: cc.b, expenseRequestId: req.otherClient }, { type: "CLIENT_PAYABLE", amount: "100", caseClientId: cc.a }], cluster);
      expect([res.status, res.body.data?.recommended]).toEqual([201, true]);
      expect(await state(cluster)).toEqual({ status: "DISTRIBUTION_RECOMMENDED", lines: 2, approvals: before.approvals + 1 });
    });
  });
});
