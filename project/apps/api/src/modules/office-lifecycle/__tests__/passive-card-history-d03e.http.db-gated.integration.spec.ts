jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("Unexpected PDF conversion"); } }));
import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { buildScopeApp, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { turkeyToday } from "../../../common/turkey-calendar";
import { CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { LawyerModule } from "../../lawyer/lawyer.module";
import { StaffModule } from "../../staff/staff.module";
import { TASK_VIEW_ALL_KEY, TASK_VIEW_SCOPE_FLAG } from "../../task/task-view-scope";
import { OfficeLifecycleModule } from "../office-lifecycle.module";

/**
 * FINAL-R01 D03-e — pasif personel / avukat kartının geçmişi salt okunur açılır; yetkisiz kullanıcı göremez.
 * Gerçek HTTP + F01 kapısı + PostgreSQL. Kişi gerçek uçlarla izne çıkar, işi devredilir, bürodan ayrılır; sonra pasif listeden
 * yeniden bulunur ve geçmişi okunur. Bütün veri sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Passive card history tests require TEST_DATABASE_URL.");
const describeDb = url ? describe : describe.skip;

describeDb("D03-e — pasif kartın izin ve devir geçmişi", () => {
  jest.setTimeout(60000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const flag = scopeFlag(TASK_VIEW_SCOPE_FLAG), caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  let app: INestApplication;
  let tenantId: string, foreign: string, officeId: string;
  let admin: string, plain: string, foreignAdmin: string, leaver: string;
  let card: string, next: string, foreignCard: string;
  const people = "/office-lifecycle/people";
  const get = (user: string, path: string) => request(app.getHttpServer()).get(path).set("x-test-user-id", user);
  const post = (user: string, path: string, body: object = {}) =>
    request(app.getHttpServer()).post(path).set("x-test-user-id", user).send(body);
  const account = async (tenant: string, role: "ADMIN" | "USER" | "VIEWER" = "USER") => (await db.user.create({ data: {
    tenantId: tenant, email: randomUUID() + "@example.test", name: "D03", surname: "Test", role, passwordHash: "test-only",
  } })).id;
  const staff = async (tenant: string, userId: string | null, firstName: string, extra: object = {}) => (await db.staffMember.create({ data: {
    tenantId: tenant, userId, firstName, lastName: "D03e", staffType: "MUHASEBE", ...(tenant === tenantId ? { officeId } : {}), ...extra,
  } })).id;
  const task = () => db.task.create({ data: { tenantId, createdById: admin, title: randomUUID(), assigneeId: leaver } });
  const target = () => ({ cardType: "STAFF", cardId: next });

  /** İzinde bir iş, ayrılışta iki iş (biri atamasız) devredilir; kart pasif olur. */
  async function depart() {
    await task();
    const absences = `${people}/STAFF/${card}/absences`;
    const { id } = (await post(admin, absences, { startsAt: turkeyToday() }).expect(201)).body;
    const leaveWork = (await get(admin, `${absences}/${id}/open-work`).expect(200)).body;
    await post(admin, `${absences}/${id}/transfer`, { requestId: randomUUID(), fingerprint: leaveWork.fingerprint, target: target() }).expect(200);
    const [first, second] = [await task(), await task()];
    await post(admin, `${people}/STAFF/${card}/freeze-access`).expect(200);
    const work = (await get(admin, `${people}/STAFF/${card}/open-work`).expect(200)).body;
    await post(admin, `${people}/STAFF/${card}/transfer`, { requestId: randomUUID(), fingerprint: work.fingerprint, items: [
      { kind: "TASK", id: first.id, target: target() }, { kind: "TASK", id: second.id, target: null },
    ] }).expect(200);
    await post(admin, `${people}/STAFF/${card}/complete`).expect(200);
  }
  const rows = async () => ({
    audit: await db.auditLog.count({ where: { tenantId } }), absences: await db.personAbsence.count({ where: { tenantId } }),
    history: await db.taskHistoryEvent.count({ where: { tenantId } }),
    card: await db.staffMember.findUniqueOrThrow({ where: { id: card } }),
    account: await db.user.findUniqueOrThrow({ where: { id: leaver }, select: { isActive: true, tokenVersion: true } }),
  });

  beforeAll(async () => { app = await buildScopeApp(() => db, [StaffModule, LawyerModule, OfficeLifecycleModule]); });
  afterAll(async () => {
    if (app) await app.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    const tenant = async () => (await db.tenant.create({ data: { name: "D03e", slug: "test-d03e-" + randomUUID() } })).id;
    tenantId = await tenant();
    foreign = await tenant();
    officeId = (await db.office.create({ data: { tenantId, name: "D03e" } })).id;
    await db.office.create({ data: { tenantId: foreign, name: "D03e B" } });
    admin = await account(tenantId, "ADMIN");
    await db.lawyer.create({ data: { tenantId, officeId, userId: admin, name: "Yönetici", surname: "D03e", lawyerRank: "PARTNER" } });
    foreignAdmin = await account(foreign, "ADMIN");
    leaver = await account(tenantId);
    card = await staff(tenantId, leaver, "Ayrılan", { tckn: "10000000146" });
    next = await staff(tenantId, await account(tenantId), "Devralan");
    plain = await account(tenantId);
    await staff(tenantId, plain, "Sıradan");
    foreignCard = await staff(foreign, null, "Yabancı", { isActive: false });
  });
  afterEach(async () => {
    flag.restore();
    caseFlag.restore();
    const where = { tenantId: { in: [tenantId, foreign] } };
    await db.taskHistoryEvent.deleteMany({ where });
    await db.task.deleteMany({ where });
    await db.permissionGrant.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.personAbsence.deleteMany({ where });
    await db.caseLawyer.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: where.tenantId } });
  });

  it("yetkili pasif personeli listeden bulur; izin ve devir geçmişini salt okunur görür", async () => {
    await depart();
    const ids = (body: { data: { id: string }[] }) => body.data.map(row => row.id);
    expect(ids((await get(admin, "/staff").expect(200)).body)).not.toContain(card);
    const list = (await get(admin, "/staff?includeInactive=true").expect(200)).body;
    expect(ids(list)).toEqual(expect.arrayContaining([card, next]));
    expect(ids(list)).not.toContain(foreignCard);
    expect(list.data.find((row: { id: string }) => row.id === card)).toMatchObject({ firstName: "Ayrılan", isActive: false, tckn: "100****46" });

    const absences = (await get(admin, `${people}/STAFF/${card}/absences`).expect(200)).body;
    expect(absences).toMatchObject({ canManage: false, canReadHistory: true, candidates: [] });
    expect(absences.periods).toMatchObject([{ historyRestricted: false, transfers: [{ transferred: 1, unassigned: 0 }] }]);
    expect((await get(admin, `${people}/STAFF/${card}/open-work`).expect(200)).body).toMatchObject({ state: "COMPLETED", counts: { transfer: 0 } });
    expect((await get(admin, `${people}/STAFF/${card}/transfer-history`).expect(200)).body).toEqual({
      restricted: false, transfers: [{ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), transferred: 2, unassigned: 1, addedToCase: 0 }],
    });
  });

  it("geçmiş okumak yazım açmaz: pasif kartta izin, erişim ve devir istekleri reddedilir, satır değişmez", async () => {
    await depart();
    const before = await rows();
    const work = (await get(admin, `${people}/STAFF/${card}/open-work`).expect(200)).body;
    await get(admin, `${people}/STAFF/${card}/transfer-history`).expect(200);
    await post(admin, `${people}/STAFF/${card}/absences`, { startsAt: turkeyToday() }).expect(404);
    await post(admin, `${people}/STAFF/${card}/freeze-access`).expect(409);
    await post(admin, `${people}/STAFF/${card}/transfer`, { requestId: randomUUID(), fingerprint: work.fingerprint, target: target() }).expect(409);
    await post(admin, `${people}/STAFF/${card}/complete`).expect(409);
    expect(await rows()).toEqual(before);
  });

  it("yetkisiz kullanıcı pasif listeyi ve geçmişi okuyamaz, başka büro kartı var olmayan kartla aynı yanıtı alır", async () => {
    await depart();
    const paths = ["/staff?includeInactive=true", `${people}/STAFF/${card}/absences`, `${people}/STAFF/${card}/open-work`, `${people}/STAFF/${card}/transfer-history`];
    for (const path of paths) {
      await request(app.getHttpServer()).get(path).expect(401);
      const denied = await get(plain, path).expect(403);
      expect(JSON.stringify(denied.body)).not.toContain("Ayrılan");
    }
    // Sıradan kullanıcının kişi seçicilerini besleyen aktif liste aynen çalışır ve pasif kartı içermez.
    const active = (await get(plain, "/staff").expect(200)).body.data;
    expect(active.map((row: { id: string }) => row.id)).not.toContain(card);
    expect((await get(foreignAdmin, "/staff?includeInactive=true").expect(200)).body.data).toMatchObject([{ id: foreignCard }]);
    const hidden = await get(foreignAdmin, `${people}/STAFF/${card}/transfer-history`).expect(404);
    const missing = await get(foreignAdmin, `${people}/STAFF/${randomUUID()}/transfer-history`).expect(404);
    expect(hidden.body).toEqual(missing.body);
    await get(admin, `${people}/STAFF/${card}/transfer-history?tenantId=${foreign}`).expect(400);
  });

  it("dosya ya da görev görünümü daralan yöneticiye devir kaydı sayılarıyla değil, kısıtlı olarak bildirilir", async () => {
    await depart();
    flag.on();
    await db.permissionGrant.create({ data: { tenantId, subjectUserId: admin, permissionKey: TASK_VIEW_ALL_KEY, scope: "GLOBAL", effect: "DENY" } });
    await db.task.updateMany({ where: { tenantId }, data: { createdById: plain } });
    expect((await get(admin, `${people}/STAFF/${card}/transfer-history`).expect(200)).body).toEqual({ restricted: true, transfers: [] });
  });

  it("doğrudan pasifleştirmede devredilen hukuki sorumluluklar da avukatın geçmişinde görünür, kapsam dışı dosyada gizlenir", async () => {
    const lawyer = async (name: string) =>
      (await db.lawyer.create({ data: { tenantId, officeId, name, surname: "Avukat", userId: await account(tenantId) } })).id;
    const [old, successor] = [await lawyer("Ayrılan"), await lawyer("Devralan")];
    for (const n of [1, 2]) {
      const caseId = (await db.case.create({ data: { tenantId, fileNumber: "D03E-" + n + "-" + randomUUID(), type: "GENERAL_EXECUTION" } })).id;
      await db.caseLawyer.create({ data: { caseId, lawyerId: old, role: "RESPONSIBLE", isResponsible: true } });
      await db.caseLawyer.create({ data: { caseId, lawyerId: successor, role: "ASSIGNED" } });
    }
    await request(app.getHttpServer()).delete("/lawyers/" + old).set("x-test-user-id", admin).send({ replacementLawyerId: successor }).expect(200);
    const path = `${people}/LAWYER/${old}/transfer-history`;
    expect((await get(admin, path).expect(200)).body).toEqual({
      restricted: false, transfers: [{ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), transferred: 2, unassigned: 0, addedToCase: 0 }],
    });
    caseFlag.on();
    await db.permissionGrant.create({ data: { tenantId, subjectUserId: admin, permissionKey: CASE_VIEW_ALL_KEY, scope: "GLOBAL", effect: "DENY" } });
    expect((await get(admin, path).expect(200)).body).toEqual({ restricted: true, transfers: [] });
  });

  it("avukat kartının ayrılış kaydı doğrudan onay yetkisi ister; kaydı olmayan pasif kart boş geçmiş döner", async () => {
    const old = (await db.lawyer.create({ data: { tenantId, officeId, name: "Ayrılan", surname: "Avukat", isActive: false } })).id;
    const list = (await get(admin, "/lawyers?includeInactive=true").expect(200)).body as { id: string; isActive: boolean }[];
    expect(list.find(row => row.id === old)).toMatchObject({ isActive: false });
    expect((await get(admin, `${people}/LAWYER/${old}/open-work`).expect(200)).body).toMatchObject({ state: "INACTIVE" });
    expect((await get(admin, `${people}/LAWYER/${old}/transfer-history`).expect(200)).body).toEqual({ restricted: false, transfers: [] });
    const cardless = await account(tenantId, "ADMIN");
    await get(cardless, `${people}/LAWYER/${old}/transfer-history`).expect(403);
  });

  it("ekrana bildirilen okuma yetkisi, kart türüne göre gerçek yanıtla aynıdır", async () => {
    await depart();
    const old = (await db.lawyer.create({ data: { tenantId, officeId, name: "Ayrılan", surname: "Avukat", isActive: false } })).id;
    const ranked = async (lawyerRank: "PARTNER" | "MANAGER", role: "USER" | "VIEWER" = "USER", canApproveOfficeActions = false) => {
      const userId = await account(tenantId, role);
      await db.lawyer.create({ data: { tenantId, officeId, userId, name: "Aktör", surname: "D03e", lawyerRank, canApproveOfficeActions } });
      return userId;
    };
    const actors: [string, string, string[]][] = [
      ["ortak yönetici", admin, ["LAWYER", "STAFF"]],
      ["kartsız yönetici", await account(tenantId, "ADMIN"), ["STAFF"]],
      ["onay bayraksız MANAGER", await ranked("MANAGER"), ["STAFF"]],
      ["onay bayraklı MANAGER", await ranked("MANAGER", "USER", true), ["LAWYER", "STAFF"]],
      ["ortak kartlı VIEWER", await ranked("PARTNER", "VIEWER"), []],
    ];
    for (const [who, actor, expected] of actors) {
      const reported = (await get(actor, `${people}/on-leave`).expect(200)).body.departureHistory;
      const actual: string[] = [];
      for (const [type, id] of [["LAWYER", old], ["STAFF", card]]) {
        const [work, history] = [await get(actor, `${people}/${type}/${id}/open-work`), await get(actor, `${people}/${type}/${id}/transfer-history`)];
        expect([who, type, work.status]).toEqual([who, type, history.status]);
        if (history.status === 200) actual.push(type);
        else expect(history.status).toBe(403);
      }
      expect([who, reported, actual]).toEqual([who, expected, expected]);
    }
    await get(plain, `${people}/on-leave`).expect(403);
  });
});
