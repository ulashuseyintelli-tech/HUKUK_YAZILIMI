import { LawyerModule } from "../../lawyer/lawyer.module";
import { StaffModule } from "../../staff/staff.module";
import { currentDelegations, delegationPrincipals } from "../../office-approval/approval-delegation-policy";
import { OfficeWorkPoolMutationService } from "../../office/work-pool/office-work-pool.mutation.service";
import { PersonAvailabilityService } from "../../person-availability/person-availability.service";
import { AssignmentPoolService } from "../../task/assignment-pool.service";
import { PayoutApprovalPolicy } from "../../office-approval/client-payout-approval.policy";
import { LawyerService } from "../../lawyer/lawyer.service";
import { StaffService } from "../../staff/staff.service";
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("Unexpected PDF conversion"); } }));
import * as request from "supertest";
import { buildScopeApp } from "../../../../test/p3-scope-world";
import { OfficeLifecycleModule } from "../office-lifecycle.module";
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { OfficeApprovalService } from "../../office-approval/office-approval.service";
import { ResponsibleCandidatesService } from "../../case/responsible-candidates.service";
import { TaskAssignmentService } from "../../task/task-assignment.service";
import { CaseViewScopeService } from "../../case/case-view-scope.service";
import { WorkScopePermissionService } from "../../work-scope-permission/work-scope-permission.service";
import { OfficeLifecycleService } from "../office-lifecycle.service";

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Office lifecycle requires TEST_DATABASE_URL.");
const describeDb = url ? describe : describe.skip;
describeDb("F04 — açık işleri ve erişimi ayrı işlemlerde yönetir", () => {
  jest.setTimeout(30000);
  const connection = () => new PrismaClient({ datasources: { db: { url } } });
  const db = connection(), second = connection();
  function service(client: PrismaClient) {
    const prisma = client as PrismaService;
    const audit = new AuditService(prisma);
    const permission = new WorkScopePermissionService(prisma, audit);
    const view = new CaseViewScopeService(prisma, permission);
    const approval = new OfficeApprovalService(prisma, audit);
    return new OfficeLifecycleService(prisma, approval, audit, new TaskAssignmentService(audit, undefined, permission),
      new ResponsibleCandidatesService(prisma, audit, view), view, permission, new PayoutApprovalPolicy(prisma));
  }
  const api = service(db);
  let tenantId: string, officeId: string, actorUserId: string, userId: string, cardId: string, next: string, nextUser: string;
  const context = () => ({ tenantId, actorUserId, cardType: "STAFF" as const, cardId });
  const account = (role: "ADMIN" | "USER" = "USER") => db.user.create({ data: {
    tenantId, role, email: randomUUID() + "@example.test", name: "F04", surname: "Test", passwordHash: "test-only",
  } });
  const staff = (uid?: string) => db.staffMember.create({ data: {
    tenantId, userId: uid, officeId, firstName: "F04", lastName: "Test", staffType: "DIGER",
  } });
  const lawyer = (uid?: string, partner = false) => db.lawyer.create({ data: {
    tenantId, userId: uid, officeId, name: "Test", surname: "F04", lawyerRank: partner ? "PARTNER" : "LAWYER",
  } });
  const task = () => db.task.create({ data: { tenantId, title: randomUUID(), assigneeId: userId, createdById: actorUserId } });
  const target = () => ({ cardType: "STAFF", cardId: next });
  const body = (fingerprint: string) => ({ requestId: randomUUID(), fingerprint, target: target() });
  const frozen = async () => {
    expect(await db.user.findUniqueOrThrow({ where: { tenantId, id: userId } })).toMatchObject({ isActive: false });
    expect(await db.staffMember.findUniqueOrThrow({ where: { tenantId, id: cardId } })).toMatchObject({ isActive: true });
  };
  beforeEach(async () => {
    tenantId = (await db.tenant.create({ data: { name: "F04", slug: "test-f04-" + randomUUID() } })).id;
    officeId = (await db.office.create({ data: { tenantId, name: "F04" } })).id;
    actorUserId = (await account("ADMIN")).id;
    await lawyer(actorUserId, true);
    userId = (await account()).id;
    cardId = (await staff(userId)).id;
    nextUser = (await account()).id;
    next = (await staff(nextUser)).id;
  });
  afterEach(async () => {
    const where = { tenantId };
    await db.assignmentPool.updateMany({ where, data: { lastMemberId: null } });
    await db.assignmentPoolMember.deleteMany({ where });
    await db.assignmentPool.deleteMany({ where });
    await db.approvalDelegation.deleteMany({ where });
    await db.taskHistoryEvent.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.task.deleteMany({ where });
    await db.caseLawyer.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    // Büro silinince yalnız bu fixture'ın alıcı üyelikleri ve dönem kayıtları cascade ile temizlenir.
    await db.office.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: tenantId } });
  });
  afterAll(async () => { await Promise.all([db.$disconnect(), second.$disconnect()]); });

  const linkDelegations = (uid: string) => db.approvalDelegation.createMany({
    data: [true, false].map(outgoing => ({
      tenantId, delegatorUserId: outgoing ? uid : actorUserId, createdById: outgoing ? uid : actorUserId,
      delegateUserId: outgoing ? actorUserId : uid, actionCodes: ["CHANGE_STATUS"],
      startsAt: new Date(Date.now() + (outgoing ? -60000 : 3600000)), endsAt: new Date(Date.now() + 7200000),
      delegatorProof: "a".repeat(64), delegateProof: "b".repeat(64),
    })),
  });

  const prisma = db as PrismaService;
  const poolAudit = new AuditService(prisma);
  const availability = new PersonAvailabilityService();
  const scope = new WorkScopePermissionService(prisma, poolAudit);
  const pools = new AssignmentPoolService(prisma, new TaskAssignmentService(poolAudit, availability, scope),
    availability, scope, poolAudit);

  async function distribute(uid: string) {
    const { email } = await db.user.findFirstOrThrow({ where: { tenantId, id: uid } });
    await db.userInvite.create({ data: {
      tenantId, userId: uid, email, tokenHash: randomUUID(), invitedById: actorUserId,
      expiresAt: new Date(Date.now() + 86400000),
    } });
    const saved = await pools.save(tenantId, actorUserId, undefined, {
      name: randomUUID(), memberUserIds: [uid, nextUser], idempotencyKey: randomUUID(),
    });
    if (!("id" in saved)) throw new Error("Havuz oluşturulamadı.");
    return saved;
  }

  async function personalRecipient(id: string) {
    const writer = new OfficeWorkPoolMutationService(prisma);
    // Bu test bürosunun boş eski listelerinden zaman sınırlarını kur, sonra yönetici seçimini uygula.
    await writer.applyTargetState({
      tenantId, source: { mode: "ADOPT_LEGACY_SNAPSHOT" }, anchorPolicy: "PROVISION_MISSING",
      membershipProvenance: "LEGACY_CUTOVER_IMPORT",
    });
    await writer.applyTargetState({
      tenantId, actorUserId, source: { mode: "EXPLICIT", targetStates: { ESCALATION_MANAGER: [id] } },
    });
    expect(await second.officeWorkPoolMembership.count({
      where: { tenantId, memberLawyerId: id, revokedAt: null },
    })).toBe(1);
  }

  async function lawyerDistribution() {
    const uid = (await account()).id;
    const { id } = await lawyer(uid, true);
    await db.lawyer.updateMany({ where: { tenantId, userId: actorUserId }, data: { tckn: "10000000146" } });
    await db.lawyer.update({ where: { tenantId, id }, data: { tckn: "20000000046" } });
    const pool = await distribute(uid);
    await personalRecipient(id);
    const people = await delegationPrincipals(db, tenantId);
    const now = Date.now();
    const at = new Date(now + 7200000);
    await db.approvalDelegation.createMany({
      data: [uid, actorUserId].map(from => {
        const to = from === uid ? actorUserId : uid;
        return {
          tenantId, delegatorUserId: from, delegateUserId: to, createdById: from,
          delegatorProof: people.get(from)!.proof, delegateProof: people.get(to)!.proof,
          actionCodes: ["CHANGE_STATUS"], startsAt: new Date(now + (from === uid ? -60000 : 3600000)),
          endsAt: new Date(now + 86400000),
        };
      }),
    });
    expect(await currentDelegations(second, tenantId, undefined, undefined, at)).toHaveLength(2);
    return { id, uid, pool, at };
  }

  async function distributionState() {
    const where = { tenantId };
    const orderBy = { id: "asc" } as const;
    return {
      pools: await second.assignmentPool.findMany({ where, orderBy, include: { members: { orderBy } } }),
      personal: await second.officeWorkPoolMembership.findMany({ where, orderBy }),
      office: await second.office.findUniqueOrThrow({ where, select: { escalationManagerLawyerIds: true } }),
      delegation: await second.approvalDelegation.findMany({ where, orderBy }),
      invites: await second.userInvite.findMany({ where, orderBy }),
      accounts: await second.user.findMany({ where, orderBy, select: { id: true, tokenVersion: true, isActive: true } }),
      logs: await second.auditLog.findMany({ where, orderBy, select: { id: true } }),
    };
  }

  async function expectRemoved(uid: string, pool: { id: string; version: number }) {
    expect(await second.assignmentPool.findFirstOrThrow({
      where: { tenantId, id: pool.id }, include: { members: { orderBy: { position: "asc" } } },
    })).toMatchObject({
      version: pool.version + 1,
      members: [{ userId: uid, isActive: false }, { userId: nextUser, isActive: true }],
    });
    expect(await second.userInvite.findMany({ where: { tenantId, userId: uid } }))
      .toMatchObject([{ consumedAt: null, revokedAt: expect.any(Date) }]);
  }

  it.each(["freeze-access", "DELETE"] as const)("%s ile avukatın dağıtımı ve iki yöndeki onay devri kalıcı kapanır", async path => {
    const { id, uid, pool, at } = await lawyerDistribution();
    const app = await buildScopeApp(() => db, [OfficeLifecycleModule, LawyerModule]);
    try {
      const client = request(app.getHttpServer());
      const endpoint = "/office-lifecycle/people/LAWYER/" + id;
      if (path === "DELETE") {
        await client.delete("/lawyers/" + id).set("x-test-user-id", actorUserId).expect(200);
      } else {
        const freeze = () => client.post(endpoint + "/freeze-access").set("x-test-user-id", actorUserId).send({}).expect(200);
        const first = await freeze();
        expect((await freeze()).body).toEqual(first.body);
        await expectRemoved(uid, pool);
        expect(await second.lawyer.findUniqueOrThrow({ where: { tenantId, id } })).toMatchObject({ isActive: true });
        await client.post(endpoint + "/complete").set("x-test-user-id", actorUserId).send({}).expect(200);
      }
      await expectRemoved(uid, pool);
      expect(await second.auditLog.findMany({ where: { tenantId, entityId: id, action: "DISTRIBUTION_ACCESS_REVOKED" } }))
        .toMatchObject([{ userId: actorUserId, metadata: {
          reason: path === "DELETE" ? "OFFBOARDING" : "FREEZE", poolIds: [pool.id], delegations: 2,
        } }]);
      expect(await second.approvalDelegation.count({
        where: { tenantId, revokedById: actorUserId, revokedAt: { not: null } },
      })).toBe(2);
      expect(await second.officeWorkPoolMembership.findMany({ where: { tenantId, memberLawyerId: id } }))
        .toMatchObject([{ revokedByUserId: actorUserId, revokedAt: expect.any(Date) }]);
      expect((await second.office.findUniqueOrThrow({ where: { tenantId } })).escalationManagerLawyerIds).toEqual([]);
      const returned = await client.post("/lawyers/" + id + "/reactivate").set("x-test-user-id", actorUserId).send({}).expect(201);
      expect(returned.body).toMatchObject({ isActive: true, accountOpened: false, lawyerRank: "LAWYER" });
      expect(await second.user.findUniqueOrThrow({ where: { tenantId, id: uid } })).toMatchObject({ isActive: false });
      expect(await currentDelegations(second, tenantId, undefined, undefined, at)).toHaveLength(0);
      await expectRemoved(uid, pool);
    } finally { await app.close(); }
  });

  it.each(["freeze-access", "DELETE"] as const)("%s sonrası yeniden açılan personel eski sıradan görev almaz", async path => {
    const pool = await distribute(userId);
    const app = await buildScopeApp(() => db, [OfficeLifecycleModule, StaffModule]);
    try {
      const client = request(app.getHttpServer());
      const endpoint = "/staff/" + cardId;
      if (path === "DELETE") {
        await client.delete(endpoint).set("x-test-user-id", actorUserId).expect(200);
      } else {
        await api.freezeAccess(context());
        await frozen();
        await expectRemoved(userId, pool);
        await api.complete(context());
      }
      await expectRemoved(userId, pool);
      await client.post(endpoint + "/reactivate").set("x-test-user-id", actorUserId).send({
        staffType: "DIGER", canCreateCase: false, canEditCase: false, canGenerateDocuments: false,
        canApproveDocuments: false, canSeeFinance: false, canApproveFinance: false,
        canPrepareCollectionDisposition: false, canSendNotifications: false, isDefaultForNewCases: false,
      }).expect(201);
      const review = await client.get(endpoint + "/account-reopen-review").set("x-test-user-id", actorUserId).expect(200);
      expect(review.body.data.reopenable).toBe(true);
      await client.post(endpoint + "/account-reopen").set("x-test-user-id", actorUserId)
        .send({ reviewFingerprint: review.body.data.reviewFingerprint, keepGrantIds: [] }).expect(201);
      expect(await second.user.findUniqueOrThrow({ where: { tenantId, id: userId } })).toMatchObject({ isActive: true });
      await expectRemoved(userId, pool);
      const open = await db.task.create({ data: { tenantId, title: randomUUID(), createdById: actorUserId } });
      expect(await pools.assign(tenantId, actorUserId, open.id, { poolId: pool.id, idempotencyKey: randomUUID() }))
        .toMatchObject({ assigneeId: nextUser });
      expect((await second.task.findUniqueOrThrow({ where: { tenantId, id: open.id } })).assigneeId).toBe(nextUser);
    } finally { await app.close(); }
  });

  it.each(["LAST_ACTIVE_ADMIN", "LAST_ACTIVE_PARTNER"] as const)("%s ret kararında dağıtım ve davet korunur", async code => {
    if (code === "LAST_ACTIVE_PARTNER") await account("ADMIN");
    const { id } = await db.lawyer.findFirstOrThrow({ where: { tenantId, userId: actorUserId } });
    await distribute(actorUserId);
    await personalRecipient(id);
    const before = await distributionState();
    await expect(api.freezeAccess({ ...context(), cardType: "LAWYER", cardId: id })).rejects.toMatchObject({ response: { code } });
    expect(await distributionState()).toEqual(before);
  });

  it("erişim kapatma makbuzu yazılamazsa dağıtım, onay devri ve hesap aynı işlemde geri alınır", async () => {
    const { id } = await lawyerDistribution();
    const before = await distributionState();
    const failing = db.$extends({ query: { auditLog: { async create({ args, query }) {
      if (args.data.action === "OFFICE_ACCESS_FROZEN") throw new Error("freeze receipt unavailable");
      return query(args);
    } } } });
    await expect(service(failing as unknown as PrismaClient).freezeAccess({ ...context(), cardType: "LAWYER", cardId: id }))
      .rejects.toThrow("freeze receipt unavailable");
    expect(await distributionState()).toEqual(before);
  });

  it.each(["role", "lawyerRank", "tckn"] as const)("ara okuma olmadan %s geri alınsa da iki süreli yetki geri dönmez", async field => {
    const uid = (await account()).id;
    const { id } = await lawyer(uid);
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma);
    const svc = new LawyerService(prisma, audit, new OfficeApprovalService(prisma, audit));
    const actor = { userId: actorUserId, role: "ADMIN", requestId: randomUUID() };
    const identity = "10000000146";
    await db.lawyer.update({ where: { tenantId, id }, data: { tckn: identity } });
    await linkDelegations(uid);
    await svc.update(tenantId, id, { title: "Av." }, actor);
    expect(await db.approvalDelegation.count({ where: { tenantId, revokedAt: null } })).toBe(2);
    await svc.update(tenantId, id, field === "role" ? { role: "INTERN" } :
      field === "lawyerRank" ? { lawyerRank: "INTERN" } : { tckn: null }, actor);
    await svc.update(tenantId, id, field === "role" ? { role: "EMPLOYEE" } :
      field === "lawyerRank" ? { lawyerRank: "LAWYER" } : { tckn: identity }, actor);
    expect(await second.approvalDelegation.count({
      where: { tenantId, revokedAt: { not: null }, revokedById: actorUserId },
    })).toBe(2);
  });

  it("ayarları oluşturulmamış büroda hesap güvenle kapanır ve son ADMIN korunur", async () => {
    const where = { tenantId };
    await db.staffMember.updateMany({ where, data: { officeId: null } });
    await db.lawyer.updateMany({ where, data: { officeId: null } });
    await db.office.delete({ where });
    const admin = await db.lawyer.findFirstOrThrow({ where: { tenantId, userId: actorUserId } });
    await expect(api.freezeAccess({ ...context(), cardType: "LAWYER", cardId: admin.id }))
      .rejects.toMatchObject({ status: 409, response: { code: "LAST_ACTIVE_ADMIN" } });
    expect(await api.freezeAccess(context())).toMatchObject({ state: "FROZEN" });
    await frozen();
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma);
    const actor = { userId: actorUserId, requestId: randomUUID(), role: "ADMIN" };
    await new StaffService(prisma, audit, undefined, new OfficeApprovalService(prisma, audit))
      .remove(next, tenantId, actor);
    expect((await second.user.findUniqueOrThrow({ where: { tenantId, id: nextUser } })).isActive).toBe(false);
    expect(await db.office.count({ where })).toBe(0);
  });

  it.each(["STAFF", "LAWYER"] as const)("bürosuz çift bağda %s eski DELETE hesabı kapatamaz", async kind => {
    const secondCard = await lawyer(userId);
    await db.staffMember.updateMany({ where: { tenantId }, data: { officeId: null } });
    await db.lawyer.updateMany({ where: { tenantId }, data: { officeId: null } });
    await db.office.delete({ where: { tenantId } });
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const actor = { userId: actorUserId, requestId: randomUUID(), role: "ADMIN" };
    const close = kind === "STAFF" ? new StaffService(prisma, audit, undefined, approval).remove(cardId, tenantId, actor)
      : new LawyerService(prisma, audit, approval).delete(tenantId, secondCard.id, actor);
    await expect(close).rejects.toMatchObject({ status: 404 });
    expect(await second.user.count({ where: { tenantId, id: userId, isActive: true } })).toBe(1);
    expect(await second.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it.each(["STAFF", "LAWYER"] as const)("yabancı dosyada sorumlu %s eski DELETE ile kapatılamaz", async kind => {
    const subject = kind === "STAFF" ? userId : (await account()).id;
    const id = kind === "STAFF" ? cardId : (await lawyer(subject)).id;
    const foreign = await db.tenant.create({ data: { name: "F04", slug: randomUUID() } });
    try {
      await db.case.create({ data: {
        tenantId: foreign.id, fileNumber: randomUUID(), type: "GENERAL_EXECUTION",
        ...(kind === "STAFF" ? { responsibleStaffId: id } : { responsibleLawyerId: id }),
      } });
      await linkDelegations(subject);
      const prisma = db as PrismaService;
      const audit = new AuditService(prisma);
      const approval = new OfficeApprovalService(prisma, audit);
      const actor = { userId: actorUserId, requestId: randomUUID(), role: "ADMIN" };
      const close = kind === "STAFF" ? new StaffService(prisma, audit, undefined, approval).remove(id, tenantId, actor)
        : new LawyerService(prisma, audit, approval).delete(tenantId, id, actor);
      await expect(close).rejects.toMatchObject({ status: 404 });
      const where = { id, tenantId, isActive: true, userId: subject };
      expect(kind === "STAFF" ? await second.staffMember.count({ where }) : await second.lawyer.count({ where })).toBe(1);
      expect(await second.user.count({ where: { tenantId, id: subject, isActive: true } })).toBe(1);
      expect(await second.approvalDelegation.count({ where: { tenantId, revokedAt: null } })).toBe(2);
      expect(await second.auditLog.count({ where: { tenantId } })).toBe(0);
    } finally {
      await db.case.deleteMany({ where: { tenantId: foreign.id } });
      await db.tenant.delete({ where: { id: foreign.id } });
    }
  });

  it.each(["STAFF", "LAWYER"] as const)("pasif %s kartının açık işi eski DELETE tekrarında atlanmaz", async kind => {
    const id = kind === "STAFF" ? cardId : (await lawyer(nextUser)).id;
    const subject = kind === "STAFF" ? userId : nextUser;
    if (kind === "STAFF") await db.staffMember.update({ where: { id }, data: { isActive: false } });
    else {
      await db.staffMember.update({ where: { id: next }, data: { userId: null } });
      await db.lawyer.update({ where: { id }, data: { isActive: false } });
    }
    await db.user.update({ where: { id: subject }, data: { isActive: false } });
    await db.task.create({ data: { tenantId, title: randomUUID(), assigneeId: subject, createdById: actorUserId } });
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const actor = { userId: actorUserId, requestId: randomUUID(), role: "ADMIN" };
    const close = kind === "STAFF" ? new StaffService(prisma, audit, undefined, approval).remove(id, tenantId, actor)
      : new LawyerService(prisma, audit, approval).delete(tenantId, id, actor);
    await expect(close).rejects.toMatchObject({ status: 409, response: { code: "OPEN_WORK_REMAINS" } });
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("donmuş erişim kalıcıdır, açık iş varken kart kapanmaz ve atama iki kez yazılmaz", async () => {
    const work = await task();
    const before = await api.openWork(context());
    await expect(api.transfer(context(), body(before.fingerprint))).rejects.toMatchObject({ status: 409 });
    const version = (await db.user.findUniqueOrThrow({ where: { id: userId } })).tokenVersion;
    await api.freezeAccess(context());
    await api.freezeAccess(context());
    await frozen();
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).tokenVersion).toBe(version + 1);
    const current = await service(second).openWork(context());
    expect(current).toMatchObject({ state: "FROZEN", counts: { transfer: 1 } });
    await expect(api.complete(context())).rejects.toMatchObject({ response: { code: "OPEN_WORK_REMAINS" } });
    const command = body(current.fingerprint);
    const [a, b] = await Promise.all([api.transfer(context(), command), service(second).transfer(context(), command)]);
    expect(a).toEqual(b);
    await expect(api.transfer(context(), { ...command, target: null })).rejects.toMatchObject({ status: 409 });
    expect((await db.task.findUniqueOrThrow({ where: { id: work.id } })).assigneeId).toBe(nextUser);
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: work.id } })).toBe(1);
    await api.complete(context());
    expect(await api.openWork(context())).toMatchObject({ state: "COMPLETED", counts: { transfer: 0 } });
    expect((await db.staffMember.findUniqueOrThrow({ where: { id: cardId } })).isActive).toBe(false);
  });

  it("sıradan pasif hesap ayrılış değildir, değişen envanterde devir yapılmaz", async () => {
    await db.user.update({ where: { id: userId }, data: { isActive: false } });
    await expect(api.complete(context())).rejects.toMatchObject({ status: 409 });
    await api.freezeAccess(context());
    const { fingerprint } = await api.openWork(context());
    await task();
    await expect(api.transfer(context(), body(fingerprint))).rejects.toMatchObject({ status: 409 });
    await frozen();
  });

  it("yetkisiz aktör, büro dışı kart ve son etkin yönetici", async () => {
    await expect(api.freezeAccess({ ...context(), actorUserId: nextUser })).rejects.toMatchObject({ status: 403 });
    await expect(api.freezeAccess({ ...context(), cardId: randomUUID() })).rejects.toMatchObject({ status: 404 });
    const own = await db.lawyer.findFirstOrThrow({ where: { tenantId, userId: actorUserId } });
    await expect(api.freezeAccess({ ...context(), cardType: "LAWYER", cardId: own.id }))
      .rejects.toMatchObject({ response: { code: "LAST_ACTIVE_ADMIN" } });
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("HTTP kimliği, salt okuma ve giriş alanı sınırları", async () => {
    const app = await buildScopeApp(() => db, [OfficeLifecycleModule]);
    try {
      const path = "/office-lifecycle/people/STAFF/" + cardId;
      const client = request(app.getHttpServer());
      await client.get(path + "/open-work").expect(401);
      await client.get(path + "/open-work").set("x-test-user-id", nextUser).expect(403);
      await client.get(path + "/open-work").set("x-test-user-id", actorUserId).expect(200);
      await client.get(path + "/open-work?tenantId=foreign").set("x-test-user-id", actorUserId).expect(400);
      await client.post(path + "/freeze-access").set("x-test-user-id", actorUserId).send({ actorUserId }).expect(400);
      expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
      const work = await task();
      await client.post(path + "/freeze-access").set("x-test-user-id", actorUserId).send({}).expect(200);
      const state = await client.get(path + "/open-work").set("x-test-user-id", actorUserId).expect(200);
      const command = { requestId: randomUUID(), fingerprint: state.body.fingerprint, target: null };
      await client.post(path + "/transfer").set("x-test-user-id", actorUserId).send({ ...command, tenantId }).expect(400);
      await client.post(path + "/transfer").set("x-test-user-id", actorUserId).send(command).expect(200);
      await client.post(path + "/complete").set("x-test-user-id", actorUserId).send({}).expect(200);
      expect((await db.task.findFirstOrThrow({ where: { id: work.id } })).assigneeId).toBeNull();
    } finally { await app.close(); }
  });

  it("hesapsız avukatın iki sorumluluğu için açık üyelik kararı gerekir, tek ekleme vekâlet üretmez", async () => {
    const old = await lawyer(), to = await lawyer();
    const input = { ...context(), cardType: "LAWYER" as const, cardId: old.id };
    const c = await db.case.create({ data: {
      tenantId, fileNumber: randomUUID(), type: "GENERAL_EXECUTION", responsibleLawyerId: old.id,
    } });
    const legal = await db.caseLawyer.create({ data: {
      caseId: c.id, lawyerId: old.id, isResponsible: true, role: "RESPONSIBLE",
    } });
    expect(await api.freezeAccess(input)).toMatchObject({ state: "NO_ACCOUNT" });
    const snapshot = await api.openWork(input);
    expect(snapshot.counts.transfer).toBe(2);
    const single = { ...body(snapshot.fingerprint), target: { cardType: "LAWYER", cardId: to.id } };
    await expect(api.transfer(input, single)).rejects.toMatchObject({ status: 409 });
    expect(await db.caseLawyer.count({ where: { caseId: c.id } })).toBe(1);
    const result = await api.transfer(input, { ...single, addToCase: true });
    expect(result).toMatchObject({ transferred: 2, addedToCase: 1, warnings: ["Vekâletini kontrol edin"] });
    expect(await db.caseLawyer.findUnique({ where: { id: legal.id } })).toMatchObject({ isResponsible: false });
    expect(await db.caseLawyer.findMany({ where: { caseId: c.id, isResponsible: true } })).toMatchObject([{ lawyerId: to.id }]);
    expect(await db.case.findFirst({ where: { tenantId, id: c.id } })).toMatchObject({ responsibleLawyerId: to.id });
    expect(await db.auditLog.count({ where: { tenantId, entityType: "CASE_LAWYER", action: "CREATE" } })).toBe(1);
    expect(await db.powerOfAttorney.count({ where: { tenantId } })).toBe(0);
    const linked = await db.auditLog.findMany({ where: {
      tenantId, requestId: single.requestId, correlationId: single.requestId, userId: actorUserId,
    } });
    expect(linked).toHaveLength(4);
    expect(linked).toContainEqual(expect.objectContaining({
      action: "OFFICE_WORK_TRANSFER", policyRef: "OFFICE_F01",
      metadata: expect.objectContaining({ actorRole: "ADMIN", work: expect.arrayContaining([
        expect.objectContaining({ kind: "LEGAL", caseId: c.id }),
        expect.objectContaining({ kind: "OPERATION", caseId: c.id }),
      ]) }),
    }));
    await api.complete(input);
    for (const action of ["OFFICE_ACCESS_FROZEN", "OFFICE_DEPARTURE_COMPLETED"]) {
      expect(await db.auditLog.findFirstOrThrow({ where: { tenantId, action, entityId: old.id } })).toMatchObject({
        policyRef: "OFFICE_F01", metadata: expect.objectContaining({ actorRole: "ADMIN" }),
      });
    }
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: old.id } })).isActive).toBe(false);
  });

  it("hesapsız personelin dondurulmuş kartı başka dosyaya operasyon sorumlusu olamaz", async () => {
    const empty = await staff();
    const input = { ...context(), cardId: empty.id };
    const c = await db.case.create({ data: { tenantId, fileNumber: randomUUID(), type: "GENERAL_EXECUTION" } });
    await api.freezeAccess(input);
    const prisma = db as PrismaService;
    const owners = new ResponsibleCandidatesService(prisma, new AuditService(prisma), new CaseViewScopeService(prisma));
    await expect(owners.assignResponsiblePerson(tenantId, c.id, { responsibleStaffId: empty.id }, actorUserId))
      .rejects.toMatchObject({ status: 409 });
    await api.complete(input);
  });

  it("iki devralan ve açıkça atamasız bırakma, yazım sonunda iz hatasında tam geri alma", async () => {
    const work = await task(), other = await task(), free = await task();
    const secondTarget = await lawyer((await account()).id);
    const review = { status: "IN_PROGRESS" as const, reviewRequired: true, reviewStatus: "AWAITING",
      reviewSubmittedByUserId: userId, reviewSubmittedAt: new Date() };
    await db.task.update({ where: { id: work.id }, data: review });
    await api.freezeAccess(context());
    const snapshot = await api.openWork(context());
    const command = { requestId: randomUUID(), fingerprint: snapshot.fingerprint, items: [
      { kind: "TASK", id: work.id, target: target() },
      { kind: "TASK", id: other.id, target: { cardType: "LAWYER", cardId: secondTarget.id } },
      { kind: "TASK", id: free.id, target: null },
    ] };
    const failing = second.$extends({ query: { auditLog: { async create({ args, query }) {
      if (args.data.action === "OFFICE_WORK_TRANSFER") throw new Error("receipt unavailable");
      return query(args);
    } } } });
    await expect(service(failing as unknown as PrismaClient).transfer(context(), command)).rejects.toThrow("receipt unavailable");
    await frozen();
    expect(await db.task.count({ where: { tenantId, assigneeId: userId } })).toBe(3);
    expect(await db.taskHistoryEvent.count({ where: { tenantId } })).toBe(0);
    expect(await api.transfer(context(), command)).toMatchObject({ transferred: 3, unassigned: 1 });
    expect(await db.task.findUniqueOrThrow({ where: { id: work.id } })).toMatchObject({ ...review, assigneeId: nextUser });
    expect(await db.task.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ assigneeId: secondTarget.userId });
    expect(await db.task.findUniqueOrThrow({ where: { id: free.id } })).toMatchObject({ assigneeId: null });
    expect(await db.taskHistoryEvent.count({ where: { tenantId } })).toBe(3);
  });

  it.each(["STAFF", "LAWYER"] as const)("tamamlama sonrası eski DELETE kapanış izini değiştiremez (%s)", async cardType => {
    const link = cardType === "LAWYER" ? await lawyer((await account()).id) : await staff((await account()).id);
    const input = { ...context(), cardType, cardId: link.id };
    await api.freezeAccess(input);
    const completed = await api.complete(input);
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma), approval = new OfficeApprovalService(prisma, audit);
    const actor = { userId: actorUserId, role: "ADMIN", requestId: randomUUID() };
    const version = async () => (await db.user.findFirstOrThrow({ where: { id: link.userId!, tenantId } })).tokenVersion;
    const value = await version();
    if (cardType === "LAWYER") await new LawyerService(prisma, audit, approval).delete(tenantId, link.id, actor);
    else await new StaffService(prisma, audit, undefined, approval).remove(link.id, tenantId, actor);
    expect(await version()).toBe(value);
    expect(await api.openWork(input)).toMatchObject({ state: "COMPLETED", receiptId: completed.receiptId });
  });

  it("eski DELETE dosya görünüm kapsamını aşamaz", async () => {
    const old = await lawyer(), recipient = await lawyer();
    const c = await db.case.create({ data: { tenantId, fileNumber: randomUUID(), type: "GENERAL_EXECUTION" } });
    await db.caseLawyer.create({ data: { caseId: c.id, lawyerId: old.id, role: "RESPONSIBLE", isResponsible: true } });
    await db.caseLawyer.create({ data: { caseId: c.id, lawyerId: recipient.id, role: "ASSIGNED" } });
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const previous = process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = "true";
    try {
      const view = new CaseViewScopeService(prisma, new WorkScopePermissionService(prisma, audit));
      const svc = new LawyerService(prisma, audit, approval, view);
      await expect(svc.delete(tenantId, old.id, { userId: actorUserId }, recipient.id)).rejects.toMatchObject({ status: 404 });
      expect((await db.lawyer.findUniqueOrThrow({ where: { id: old.id } })).isActive).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
      else process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = previous;
    }
  });
});
