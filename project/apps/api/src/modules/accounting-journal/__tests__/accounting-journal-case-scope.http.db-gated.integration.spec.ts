// Dosya kapsamı modülünün grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { A_CASE_KEYS, buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { grantClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { CASE_VIEW_ALL_KEY } from "../../case/case-view-scope";
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from "../../expense-request/expense-view-scope";
import { AccountingJournalTrialBalanceModule } from "../accounting-journal-trial-balance.module";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı"; okuma istisnası yalnız önceden
 * yetkilendirilmiş, toplulaştırılmış görünümde kalır. Yevmiye uçları — gerçek HTTP (modül + ValidationPipe) + tek
 * kullanımlık PostgreSQL; JWT yerine DB kimliği.
 *
 *  - Owner kararı S16-A (31.12.2026): iki yazım da yalnız belgeli ONAY TALEBİ açar; fişin yazılması `manual-journal-approval` testindedir.
 *  - Manuel düzeltme ve ters kayıt: satırlardan biri bile görünmeyen dosyaya dayanıyorsa yanıt var olmayan kimlikle
 *    AYNIDIR; hiçbir yevmiye / denetim satırı oluşmaz. PARTNER / MANAGER kapısı aynen ve önce uygulanır.
 *  - Mizan ve geçiş hazırlığı (owner S1, 09.11.2026) yönetici için büro düzeyi TOPLAM olarak kalır; tek dosyaya ya da
 *    müvekkile daraltan süzgeç ve satır düzeyindeki kimlikli kalemler dosya kapsamına bağlıdır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Accounting journal case scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const NO_CASE = { code: "ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_CASE_NOT_FOUND", message: "Manual adjustment line references a case that does not exist in this tenant." };
const NO_CLIENT = { code: "ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_CLIENT_NOT_FOUND", message: "Manual adjustment line references a client that does not exist in this tenant." };
const NO_CASE_CLIENT = { code: "ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_CASE_CLIENT_INVALID", message: "Manual adjustment line references a caseClientId that is invalid or foreign to this tenant." };
const NO_ENTRY = { code: "ACCOUNTING_JOURNAL_REVERSAL_ORIGINAL_NOT_FOUND", message: "Accounting journal entry not found." };

type Refs = { caseId?: string; clientId?: string; caseClientId?: string };

