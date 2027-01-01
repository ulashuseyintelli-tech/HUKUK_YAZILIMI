// Dosya / tahsilat modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { CASE_NOT_FOUND, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag } from "../../../../test/p3-scope-world";
import { INTEREST_FREE } from "../../../../test/interest-claim-seeds";
import { bindScopeWorldClients } from "../../../../test/scope-world-finance";
import { grantClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AutomationModule } from "../../automation/automation.module";
import { CalendarModule } from "../../calendar/calendar.module";
import { CaseStatusModule } from "../../case-status/case-status.module";
import { CollectionModule } from "../../collection/collection.module";
import { RiskModule } from "../../risk/risk.module";
import { SummaryEngineModule } from "../../summary-engine/summary-engine.module";
import { CaseModule } from "../case.module";
import { officeFingerprint } from "./office-fingerprint";

/**
 * K-EK-09 (owner kararı FINAL R03 §3, 23.12.2026) — YAZMA daima dosya kapsamı + işlem yetkisi ister.
 *
 * Önceki kural (F02 P3, 09.11.2026) yalnız OKUMAYI kapatmıştı: dosyayı göremeyen kullanıcı aynı dosyaya not ekleyebiliyor,
 * statüsünü değiştirebiliyor, boş gövdeli `PUT /cases/:id` ile içeriğini okuyabiliyordu (F10 S02 / S03). Bu takım çekirdek
 * modüllerin dosyaya bağlı yazma uçlarını gerçek HTTP + tek kullanımlık PostgreSQL ile ölçer:
 *  - bayrak (`OFFICE_CASE_VIEW_SCOPE_ENABLED`) kapalıyken bugünkü davranış aynen sürer;
 *  - bayrak açıkken kapsam dışı dosya, var olmayan dosya ve başka büronun dosyası AYNI 404'ü alır; iki büronun hiçbir
 *    tablosunda hiçbir satır eklenmez / değişmez / silinmez (denetim kaydı ve onay talebi dahil);
 *  - ADMIN rolü tek başına kapsam üretmez; ilişkili kullanıcı ve `office.cases.view_all` sahibi bugünkü sonucu alır;
 *  - kapsam İŞLEM YETKİSİNİN YERİNE GEÇMEZ: yalnız yöneticiye açık işlemde ilişkili USER 403, mali yazımda dosya ekibinde
 *    olmayan büro geneli izin sahibi 403, ilişkili VIEWER her yazmada 403 alır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Case write view scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const TARGET_KEYS = ["caseId", "fileNumber", "note", "noteId", "caseDebtorId", "caseLawyerId", "caseStaffId", "dueId", "claimItemId", "collectionId", "confirmedId", "eventId"] as const;
/** Tek bir yazma denemesinin hedefi: taze dosya ve onun alt nesneleri (yıkıcı işlem başka denemeyi etkilemez). */
type Target = Record<(typeof TARGET_KEYS)[number], string>;
type Hidden = { statusCode: number; message: string; error: string };
type WriteRoute = {
  name: string;
  verb: "post" | "put" | "patch" | "delete";
  path: (t: Target) => string;
  body?: (t: Target) => object;
  /** İşlem yetkisi olan, dosyayla ilişkili aktörün durumu (bayraktan bağımsız). */
  ok: number;
  /** Dosya ekibinde olmayan aktörün işlem yetkisi yoksa aldığı durum (mali yazım: 403); yoksa `ok`. */
  outsider?: number;
  /** Yalnız yönetici işlemi: ilişkili USER 403 alır. */
  adminOnly?: boolean;
  hidden?: Hidden;
  /** Alt nesne kimliği taşıyan rota: görünen dosyanın yolu başka dosyanın nesnesine açılmaz. */
  nested?: boolean;
};

const notFound = (message: string): Hidden => ({ statusCode: 404, message, error: "Not Found" });

