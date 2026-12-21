import { PrismaClient, UserRole } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { OfficeApprovalService } from "../../office-approval/office-approval.service";
import { LawyerService } from "../../lawyer/lawyer.service";
import { StaffService } from "../../staff/staff.service";

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Manager continuity requires TEST_DATABASE_URL in CI.");
const describeDb = url ? describe : describe.skip;

describeDb("F04 — son yönetici ve son ortak (iki PostgreSQL oturumu)", () => {
  jest.setTimeout(30000);
  const client = () => new PrismaClient({ datasources: { db: { url } } });
  const db = client(), second = client();
  function services(connection: PrismaClient) {
    const prisma = connection as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    return { lawyers: new LawyerService(prisma, audit, approval), staff: new StaffService(prisma, audit, undefined, approval) };
  }
  const one = services(db), two = services(second);
  let tenantId: string, officeId: string, other: string, otherOffice: string;
  let delegate: string;
  const account = (role: UserRole, tenant = tenantId) => db.user.create({ data: {
    tenantId: tenant, name: "F04", surname: "Test", email: `${randomUUID()}@example.test`,
    role, passwordHash: "synthetic-fixture",
  } });
  const lawyer = (userId: string | null, partner: boolean, office = officeId, tenant = tenantId) =>
    db.lawyer.create({ data: {
      tenantId: tenant, officeId: office, name: "Test", surname: "F04", userId,
      lawyerRank: partner ? "PARTNER" : "LAWYER", canApproveOfficeActions: userId === delegate,
    } });
  const actor = () => ({ userId: delegate, role: "USER", requestId: randomUUID() });
  const conflict = (key: "ADMIN" | "PARTNER") => ({
    status: 409, response: expect.objectContaining({ code: `LAST_ACTIVE_${key}` }),
  });
  const disable = (id: string, svc = one) => svc.lawyers.delete(tenantId, id, actor());
  const downgrade = (id: string, admin: string, svc = one) =>
    svc.lawyers.update(tenantId, id, { lawyerRank: "LAWYER" }, { userId: admin, role: "ADMIN" });

  beforeEach(async () => {
    async function office() {
      const tenant = await db.tenant.create({ data: { name: "F04", slug: `test-f04-${randomUUID()}` } });
      return db.office.create({ data: { tenantId: tenant.id, name: "F04" } });
    }
    const local = await office(), foreign = await office();
    tenantId = local.tenantId;
    officeId = local.id;
    other = foreign.tenantId;
    otherOffice = foreign.id;
    delegate = (await account("USER")).id;
    await lawyer(delegate, false);
    await lawyer((await account("ADMIN", other)).id, true, otherOffice, other);
  });
  afterEach(async () => {
    for (const id of [tenantId, other]) {
      const where = { tenantId: id };
      await db.auditLog.deleteMany({ where });
      await db.caseLawyer.deleteMany({ where: { case: { tenantId: id } } });
      await db.case.deleteMany({ where });
      await db.lawyer.deleteMany({ where });
      await db.staffMember.deleteMany({ where });
      await db.user.deleteMany({ where });
      await db.office.deleteMany({ where });
      await db.tenant.deleteMany({ where: { id } });
    }
  });
  afterAll(async () => { await Promise.all([db.$disconnect(), second.$disconnect()]); });

  it("PARTNER diğer ADMIN yerine geçmez, kapalı ve parolasız hesaplar son yöneticinin kaybını örtemez", async () => {
    const user = await account("ADMIN"), target = await lawyer(user.id, false);
    await lawyer((await account("USER")).id, true);
    const closed = await account("ADMIN"), pending = await account("ADMIN");
    await db.user.update({ where: { id: closed.id }, data: { isActive: false } });
    await db.user.update({ where: { id: pending.id }, data: { passwordHash: null } });
    await expect(disable(target.id)).rejects.toMatchObject(conflict("ADMIN"));
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).isActive).toBe(true);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: target.id } })).isActive).toBe(true);
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("ADMIN diğer PARTNER yerine geçmez, pasif hesap ve VIEWER oy sayılmaz", async () => {
    const admin = await account("ADMIN"), target = await lawyer((await account("USER")).id, true);
    const frozen = await account("USER");
    await lawyer(frozen.id, true);
    await db.user.update({ where: { id: frozen.id }, data: { isActive: false } });
    await lawyer((await account("VIEWER")).id, true);
    await lawyer(null, true);
    await expect(downgrade(target.id, admin.id)).rejects.toMatchObject(conflict("PARTNER"));
    await expect(disable(target.id)).rejects.toMatchObject(conflict("PARTNER"));
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: target.id } })).lawyerRank).toBe("PARTNER");
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("F01'e giremeyen büro bağı eksik PARTNER, son yetkili ortağın yerine geçmez", async () => {
    const admin = await account("ADMIN"), target = await lawyer((await account("USER")).id, true);
    const unbound = await lawyer((await account("USER")).id, true);
    await db.lawyer.update({ where: { id: unbound.id }, data: { officeId: null } });
    await expect(downgrade(target.id, admin.id)).rejects.toMatchObject(conflict("PARTNER"));
    await expect(disable(target.id)).rejects.toMatchObject(conflict("PARTNER"));
    expect((await db.lawyer.findFirstOrThrow({ where: { tenantId, id: target.id } }))).toMatchObject({
      lawyerRank: "PARTNER", isActive: true,
    });
  });

  it("son ortak kontrolü, açık dosya devralanı kontrolünden önce gelir", async () => {
    const target = await lawyer((await account("USER")).id, true);
    const item = await db.case.create({ data: { tenantId, fileNumber: randomUUID(), type: "GENERAL_EXECUTION" } });
    await db.caseLawyer.create({ data: { lawyerId: target.id, caseId: item.id, isResponsible: true } });
    await expect(disable(target.id)).rejects.toMatchObject(conflict("PARTNER"));
    expect(await db.caseLawyer.count({ where: { lawyerId: target.id, isResponsible: true } })).toBe(1);
  });

  it.each(["STAFF", "LAWYER", "PARTNER"] as const)(
    "pasif %s kartının tekrarlı kapatılması çalışan son yönetici hesabını kapatamaz", async kind => {
      const userId = (await account(kind === "PARTNER" ? "USER" : "ADMIN")).id;
      const card = kind === "STAFF"
        ? await db.staffMember.create({ data: {
          tenantId, officeId, firstName: "F04", lastName: "Test", staffType: "DIGER", userId, isActive: false,
        } })
        : await db.lawyer.update({
          where: { id: (await lawyer(userId, kind === "PARTNER")).id }, data: { isActive: false },
        });
      const close = kind === "STAFF" ? one.staff.remove(card.id, tenantId, actor()) : disable(card.id);
      await expect(close).rejects.toMatchObject(conflict(kind === "PARTNER" ? "PARTNER" : "ADMIN"));
      expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).isActive).toBe(true);
      expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
    },
  );

  it.each(["ADMIN", "PARTNER"] as const)("pasif kartlı %s yöneticinin yerine sayılmaz", async kind => {
    const role = kind === "ADMIN" ? "ADMIN" : "USER";
    const target = await lawyer((await account(role)).id, kind === "PARTNER");
    const inactive = await lawyer((await account(role)).id, kind === "PARTNER");
    await db.lawyer.update({ where: { id: inactive.id }, data: { isActive: false } });
    await expect(disable(target.id)).rejects.toMatchObject(conflict(kind));
  });

  it("personel hesabı son ADMIN ise kapatılamaz", async () => {
    const admin = await account("ADMIN");
    const target = await db.staffMember.create({ data: {
      tenantId, officeId, firstName: "F04", lastName: "Test", staffType: "DIGER", userId: admin.id,
    } });
    await expect(one.staff.remove(target.id, tenantId, actor())).rejects.toMatchObject(conflict("ADMIN"));
    expect((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).isActive).toBe(true);
    expect((await db.staffMember.findUniqueOrThrow({ where: { id: target.id } })).isActive).toBe(true);
  });

  it("PARTNER olmayan büroda ilgisiz kapatma engellenmez", async () => {
    const target = await lawyer((await account("USER")).id, false);
    await disable(target.id);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: target.id } })).isActive).toBe(false);
  });

  // İki ayrı Prisma bağlantısının da kapsam kilidinde gerçekten beklediğini doğrula.
  async function compete(first: () => Promise<unknown>, next: () => Promise<unknown>) {
    let settled!: Promise<PromiseSettledResult<unknown>[]>;
    let waiting = 0;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId} FOR NO KEY UPDATE`;
      settled = Promise.allSettled([first(), next()]);
      const until = Date.now() + 3000;
      while (Date.now() < until) {
        const [row] = await tx.$queryRaw<{ count: number }[]>`
          WITH RECURSIVE queue(pid) AS (
            SELECT pg_backend_pid()
            UNION
            SELECT l.pid FROM pg_locks l JOIN queue q ON q.pid = ANY(pg_blocking_pids(l.pid)) WHERE NOT l.granted
          ) SELECT count(*)::int - 1 AS count FROM queue`;
        waiting = row.count;
        if (waiting === 2) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }, { timeout: 10000 });
    const results = await settled;
    expect(waiting).toBe(2);
    return results;
  }

  it("işlem sırasında personele bağlanan ADMIN, rütbe düşüremez", async () => {
    const admin = await account("ADMIN"), target = await lawyer((await account("USER")).id, true);
    await lawyer((await account("USER")).id, true);
    await account("ADMIN");
    let pending!: Promise<unknown>;
    let waited = false;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId} FOR NO KEY UPDATE`;
      pending = downgrade(target.id, admin.id, two);
      pending.catch(() => undefined);
      const until = Date.now() + 3000;
      while (Date.now() < until) {
        const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
        if (row.blocked) { waited = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await tx.staffMember.create({ data: {
        tenantId, officeId, firstName: "F04", lastName: "Test", staffType: "DIGER", userId: admin.id,
      } });
    });
    await expect(pending).rejects.toMatchObject({ status: 403 });
    expect(waited).toBe(true);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: target.id } })).lawyerRank).toBe("PARTNER");
  });

  it("tenant eşleşse bile başka büroya bağlı kartlarda yönetici kaybına izin verilmez", async () => {
    const admin = await account("ADMIN");
    const card = await lawyer((await account("USER")).id, true, otherOffice);
    const member = await db.staffMember.create({ data: {
      tenantId, officeId: otherOffice, firstName: "F04", lastName: "Test", staffType: "DIGER", userId: (await account("ADMIN")).id,
    } });
    await expect(downgrade(card.id, admin.id)).rejects.toMatchObject({ status: 404 });
    await expect(disable(card.id)).rejects.toMatchObject({ status: 404 });
    await expect(one.staff.remove(member.id, tenantId, actor())).rejects.toMatchObject({ status: 404 });
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("tutarsız CaseLawyer bağındaki yabancı dosya görünmez ve aktarılmaz", async () => {
    const owner = await lawyer((await account("USER")).id, false);
    const item = await db.case.create({ data: { tenantId: other, fileNumber: randomUUID(), type: "GENERAL_EXECUTION" } });
    const link = await db.caseLawyer.create({ data: { lawyerId: owner.id, caseId: item.id, isResponsible: true } });
    try {
      await expect(disable(owner.id)).rejects.toMatchObject({ status: 404 });
      expect((await db.caseLawyer.findUniqueOrThrow({ where: { id: link.id } })).isResponsible).toBe(true);
      expect((await db.lawyer.findUniqueOrThrow({ where: { id: owner.id } })).isActive).toBe(true);
    } finally {
      await db.caseLawyer.delete({ where: { id: link.id } });
    }
  });

  it("yabancı avukat kartına bağlı ADMIN rütbe düşüremez", async () => {
    const admin = await account("ADMIN"), target = await lawyer((await account("USER")).id, true);
    await lawyer((await account("USER")).id, true);
    const foreign = await lawyer(admin.id, false, otherOffice, other);
    await db.lawyer.update({ where: { id: foreign.id }, data: { officeId: null } });
    await expect(downgrade(target.id, admin.id)).rejects.toMatchObject({ status: 403 });
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: target.id } })).lawyerRank).toBe("PARTNER");
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("yabancı hesaba bağlı yerel kartın rütbesi düşürülemez", async () => {
    const admin = await account("ADMIN"), target = await lawyer((await account("USER", other)).id, true);
    await expect(downgrade(target.id, admin.id)).rejects.toMatchObject({ status: 404 });
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: target.id } })).lawyerRank).toBe("PARTNER");
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("iki ADMIN ayrı bağlantılarda kapatıldığında yalnız biri yazılır", async () => {
    const a = await lawyer((await account("ADMIN")).id, false);
    const b = await lawyer((await account("ADMIN")).id, false);
    const result = await compete(() => disable(a.id), () => disable(b.id, two));
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(result.find(r => r.status === "rejected")).toMatchObject({ reason: conflict("ADMIN") });
    expect(await db.user.count({ where: { tenantId, role: "ADMIN", isActive: true } })).toBe(1);
    expect(await db.lawyer.count({ where: { tenantId, id: { in: [a.id, b.id] }, isActive: true } })).toBe(1);
  });

  it("PARTNER rütbe düşürme ve pasifleştirme yarışında biri yetkili kalır", async () => {
    const admin = await account("ADMIN");
    const a = await lawyer((await account("USER")).id, true);
    const b = await lawyer((await account("USER")).id, true);
    const result = await compete(() => downgrade(a.id, admin.id), () => disable(b.id, two));
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(result.find(r => r.status === "rejected")).toMatchObject({ reason: conflict("PARTNER") });
    expect(await db.lawyer.count({ where: { tenantId, isActive: true, lawyerRank: "PARTNER", user: { isActive: true } } })).toBe(1);
  });
});