describeDb("K-EK-09 — yevmiye uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
  const http = scopeHttp(() => app);
  /** Ortak (PARTNER) + büro geneli görünüm; `adminAll` / `adminResp`: ADMIN rolü + büro geneli / yalnız c1. */
  const x = { chief: "", adminAll: "", adminResp: "", chiefB: "" };
  /** one → yalnız c1 · both → c1 + c6 · hidden → yalnız c6 · free → dosyasız · rest → c3, c4, c5 · foreign → büro B. */
  const client = { one: "", both: "", hidden: "", free: "", rest: "", foreign: "" };
  const link = { one: "", bothC1: "", bothC6: "", hidden: "", foreign: "" };
  const legal = {} as Record<"c1" | "c6", string>;
  /** Dosya → kayıtlı evrakı. */
  const evidence: Record<string, string> = {};

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, AccountingJournalTrialBalanceModule]);
    w = await createScopeWorld(db, "aj-scope");

    const mkUser = async (tenantId: string, key: string, role: "ADMIN" | "USER") =>
      (await db.user.create({ data: { tenantId, email: `aj-scope-${key}-${w.suffix}@example.test`, name: key, surname: "KEK09", role } })).id;
    const mkLawyer = async (tenantId: string, userId: string, lawyerRank: "PARTNER" | "LAWYER") =>
      (await db.lawyer.create({ data: { tenantId, userId, name: "Av", surname: "KEK09", isActive: true, lawyerRank } as never })).id;
    const viewAll = (tenantId: string, subjectUserId: string) =>
      db.permissionGrant.create({ data: { tenantId, subjectUserId, permissionKey: CASE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });

    x.chief = await mkUser(w.tA, "chief", "USER");
    await mkLawyer(w.tA, x.chief, "PARTNER");
    await viewAll(w.tA, x.chief);
    x.chiefB = await mkUser(w.tB, "chief-b", "USER");
    await mkLawyer(w.tB, x.chiefB, "PARTNER");
    await viewAll(w.tB, x.chiefB);
    x.adminAll = await mkUser(w.tA, "admin-all", "ADMIN");
    await viewAll(w.tA, x.adminAll);
    x.adminResp = await mkUser(w.tA, "admin-resp", "ADMIN");
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: await mkLawyer(w.tA, x.adminResp, "LAWYER") } });
    // Dünyanın avukat kartları işlem yetkisi (PARTNER) alır; VIEWER da: kapının rolden önce gelmediği görünsün.
    await db.lawyer.updateMany({ where: { id: { in: Object.values(w.lawyer) } }, data: { lawyerRank: "PARTNER" } as never });

    const mkClient = async (tenantId: string, key: string) =>
      (await db.client.create({ data: { tenantId, type: "PERSON", name: `MUVEKKIL-${key}-${w.suffix}` } as never })).id;
    for (const key of ["one", "both", "hidden", "free", "rest"] as const) client[key] = await mkClient(w.tA, key);
    client.foreign = await mkClient(w.tB, "foreign");
    const mkLink = async (k: CaseKey, clientId: string) => (await db.caseClient.create({ data: { caseId: w.c[k], clientId, role: "ALACAKLI" } })).id;
    link.one = await mkLink("c1", client.one);
    link.bothC1 = await mkLink("c1", client.both);
    link.bothC6 = await mkLink("c6", client.both);
    link.hidden = await mkLink("c6", client.hidden);
    link.foreign = await mkLink("b1", client.foreign);
    // Müvekkili yazılı olmayan dosyanın mali kaydı herkese kapalıdır (soru 17-B): kalan dosyaların da müvekkili vardır.
    for (const k of ["c3", "c4", "c5"] as const) await mkLink(k, client.rest);
    // Konu dosya kapsamı ve işlem yetkisidir: yalnız bu iki kapıyı sınayan kişiler büro müvekkillerinin mali iznini taşır (soru 17-B).
    const { foreign: _foreign, ...own } = client;
    for (const userId of [x.chief, x.adminAll, x.adminResp, w.u.admin, w.u.resp, w.u.link, w.u.deny, w.u.allow]) await grantClientFinance(db, w.tA, userId, ...Object.values(own));
    await grantClientFinance(db, w.tB, x.chiefB, client.foreign);

    for (const caseId of Object.values(w.c)) evidence[caseId] = (await db.caseDocument.create({ data: { caseId, documentType: "OTHER", title: "Sentetik dayanak" } })).id;

    // Geçiş hazırlığı imza listesine giren hukuki defter satırları (kaynağı MANUEL): biri c1'de, biri c6'da.
    for (const k of ["c1", "c6"] as const) {
      legal[k] = (await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c[k], entryType: "PAYMENT", amount: k === "c1" ? 111 : 666, currency: "TRY", sourceType: "MANUEL", sourceId: `elle-${k}-${w.suffix}` } })).id;
    }
  });

  afterAll(async () => {
    flag.restore();
    expenseFlag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.accountingJournalEntry.updateMany({ where: { tenantId }, data: { reversalOfEntryId: null } }).catch(() => undefined);
        await db.accountingJournalEntry.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.officeApprovalRequest.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseDocument.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.ledgerEntry.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.expenseRequest.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseClient.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await db?.$disconnect();
  });

  /** Satırın dosyası; dayanaksız satırda c1 (evrak yine bir dosyanındır). */
  const caseOf = (refs: Refs): string => refs.caseId ?? ({ [link.one]: w.c.c1, [link.bothC1]: w.c.c1, [link.bothC6]: w.c.c6, [link.hidden]: w.c.c6, [link.foreign]: w.c.b1 } as Record<string, string>)[refs.caseClientId ?? ""] ?? w.c.c1;
  const proof = (caseId: string) => ({ caseId, evidenceRef: evidence[caseId] ?? w.missing });
  const adjustment = (debit: Refs, credit: Refs = debit, idempotencyKey = `kek09-${randomUUID()}`) => ({
    idempotencyKey,
    sourceName: "kek09-test",
    reason: "Sentetik düzeltme gerekçesi",
    ...proof(caseOf(debit)),
    amount: "10.00",
    currency: "TRY",
    lines: [
      { accountCode: "CASH_CLEARING", direction: "DEBIT", amount: "10.00", ...debit },
      { accountCode: "CLIENT_PAYABLE", direction: "CREDIT", amount: "10.00", ...credit },
    ],
  });
  const adjust = (actor: string, body: object) => http.post(actor, "/accounting-journal/entries/manual-adjustments", body);
  const reverse = (actor: string, entryId: string, caseId = w.c.c1) => http.post(actor, `/accounting-journal/entries/${entryId}/reverse`, { reason: "Sentetik ters kayıt gerekçesi", ...proof(caseId) });
  /** Ters çevrilecek elle fiş: S16-A öncesi yazılmış kayıt gibi doğrudan kurulur. */
  const post = async (debit: Refs, credit: Refs = debit, actor = x.chief): Promise<string> => {
    const tenantId = actor === x.chiefB ? w.tB : w.tA;
    const key = randomUUID();
    const { id } = await db.accountingJournalEntry.create({
      data: {
        tenantId, currency: "TRY", entryType: "ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT", sourceType: "ACCOUNTING_JOURNAL_ENTRY", sourceId: key, sourceAction: "manual-adjustment",
        idempotencyKey: `kek09-${key}`, postedById: actor, caseId: debit.caseId ?? null,
        lines: { create: [
          { tenantId, lineNo: 1, accountCode: "CASH_CLEARING", direction: "DEBIT", amount: 10, currency: "TRY", ...debit },
          { tenantId, lineNo: 2, accountCode: "CLIENT_PAYABLE", direction: "CREDIT", amount: 10, currency: "TRY", ...credit },
        ] },
      } as never,
    });
    return id;
  };
  const PENDING = "PENDING_APPROVAL";
  /** İki büronun bütün yevmiye, yevmiye denetim ve onay talebi satırları: reddedilen istek hiçbirini değiştirmez. */
  const traces = async () => {
    const tenantId = { in: [w.tA, w.tB] };
    return {
      entries: await db.accountingJournalEntry.count({ where: { tenantId } }),
      lines: await db.accountingJournalLine.count({ where: { tenantId } }),
      audits: await db.auditLog.count({ where: { tenantId, entityType: "AccountingJournalEntry" } }),
      requests: await db.officeApprovalRequest.count({ where: { tenantId } }),
    };
  };

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeAll(() => flag.off());

    it("ilişkisi olmayan ortak görünmeyecek dosyaya manuel düzeltme ve ters kayıt talebi açar", async () => {
      const created = await adjust(w.u.resp, adjustment({ caseId: w.c.c6, clientId: client.hidden, caseClientId: link.hidden }));
      expect([created.status, created.body.status]).toEqual([201, PENDING]);
      const reversed = await reverse(w.u.resp, await post({ caseId: w.c.c6, clientId: client.hidden, caseClientId: link.hidden }), w.c.c6);
      expect([reversed.status, reversed.body.status]).toEqual([201, PENDING]);
    });

    it("yönetici raporları her dosya / müvekkil süzgeciyle yanıt verir; imza listesi bütün kimlikli satırları taşır", async () => {
      for (const query of [`caseId=${w.c.c6}`, `clientId=${client.hidden}`, `caseClientId=${link.hidden}`, `caseId=${w.missing}`]) {
        expect([query, (await http.get(w.u.admin, `/accounting-journal/trial-balance?${query}`)).status]).toEqual([query, 200]);
      }
      const report = await http.get(w.u.admin, "/accounting-journal/cutover-readiness");
      expect(report.body.legalShadow.acceptedExclusionSignoff.items.map((item: { sourceId: string }) => item.sourceId).sort()).toEqual([legal.c1, legal.c6].sort());
    });
  });

  describe("bayrak AÇIK — POST entries/manual-adjustments", () => {
    beforeAll(() => flag.on());

    it("görünmeyen dosya / dosya tarafı / müvekkil hesabı var olmayan kimlikle aynı yanıtı alır; hiçbir satır yazılmaz", async () => {
      const before = await traces();
      const cases: Array<[string, Refs, Refs, number, object]> = [
        ["dosya", { caseId: w.c.c6 }, { caseId: w.missing }, 404, NO_CASE],
        ["dosya + doğru taraf", { caseId: w.c.c6, clientId: client.hidden, caseClientId: link.hidden }, { caseId: w.missing, clientId: client.hidden, caseClientId: link.hidden }, 404, NO_CASE],
        // Yanlış müvekkil kimliği eklemek gizli dosyanın varlığını ayırt ettirmez.
        ["dosya + var olmayan müvekkil", { caseId: w.c.c6, clientId: w.missing }, { caseId: w.missing, clientId: w.missing }, 404, NO_CASE],
        ["dosya tarafı", { caseClientId: link.hidden }, { caseClientId: w.missing }, 400, NO_CASE_CLIENT],
        ["müvekkil hesabı (bir dosyası gizli)", { clientId: client.both }, { clientId: w.missing }, 404, NO_CLIENT],
        ["görünen dosya + o dosyanın tarafı olmayan gizli müvekkil", { caseId: w.c.c1, clientId: client.hidden }, { caseId: w.c.c1, clientId: w.missing }, 404, NO_CLIENT],
      ];
      for (const [label, hidden, missing, status, body] of cases) {
        for (const actor of [w.u.resp]) {
          const h = await adjust(actor, adjustment(hidden));
          const m = await adjust(actor, adjustment(missing));
          expect([label, h.status, h.body]).toEqual([label, status, body]);
          expect([label, m.status, m.body]).toEqual([label, status, body]);
        }
      }
      // Reddetme (DENY) büro geneli izni geçersiz kılar; ilişki dışı dosya kapalı kalır.
      for (const actor of [w.u.deny, w.u.link]) expect((await adjust(actor, adjustment({ caseId: w.c.c6 }))).body).toEqual(NO_CASE);
      expect(await traces()).toEqual(before);
    });

    it("tek satırı bile görünmeyen dosyaya dayanan düzeltme bütünüyle reddedilir", async () => {
      const before = await traces();
      const res = await adjust(w.u.resp, adjustment({ caseId: w.c.c1 }, { caseId: w.c.c6 }));
      expect([res.status, res.body]).toEqual([404, NO_CASE]);
      expect(await traces()).toEqual(before);
    });

    it("her görünürlük dalında ortak yalnız gördüğü dosyaya yazar", async () => {
      for (const [actor, keys] of [[w.u.resp, ["c1"]], [w.u.link, ["c4"]], [w.u.deny, ["c4"]], [x.chief, [...A_CASE_KEYS]]] as Array<[string, CaseKey[]]>) {
        for (const k of A_CASE_KEYS) {
          const res = await adjust(actor, adjustment({ caseId: w.c[k] }));
          expect([k, res.status]).toEqual([k, keys.includes(k) ? 201 : 404]);
        }
      }
    });

    it("görünen dosyanın tarafı, bütün dosyaları görünen müvekkil, dosyasız müvekkil ve dayanaksız büro satırı için talep açılır; yevmiye yazılmaz", async () => {
      const refs: Array<[string, Refs]> = [
        ["dosya + taraf", { caseId: w.c.c1, clientId: client.one, caseClientId: link.one }],
        ["dosya + başka dosyası gizli taraf (satır görünen dosyaya yazılıyor)", { caseId: w.c.c1, clientId: client.both, caseClientId: link.bothC1 }],
        ["yalnız dosya tarafı", { caseClientId: link.one }],
        ["bütün dosyaları görünen müvekkil", { clientId: client.one }],
        ["dosyasız müvekkil", { clientId: client.free }],
        ["dayanaksız", {}],
      ];
      for (const [label, ref] of refs) {
        const before = await traces();
        const res = await adjust(w.u.resp, adjustment(ref));
        expect([label, res.status, res.body.status]).toEqual([label, 201, PENDING]);
        expect(await traces()).toEqual({ ...before, requests: before.requests + 1 });
      }
    });

    it("kapsam işlem yetkisi üretmez: ortak / yönetici kartı olmayan görüntüleyen ve VIEWER 403 alır, dosyanın görünürlüğü söylenmez", async () => {
      const before = await traces();
      for (const actor of [w.u.allow, w.u.creator, w.u.admin]) {
        for (const caseId of [w.c.c3, w.c.c6, w.missing]) {
          const res = await adjust(actor, adjustment({ caseId }));
          expect([res.status, res.body.code]).toEqual([403, "ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_FORBIDDEN"]);
        }
      }
      for (const caseId of [w.c.c4, w.c.c6, w.missing]) {
        const res = await adjust(w.u.viewer, adjustment({ caseId }));
        expect([res.status, res.body.code]).toEqual([403, "VIEWER_WRITE_DENIED"]);
      }
      expect(await traces()).toEqual(before);
    });

    it("başkasının gizli dosyaya yazdığı düzeltmenin anahtarı yinelenince talep kimliği sızmaz", async () => {
      const body = adjustment({ caseId: w.c.c6 });
      const original = await adjust(x.chief, body);
      expect(original.status).toBe(201);
      const replay = await adjust(w.u.resp, body);
      expect([replay.status, replay.body]).toEqual([404, NO_CASE]);
      const own = await adjust(x.chief, body);
      expect([own.body.status, own.body.officeApprovalRequestId]).toEqual([PENDING, original.body.officeApprovalRequestId]);
    });

    it("iki büro: öteki büronun dosyası ve müvekkili kapalıdır; ilişki–dosya uyuşmazlığı yetki üretmez", async () => {
      const before = await traces();
      for (const [actor, refs, status, body] of [
        [x.chief, { caseId: w.c.b1 }, 404, NO_CASE],
        [w.u.link, { caseId: w.c.b1 }, 404, NO_CASE], // link'in b1'de CaseLawyer satırı var
        [x.chief, { clientId: client.foreign }, 404, NO_CLIENT],
        [x.chief, { caseClientId: link.foreign }, 400, NO_CASE_CLIENT],
        [x.chiefB, { caseId: w.c.c1 }, 404, NO_CASE],
      ] as Array<[string, Refs, number, object]>) {
        const res = await adjust(actor, adjustment(refs));
        expect([res.status, res.body]).toEqual([status, body]);
      }
      expect(await traces()).toEqual(before);
    });
  });

  describe("bayrak AÇIK — POST entries/:entryId/reverse", () => {
    beforeAll(() => flag.on());

    it("görünmeyen dosyaya dayanan kayıt var olmayan kayıtla aynı 404; hiçbir satır yazılmaz", async () => {
      const hidden: Array<[string, string]> = [
        ["dosya", await post({ caseId: w.c.c6, clientId: client.hidden, caseClientId: link.hidden })],
        ["yalnız bir satırı gizli", await post({ caseId: w.c.c1 }, { caseId: w.c.c6 })],
        ["dosya tarafı", await post({ caseClientId: link.bothC6 })],
        ["bir dosyası gizli müvekkilin hesabı", await post({ clientId: client.both })],
      ];
      const before = await traces();
      const missing = await reverse(w.u.resp, w.missing);
      expect([missing.status, missing.body]).toEqual([404, NO_ENTRY]);
      for (const [label, entryId] of hidden) {
        for (const actor of [w.u.resp, w.u.link, w.u.deny]) {
          const res = await reverse(actor, entryId);
          expect([label, res.status, res.body]).toEqual([label, 404, NO_ENTRY]);
        }
      }
      expect(await traces()).toEqual(before);
    });

    it("gizli kayıt daha önce ters çevrilmişse ya da kendisi ters kayıtsa da yanıt aynı 404'tür (durumu söylenmez)", async () => {
      const entryId = await post({ caseId: w.c.c6 });
      const reversalId = await post({ caseId: w.c.c6 });
      await db.accountingJournalEntry.update({ where: { id: reversalId }, data: { reversalOfEntryId: entryId, entryType: "ACCOUNTING_JOURNAL_REVERSAL", sourceAction: "reversal" } });
      expect((await reverse(x.chief, entryId, w.c.c6)).body.code).toBe("ACCOUNTING_JOURNAL_REVERSAL_ALREADY_REVERSED");
      expect((await reverse(x.chief, reversalId, w.c.c6)).body.code).toBe("ACCOUNTING_JOURNAL_REVERSAL_ORIGINAL_NOT_REVERSIBLE");
      for (const id of [entryId, reversalId]) {
        const res = await reverse(w.u.resp, id);
        expect([res.status, res.body]).toEqual([404, NO_ENTRY]);
      }
    });

    it("bütün dayanakları görünen kaydın ters kaydını ortak ister; tek talep açılır, yevmiye yazılmaz", async () => {
      for (const refs of [{ caseId: w.c.c1, clientId: client.both, caseClientId: link.bothC1 }, { clientId: client.one }, {}] as Refs[]) {
        const entryId = await post(refs);
        const before = await traces();
        const res = await reverse(w.u.resp, entryId);
        expect([res.status, res.body.status]).toEqual([201, PENDING]);
        expect(await traces()).toEqual({ ...before, requests: before.requests + 1 });
        expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: res.body.officeApprovalRequestId } })).targetRef).toBe(entryId);
      }
    });

    it("ortak / yönetici kartı olmayan ve VIEWER 403 alır; öteki büronun kaydı kapalıdır", async () => {
      const own = await post({ caseId: w.c.c4 });
      const foreign = await post({ caseId: w.c.b1 }, undefined, x.chiefB);
      const before = await traces();
      for (const id of [own, w.missing]) {
        const noRank = await reverse(w.u.allow, id);
        expect([noRank.status, noRank.body.code]).toEqual([403, "ACCOUNTING_JOURNAL_REVERSAL_FORBIDDEN"]);
        const viewer = await reverse(w.u.viewer, id);
        expect([viewer.status, viewer.body.code]).toEqual([403, "VIEWER_WRITE_DENIED"]);
      }
      for (const actor of [x.chief, w.u.link]) expect((await reverse(actor, foreign)).body).toEqual(NO_ENTRY);
      expect(await traces()).toEqual(before);
    });
  });

  describe("bayrak AÇIK — yönetici raporları (S1 istisnası yalnız büro düzeyi toplam)", () => {
    beforeAll(() => flag.on());
    const get = (actor: string, report: "trial-balance" | "cutover-readiness", query = "") => http.get(actor, `/accounting-journal/${report}${query ? `?${query}` : ""}`);

    it("tek dosyaya / dosya tarafına daraltan süzgeç görünmeyen dosyada var olmayanla aynı 404; görünende rapor döner", async () => {
      const leaks = [w.c.c6, w.fileNo("c6"), "totals"];
      for (const report of ["trial-balance", "cutover-readiness"] as const) {
        for (const actor of [w.u.admin, x.adminResp]) {
          expectHiddenResponse(await get(actor, report, `caseId=${w.c.c6}`), CASE_NOT_FOUND, leaks);
          expectHiddenResponse(await get(actor, report, `caseId=${w.missing}`), CASE_NOT_FOUND, leaks);
          expectHiddenResponse(await get(actor, report, `caseId=${w.c.b1}`), CASE_NOT_FOUND, [w.c.b1]);
        }
        expect((await get(x.adminResp, report, `caseId=${w.c.c1}`)).status).toBe(200);
        for (const k of A_CASE_KEYS) expect([k, (await get(x.adminAll, report, `caseId=${w.c[k]}`)).status]).toEqual([k, 200]);
      }
      for (const id of [link.hidden, link.bothC6, link.foreign, w.missing]) expectHiddenResponse(await get(x.adminResp, "trial-balance", `caseClientId=${id}`), CASE_NOT_FOUND, [w.c.c6]);
      expect((await get(x.adminResp, "trial-balance", `caseClientId=${link.one}`)).status).toBe(200);
      expect((await get(x.adminAll, "trial-balance", `caseClientId=${link.hidden}`)).status).toBe(200);
    });

    it("müvekkil süzgeci: bir dosyası bile gizli müvekkilin toplamı üretilmez (403, S3 kuralı); görünen dosyayla birlikte daraltılabilir", async () => {
      for (const clientId of [client.both, client.hidden]) {
        const res = await get(x.adminResp, "trial-balance", `clientId=${clientId}`);
        expect([res.status, res.body.code]).toEqual([403, "CASE_VIEW_SCOPE_CLIENT_TOTAL"]);
      }
      expect((await get(x.adminResp, "trial-balance", `clientId=${client.one}`)).status).toBe(200);
      expect((await get(x.adminResp, "trial-balance", `clientId=${client.both}&caseId=${w.c.c1}`)).status).toBe(200);
      expectHiddenResponse(await get(x.adminResp, "trial-balance", `clientId=${client.both}&caseId=${w.c.c6}`), CASE_NOT_FOUND, [w.c.c6]);
      expect((await get(x.adminAll, "trial-balance", `clientId=${client.both}`)).status).toBe(200);
    });

    it("geçiş hazırlığı: imza listesi yalnız görünen dosyaların kimlikli satırlarını taşır; sayılar ve büro düzeyi kanıt değişmez", async () => {
      const signoff = async (actor: string) => (await get(actor, "cutover-readiness")).body.legalShadow.acceptedExclusionSignoff;
      const full = await signoff(x.adminAll);
      expect(full.items.map((item: { caseId: string }) => item.caseId).sort()).toEqual([w.c.c1, w.c.c6].sort());
      for (const [actor, visible] of [[x.adminResp, ["c1"]], [w.u.admin, []]] as Array<[string, Array<"c1" | "c6">]>) {
        const { items, rowKeys, ...rest } = await signoff(actor);
        const { items: _items, rowKeys: _rowKeys, ...fullRest } = full;
        expect(items.map((item: { sourceId: string }) => item.sourceId)).toEqual(visible.map((k) => legal[k]));
        expect(rowKeys).toEqual(items.map((item: { key: string }) => item.key));
        expect(rest).toEqual(fullRest); // satır sayısı, neden / kaynak sınıfları ve kanıt parmak izi: kimlik taşımaz
        const text = JSON.stringify((await get(actor, "cutover-readiness")).body);
        for (const leak of [w.c.c6, legal.c6, "666.00"]) expect(text).not.toContain(leak);
      }
    });

    it("süzgeçsiz rapor büro düzeyinde kalır: yöneticinin mizanı bayrakla değişmez; yönetici olmayan 403", async () => {
      flag.off();
      const before = (await get(w.u.admin, "trial-balance")).body;
      flag.on();
      const after = (await get(w.u.admin, "trial-balance")).body;
      const stable = (report: { diagnostics: object }) => ({ ...report, diagnostics: { ...report.diagnostics, generatedAt: null } });
      expect(before.rows.length).toBeGreaterThan(0); // onay bekleyen talepler değil, yazılmış fişler
      expect(stable(after)).toEqual(stable(before));
      for (const report of ["trial-balance", "cutover-readiness"] as const) {
        for (const actor of [x.chief, w.u.allow, w.u.resp]) expect((await get(actor, report, `caseId=${w.c.c6}`)).status).toBe(403);
      }
    });

    it("Y-82: masraf görünüm bayrağı — daraltılmış rapor gizli masrafta 403 (tutar yok); büro toplamı ve masrafı görünen küme açıktır", async () => {
      const request = (caseId: string, clientId: string, totalAmount: number) =>
        db.expenseRequest.create({
          data: { tenantId: w.tA, caseId, clientId, createdById: x.chief, totalAmount, paidTotal: 0, currency: "TRY", status: "SENT", expenseApprovalStatus: "APPROVED" } as never,
        });
      const entry = (sourceType: string, entryType: string, amount: number, refs: object) =>
        db.accountingJournalEntry.create({
          data: {
            tenantId: w.tA, currency: "TRY", entryType, sourceType, sourceId: randomUUID(), sourceAction: "Y82", idempotencyKey: `y82-${randomUUID()}`,
            lines: { create: [{ tenantId: w.tA, lineNo: 1, accountCode: "CLIENT_PAYABLE", direction: "DEBIT", amount, currency: "TRY", ...refs }] },
          } as never,
        });
      const hiddenExpense = await request(w.c.c6, client.hidden, 777.77);
      const journal = [await entry("EXPENSE_REQUEST", "EXPENSE_REQUEST_RECORDED", 777.77, { caseId: w.c.c6, clientId: client.hidden, expenseRequestId: hiddenExpense.id })];
      const DENIED = "EXPENSE_VIEW_SCOPE_JOURNAL_REPORT";
      type Report = "trial-balance" | "cutover-readiness";
      const narrowed: Array<[Report, string]> = [
        ["trial-balance", `caseId=${w.c.c6}`], ["trial-balance", `clientId=${client.hidden}`], ["trial-balance", `caseClientId=${link.hidden}`], ["cutover-readiness", `caseId=${w.c.c6}`],
      ];
      const answers = async (queries = narrowed) => Promise.all(queries.map(async ([report, query]) => { const r = await get(x.adminAll, report, query); return [r.status, r.body.code]; }));
      const text = async (query: string) => JSON.stringify((await get(x.adminAll, "trial-balance", query)).body);
      const offsets: string[] = [];
      try {
        expect(await answers()).toEqual(narrowed.map(() => [200, undefined])); // masraf bayrağı kapalı: bugünkü davranış
        expect(await text(`caseId=${w.c.c6}`)).toContain("777.77"); // tutar raporda gerçekten var
        expenseFlag.on();
        expect(await answers()).toEqual(narrowed.map(() => [403, DENIED]));
        for (const [, query] of narrowed) expect(await text(query)).not.toContain("777.77");
        // Masrafı olmayan dosya, müvekkilin kendi (masrafsız) hesabı, aynı dosyanın masrafsız tarafı ve büro toplamı açık kalır.
        for (const query of [`caseId=${w.c.c1}`, `clientId=${client.both}`, `caseClientId=${link.bothC6}`, ""]) expect([query, (await get(x.adminAll, "trial-balance", query)).status]).toEqual([query, 200]);
        // Dosya kapsamı önce gelir: görünmeyen dosyada masrafın varlığı söylenmez.
        expectHiddenResponse(await get(x.adminResp, "trial-balance", `caseId=${w.c.c6}`), CASE_NOT_FOUND, [w.c.c6, DENIED]);

        // Çapraz mahsup: c1 alacağından c6'daki gizli masrafa. Tutar c1'in yevmiye satırında durur.
        const crossExpense = await request(w.c.c6, client.both, 555.55);
        const offset = await db.clientOffset.create({
          data: { tenantId: w.tA, clientId: client.both, amount: 555.55, currency: "TRY", kind: "APPLY", payableCaseId: w.c.c1, payableCaseClientId: link.bothC1, expenseCaseId: w.c.c6, expenseRequestId: crossExpense.id, idempotencyKey: `y82-${randomUUID()}`, createdById: x.chief } as never,
        });
        offsets.push(offset.id);
        journal.push(await entry("CLIENT_OFFSET", "CLIENT_OFFSET_APPLIED", 555.55, { caseId: w.c.c1, clientId: client.both, caseClientId: link.bothC1, offsetId: offset.id }));
        const crossed: Array<[Report, string]> = [["trial-balance", `caseId=${w.c.c1}&sourceType=CLIENT_OFFSET`], ["trial-balance", `caseClientId=${link.bothC1}`]];
        expect(await answers(crossed)).toEqual(crossed.map(() => [403, DENIED]));
        for (const [, query] of crossed) expect(await text(query)).not.toContain("555.55");
        expect((await get(x.adminAll, "trial-balance", `caseClientId=${link.one}`)).status).toBe(200); // aynı dosyanın mahsupsuz tarafı

        await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: x.adminAll, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });
        expect(await answers([...narrowed, ...crossed])).toEqual([...narrowed, ...crossed].map(() => [200, undefined]));
        expect(await text(crossed[0][1])).toContain("555.55");
      } finally {
        expenseFlag.off();
        await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, subjectUserId: x.adminAll, permissionKey: EXPENSE_VIEW_ALL_KEY } });
        await db.accountingJournalEntry.deleteMany({ where: { id: { in: journal.map((row) => row.id) } } });
        await db.clientOffset.deleteMany({ where: { id: { in: offsets } } });
        await db.expenseRequest.deleteMany({ where: { tenantId: w.tA, createdById: x.chief } });
      }
    });

    it("Y-84 (owner kararı 19-A): dosya / müvekkil taşımayan her süzgeç de masraf görme yetkisi ister; süzgeçsiz büro toplamı açık kalır", async () => {
      const DENIED = "EXPENSE_VIEW_SCOPE_JOURNAL_REPORT";
      const expense = await db.expenseRequest.create({
        data: { tenantId: w.tA, caseId: w.c.c6, clientId: client.hidden, createdById: x.chief, totalAmount: 777.77, paidTotal: 0, currency: "TRY", status: "SENT", expenseApprovalStatus: "APPROVED" } as never,
      });
      const journal = await db.accountingJournalEntry.create({
        data: {
          tenantId: w.tA, currency: "TRY", entryType: "EXPENSE_REQUEST_RECORDED", sourceType: "EXPENSE_REQUEST", sourceId: expense.id, sourceAction: "Y84", idempotencyKey: `y84-${randomUUID()}`,
          postedAt: new Date("2026-03-10T09:00:00.000Z"),
          lines: { create: [{ tenantId: w.tA, lineNo: 1, accountCode: "CLIENT_EXPENSE_RECEIVABLE", direction: "DEBIT", amount: 777.77, currency: "TRY", caseId: w.c.c6, clientId: client.hidden, expenseRequestId: expense.id }] },
        } as never,
      });
      const day = "postedFrom=2026-03-10T00:00:00.000Z&postedTo=2026-03-10T23:59:59.999Z";
      const statement = `statementType=CLIENT_CASE_STATEMENT&dateBasis=postedAt&from=2026-03-01&to=2026-03-31&currency=TRY&caseId=${w.c.c6}&clientId=${client.hidden}`;
      const narrowed: Array<[string, string]> = [
        ...["sourceType=EXPENSE_REQUEST", "entryType=EXPENSE_REQUEST_RECORDED", "accountCode=CLIENT_EXPENSE_RECEIVABLE", "sourceAction=Y84", "currency=TRY", day,
          "postedFrom=2026-03-10T00:00:00.000Z", "postedTo=2026-03-10T23:59:59.999Z"].map((query): [string, string] => ["trial-balance", query]),
        ["cutover-readiness", day], ["cutover-readiness", "currency=TRY"],
      ];
      const answers = () => Promise.all(narrowed.map(async ([report, query]) => { const r = await http.get(x.adminAll, `/accounting-journal/${report}?${query}`); return [report, query, r.status, r.body.code]; }));
      const open = narrowed.map(([report, query]) => [report, query, 200, undefined]);
      const officeTotals = async () => (await Promise.all((["trial-balance", "cutover-readiness"] as const).map((report) => get(x.adminAll, report)))).map((r) => r.status);
      try {
        expect(await answers()).toEqual(open); // masraf bayrağı kapalı: bugünkü davranış
        expect(JSON.stringify((await get(x.adminAll, "trial-balance", "sourceType=EXPENSE_REQUEST")).body)).toContain("777.77"); // tek masrafa gerçekten iniliyor
        expenseFlag.on();
        expect(await answers()).toEqual(narrowed.map(([report, query]) => [report, query, 403, DENIED]));
        expect(await officeTotals()).toEqual([200, 200]);
        // Muhasebe Defteri paneli yalnız müvekkil borcu satırlarını döndürür: mahsup edilmemiş gizli masraf orada satır üretmez, panel açık kalır.
        const panel = await http.get(x.adminAll, `/accounting-journal/financial-statements?${statement}`);
        expect({ status: panel.status, movements: panel.body.movements }).toEqual({ status: 200, movements: [] });
        await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: x.adminAll, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });
        expect(await answers()).toEqual(open);
      } finally {
        expenseFlag.off();
        await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, subjectUserId: x.adminAll, permissionKey: EXPENSE_VIEW_ALL_KEY } });
        await db.accountingJournalEntry.delete({ where: { id: journal.id } });
        await db.expenseRequest.delete({ where: { id: expense.id } });
      }
    });

    it("Y-84 — Muhasebe Defteri paneli: masraf mahsubu ekstreye giriyorsa ve masraf gizliyse 403; girmiyorsa açık; satır hiçbir zaman sessizce düşmez", async () => {
      const DENIED = "EXPENSE_VIEW_SCOPE_JOURNAL_REPORT";
      const offsets: string[] = [];
      const expenses: string[] = [];
      const entries: string[] = [];
      /** c1 alacağından c6'daki masrafa mahsup; tutar c1'in müvekkil borcu satırında durur. */
      const offset = async (amount: number, postedAt: string, createdById: string, currency = "TRY", reverses?: string) => {
        const expense = await db.expenseRequest.create({
          data: { tenantId: w.tA, caseId: w.c.c6, clientId: client.both, createdById, totalAmount: amount, paidTotal: 0, currency, status: "SENT", expenseApprovalStatus: "APPROVED" } as never,
        });
        expenses.push(expense.id);
        const row = await db.clientOffset.create({
          data: {
            tenantId: w.tA, clientId: client.both, amount, currency, kind: reverses ? "REVERSAL" : "APPLY", payableCaseId: w.c.c1, payableCaseClientId: link.bothC1, expenseCaseId: w.c.c6,
            expenseRequestId: reverses ? (await db.clientOffset.findUniqueOrThrow({ where: { id: reverses } })).expenseRequestId : expense.id,
            ...(reverses ? { reversesOffsetId: reverses } : {}), idempotencyKey: `y84-${randomUUID()}`, createdById: x.chief,
          } as never,
        });
        offsets.push(row.id);
        entries.push((await db.accountingJournalEntry.create({
          data: {
            tenantId: w.tA, currency, entryType: reverses ? "CLIENT_OFFSET_REVERSED" : "CLIENT_OFFSET_APPLIED", sourceType: "CLIENT_OFFSET", sourceId: row.id, sourceAction: reverses ? "reversal" : "apply",
            idempotencyKey: `y84-${randomUUID()}`, postedAt: new Date(postedAt),
            lines: { create: [
              { tenantId: w.tA, lineNo: 1, accountCode: "CLIENT_PAYABLE", direction: reverses ? "CREDIT" : "DEBIT", amount, currency, caseId: w.c.c1, clientId: client.both, caseClientId: link.bothC1, offsetId: row.id },
              { tenantId: w.tA, lineNo: 2, accountCode: "CLIENT_EXPENSE_RECEIVABLE", direction: reverses ? "DEBIT" : "CREDIT", amount, currency, caseId: w.c.c6, clientId: client.both, offsetId: row.id, expenseRequestId: expense.id },
            ] },
          } as never,
        })).id);
        return row.id;
      };
      const panel = async (from: string, to: string, currency = "TRY") => {
        const r = await http.get(x.adminAll, `/accounting-journal/financial-statements?statementType=CLIENT_CASE_STATEMENT&dateBasis=postedAt&from=${from}&to=${to}&currency=${currency}&caseId=${w.c.c1}&clientId=${client.both}`);
        return { status: r.status, code: r.body.code, amounts: r.body.movements?.map((m: { amount: string }) => m.amount), opening: r.body.opening?.amount, leaked: JSON.stringify(r.body).includes("555.55") };
      };
      const hidden = { status: 403, code: DENIED, amounts: undefined, opening: undefined, leaked: false };
      const open = (amounts: string[], opening = "0.00") => ({ status: 200, code: undefined, amounts, opening, leaked: false });
      try {
        await offset(111.11, "2026-04-05T09:00:00.000Z", x.adminAll); // aktörün kendi masrafı: görünür
        expenseFlag.on();
        expect(await panel("2026-04-01", "2026-04-30")).toEqual(open(["111.11"]));

        const secret = await offset(555.55, "2026-05-05T09:00:00.000Z", x.chief); // aktöre görünmeyen masraf
        await offset(555.55, "2026-05-05T09:00:00.000Z", x.chief, "USD");
        expect(await panel("2026-04-01", "2026-04-30")).toEqual(open(["111.11"])); // mahsup dönemden sonra: ekstrede yok
        expect(await panel("2026-05-01", "2026-05-31")).toEqual(hidden); // hareket satırı
        expect(await panel("2026-06-01", "2026-06-30")).toEqual(hidden); // açılışa devreden tutar
        expect(await panel("2026-05-01", "2026-05-31", "EUR")).toEqual(open([])); // başka para birimi

        await offset(555.55, "2026-06-05T09:00:00.000Z", x.chief, "TRY", secret);
        expect(await panel("2026-06-01", "2026-06-30")).toEqual(hidden); // iptal satırı da masrafın tutarını taşır
        expect(await panel("2026-07-01", "2026-07-31")).toEqual(open([], "-111.11")); // iptal edilmiş mahsup açılışta iz bırakmaz

        await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: x.adminAll, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });
        expect(await panel("2026-05-01", "2026-05-31")).toEqual({ ...open(["555.55"], "-111.11"), leaked: true });
      } finally {
        expenseFlag.off();
        await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, subjectUserId: x.adminAll, permissionKey: EXPENSE_VIEW_ALL_KEY } });
        await db.accountingJournalEntry.deleteMany({ where: { id: { in: entries } } });
        await db.clientOffset.deleteMany({ where: { id: { in: offsets } } });
        await db.expenseRequest.deleteMany({ where: { id: { in: expenses } } });
      }
    });
  });
});