describeDb("K-EK-09 — dosyaya bağlı yazma uçları (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag();
  const confirmSecret = scopeFlag("GUIDED_OPEN_CONFIRM_TOKEN_SECRET"); // teyit zarfı için koşuya özgü sentetik anahtar
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clients = { A: "", B: "" };
  let adminLink = "";
  let adminLawyer = "";
  const spare = {} as Record<string, { lawyer: string; staff: string; joinLawyer: string; joinStaff: string; debtor: string; user: string }>;
  let seq = 0;

  const send = (verb: WriteRoute["verb"], actor: string | null, path: string, body: object = {}) => {
    const req = request(app.getHttpServer())[verb](path);
    return (actor ? req.set("x-test-user-id", actor) : req).send(body);
  };
  const call = (r: WriteRoute, actor: string | null, t: Target) => send(r.verb, actor, r.path(t), r.body?.(t));

  /**
   * Taze dosya. Üyeli hedefte `link`, `viewer` ve ilişkili ADMIN dosyada mali düzenleme izinli avukattır; `noView` görüş izni
   * kapalı personeldir. `resp` (aynı büronun başka avukatı), `nobody`, `admin` ve `allow` dosya ekibinde DEĞİLDİR.
   */
  const target = async (options: { tenantId?: string; members?: boolean } = {}): Promise<Target> => {
    const tenantId = options.tenantId ?? w.tA;
    const n = ++seq;
    const s = spare[tenantId];
    const fileNumber = `EK09-${n}-${w.suffix}`;
    const note = `EK09-NOT-${n}-${w.suffix}`;
    const caseId = (await db.case.create({ data: { tenantId, fileNumber, type: "GENERAL_EXECUTION", clientId: tenantId === w.tA ? clients.A : clients.B } })).id;
    if (tenantId === w.tA && options.members !== false) {
      for (const lawyerId of [w.lawyer.link, w.lawyer.viewer, adminLawyer]) {
        const responsible = lawyerId === adminLawyer;
        await db.caseLawyer.create({ data: { caseId, lawyerId, casePermissions: { canEditFinance: true }, isResponsible: responsible, role: responsible ? "RESPONSIBLE" : "ASSIGNED" } });
      }
      await db.caseStaff.create({ data: { caseId, staffMemberId: w.staff.noView, roleOnCase: "KONTROL", canView: false } });
    }
    const caseLawyerId = (await db.caseLawyer.create({ data: { caseId, lawyerId: s.lawyer } })).id;
    const caseStaffId = (await db.caseStaff.create({ data: { caseId, staffMemberId: s.staff, roleOnCase: "KONTROL" } })).id;
    const noteId = (await db.caseLifecycle.create({ data: { caseId, stage: "INITIAL", action: "NOTE_ADDED", description: note } })).id;
    const caseDebtorId = (await db.caseDebtor.create({ data: { caseId, debtorId: s.debtor } })).id;
    const dueId = (await db.due.create({ data: { caseId, type: "NAFAKA", amount: 100, dueDate: new Date("2026-01-01T00:00:00Z") } as never })).id;
    const claimItemId = (await db.claimItem.create({ data: { tenantId, caseId, itemType: "PRINCIPAL", originalAmount: 1000, demandedAmount: 1000, amount: 1000, collectedAmount: 10, ...INTEREST_FREE } as never })).id; // soru 19-A: faizi belirsiz dosya kapatılamaz
    const collection = async (status: "PENDING" | "CONFIRMED") =>
      (await db.collection.create({ data: { tenantId, caseId, amount: 10, type: "BANK_TRANSFER", date: new Date("2026-01-02T00:00:00Z"), idempotencyKey: randomUUID(), status, description: note } as never })).id;
    const collectionId = await collection("PENDING");
    const confirmedId = await collection("CONFIRMED");
    // Soru 50-A / 49-A: mahsup kaydı olmayan ya da hiçbir kaleme sayılmayan tahsilat dosyayı kapattırmaz
    await db.ledgerEntry.create({ data: { tenantId, caseId, collectionId: confirmedId, entryType: "PAYMENT", status: "CONFIRMED", amount: 10, currency: "TRY", entryDate: new Date("2026-01-02T00:00:00Z"), allocations: { create: { claimItemId, amount: 10, allocationOrder: 1 } } } });
    const eventId = (await db.calendarEvent.create({ data: { tenantId, caseId, title: note, date: new Date("2027-01-02T00:00:00Z"), type: "DURUSMA", createdById: s.user } })).id;
    return { caseId, fileNumber, note, noteId, caseDebtorId, caseLawyerId, caseStaffId, dueId, claimItemId, collectionId, confirmedId, eventId };
  };
  const missing = () => Object.fromEntries(TARGET_KEYS.map((k) => [k, w.missing])) as Target;

  /** İki büronun bütün satırlarının özeti: istekten önce ve sonra eşitse hiçbir tabloya yazılmamıştır. */
  const fingerprint = officeFingerprint(() => db, () => [w.tA, w.tB]);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    process.env.GUIDED_OPEN_CONFIRM_TOKEN_SECRET = randomUUID();
    app = await buildScopeApp(() => db, [CaseModule, CaseStatusModule, CollectionModule, AutomationModule, CalendarModule, RiskModule, SummaryEngineModule]);
    w = await createScopeWorld(db, "ek09w");
    adminLink = (await db.user.create({ data: { tenantId: w.tA, email: `ek09w-admin-link-${w.suffix}@example.test`, name: "admin-link", surname: "P3", role: "ADMIN" } })).id;
    adminLawyer = (await db.lawyer.create({ data: { tenantId: w.tA, userId: adminLink, name: "Av", surname: "Yonetici", isActive: true } })).id;
    // Bu testin konusu dosya kapsamı ve işlem yetkisidir: ölçülen kişiler müvekkilin mali iznini taşır (soru 17-B, 61-A, 68-B). VIEWER taşımaz.
    const { admin, resp, link, noView, allow, nobody } = w.u;
    clients = await bindScopeWorldClients(db, w, [admin, resp, link, noView, allow, nobody, w.v.allow]);
    await grantClientFinance(db, w.tA, adminLink, clients.A);
    for (const tenantId of [w.tA, w.tB]) {
      await db.office.create({ data: { tenantId, name: `EK09-BURO-${tenantId}` } as never });
      const lawyer = async (surname: string) => (await db.lawyer.create({ data: { tenantId, name: "Av", surname, isActive: true } })).id;
      const staff = async (lastName: string) => (await db.staffMember.create({ data: { tenantId, firstName: "Per", lastName, staffType: "DIGER" } })).id;
      spare[tenantId] = {
        lawyer: await lawyer("Ekipte"),
        joinLawyer: await lawyer("Eklenecek"),
        staff: await staff("Ekipte"),
        joinStaff: await staff("Eklenecek"),
        debtor: (await db.debtor.create({ data: { tenantId, type: "COMPANY", name: `EK09-BORCLU-${tenantId}` } })).id,
        user: tenantId === w.tA ? w.u.admin : w.v.allow,
      };
    }
  });

  afterEach(() => flag.off());

  afterAll(async () => {
    flag.restore();
    confirmSecret.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      for (const remove of [
        () => db.officeApprovalRequest.deleteMany({ where }),
        () => db.calendarEvent.deleteMany({ where }),
        () => db.decisionLog.deleteMany({ where: { case: where } }),
        () => db.collection.deleteMany({ where }),
        () => db.claimItem.deleteMany({ where }),
        () => db.case.deleteMany({ where }),
        () => db.executionOffice.deleteMany({ where }),
        () => db.lookupRisk.deleteMany({ where }),
        () => db.debtor.deleteMany({ where }),
        () => db.office.deleteMany({ where }),
      ]) await remove().catch(() => undefined);
    });
    await db.$disconnect();
  });

  const finance = { ok: 201, outsider: 403 } as const;
  const receipt = () => ({ idempotencyKey: randomUUID(), amount: 5, type: "BANK_TRANSFER", channel: "BANKA", date: "2026-02-01" });
  const ROUTES: WriteRoute[] = [
    { name: "PUT /cases/:id (boş gövde)", verb: "put", path: (t) => `/cases/${t.caseId}`, ok: 200 },
    { name: "PUT /cases/:id", verb: "put", path: (t) => `/cases/${t.caseId}`, body: () => ({ notes: "EK09" }), ok: 200 },
    { name: "PATCH /cases/:id", verb: "patch", path: (t) => `/cases/${t.caseId}`, body: () => ({ isArchived: true }), ok: 200 },
    { name: "DELETE /cases/:id", verb: "delete", path: (t) => `/cases/${t.caseId}`, ok: 409, adminOnly: true },
    { name: "PATCH /cases/:id/responsible-person", verb: "patch", path: (t) => `/cases/${t.caseId}/responsible-person`, body: () => ({ responsibleLawyerId: spare[w.tA].lawyer }), ok: 200 },
    { name: "PATCH /cases/:id/legal-responsible-lawyer", verb: "patch", path: (t) => `/cases/${t.caseId}/legal-responsible-lawyer`, body: () => ({ lawyerId: spare[w.tA].lawyer, reason: "EK09" }), ok: 200, adminOnly: true },
    { name: "POST /cases/:id/notes", verb: "post", path: (t) => `/cases/${t.caseId}/notes`, body: () => ({ content: "EK09 yeni not" }), ok: 201 },
    { name: "DELETE /cases/:id/notes/:noteId", verb: "delete", path: (t) => `/cases/${t.caseId}/notes/${t.noteId}`, ok: 200, nested: true },
    { name: "PATCH /cases/:id/debtors/:caseDebtorId/notification", verb: "patch", path: (t) => `/cases/${t.caseId}/debtors/${t.caseDebtorId}/notification`, body: () => ({ notificationStatus: "HAZIRLANIYOR" }), ok: 200, nested: true },
    { name: "POST /cases/:id/lawyers", verb: "post", path: (t) => `/cases/${t.caseId}/lawyers`, body: () => ({ lawyerId: spare[w.tA].joinLawyer }), ok: 201, adminOnly: true },
    { name: "PATCH /cases/:id/lawyers/:caseLawyerId", verb: "patch", path: (t) => `/cases/${t.caseId}/lawyers/${t.caseLawyerId}`, body: () => ({ receiveNotifications: false }), ok: 200, nested: true },
    { name: "DELETE /cases/:id/lawyers/:caseLawyerId", verb: "delete", path: (t) => `/cases/${t.caseId}/lawyers/${t.caseLawyerId}`, ok: 200, adminOnly: true, nested: true },
    { name: "POST /cases/:id/staff", verb: "post", path: (t) => `/cases/${t.caseId}/staff`, body: () => ({ staffMemberId: spare[w.tA].joinStaff }), ok: 201, adminOnly: true },
    { name: "PATCH /cases/:id/staff/:caseStaffId", verb: "patch", path: (t) => `/cases/${t.caseId}/staff/${t.caseStaffId}`, body: () => ({ notes: "EK09" }), ok: 200, nested: true },
    { name: "DELETE /cases/:id/staff/:caseStaffId", verb: "delete", path: (t) => `/cases/${t.caseId}/staff/${t.caseStaffId}`, ok: 200, adminOnly: true, nested: true },
    { name: "POST /cases/:id/dues", verb: "post", path: (t) => `/cases/${t.caseId}/dues`, body: () => ({ type: "EXPENSE", amount: 5, dueDate: "2026-02-01" }), ...finance, ok: 202 },
    { name: "POST /cases/:id/dues/minimum-recovery", verb: "post", path: (t) => `/cases/${t.caseId}/dues/minimum-recovery`, body: (t) => ({ claimItemId: t.claimItemId, year: 2026 }), ...finance, ok: 400, nested: true },
    { name: "PATCH /cases/:id/dues/:dueId", verb: "patch", path: (t) => `/cases/${t.caseId}/dues/${t.dueId}`, body: () => ({ description: "EK09" }), ...finance, ok: 200, nested: true },
    // Dosyada tahsilat var: kalem kalıcı silinmez (owner kararı 27.12.2026, soru 68). Hareketsiz dosyadaki silme talebi: case-permanent-delete.
    { name: "DELETE /cases/:id/dues/:dueId", verb: "delete", path: (t) => `/cases/${t.caseId}/dues/${t.dueId}`, ...finance, ok: 409, nested: true },
    { name: "POST /cases/:id/collections", verb: "post", path: (t) => `/cases/${t.caseId}/collections`, body: receipt, ...finance },
    { name: "PATCH /cases/:id/collections/:collectionId", verb: "patch", path: (t) => `/cases/${t.caseId}/collections/${t.collectionId}`, body: () => ({ notes: "EK09" }), ok: 200, nested: true },
    { name: "POST /cases/:id/collections/:collectionId/cancel", verb: "post", path: (t) => `/cases/${t.caseId}/collections/${t.confirmedId}/cancel`, body: () => ({ reason: "EK09" }), ok: 201, nested: true },
    { name: "POST /cases/:id/collections/:collectionId/reentry", verb: "post", path: (t) => `/cases/${t.caseId}/collections/${t.confirmedId}/reentry`, body: () => ({ reason: "EK09" }), ...finance, ok: 409, nested: true },
    { name: "POST /cases/:id/collections/:collectionId/allocation/complete", verb: "post", path: (t) => `/cases/${t.caseId}/collections/${t.confirmedId}/allocation/complete`, body: (t) => ({ caseDebtorId: t.caseDebtorId }), ...finance, ok: 409, nested: true },
    { name: "DELETE /cases/:id/collections/:collectionId", verb: "delete", path: (t) => `/cases/${t.caseId}/collections/${t.collectionId}`, ok: 409, nested: true },
    { name: "POST /case-status/:caseId/change", verb: "post", path: (t) => `/case-status/${t.caseId}/change`, body: () => ({ status: "SULH", reason: "EK09" }), ok: 201 },
    { name: "POST /case-status/:caseId/change (mali kapanış talebi)", verb: "post", path: (t) => `/case-status/${t.caseId}/change`, body: () => ({ status: "HITAM", reason: "EK09" }), ok: 201 },
    { name: "POST /collections", verb: "post", path: () => `/collections`, body: (t) => ({ caseId: t.caseId, ...receipt() }), ...finance },
    { name: "PUT /collections/:id", verb: "put", path: (t) => `/collections/${t.collectionId}`, body: () => ({ notes: "EK09" }), ok: 200, hidden: notFound("Tahsilat bulunamadı") },
    { name: "POST /collections/:id/cancel", verb: "post", path: (t) => `/collections/${t.confirmedId}/cancel`, body: () => ({ cancelReason: "EK09" }), ok: 201, hidden: notFound("Tahsilat bulunamadı") },
    { name: "POST /automation/cases/:id/toggle-auto", verb: "post", path: (t) => `/automation/cases/${t.caseId}/toggle-auto`, body: () => ({ enabled: true }), ok: 201 },
    { name: "POST /automation/cases/:id/process", verb: "post", path: (t) => `/automation/cases/${t.caseId}/process`, ok: 201 },
    { name: "POST /risk/case/:caseId/analyze", verb: "post", path: (t) => `/risk/case/${t.caseId}/analyze`, ok: 201 },
    { name: "POST /summary-engine/case/:caseId/payment", verb: "post", path: (t) => `/summary-engine/case/${t.caseId}/payment`, body: () => ({ amount: 5 }), ok: 410 },
    { name: "PUT /summary-engine/claim-item/:id/demanded-amount", verb: "put", path: (t) => `/summary-engine/claim-item/${t.claimItemId}/demanded-amount`, body: () => ({ demandedAmount: 900 }), ...finance, ok: 200, hidden: notFound("Alacak kalemi bulunamadı") },
    { name: "POST /calendar/events (dosyalı)", verb: "post", path: () => `/calendar/events`, body: (t) => ({ title: "EK09", date: "2027-01-05", type: "DURUSMA", caseId: t.caseId }), ok: 201 },
    { name: "PUT /calendar/events/:id", verb: "put", path: (t) => `/calendar/events/${t.eventId}`, body: () => ({ title: "EK09 değişti" }), ok: 200, hidden: notFound("Etkinlik bulunamadı") },
    { name: "DELETE /calendar/events/:id", verb: "delete", path: (t) => `/calendar/events/${t.eventId}`, ok: 200, hidden: notFound("Etkinlik bulunamadı") },
  ];
  const named = ROUTES.map((r) => [r.name, r] as const);
  const outcome = (r: WriteRoute, res: request.Response) => [r.name, res.status, res.status >= 400 ? JSON.stringify(res.body).slice(0, 240) : ""];
  const expected = (r: WriteRoute, status: number) => [r.name, status, status >= 400 ? expect.any(String) : ""];

  describe("dosya kimlikli / nesne kimlikli yazmalar", () => {
    it.each(named)("%s: bayrak kapalı — bugünkü davranış aynen sürer (ilişkisiz aktör işleme ulaşır)", async (_n, r) => {
      const actor = r.adminOnly ? w.u.admin : w.u.nobody;
      expect(outcome(r, await call(r, actor, await target()))).toEqual(expected(r, r.outsider ?? r.ok));
    });

    it.each(named)("%s: bayrak açık — kapsam dışı, var olmayan ve başka büronun dosyası aynı 404; hiçbir satır yazılmaz", async (_n, r) => {
      const own = await target();
      const foreign = await target({ tenantId: w.tB });
      flag.on();
      const before = await fingerprint();
      for (const [actor, t] of [
        [w.u.nobody, own], // ilişkisiz kullanıcı
        [w.u.resp, own], // aynı büronun dosyada görevi olmayan avukatı
        [w.u.admin, own], // ADMIN rolü kapsam üretmez
        [w.u.noView, own], // dosya ekibinde ama görüş izni kapalı
        [w.u.nobody, missing()],
        [w.u.allow, foreign], // büro geneli izin başka büroyu açmaz
        [w.v.allow, own],
      ] as Array<[string, Target]>) {
        expectHiddenResponse(await call(r, actor, t), r.hidden ?? CASE_NOT_FOUND, [own.fileNumber, own.note, foreign.fileNumber, foreign.note]);
      }
      expect(await fingerprint()).toBe(before);
    });

    it.each(named)("%s: bayrak açık — ilişkili ve büro geneli izinli aktör bugünkü sonucu alır; işlem yetkisi ayrıca aranır", async (_n, r) => {
      flag.on();
      expect(outcome(r, await call(r, r.adminOnly ? adminLink : w.u.link, await target()))).toEqual(expected(r, r.ok));
      expect(outcome(r, await call(r, w.u.allow, await target()))).toEqual(expected(r, r.adminOnly ? 403 : (r.outsider ?? r.ok)));
      const denied = await target();
      expect([r.name, (await call(r, null, denied)).status]).toEqual([r.name, 401]);
      expect([r.name, (await call(r, w.u.viewer, denied)).status]).toEqual([r.name, 403]); // ilişkili VIEWER
      if (r.adminOnly) expect([r.name, (await call(r, w.u.link, denied)).status]).toEqual([r.name, 403]); // kapsam içi, yönetici değil
    });
  });

  it.each(named.filter(([, r]) => r.nested))("%s: görünen dosyanın yolu gizli dosyanın nesnesine açılmaz (404, satır yazılmaz)", async (_n, r) => {
    const own = await target();
    const hidden = await target({ members: false });
    flag.on();
    const before = await fingerprint();
    const res = await call(r, r.adminOnly ? adminLink : w.u.link, { ...hidden, caseId: own.caseId });
    expect([r.name, res.status]).toEqual([r.name, 404]);
    expect(JSON.stringify(res.body)).not.toContain(hidden.note);
    expect(await fingerprint()).toBe(before);
  });

  it("PUT /cases/:id: büroda kullanılan dosya numarası, dosya görünmese de 409 alır ve satır yazılmaz; başka büronun numarası engel değildir", async () => {
    const [own, hidden, foreign] = [await target(), await target({ members: false }), await target({ tenantId: w.tB })];
    const rename = (fileNumber: string, extra: object = {}) => send("put", w.u.link, `/cases/${own.caseId}`, { fileNumber, ...extra });
    flag.on();
    const before = await fingerprint();
    for (const extra of [{}, { status: "CLOSED" }]) { // ikinci gövde dosya kilidi altındaki yazma yolundan geçer
      const res = await rename(hidden.fileNumber, extra);
      expect([res.status, res.body]).toEqual([409, { statusCode: 409, message: `Bu dosya numarası (${hidden.fileNumber}) zaten kullanılıyor`, error: "Conflict" }]);
    }
    expect(await fingerprint()).toBe(before);
    for (const fileNumber of [foreign.fileNumber, own.fileNumber]) {
      expect((await rename(fileNumber)).status).toBe(200);
      expect((await db.case.findUniqueOrThrow({ where: { id: own.caseId } })).fileNumber).toBe(fileNumber);
    }
  });

  it("PUT /cases/:id: dosya düzenleme formunun gövdesi kaydedilir; icra dairesi büroya ait olmalı, UYAP kodu yeni daireyi izler", async () => {
    const own = await target();
    const office = async (tenantId: string, uyapCode: string | null) =>
      (await db.executionOffice.create({ data: { tenantId, name: "Sentetik İcra Dairesi", city: "Ankara", uyapCode } as never })).id;
    const [coded, uncoded, foreign] = [await office(w.tA, `U-${own.caseId}`), await office(w.tA, null), await office(w.tB, "U-B")];
    const row = () =>
      db.case.findUniqueOrThrow({
        where: { id: own.caseId },
        select: { fileNumber: true, executionPath: true, executionOfficeId: true, uyapBirimKodu: true, hasUyapWarning: true, notes: true },
      });
    const saved = await db.case.findUniqueOrThrow({ where: { id: own.caseId } });
    // cases/[id]/edit/page.tsx handleSubmit: alanların hepsi her kayıtta gider
    const save = (change: object) =>
      send("put", w.u.link, `/cases/${own.caseId}`, {
        fileNumber: own.fileNumber, executionFileNumber: null, type: saved.type, executionPath: "HACIZ", executionOfficeId: null,
        startDate: null, notes: "form", caseStatus: saved.caseStatus, ...change,
      });
    flag.on();
    expect((await save({})).status).toBe(200);
    expect(await row()).toMatchObject({ executionPath: "HACIZ", executionOfficeId: null, notes: "form" });
    expect((await save({ executionPath: "IFLAS", executionOfficeId: coded })).status).toBe(200);
    expect(await row()).toMatchObject({ executionPath: "IFLAS", executionOfficeId: coded, uyapBirimKodu: `U-${own.caseId}`, hasUyapWarning: false });

    // Daire değişmeden kaydetmek dosyanın elle girilmiş UYAP kodunu ezmez.
    await db.case.update({ where: { id: own.caseId }, data: { uyapBirimKodu: "ELLE" } });
    expect((await save({ executionPath: null, executionOfficeId: coded, notes: "yalnız not" })).status).toBe(200);
    expect(await row()).toMatchObject({ executionPath: "IFLAS", executionOfficeId: coded, uyapBirimKodu: "ELLE", notes: "yalnız not" });

    const before = await row();
    for (const change of [{ executionOfficeId: foreign }, { executionOfficeId: w.missing }, { executionPath: "YOK" }]) {
      expect([change, (await save({ ...change, notes: "yazılmamalı" })).status]).toEqual([change, 400]);
    }
    expect(await row()).toEqual(before);

    expect((await save({ executionOfficeId: uncoded })).status).toBe(200);
    expect(await row()).toMatchObject({ executionOfficeId: uncoded, uyapBirimKodu: null, hasUyapWarning: true });
    await db.case.update({ where: { id: own.caseId }, data: { executionOfficeId: null } }); // UYAP kodu taraması bu dosyayı saymasın
  });

  it("Y-67: PUT /cases/:id kayıtlı icra dairesini boş değerle sessizce geçmez: 400 + açık ileti, hiçbir alan yazılmaz; dairesi baştan boş dosya kaydedilir", async () => {
    const [withOffice, withoutOffice] = [await target(), await target()];
    const office = async (city: string) =>
      (await db.executionOffice.create({ data: { tenantId: w.tA, name: `${city} İcra Dairesi`, city, uyapCode: `U-${city}-${withOffice.caseId}` } as never })).id;
    const [ankara, izmir] = [await office("Ankara"), await office("İzmir")];
    await db.case.update({ where: { id: withOffice.caseId }, data: { executionOfficeId: ankara, uyapBirimKodu: "ESKI-KOD", notes: "eski" } });
    const row = (id: string) =>
      db.case.findUniqueOrThrow({ where: { id }, select: { executionOfficeId: true, uyapBirimKodu: true, notes: true, updatedAt: true } });
    const put = (id: string, body: object) => send("put", w.u.link, `/cases/${id}`, body);
    flag.on();

    const before = [await row(withOffice.caseId), await fingerprint()];
    for (const executionOfficeId of ["", null]) {
      const res = await put(withOffice.caseId, { executionOfficeId, notes: "yazılmamalı" });
      expect([executionOfficeId, res.status, res.body.code]).toEqual([executionOfficeId, 400, "CASE_EXECUTION_OFFICE_REQUIRED"]);
      expect(res.body.message).toBe("İcra dairesi boş bırakılamaz. İl değiştiyse yeni ile ait icra dairesini seçin.");
    }
    expect([await row(withOffice.caseId), await fingerprint()]).toEqual(before);

    // Daire hiç gönderilmezse öteki alanlar yazılır, daire kalır; yeni daire seçilirse yazılır.
    expect((await put(withOffice.caseId, { notes: "yalnız not" })).status).toBe(200);
    expect(await row(withOffice.caseId)).toMatchObject({ executionOfficeId: ankara, uyapBirimKodu: "ESKI-KOD", notes: "yalnız not" });
    expect((await put(withOffice.caseId, { executionOfficeId: izmir })).status).toBe(200);
    expect(await row(withOffice.caseId)).toMatchObject({ executionOfficeId: izmir, uyapBirimKodu: `U-İzmir-${withOffice.caseId}` });

    for (const executionOfficeId of ["", null]) {
      expect((await put(withoutOffice.caseId, { executionOfficeId, notes: `not ${executionOfficeId}` })).status).toBe(200);
      expect(await row(withoutOffice.caseId)).toMatchObject({ executionOfficeId: null, notes: `not ${executionOfficeId}` });
    }
    // Kapsam dışı kullanıcı dairenin dolu olup olmadığını öğrenemez.
    const hidden = await send("put", w.u.nobody, `/cases/${withOffice.caseId}`, { executionOfficeId: "" });
    expect([hidden.status, hidden.body.code]).toEqual([404, undefined]);
    await db.case.update({ where: { id: withOffice.caseId }, data: { executionOfficeId: null } }); // UYAP kodu taraması bu dosyayı saymasın
  });

  it("Y-71: PATCH /cases/:id daireyi değiştirince ya da kaldırınca eski dairenin UYAP kodu dosyada kalmaz; boş metin 400 alır", async () => {
    const own = await target();
    const office = async (tenantId: string, uyapCode: string | null) =>
      (await db.executionOffice.create({ data: { tenantId, name: "Sentetik İcra Dairesi", city: "Ankara", uyapCode } as never })).id;
    const [a, b, uncoded, foreign] = [await office(w.tA, `A-${own.caseId}`), await office(w.tA, `B-${own.caseId}`), await office(w.tA, null), await office(w.tB, "Y-B")];
    const row = () =>
      db.case.findUniqueOrThrow({
        where: { id: own.caseId },
        select: { executionOfficeId: true, uyapBirimKodu: true, hasUyapWarning: true, notes: true, showToClient: true },
      });
    const patch = (body: object) => send("patch", w.u.link, `/cases/${own.caseId}`, body);
    await db.case.update({ where: { id: own.caseId }, data: { executionOfficeId: a, uyapBirimKodu: "ELLE", hasUyapWarning: false, showToClient: false } });
    flag.on();

    // Aynı daire ya da daire taşımayan istek dosyanın elle girilmiş kodunu ezmez.
    expect((await patch({ executionOfficeId: a, notes: "aynı daire" })).status).toBe(200);
    expect((await patch({ notes: "yalnız not" })).status).toBe(200);
    expect(await row()).toMatchObject({ executionOfficeId: a, uyapBirimKodu: "ELLE", hasUyapWarning: false, notes: "yalnız not" });

    expect((await patch({ executionOfficeId: b })).status).toBe(200);
    expect(await row()).toMatchObject({ executionOfficeId: b, uyapBirimKodu: `B-${own.caseId}`, hasUyapWarning: false });
    const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: own.caseId, action: "CASE_FLAGS_UPDATE" }, orderBy: { createdAt: "desc" } });
    expect([audit.oldValues, audit.newValues]).toEqual([
      { executionOfficeId: a, uyapBirimKodu: "ELLE", hasUyapWarning: false },
      { executionOfficeId: b, uyapBirimKodu: `B-${own.caseId}`, hasUyapWarning: false },
    ]);

    expect((await patch({ executionOfficeId: uncoded })).status).toBe(200);
    expect(await row()).toMatchObject({ executionOfficeId: uncoded, uyapBirimKodu: null, hasUyapWarning: true });

    // Müvekkile gösterimi de taşıyan istek ayrı yazma yolundan geçer; kural aynıdır.
    expect((await patch({ executionOfficeId: a, showToClient: true })).status).toBe(200);
    expect(await row()).toMatchObject({ executionOfficeId: a, uyapBirimKodu: `A-${own.caseId}`, hasUyapWarning: false, showToClient: true });

    const before = [await row(), await fingerprint()];
    for (const executionOfficeId of ["", "  ", 5, foreign, w.missing]) {
      expect([executionOfficeId, (await patch({ executionOfficeId, notes: "yazılmamalı" })).status]).toEqual([executionOfficeId, 400]);
    }
    expect([await row(), await fingerprint()]).toEqual(before);

    expect((await patch({ executionOfficeId: null })).status).toBe(200);
    expect(await row()).toMatchObject({ executionOfficeId: null, uyapBirimKodu: null, hasUyapWarning: true });
  });

  it("onay jetonu dosya kapsamının yerine geçmez: kapsam dışına düşen avukatın teyitli tahsilatı 404 alır, satır yazılmaz", async () => {
    const t = await target();
    const body = { caseId: t.caseId, ...receipt() };
    const envelope = await send("post", w.u.resp, "/collections", body); // bayrak kapalı: dosya üyesi olmayan avukat teyit zarfı alır
    expect([envelope.status, envelope.body.outcome]).toEqual([201, "CONFIRM_REQUIRED"]);
    const confirmationToken = envelope.body.confirmation?.token;
    expect(typeof confirmationToken).toBe("string");
    flag.on();
    const before = await fingerprint();
    for (const path of ["/collections", `/cases/${t.caseId}/collections`]) {
      expectHiddenResponse(await send("post", w.u.resp, path, { ...body, confirmationToken }), CASE_NOT_FOUND, [t.fileNumber]);
    }
    expect(await fingerprint()).toBe(before);
  });

  it.each([["listede olmayan değer", "HAVALE"], ["metin olmayan değer", 5]])(
    "Y-28: POST /cases/:id/collections — geçersiz ödeme kanalı (%s) 400 ve açık ileti alır; hiçbir satır yazılmaz",
    async (_n, channel) => {
      const t = await target();
      const before = await fingerprint();
      const res = await send("post", w.u.link, `/cases/${t.caseId}/collections`, { ...receipt(), channel });
      expect([res.status, res.body.message]).toEqual([
        400,
        "Geçersiz ödeme kanalı. Geçerli değerler: NAKIT, BANKA, CEK, SENET, KREDI_KARTI, ICRA_DAIRESI, HACIZ, DIGER",
      ]);
      expect(await fingerprint()).toBe(before);
    },
  );

  describe("toplu dosya işlemleri", () => {
    const riskOf = async (ids: string[]) => (await db.case.findMany({ where: { id: { in: ids } }, orderBy: { fileNumber: "asc" }, select: { riskId: true } })).map((c) => c.riskId);
    const batch = (actor: string, caseIds: unknown, riskId: string) => send("post", actor, "/cases/batch-update", { caseIds, updates: { riskId } });
    const mkRisk = async () => (await db.lookupRisk.create({ data: { tenantId: w.tA, code: `R${++seq}-${w.suffix}`, name: "Sentetik" } })).id;

    it("POST /cases/batch-update: bayrak kapalı — bugünkü davranış aynen sürer (büronun dosyaları güncellenir, yabancı kimlik atlanır)", async () => {
      const [a, b, foreign] = [await target(), await target({ members: false }), await target({ tenantId: w.tB })];
      const risk = await mkRisk();
      const res = await batch(w.u.nobody, [a.caseId, b.caseId, foreign.caseId], risk);
      expect([res.status, res.body]).toEqual([201, { success: true, data: { updatedCount: 2 } }]);
      expect(await riskOf([a.caseId, b.caseId])).toEqual([risk, risk]);
      expect(await riskOf([foreign.caseId])).toEqual([null]);
    });

    it("POST /cases/batch-update: bayrak açık — listede görünmeyen tek dosya varsa tümü reddedilir (404) ve hiçbir dosya değişmez", async () => {
      const [a, b, hidden, foreign] = [await target(), await target(), await target({ members: false }), await target({ tenantId: w.tB })];
      const risk = await mkRisk();
      flag.on();
      const before = await fingerprint();
      for (const extra of [hidden.caseId, foreign.caseId, w.missing]) {
        expectHiddenResponse(await batch(w.u.link, [a.caseId, extra, b.caseId], risk), CASE_NOT_FOUND, [a.fileNumber, hidden.fileNumber, foreign.fileNumber]);
      }
      for (const actor of [w.u.nobody, w.u.admin]) expectHiddenResponse(await batch(actor, [a.caseId], risk), CASE_NOT_FOUND, [a.fileNumber]);
      expect(await fingerprint()).toBe(before);
      const own = await batch(w.u.link, [a.caseId, b.caseId], risk);
      expect([own.status, own.body.data]).toEqual([201, { updatedCount: 2 }]);
      const all = await batch(w.u.allow, [hidden.caseId, foreign.caseId], risk); // büro geneli izin: bugünkü davranış
      expect([all.status, all.body.data]).toEqual([201, { updatedCount: 1 }]);
      expect(await riskOf([a.caseId, b.caseId, hidden.caseId])).toEqual([risk, risk, risk]);
      expect(await riskOf([foreign.caseId])).toEqual([null]);
      expect((await batch(w.u.viewer, [a.caseId], risk)).status).toBe(403);
    });

    it.each([
      ["liste yok", undefined],
      ["liste değil", "x"],
      ["null eleman", [null]],
      ["boş kimlik", [""]],
      ["nesne eleman", [{ not: "x" }]],
    ])("POST /cases/batch-update: bozuk dosya listesi (%s) büronun bütün dosyalarına uygulanmaz — 400, bayraktan bağımsız", async (_n, caseIds) => {
      await target();
      const risk = await mkRisk();
      const before = await fingerprint();
      for (const enable of [flag.off, flag.on]) {
        enable();
        const res = await batch(w.u.allow, caseIds, risk);
        expect([res.status, res.body.message]).toEqual([400, "Güncellenecek dosyalar geçerli bir liste olarak gönderilmelidir. Dosyaları yeniden seçip tekrar deneyin."]);
      }
      expect(await fingerprint()).toBe(before);
    });

    it("POST /cases/fix-uyap-codes: bayrak açık — yalnız görünen dosyalar taranır ve düzeltilir; bayrak kapalı — büro geneli", async () => {
      const [own, hidden] = [await target(), await target({ members: false })];
      const executionOfficeId = (await db.executionOffice.create({ data: { tenantId: w.tA, name: "Sentetik İcra Dairesi", city: "Ankara", uyapCode: `U-${w.suffix}` } as never })).id;
      const reset = () => db.case.updateMany({ where: { id: { in: [own.caseId, hidden.caseId] } }, data: { executionOfficeId, uyapBirimKodu: null } });
      const codes = async () => (await db.case.findMany({ where: { id: { in: [own.caseId, hidden.caseId] } }, orderBy: { fileNumber: "asc" }, select: { uyapBirimKodu: true } })).map((c) => c.uyapBirimKodu);
      const code = `U-${w.suffix}`;
      const fix = (actor: string) => send("post", actor, "/cases/fix-uyap-codes");
      await reset();
      flag.on();
      for (const actor of [w.u.nobody, w.u.admin]) expect((await fix(actor)).body.data).toMatchObject({ totalChecked: 0, fixedCount: 0 });
      expect(await codes()).toEqual([null, null]);
      expect((await fix(w.u.link)).body.data).toMatchObject({ totalChecked: 1, fixedCount: 1 });
      expect(await codes()).toEqual([code, null]);
      expect((await fix(w.u.allow)).body.data).toMatchObject({ totalChecked: 1, fixedCount: 1 });
      expect(await codes()).toEqual([code, code]);
      await reset();
      flag.off();
      expect((await fix(w.u.nobody)).body.data).toMatchObject({ totalChecked: 2, fixedCount: 2 });
    });
  });

  describe("takvim kaydı", () => {
    it("dosyasız kayıt mevcut yetkisinde kalır: ilişkisiz kullanıcı ekler, değiştirir, siler (bayrak açık)", async () => {
      flag.on();
      const created = await send("post", w.u.nobody, "/calendar/events", { title: "Dosyasız", date: "2027-02-01", type: "HATIRLATICI" });
      expect([created.status, created.body.caseId]).toEqual([201, null]);
      const updated = await send("put", w.u.nobody, `/calendar/events/${created.body.id}`, { isCompleted: true });
      expect([updated.status, updated.body.isCompleted]).toEqual([200, true]);
      expect((await send("delete", w.u.nobody, `/calendar/events/${created.body.id}`)).status).toBe(200);
    });

    it("düzenleme gövdesi kaydın dosyasını, bürosunu ya da oluşturanını değiştiremez (bayraktan bağımsız)", async () => {
      const [own, hidden] = [await target(), await target({ members: false })];
      for (const enable of [flag.off, flag.on]) {
        enable();
        const res = await send("put", w.u.link, `/calendar/events/${own.eventId}`, { title: "Yeni", caseId: hidden.caseId, tenantId: w.tB, createdById: w.u.link, id: w.missing });
        expect(res.status).toBe(200);
        expect(await db.calendarEvent.findUnique({ where: { id: own.eventId }, select: { title: true, caseId: true, tenantId: true, createdById: true } })).toEqual({
          title: "Yeni",
          caseId: own.caseId,
          tenantId: w.tA,
          createdById: w.u.admin,
        });
      }
    });

    it("kaydı kendisi eklemiş olmak gizli dosyanın kaydına yazma vermez (okuma ile aynı kural)", async () => {
      const t = await target({ members: false });
      const event = await db.calendarEvent.create({ data: { tenantId: w.tA, caseId: t.caseId, title: t.note, date: new Date("2027-03-01T00:00:00Z"), type: "DIGER", createdById: w.u.nobody } });
      flag.on();
      const before = await fingerprint();
      expectHiddenResponse(await send("put", w.u.nobody, `/calendar/events/${event.id}`, { title: "x" }), notFound("Etkinlik bulunamadı"), [t.note]);
      expectHiddenResponse(await send("delete", w.u.nobody, `/calendar/events/${event.id}`), notFound("Etkinlik bulunamadı"), [t.note]);
      expect(await fingerprint()).toBe(before);
    });
  });
});
