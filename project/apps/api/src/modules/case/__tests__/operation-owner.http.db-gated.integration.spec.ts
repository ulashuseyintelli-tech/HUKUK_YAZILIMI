// Linux'ta CaseModule yüklemesi sırasında process.exit çağıran PDF dönüştürücüsü bu akışta kullanılmaz.
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("Unexpected PDF conversion"); } }));

import { INestApplication } from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { buildScopeApp, createScopeWorld, scopeFlag, ScopeWorld } from "../../../../test/p3-scope-world";
import { AuditService } from "../../audit/audit.service";
import { lockOperationOwnerInTx } from "../responsible-candidates.service";
import { CaseModule } from "../case.module";

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Operation owner tests require TEST_DATABASE_URL in CI.");
const describeDb = url ? describe : describe.skip;

describeDb("F04 — operasyon sorumlusu (HTTP ve iki PostgreSQL oturumu)", () => {
  jest.setTimeout(30_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const flag = scopeFlag();
  let app: INestApplication;
  let w: ScopeWorld;
  let target: string;
  const patch = (id: string, user: string, dto: object = { responsibleStaffId: target }) =>
    request(app.getHttpServer()).patch(`/cases/${id}/responsible-person`).set("x-test-user-id", user).send(dto);
  const current = (id: string) => db.case.findFirstOrThrow({ where: { tenantId: w.tA, id } });
  const logs = (id: string) => db.auditLog.findMany({
    where: { tenantId: w.tA, entityType: "CASE", entityId: id, metadata: { path: ["changeType"], equals: "OPERATION_OWNER" } },
  });

  beforeAll(async () => { app = await buildScopeApp(() => db, [CaseModule]); });
  beforeEach(async () => {
    flag.on();
    w = await createScopeWorld(db, "f04-op");
    target = (await db.staffMember.create({
      data: { tenantId: w.tA, firstName: "F04", lastName: "Test", staffType: "DIGER" },
    })).id;
  });
  afterEach(async () => {
    flag.restore();
    jest.restoreAllMocks();
    await w.cleanup();
  });
  afterAll(async () => { await app?.close(); await db.$disconnect(); });

  it("tek seçim, hesapsız aday, eski/yeni iz, değişmeyen geçiş alanı ve tekrarda tek iz", async () => {
    const id = w.c.c1;
    await db.case.update({ where: { id }, data: { sorumluPersonelId: w.u.nobody } });
    await patch(id, w.u.allow, {}).expect(400);
    await patch(id, w.u.allow, { responsibleStaffId: target, responsibleLawyerId: w.lawyer.link }).expect(400);
    const selected = { responsibleLawyerId: null, responsibleStaffId: target };
    await patch(id, w.u.allow).expect(200, selected);
    await patch(id, w.u.allow).expect(200, selected);
    expect(await current(id)).toMatchObject({ ...selected, sorumluPersonelId: w.u.nobody });
    expect(await logs(id)).toMatchObject([{
      userId: w.u.allow, action: "UPDATE",
      oldValues: { responsibleLawyerId: w.lawyer.resp, responsibleStaffId: null }, newValues: selected,
    }]);
    expect(await db.caseStaff.count({ where: { caseId: id } })).toBe(0);
  });

  it("dosya kapsamı ve büro sınırı, VIEWER, kayıp dosya, kapalı bayrak", async () => {
    await patch(w.c.c3, w.u.admin).expect(404);
    await patch(w.c.c3, w.u.deny).expect(404);
    await patch(w.c.c4, w.u.viewer).expect(403);
    await patch(w.c.b1, w.u.allow).expect(404);
    await patch(w.missing, w.u.allow).expect(404);
    expect(await logs(w.c.c3)).toEqual([]);
    flag.off();
    await patch(w.c.c3, w.u.admin).expect(200);
    expect((await current(w.c.c3)).responsibleStaffId).toBe(target);
  });

  it("zorunlu denetim izindeki hata dosya yazımını da geri alır", async () => {
    jest.spyOn(AuditService.prototype, "logInTransaction").mockRejectedValueOnce(new Error("F04 audit write test"));
    await patch(w.c.c1, w.u.allow).expect(500);
    expect(await current(w.c.c1)).toMatchObject({ responsibleLawyerId: w.lawyer.resp, responsibleStaffId: null });
    expect(await logs(w.c.c1)).toEqual([]);
  });

  // İkinci oturum gerçekten ilk bağlantının kilidini beklemeden testi geçirme.
  async function during(
    change: (tx: Prisma.TransactionClient) => Promise<unknown>,
    submit: () => PromiseLike<request.Response>,
  ) {
    let pending!: Promise<request.Response>;
    let waited = false, done = false;
    await db.$transaction(async tx => {
      await change(tx);
      pending = Promise.resolve(submit()).finally(() => { done = true; });
      pending.catch(() => undefined);
      const until = Date.now() + 3000;
      while (!done && Date.now() < until) {
        const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
        if (row.waiting) { waited = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }, { timeout: 10_000 });
    const response = await pending;
    expect(waited).toBe(true);
    return response.status;
  }

  it("iki farklı açılışta karşılıklı geçiş alanı ve ekip bağları kilitlenmez", async () => {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    let count = 0;
    const open = (actor: string, legacy: string, owner: string, colleague: string) =>
      db.$transaction(async tx => {
        const selected = await lockOperationOwnerInTx(tx, w.tA, actor, { responsibleLawyerId: owner });
        if (++count === 2) release();
        await ready;
        const created = await tx.case.create({ data: {
          tenantId: w.tA, fileNumber: `OP-${actor}`, type: "GENERAL_EXECUTION",
          createdById: actor, sorumluPersonelId: legacy, ...selected,
        } });
        await tx.caseLawyer.create({ data: { caseId: created.id, lawyerId: colleague } });
      }, { timeout: 10_000 });
    const results = await Promise.allSettled([
      open(w.u.creator, w.u.allow, w.lawyer.link, w.lawyer.resp),
      open(w.u.allow, w.u.creator, w.lawyer.resp, w.lawyer.link),
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    const saved = await db.case.findMany({
      where: { tenantId: w.tA, fileNumber: { startsWith: "OP-" } }, include: { lawyers: true },
    });
    expect(saved).toHaveLength(2);
    for (const row of saved) {
      expect(row.sorumluPersonelId).toBe(row.createdById === w.u.creator ? w.u.allow : w.u.creator);
      expect(row.lawyers).toHaveLength(1);
      expect(row.lawyers[0].lawyerId).not.toBe(row.responsibleLawyerId);
    }
  });

  it("yeni dosya yazımı, adayın pasifleşmesini bekler ve dosya açmaz", async () => {
    const fileNumber = `OP-${w.suffix}`;
    expect(await during(
      tx => tx.staffMember.update({ where: { id: target }, data: { isActive: false } }),
      () => request(app.getHttpServer()).post("/cases").set("x-test-user-id", w.u.creator)
        .send({ fileNumber, type: "GENERAL_EXECUTION", responsibleStaffId: target }),
    )).toBe(400);
    expect(await db.case.count({ where: { tenantId: w.tA, fileNumber } })).toBe(0);
  });

  it("büro geneli izin aktör kilidi altında kaldırılmışsa 404", async () => {
    expect(await during(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${w.tA} AND "id" = ${w.u.allow} FOR UPDATE`;
        await tx.permissionGrant.updateMany({
          where: { tenantId: w.tA, subjectUserId: w.u.allow, effect: "ALLOW" }, data: { validUntil: new Date() },
        });
      },
      () => patch(w.c.c3, w.u.allow),
    )).toBe(404);
    expect((await current(w.c.c3)).responsibleStaffId).toBeNull();
    expect(await logs(w.c.c3)).toEqual([]);
  });

  it("pasifleşme veya avukat uygunluk kaybı sırasında atama gerçekleşmez", async () => {
    const id = w.c.c3;
    expect(await during(
      tx => tx.staffMember.update({ where: { id: target }, data: { isActive: false } }),
      () => patch(id, w.u.creator),
    )).toBe(400);
    expect(await during(
      tx => tx.lawyer.update({ where: { id: w.lawyer.link }, data: { canBeResponsible: false } }),
      () => patch(id, w.u.creator, { responsibleLawyerId: w.lawyer.link }),
    )).toBe(400);
    expect(await current(id)).toMatchObject({ responsibleStaffId: null, responsibleLawyerId: null });
    expect(await logs(id)).toEqual([]);
  });

  it("kilit beklerken dosya ekibinden çıkarılan veya okuma yetkisi kaldırılan aktör yazamaz", async () => {
    expect(await during(
      tx => tx.caseStaff.updateMany({ where: { caseId: w.c.c5, staffMemberId: w.staff.staff }, data: { canView: false } }),
      () => patch(w.c.c5, w.u.staff),
    )).toBe(404);
    expect(await during(
      tx => tx.caseLawyer.deleteMany({ where: { caseId: w.c.c4, lawyerId: w.lawyer.link } }),
      () => patch(w.c.c4, w.u.link),
    )).toBe(404);
    for (const id of [w.c.c5, w.c.c4]) {
      expect((await current(id)).responsibleStaffId).toBeNull();
      expect(await logs(id)).toEqual([]);
    }
  });

  it("bekleyen yazımda salt okunur role geçen aktör reddedilir", async () => {
    expect(await during(
      tx => tx.user.update({ where: { id: w.u.creator }, data: { role: "VIEWER" } }),
      () => patch(w.c.c3, w.u.creator),
    )).toBe(403);
    expect((await current(w.c.c3)).responsibleStaffId).toBeNull();
    expect(await logs(w.c.c3)).toEqual([]);
  });

  it("beklerken sorumlu değişmişse 409 ve güncel değer korunur", async () => {
    expect(await during(
      tx => tx.case.update({ where: { id: w.c.c3 }, data: { responsibleLawyerId: w.lawyer.link } }),
      () => patch(w.c.c3, w.u.creator),
    )).toBe(409);
    expect(await current(w.c.c3)).toMatchObject({ responsibleLawyerId: w.lawyer.link, responsibleStaffId: null });
    expect(await logs(w.c.c3)).toEqual([]);
  });
});
