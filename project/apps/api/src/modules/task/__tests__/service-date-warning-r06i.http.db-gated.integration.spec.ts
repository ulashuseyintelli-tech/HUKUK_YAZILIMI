// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { createServiceDayWorld, utcDay } from "../../../../test/service-day-world";
import { withSingleConnectionApp } from "../../../../test/single-connection-app";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { TebligatModule } from "../../tebligat/tebligat.module";
import { TaskModule } from "../task.module";

/**
 * Owner talimatı 31.12.2026, S35-A — tebliğ günü düzeltilince aynı dosyanın açık ve vadeli görevlerine uyarı yazılır; görevin vadesi taşınmaz.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Service date warnings (R06i) require TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("S35-A — tebliğ günü düzelince görev uyarısı", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", w.u.link).send(body);
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule, TaskModule]);
    w = await createScopeWorld(db, "gorevuyari");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  type W = Awaited<ReturnType<typeof createServiceDayWorld>>;
  const reason = "Mazbata okundu";
  const setup = async () => {
    const t = await createServiceDayWorld(db, app, w);
    const id = await t.send();
    expect((await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-12-15" })).status).toBe(201);
    return { t, id };
  };
  const task = (t: W, over: object = {}) =>
    db.task.create({ data: { tenantId: w.tA, caseId: t.caseId, title: "Sentetik haciz talebi", status: "PENDING", dueDate: utcDay("2026-12-23"), assigneeId: w.u.link, createdById: w.u.link, ...over } as never });
  const warnings = (taskId: string) => db.taskServiceDateWarning.findMany({ where: { taskId }, orderBy: { createdAt: "asc" } });
  const read = async (id: string, user = w.u.link) => (await http.get(user, `/tasks/${id}`)).body;

  it("vadesi olan bağlı görev uyarılır, vadesi değişmez; ilgisiz görevlere yazılmaz", async () => {
    const { t, id } = await setup();
    const other = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: "Sentetik öteki borçlu" } });
    const linked = await task(t);
    const own = await task(t, { debtorId: t.debtorId, status: "IN_PROGRESS" });
    const unrelated = [
      await task(t, { debtorId: other.id }), await task(t, { dueDate: null }), await task(t, { status: "COMPLETED" }), await task(t, { status: "CANCELLED" }),
      await task(t, { dueDate: utcDay("2026-12-01") }), await task(t, { caseId: w.c.c4 }),
    ];
    const { status, body } = await t.correct(id, { deliveredDate: "2026-12-14", reason });
    expect([status, body.message]).toEqual([201, expect.stringContaining("2 açık görevin vadesi değişmedi")]);
    for (const row of [linked, own]) {
      expect(await warnings(row.id)).toMatchObject([{ tebligatId: id, previousDay: utcDay("2026-12-15"), newDay: utcDay("2026-12-14"), resolvedAt: null, createdById: w.u.link }]);
      expect(await db.task.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ dueDate: row.dueDate, title: row.title, status: row.status });
    }
    for (const row of unrelated) expect(await warnings(row.id)).toEqual([]);
    const card = await read(linked.id);
    expect(card.serviceDateWarnings).toEqual([{ id: expect.any(String), text: "Tebliğ günü düzeltildi: 15.12.2026 yerine 14.12.2026. Bu görevin vadesi değişmedi; kontrol edin." }]);
    const listed = (await http.get(w.u.link, `/tasks?caseId=${t.caseId}`)).body.data.find((row: { id: string }) => row.id === linked.id);
    expect(listed.serviceDateWarnings).toEqual(card.serviceDateWarnings);
    const alerts = (await http.get(w.u.link, "/tasks/review-alerts")).body.serviceDate;
    expect(alerts.filter((row: { id: string }) => [linked.id, own.id].includes(row.id))).toHaveLength(2);
  });

  it("posta sonucu yeniden girilince gün değişirse de uyarı yazılır; ilk sonuç uyarı üretmez", async () => {
    const t = await createServiceDayWorld(db, app, w);
    const id = await t.send();
    const row = await task(t);
    await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-12-15" });
    expect(await warnings(row.id)).toEqual([]);
    const { status, body } = await t.result(id, { pttResult: "TASINMIS", pttResultDate: "2026-12-15", pttResultNote: reason });
    expect([status, body.message]).toEqual([201, expect.stringContaining("1 açık görevin vadesi değişmedi")]);
    expect((await read(row.id)).serviceDateWarnings).toEqual([{ id: expect.any(String), text: "Tebliğ günü değişti: 15.12.2026 günü artık geçerli değil, yeni gün yazılmadı. Bu görevin vadesi değişmedi; kontrol edin." }]);
  });

  it("gönderim günü tebliğ gününü geçersiz kılınca uyarı yazılır, düzelince düşer (D05-09)", async () => {
    const { t, id } = await setup();
    const row = await task(t);
    const sentAt = async (day: string) => expect((await put( `/tebligat/${id}`, { sentAt: day })).status).toBe(200);
    await sentAt("2026-12-20");
    expect(await warnings(row.id)).toMatchObject([{ tebligatId: id, previousDay: utcDay("2026-12-15"), newDay: null, createdById: w.u.link }]);
    expect((await read(row.id)).serviceDateWarnings).toEqual([{ id: expect.any(String), text: expect.stringContaining("15.12.2026 günü artık geçerli değil") }]);
    await sentAt("2026-12-10");
    expect((await warnings(row.id)).map((x) => x.resolution)).toEqual(["REVERTED"]);
  });

  it("adres kararı TK 21/2 tebliğinin gününü düşürünce uyarı yazılır, karar dönünce düşer (D05-09)", async () => {
    const t = await createServiceDayWorld(db, app, w);
    await t.assignLawyer();
    const id = await t.send(t.toMernis);
    expect((await t.result(id, { pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: "2026-12-14", ilanDate: "2026-12-14" })).status).toBe(201);
    const row = await task(t);
    const decide = async (tk21_2Eligibility: string) => {
      const address = await db.debtorAddress.findFirstOrThrow({ where: { debtorId: t.debtorId, type: "MERNIS" } });
      expect((await put( `/addresses/${address.id}/eligibility`, { expectedUpdatedAt: address.updatedAt.toISOString(), basis: "Sentetik karar", tk21_2Eligibility })).status).toBe(200);
    };
    await decide("NOT_APPLICABLE");
    expect(await warnings(row.id)).toMatchObject([{ tebligatId: id, newDay: null, resolvedAt: null, createdById: w.u.link }]);
    await decide("APPLICABLE");
    expect((await warnings(row.id)).map((x) => x.resolution)).toEqual(["REVERTED"]);
  });

  it("süreyi yenileyen yazımlar tek bağlantıyla da tamamlanır: gönderim günü, adres kararı, tarih düzeltmesi, posta sonucu (D05-Y2)", async () => {
    const { t, id } = await setup();
    const fresh = await t.send();
    const mernis = await createServiceDayWorld(db, app, w);
    await mernis.assignLawyer();
    const muhtar = await mernis.send(mernis.toMernis);
    expect((await mernis.result(muhtar, { pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: "2026-12-14", ilanDate: "2026-12-14" })).status).toBe(201);
    const wide = app;
    await withSingleConnectionApp(() => buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule, TaskModule]), async (narrow) => {
      app = narrow;
      try {
        for (const sentAt of ["2026-12-20", "2026-12-10"]) expect([sentAt, (await put(`/tebligat/${id}`, { sentAt })).status]).toEqual([sentAt, 200]);
        for (const tk21_2Eligibility of ["NOT_APPLICABLE", "APPLICABLE"]) {
          const address = await db.debtorAddress.findFirstOrThrow({ where: { debtorId: mernis.debtorId, type: "MERNIS" } });
          const res = await put(`/addresses/${address.id}/eligibility`, { expectedUpdatedAt: address.updatedAt.toISOString(), basis: "Sentetik karar", tk21_2Eligibility });
          expect([tk21_2Eligibility, res.status]).toEqual([tk21_2Eligibility, 200]);
        }
        expect((await t.correct(id, { deliveredDate: "2026-12-14", reason })).status).toBe(201);
        expect((await t.result(fresh, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-12-16" })).status).toBe(201);
      } finally {
        app = wide;
      }
    });
  });

  it("ikinci düzeltme tek uyarı bırakır; ilk güne dönülürse uyarı düşer", async () => {
    const { t, id } = await setup();
    const row = await task(t);
    await t.correct(id, { deliveredDate: "2026-12-14", reason });
    await t.correct(id, { deliveredDate: "2026-12-11", reason });
    expect((await read(row.id)).serviceDateWarnings).toEqual([{ id: expect.any(String), text: expect.stringContaining("15.12.2026 yerine 11.12.2026") }]);
    await t.correct(id, { deliveredDate: "2026-12-15", reason });
    expect((await read(row.id)).serviceDateWarnings).toBeUndefined();
    expect((await warnings(row.id)).map((x) => x.resolution)).toEqual(["REPLACED", "REVERTED"]);
  });

  it("kontrol ettim denince ya da vade değişince uyarı kalkar; görülmeyen yeni uyarı kapanmaz", async () => {
    const { t, id } = await setup();
    const row = await task(t);
    await t.correct(id, { deliveredDate: "2026-12-14", reason });
    const [seen] = (await read(row.id)).serviceDateWarnings;
    await t.correct(id, { deliveredDate: "2026-12-11", reason });
    const stale = await http.post(w.u.link, `/tasks/${row.id}/service-date-warnings/seen`, { warningIds: [seen.id] });
    expect([stale.status, stale.body.serviceDateWarnings]).toEqual([201, [expect.objectContaining({ text: expect.stringContaining("11.12.2026") })]]);
    const [fresh] = stale.body.serviceDateWarnings;
    const done = await http.post(w.u.link, `/tasks/${row.id}/service-date-warnings/seen`, { warningIds: [fresh.id] });
    expect([done.status, done.body.serviceDateWarnings]).toEqual([201, []]);
    expect((await warnings(row.id)).at(-1)).toMatchObject({ resolution: "SEEN", resolvedById: w.u.link });
    expect(await db.auditLog.count({ where: { tenantId: w.tA, entityId: row.id, action: "TASK_SERVICE_DATE_WARNING_SEEN" } })).toBe(1);

    const moved = await task(t);
    await t.correct(id, { deliveredDate: "2026-12-10", reason });
    expect((await read(moved.id)).serviceDateWarnings).toHaveLength(1);
    await db.task.update({ where: { id: moved.id }, data: { dueDate: utcDay("2026-12-18") } });
    expect((await read(moved.id)).serviceDateWarnings).toBeUndefined();
  });

  it("öteki büro ve boş istek uyarıyı kapatamaz", async () => {
    const { t, id } = await setup();
    const row = await task(t);
    await t.correct(id, { deliveredDate: "2026-12-14", reason });
    const [open] = await warnings(row.id);
    expect((await http.post(w.v.allow, `/tasks/${row.id}/service-date-warnings/seen`, { warningIds: [open.id] })).status).toBe(404);
    expect((await http.post(w.u.link, `/tasks/${row.id}/service-date-warnings/seen`, { warningIds: [] })).status).toBe(400);
    expect((await http.post(w.u.viewer, `/tasks/${row.id}/service-date-warnings/seen`, { warningIds: [open.id] })).status).toBe(403);
    expect((await warnings(row.id))[0].resolvedAt).toBeNull();
  });
});
