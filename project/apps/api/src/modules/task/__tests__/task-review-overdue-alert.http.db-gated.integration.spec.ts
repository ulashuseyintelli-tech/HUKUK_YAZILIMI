// TaskModule grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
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
import { CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { CaseTaskEscalationService } from "../../escalation/case-task-escalation.service";
import { TaskModule } from "../task.module";
import { readOfficeCalendar } from "../../greeting/office-calendar-rows";
import { officeCalendarContent, officeCalendarSubject } from "../../owner-confirmation/calendar-review";
import { contentHash } from "../../owner-confirmation/confirmation-record";
import { TaskService } from "../task.service";
import { TASK_VIEW_SCOPE_FLAG } from "../task-view-scope";
import { proveTestIdentities } from "../../office-approval/__tests__/synthetic-tckn.fixture";

/**
 * Owner kararı 1-A (24.12.2026): kontrole gönderilen iş iki iş günü bakılmazsa kontrolcünün kendisine uygulama içi uyarı.
 * Aynı bekleyiş için tek uyarı; yeniden kontrole gönderilince yenisi. E-posta / SMS yok. Gerçek HTTP + PostgreSQL.
 * R06 / S28: uyarı ekran okurken hesaplanır; zamanlayıcıya ve görev yükseltme ayarına bağlı değildir. Zamanlayıcı yalnız iz yazar.
 * Tarihler sabittir ve okuma anı `clock` ile verilir: 16.11.2026 Pazartesi 14:00 TSİ gönderildi → Çarşamba biterken (19.11 00:00 TSİ) iki iş günü doldu.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Overdue review alert spec requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;
const SUBMITTED = new Date("2026-11-16T14:00:00+03:00");
const NOT_YET = new Date("2026-11-18T23:59:00+03:00");
const DUE = new Date("2026-11-19T00:00:00+03:00");

describeDb("1-A — bakılmayan kontrol uyarısı", () => {
  jest.setTimeout(300_000);
  const taskFlag = scopeFlag(TASK_VIEW_SCOPE_FLAG);
  const caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-1a-${suffix}`;
  const otherTenant = `test-1a-b-${suffix}`;
  let db: PrismaClient;
  let app: INestApplication;
  const u = { admin: "", creator: "", doer: "", doerAdmin: "", viewer: "", other: "" };
  let clock = DUE;
  const notifier = { sendEmail: jest.fn(), sendSms: jest.fn() };
  const engine = () => new CaseTaskEscalationService(db as never, notifier as never, { report: jest.fn() } as never);
  const send = (verb: "get" | "post" | "put", actor: string, path: string, body?: object) => {
    const req = request(app.getHttpServer())[verb](path).set("x-test-user-id", actor);
    return body ? req.send(body) : req;
  };
  const alerts = async (actor: string) => {
    const res = await send("get", actor, "/tasks/review-alerts");
    expect(res.status).toBe(200);
    return (res.body.data as Array<{ id: string }>).map(row => row.id);
  };
  const alertBody = async (actor: string) => (await send("get", actor, "/tasks/review-alerts")).body;
  const events = (taskId: string) => db.taskHistoryEvent.findMany({ where: { taskId, eventType: "REVIEW_OVERDUE_ALERT" }, orderBy: { createdAt: "asc" } });
  const backdate = (id: string, reviewSubmittedAt = SUBMITTED) => db.task.update({ where: { id }, data: { reviewSubmittedAt } });
  const submitted = async (key: string, doer = u.doer) => {
    const created = await send("post", u.creator, "/tasks", { title: `1A-${key}-${suffix}`, reviewRequired: true, assigneeId: doer });
    expect(created.status).toBe(201);
    expect((await send("put", doer, `/tasks/${created.body.id}`, { status: "COMPLETED" })).status).toBe(200);
    await backdate(created.body.id);
    return created.body.id as string;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [TaskModule]);
    const service = app.get(TaskService, { strict: false });
    const reviewAlerts = service.reviewAlerts.bind(service);
    jest.spyOn(service, "reviewAlerts").mockImplementation((tenant, actor) => reviewAlerts(tenant, actor, clock));
    for (const id of [tenantId, otherTenant]) await db.tenant.create({ data: { id, name: id, slug: id } });
    const mk = async (tenant: string, key: string, role: "ADMIN" | "USER" | "VIEWER" = "USER") =>
      (await db.user.create({ data: { tenantId: tenant, email: `1a-${key}-${suffix}@example.test`, name: key, surname: "1A", role } })).id;
    u.admin = await mk(tenantId, "admin", "ADMIN");
    u.creator = await mk(tenantId, "creator");
    u.doer = await mk(tenantId, "doer");
    u.doerAdmin = await mk(tenantId, "doer-admin", "ADMIN");
    u.viewer = await mk(tenantId, "viewer", "VIEWER");
    u.other = await mk(otherTenant, "other", "ADMIN");
    await proveTestIdentities(db, tenantId, [u.admin, u.creator, u.doer, u.doerAdmin]);
  });
  beforeEach(() => { taskFlag.off(); caseFlag.off(); clock = DUE; });
  afterEach(async () => {
    delete process.env.CASE_TASK_ESCALATION_ENABLED;
    delete process.env.TASK_REVIEW_OVERDUE_ALERT_ENABLED;
    await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
    await db.task.deleteMany({ where: { tenantId } });
    await db.specialDay.deleteMany({ where: { tenantId } });
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(notifier.sendSms).not.toHaveBeenCalled();
  });
  afterAll(async () => {
    taskFlag.restore();
    caseFlag.restore();
    await app?.close();
    for (const id of [tenantId, otherTenant]) {
      await db.auditLog.deleteMany({ where: { tenantId: id } });
      await db.staffMember.deleteMany({ where: { tenantId: id } });
      await db.user.deleteMany({ where: { tenantId: id } });
      await db.tenant.deleteMany({ where: { id } });
    }
    await db.$disconnect();
  });

  it("iki iş günü dolmadan uyarı yok; dolunca kontrolcüler görür, işi yapan / VIEWER / başka büro görmez", async () => {
    const id = await submitted("esik");
    await engine().processOverdueReviewAlerts(NOT_YET);
    clock = NOT_YET;
    expect(await alerts(u.admin)).toEqual([]);

    clock = DUE;
    expect(await events(id)).toHaveLength(0); // zamanlayıcı hiç yazmadan görünür (S28)
    for (const actor of [u.admin, u.creator, u.doerAdmin]) expect(await alerts(actor)).toEqual([id]);
    for (const actor of [u.doer, u.viewer, u.other]) expect(await alerts(actor)).toEqual([]);
    expect(await db.clientNotification.count({ where: { tenantId } })).toBe(0);
    const before = await db.task.findUniqueOrThrow({ where: { id } });
    expect([before.status, before.reviewStatus]).toEqual(["IN_PROGRESS", "AWAITING"]);
  });

  it("işi yapan yönetici kendi işinin kontrol uyarısını almaz", async () => {
    const id = await submitted("kendi", u.doerAdmin);
    await engine().processOverdueReviewAlerts(DUE);
    expect(await alerts(u.doerAdmin)).toEqual([]);
    expect(await alerts(u.admin)).toEqual([id]);
  });

  it("R06 / S34: kişi kartı eksik kontrolcü ve işi yapan — teslim engellenmez, eksik teslimde ve uyarıda yazılır; kart tamamlanınca kalkar", async () => {
    const people = [u.admin, u.creator, u.doerAdmin];
    const tcknOf = async (userId: string) => (await db.staffMember.findUniqueOrThrow({ where: { userId } })).tckn;
    const saved = new Map(await Promise.all([...people, u.doer].map(async (id) => [id, await tcknOf(id)] as const)));
    const setTckn = (userId: string, tckn: string | null) => db.staffMember.update({ where: { userId }, data: { tckn } });
    const deliver = async (key: string) => {
      const created = await send("post", u.creator, "/tasks", { title: `1A-${key}-${suffix}`, reviewRequired: true, assigneeId: u.doer });
      const res = await send("put", u.doer, `/tasks/${created.body.id}`, { status: "COMPLETED" });
      expect([res.status, res.body.reviewStatus]).toEqual([200, "AWAITING"]);
      await backdate(created.body.id);
      return res.body as { id: string; reviewIdentityNotice?: string };
    };
    const noticeFor = async (actor: string, id: string) => (await alertBody(actor)).data.find((row: { id: string }) => row.id === id).decisionNotice;
    try {
      expect(await deliver("tam")).not.toHaveProperty("reviewIdentityNotice");
      await setTckn(u.admin, null);
      // Kartı tam başka kontrolcü varken teslimde uyarı yok; kartı eksik kontrolcünün kendi uyarısında yazar.
      const partial = await deliver("bir-eksik");
      expect(partial).not.toHaveProperty("reviewIdentityNotice");
      expect(await noticeFor(u.admin, partial.id)).toMatch(/kontrol edenin kişi kartı/);
      expect(await noticeFor(u.creator, partial.id)).toBeUndefined();

      for (const id of people) await setTckn(id, null);
      const none = await deliver("hepsi-eksik");
      expect(none.reviewIdentityNotice).toMatch(/kontrol edecek kişinin kişi kartı/);
      for (const id of people) await setTckn(id, saved.get(id)!);
      await setTckn(u.doer, null);
      expect((await deliver("yapan-eksik")).reviewIdentityNotice).toMatch(/işi yapanın kişi kartı/);
      expect(await noticeFor(u.creator, none.id)).toMatch(/işi yapanın kişi kartı/);
      await setTckn(u.doer, saved.get(u.doer)!);
      expect(await noticeFor(u.creator, none.id)).toBeUndefined();
    } finally {
      for (const [id, tckn] of saved) await setTckn(id, tckn);
    }
  });

  it("aynı bekleyiş için tek uyarı: yinelenen ve eşzamanlı turlar ikinci kayıt yazmaz", async () => {
    const id = await submitted("tek");
    await Promise.all([1, 2, 3].map(() => engine().processOverdueReviewAlerts(DUE)));
    await engine().processOverdueReviewAlerts(new Date(DUE.getTime() + 30 * 86_400_000));
    const rows = await events(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "SYSTEM", actorUserId: null, toValue: SUBMITTED.toISOString() });
  });

  it("karar verilince uyarı kalkar; yeniden kontrole gönderilen iş yeni bekleyişte yeniden uyarır", async () => {
    const id = await submitted("yeniden");
    await engine().processOverdueReviewAlerts(DUE);
    expect((await send("post", u.admin, `/tasks/${id}/review`, { decision: "REQUEST_REVISION", note: "Eksik." })).status).toBe(201);
    expect(await alerts(u.admin)).toEqual([]);

    expect((await send("put", u.doer, `/tasks/${id}`, { status: "COMPLETED" })).status).toBe(200);
    expect(await alerts(u.admin)).toEqual([]); // yeni bekleyiş; eski uyarı taşınmaz
    const second = new Date("2026-11-23T10:00:00+03:00");
    await backdate(id, second);
    clock = new Date("2026-11-26T00:00:00+03:00");
    await engine().processOverdueReviewAlerts(clock);
    expect(await alerts(u.admin)).toEqual([id]);
    expect((await events(id)).map(row => row.toValue)).toEqual([SUBMITTED.toISOString(), second.toISOString()]);
  });

  /** Büronun o günkü takvimini yetkili kişi onaylamış gibi kaydeder; takvim değişince onay düşer. */
  const approveCalendar = async (year = 2026) => {
    const content = officeCalendarContent(await readOfficeCalendar(db, tenantId), year);
    await db.ownerConfirmation.create({ data: { tenantId, subject: officeCalendarSubject(year), contentHash: contentHash(content), content: {}, decision: "CONFIRMED", decidedById: u.admin } });
  };

  it("S35-A: büronun girdiği bayram, yetkili kişi yılın takvimini onaylayana dek sayılmaz; takvim değişince onay düşer", async () => {
    const id = await submitted("onaysiz");
    const row = await db.specialDay.create({ data: { tenantId, name: "Sentetik onay bayramı", type: "RELIGIOUS", month: 11, day: 17, isVariable: true, year: 2026 } });
    clock = DUE;
    expect(await alertBody(u.admin)).toMatchObject({ data: [{ id }], meta: { calendarUnapprovedYears: [2026] } });
    await approveCalendar();
    expect((await alertBody(u.admin)).data).toEqual([]);
    await engine().processOverdueReviewAlerts(DUE);
    expect(await events(id)).toHaveLength(0);
    await db.specialDay.update({ where: { id: row.id }, data: { name: "Sentetik değişen bayram" } });
    expect(await alertBody(u.admin)).toMatchObject({ data: [{ id }], meta: { calendarUnapprovedYears: [2026] } });
  });

  it("büronun tanımladığı dinî bayram günü iş günü sayılmaz; kapatılmış tanım ve anma günü etkilemez", async () => {
    const day = { tenantId, name: "Sentetik bayram", type: "RELIGIOUS", month: 11, day: 17, isVariable: true, year: 2026 };
    const id = await submitted("tatil");
    const row = await db.specialDay.create({ data: day });
    await approveCalendar();
    await engine().processOverdueReviewAlerts(DUE);
    expect(await events(id)).toHaveLength(0);
    for (const data of [{ isActive: false }, { isActive: true, type: "MEMORIAL" }]) {
      await db.specialDay.update({ where: { id: row.id }, data });
      await approveCalendar();
      await engine().processOverdueReviewAlerts(DUE);
      expect(await events(id)).toHaveLength(1);
      await db.taskHistoryEvent.deleteMany({ where: { taskId: id, eventType: "REVIEW_OVERDUE_ALERT" } });
    }
  });

  it("görev görünümü kapsamı açıkken görevi göremeyen yönetici uyarı almaz", async () => {
    const id = await submitted("kapsam");
    await engine().processOverdueReviewAlerts(DUE);
    taskFlag.on();
    expect(await alerts(u.admin)).toEqual([]);
    expect(await alerts(u.creator)).toEqual([id]);
  });

  it("motor kapalıyken (varsayılan) zamanlayıcı turu uyarı üretmez; açıkken üretir", async () => {
    const id = await submitted("bayrak");
    await backdate(id, new Date("2020-01-06T10:00:00+03:00"));
    const service = engine();
    jest.spyOn(service, "processCaseTaskEscalations").mockResolvedValue({ processed: 0, notified: 0, skipped: 0, failed: 0 });
    await service.scheduledRun();
    expect(await events(id)).toHaveLength(0);
    process.env.CASE_TASK_ESCALATION_ENABLED = "true";
    await service.scheduledRun();
    expect(await events(id)).toHaveLength(1);
  });

  describe("R06 / S28 — süre okurken hesaplanır", () => {
    const at = (value: string) => new Date(`${value}+03:00`);
    /** Ramazan 3 + Kurban 4 gün; tarihler SENTETİKTİR, yalnız yılın tam girilmiş sayılmasını sağlar. */
    const fillYear = (year: number) => db.specialDay.createMany({ data: [1, 2, 3, 4, 5, 6, 7].map((day) => ({ tenantId, name: `Sentetik bayram ${day}`, type: "RELIGIOUS", month: 2, day, isVariable: true, year })) });
    const seenAt = async (value: string) => { clock = at(value); return alerts(u.admin); };

    it.each([
      ["cuma gönderilen iş hafta sonunu saymaz", "2026-11-20T17:00:00", "2026-11-24T23:59:00", "2026-11-25T00:00:00"],
      ["cumartesi gönderilen iş pazartesiden sayılır", "2026-11-21T12:00:00", "2026-11-24T23:59:00", "2026-11-25T00:00:00"],
      ["yıl geçişinde yılbaşı ve hafta sonu sayılmaz", "2026-12-30T10:00:00", "2027-01-04T23:59:00", "2027-01-05T00:00:00"],
      ["resmî tatil sayılmaz", "2026-10-28T10:00:00", "2026-11-02T23:59:00", "2026-11-03T00:00:00"],
    ])("%s", async (_label, submittedAt, before, due) => {
      const id = await submitted("gecis");
      await backdate(id, at(submittedAt));
      expect(await seenAt(before)).toEqual([]);
      expect(await seenAt(due)).toEqual([id]);
      expect(await events(id)).toHaveLength(0);
    });

    it("takvimi eksik yılda uyarı kaybolmaz ve yıl bildirilir; tam girilince bildirim kalkar; bir gün bile eksikse sürer", async () => {
      const id = await submitted("takvim");
      await backdate(id, at("2026-12-30T10:00:00"));
      clock = at("2027-01-05T00:00:00");
      expect(await alertBody(u.admin)).toMatchObject({ data: [{ id }], meta: { enabled: true, calendarMissingYears: [2026, 2027], calendarUnreadable: false } });
      await fillYear(2026);
      await fillYear(2027);
      expect((await alertBody(u.admin)).meta.calendarMissingYears).toEqual([]);
      await db.specialDay.updateMany({ where: { tenantId, year: 2027, day: 7 }, data: { isActive: false } });
      expect((await alertBody(u.admin)).meta.calendarMissingYears).toEqual([2027]);
    });

    it("takvim okunamazsa uyarı yine çıkar ve okunamadığı bildirilir", async () => {
      const id = await submitted("okunamaz");
      const broken = jest.spyOn((app.get(TaskService, { strict: false }) as unknown as { prisma: PrismaClient }).prisma.specialDay, "findMany").mockRejectedValue(new Error("sentetik"));
      try {
        expect(await alertBody(u.admin)).toMatchObject({ data: [{ id }], meta: { calendarUnreadable: true } });
      } finally {
        broken.mockRestore();
      }
    });

    it("aralıktaki yarım gün yarım iş günü sayılır ve bildirilir: 28 Ekim ve bayram arifesi", async () => {
      const id = await submitted("yarim");
      await backdate(id, at("2026-10-26T10:00:00"));
      clock = at("2026-10-29T00:00:00");
      expect(await alertBody(u.admin)).toMatchObject({ data: [{ id }], meta: { halfDay: true } });
      await backdate(id);
      clock = DUE;
      expect((await alertBody(u.admin)).meta.halfDay).toBe(false);
      await db.specialDay.create({ data: { tenantId, name: "Sentetik bayram", type: "RELIGIOUS", month: 11, day: 19, isVariable: true, year: 2026 } });
      await approveCalendar();
      expect(await alertBody(u.admin)).toMatchObject({ data: [{ id }], meta: { halfDay: true } });
    });

    it("kendi ayarıyla kapanır; görev yükseltme ayarı uyarıyı etkilemez", async () => {
      const id = await submitted("ayar");
      for (const value of ["false", "true"]) {
        process.env.CASE_TASK_ESCALATION_ENABLED = value;
        expect(await alerts(u.admin)).toEqual([id]);
      }
      process.env.TASK_REVIEW_OVERDUE_ALERT_ENABLED = "false";
      expect(await alertBody(u.admin)).toMatchObject({ data: [], meta: { enabled: false } });
    });

    it("yazılmış uyarı, takvime sonradan tatil eklenince kaybolmaz", async () => {
      const id = await submitted("sonradan");
      await engine().processOverdueReviewAlerts(DUE);
      await db.specialDay.create({ data: { tenantId, name: "Sentetik bayram", type: "RELIGIOUS", month: 11, day: 17, isVariable: true, year: 2026 } });
      await approveCalendar();
      expect(await alerts(u.admin)).toEqual([id]);
    });
  });

  it("bir büronun kilitli görevi öteki büronun uyarısını engellemez; kilit kalkınca sonraki tur tamamlar", async () => {
    const id = await submitted("kilit");
    const other = await db.task.create({ data: {
      tenantId: otherTenant, title: `1A-oteki-${suffix}`, status: "IN_PROGRESS", reviewRequired: true, reviewStatus: "AWAITING",
      reviewSubmittedAt: new Date(SUBMITTED.getTime() + 1000), createdById: u.other,
    } });
    const locker = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const lock = locker.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 60_000 });
    try {
      await ready;
      const service = engine();
      jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
      const run = service.processOverdueReviewAlerts(DUE);
      await new Promise(resolve => setTimeout(resolve, 7_000)); // Prisma işlem süresi (5 sn) dolsun
      release();
      await lock;
      expect(await run).toEqual({ raised: 1, failed: 1 });
      expect(await alerts(u.other)).toEqual([other.id]);
      expect(await events(id)).toHaveLength(0);
      expect(await engine().processOverdueReviewAlerts(DUE)).toEqual({ raised: 1, failed: 0 });
      expect(await events(id)).toHaveLength(1);
    } finally {
      release();
      await lock.catch(() => undefined);
      await locker.$disconnect();
      await db.taskHistoryEvent.deleteMany({ where: { tenantId: otherTenant } });
      await db.task.deleteMany({ where: { tenantId: otherTenant } });
    }
  });

  it("uyarı görev geçmişinde sistem olayı olarak görünür", async () => {
    const id = await submitted("gecmis");
    await engine().processOverdueReviewAlerts(DUE);
    const res = await send("get", u.admin, `/tasks/${id}/history`);
    expect(res.body.data[0]).toMatchObject({ eventType: "REVIEW_OVERDUE_ALERT", actorType: "SYSTEM" });
  });
});
