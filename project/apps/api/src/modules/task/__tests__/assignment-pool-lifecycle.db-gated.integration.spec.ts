// FINAL-R01 B08: ClientService içe aktarma grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında
// process.exit(1) verir (CI emsali: contact-followup-task-history). Bu testte PDF kullanılmaz.
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }));

import { turkeyToday } from '../../../common/turkey-calendar';
import { AbsenceTransferService } from '../../person-absence/absence-transfer.service';
import { PersonAbsenceService } from '../../person-absence/person-absence.service';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { ResponsibleCandidatesService } from '../../case/responsible-candidates.service';
import { PayoutApprovalPolicy } from '../../office-approval/client-payout-approval.policy';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { OfficeLifecycleService } from '../../office-lifecycle/office-lifecycle.service';
import { PoaExpiryDeliveryService } from '../../automation/poa-expiry-delivery.service';
import { CaseTaskEscalationService } from '../../escalation/case-task-escalation.service';
import { OperationalEscalationService } from '../../escalation/operational-escalation.service';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AuthService } from '../../auth/auth.service';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { OfficeModule } from '../../office/office.module';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { UpdateEscalationSettingsDto } from '../../office/dto/office-settings.dto';
import { OfficeService } from '../../office/office.service';
import { OfficeWorkPoolMutationService } from '../../office/work-pool/office-work-pool.mutation.service';
import { OfficeWorkPoolReader } from '../../office/work-pool/office-work-pool-reader.service';
import { currentDelegations, delegationPrincipals } from '../../office-approval/approval-delegation-policy';
import { PersonAvailabilityService } from '../../person-availability/person-availability.service';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { revokeDistributionAccessInTx } from '../assignment-pool-lifecycle';
import { AssignmentPoolService } from '../assignment-pool.service';
import { TaskStatus } from '../dto/task.dto';
import { TaskService } from '../task.service';
import { TaskAssignmentService } from '../task-assignment.service';
import { ClientService, contactTaskDedupeKey } from '../../client/client.service';
import { LawyerService } from '../../lawyer/lawyer.service';
import { StaffService } from '../../staff/staff.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Assignment pool lifecycle requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
type Tx = Prisma.TransactionClient;
type Departure = Parameters<typeof revokeDistributionAccessInTx>[1];
type Card = { userId: string; cardId: string; cardType: 'LAWYER' | 'STAFF' };
const kinds = ['ESCALATION_MANAGER', 'ESCALATION_FOUNDER'] as const;

describeDb('F05 — dağıtım yetkisinin işlem içi kaldırılması', () => {
  jest.setTimeout(60_000);
  const options = { datasources: { db: { url } } };
  const db = new PrismaClient(options);
  const blocker = new PrismaClient(options);
  const prisma = db as unknown as PrismaService;
  const reader = OfficeWorkPoolReader.fromPrisma(prisma);
  const mutation = new OfficeWorkPoolMutationService(prisma);
  const audit = new AuditService(prisma);
  const scope = new WorkScopePermissionService(prisma, audit);
  const availability = new PersonAvailabilityService();
  const pools = new AssignmentPoolService(prisma, new TaskAssignmentService(audit, availability, scope),
    availability, scope, audit);
  const originalSource = process.env.OFFICE_WORK_POOL_READ_SOURCE;
  let tenantId: string, officeId: string;
  let admin: Card, lawyer: Card, colleague: Card, staff: Card;

  async function account(tckn: string, cardType: Card['cardType'] = 'LAWYER', role: 'ADMIN' | 'USER' = 'USER'): Promise<Card> {
    const { id: userId } = await db.user.create({
      data: { tenantId, email: randomUUID() + '@example.test', name: 'F05', surname: 'Test', role },
    });
    const person = { tenantId, userId, officeId, tckn };
    const card = cardType === 'STAFF'
      ? await db.staffMember.create({ data: { ...person, firstName: 'F05', lastName: 'Test', staffType: 'DIGER' } })
      : await db.lawyer.create({ data: { ...person, name: 'F05', surname: 'Test', lawyerRank: 'PARTNER' } });
    return { userId, cardId: card.id, cardType };
  }

  beforeEach(async () => {
    tenantId = 'test-f05-departure-' + randomUUID();
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    officeId = (await db.office.create({
      data: { tenantId, name: 'F05', opEmailEnabled: false, opSmsEnabled: false, opStaffTypes: ['DIGER'] },
    })).id;
    admin = await account('10000000146', 'LAWYER', 'ADMIN');
    lawyer = await account('20000000046');
    colleague = await account('30000000014');
    staff = await account('40000000082', 'STAFF');
  });

  afterEach(async () => {
    if (originalSource === undefined) delete process.env.OFFICE_WORK_POOL_READ_SOURCE;
    else process.env.OFFICE_WORK_POOL_READ_SOURCE = originalSource;
    const where = { tenantId };
    await db.personAbsence.deleteMany({ where });
    await db.taskHistoryEvent.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.task.deleteMany({ where });
    await db.case.deleteMany({ where });
    await db.assignmentPool.updateMany({ where, data: { lastMemberId: null } });
    await db.assignmentPoolMember.deleteMany({ where });
    await db.assignmentPool.deleteMany({ where });
    await db.approvalDelegation.deleteMany({ where });
    await db.officeWorkPoolMembership.deleteMany({ where });
    await db.officeWorkPoolEpoch.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: tenantId } });
  });

  afterAll(async () => { await Promise.all([db.$disconnect(), blocker.$disconnect()]); });

  const departure = (card: Card, reason: Departure['reason'] = 'OFFBOARDING'): Departure =>
    ({ ...card, tenantId, actorUserId: admin.userId, reason });
  async function createPool(...cards: Card[]) {
    const result = await pools.save(tenantId, admin.userId, undefined, {
      name: randomUUID(), memberUserIds: cards.map(c => c.userId), idempotencyKey: randomUUID(),
    });
    if (!('id' in result)) throw new Error('Beklenmeyen havuz yanıtı.');
    return result;
  }
  const readPool = (id: string) => db.assignmentPool.findFirstOrThrow({
    where: { tenantId, id }, include: { members: { orderBy: { position: 'asc' } } },
  });
  const task = () => db.task.create({ data: { tenantId, title: 'F05', createdById: admin.userId } });
  const assign = (taskId: string, poolId: string) =>
    pools.assign(tenantId, admin.userId, taskId, { poolId, idempotencyKey: randomUUID() });
  const logs = () => db.auditLog.findMany({ where: { tenantId, action: 'DISTRIBUTION_ACCESS_REVOKED' } });
  const rows = () => db.officeWorkPoolMembership.findMany({ where: { tenantId }, orderBy: { id: 'asc' } });
  const delegations = () => db.approvalDelegation.findMany({ where: { tenantId }, orderBy: { id: 'asc' } });
  const office = () => db.office.findUniqueOrThrow({ where: { tenantId } });

  // Test yalnız dış işlemi temsil eder. F04 orkestrasyonu veya yetkilendirme kararı değildir.
  async function setActive(tx: Tx, card: Card, isActive: boolean) {
    const where = { tenantId, id: card.cardId };
    if (card.cardType === 'LAWYER') await tx.lawyer.update({ where, data: { isActive } });
    else await tx.staffMember.update({ where, data: { isActive } });
    await tx.user.update({ where: { tenantId, id: card.userId }, data: { isActive } });
  }

  async function seedB02(cardId = lawyer.cardId) {
    const day = 86_400_000;
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset * day);
    const legacy = [cardId, colleague.cardId];
    await db.office.update({
      where: { tenantId }, data: { escalationManagerLawyerIds: legacy, escalationFounderLawyerIds: legacy },
    });
    await db.officeWorkPoolEpoch.createMany({
      data: ([...kinds, 'OP_STAFF_TYPE'] as const).map(poolKind => ({
        tenantId, poolKind, knownFrom: at(-5), provenance: 'TENANT_PROVISIONED' as const,
      })),
    });
    const base = { tenantId, provenance: 'ADMIN_DECLARED' as const, createdByUserId: admin.userId };
    const data: Prisma.OfficeWorkPoolMembershipCreateManyInput[] = [
      { ...base, poolKind: 'OP_STAFF_TYPE', memberStaffType: 'DIGER', validFrom: at(-3) },
    ];
    for (const poolKind of kinds) {
      const personal = { ...base, poolKind, memberLawyerId: cardId };
      data.push(
        { ...personal, validFrom: at(-4), validUntil: at(-2) },
        { ...personal, validFrom: at(-2), validUntil: at(1) },
        { ...personal, validFrom: at(1) },
        { ...personal, validFrom: at(2), revokedAt: at(2), revokedByUserId: colleague.userId },
        { ...base, poolKind, memberLawyerId: colleague.cardId, validFrom: at(-3) },
      );
    }
    await db.officeWorkPoolMembership.createMany({ data });
    return { past: at(-3), future: at(1), later: at(3), initial: await rows() };
  }

  async function seedDelegations() {
    const people = await delegationPrincipals(db, tenantId);
    const now = Date.now();
    const grant = (from: Card, to: Card, hours: number) => ({
      id: randomUUID(), tenantId, delegatorUserId: from.userId, delegateUserId: to.userId, createdById: from.userId,
      delegatorProof: people.get(from.userId)!.proof, delegateProof: people.get(to.userId)!.proof,
      actionCodes: ['CHANGE_STATUS'], startsAt: new Date(now + hours * 3_600_000), endsAt: new Date(now + 86_400_000),
    });
    const outgoing = grant(lawyer, colleague, -2);
    const incoming = grant(admin, lawyer, 2);
    const other = grant(admin, colleague, -1);
    const previous = { ...grant(colleague, lawyer, -5), revokedAt: new Date(now - 3_600_000), revokedById: colleague.userId };
    await db.approvalDelegation.createMany({ data: [outgoing, incoming, other, previous] });
    const at = new Date(now + 3 * 3_600_000);
    const valid = async () => (await currentDelegations(db, tenantId, undefined, undefined, at)).map(row => row.id).sort();
    expect(await valid()).toEqual([outgoing.id, incoming.id, other.id].sort());
    const affected: string[] = [outgoing.id, incoming.id];
    return { affected, other: other.id, initial: await delegations(), valid };
  }

  async function expectReader(source: 'LEGACY' | 'EFFECTIVE_DATED', at: Date, expected: string[]) {
    process.env.OFFICE_WORK_POOL_READ_SOURCE = source;
    const current = await office();
    expect(await reader.lawyers(tenantId, 'ESCALATION_MANAGER', current.escalationManagerLawyerIds, at)).toEqual(expected);
    expect(await reader.lawyers(tenantId, 'ESCALATION_FOUNDER', current.escalationFounderLawyerIds, at)).toEqual(expected);
    expect(await reader.staffTypes(tenantId, current.opStaffTypes, at)).toEqual(['DIGER']);
  }

  it('ayrılışta geçmiş saklanır, iki avukat listesi, iki havuz ve iki yönlü devir aynı anda kapanır', async () => {
    const dates = await seedB02();
    const grants = await seedDelegations();
    const first = await createPool(lawyer, staff);
    const second = await createPool(lawyer);
    const unrelated = await createPool(colleague);
    const oldTask = await task();
    expect(await assign(oldTask.id, first.id)).toMatchObject({ assigneeId: lawyer.userId });
    const before = await readPool(first.id);
    const untouched = await readPool(unrelated.id);
    expect(before.lastMemberId).toBe(before.members[0].id);
    const prior = await office();
    await expectReader('EFFECTIVE_DATED', dates.later, [lawyer.cardId, colleague.cardId]);

    await db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(lawyer));
      await setActive(tx, lawyer, false);
    });
    const events = await logs();
    expect(events).toHaveLength(1);
    const effectiveAt = events[0].createdAt;
    const affected = dates.initial.filter(row => row.memberLawyerId === lawyer.cardId && !row.revokedAt &&
      (row.validUntil === null || row.validUntil.getTime() === dates.future.getTime()));
    expect(affected).toHaveLength(4);
    const revoked = affected.map(row => ({
      id: row.id, kind: row.poolKind, revokedAt: (row.validFrom > effectiveAt ? row.validFrom : effectiveAt).toISOString(),
    }));
    expect(events[0]).toMatchObject({
      userId: admin.userId, entityId: lawyer.cardId, entityType: 'LAWYER', actorType: 'HUMAN',
    });
    expect(events[0].metadata).toEqual({
      reason: 'OFFBOARDING', effectiveAt: effectiveAt.toISOString(), poolIds: [first.id, second.id].sort(),
      delegations: 2, revoked, removedFrom: ['escalationManagerLawyerIds', 'escalationFounderLawyerIds'],
    });
    expect(await delegations()).toEqual(grants.initial.map(row => grants.affected.includes(row.id)
      ? { ...row, revokedAt: effectiveAt, revokedById: admin.userId } : row));
    expect(await rows()).toEqual(dates.initial.map(row => {
      const change = revoked.find(r => r.id === row.id);
      return change ? { ...row, revokedAt: new Date(change.revokedAt), revokedByUserId: admin.userId, updatedAt: expect.any(Date) } : row;
    }));
    expect(await readPool(first.id)).toMatchObject({
      version: first.version + 1, lastMemberId: before.lastMemberId, isActive: true,
      members: [{ id: before.lastMemberId, isActive: false, userId: lawyer.userId }, { isActive: true, userId: staff.userId }],
    });
    expect(await readPool(second.id)).toMatchObject({ version: second.version + 1, members: [{ isActive: false }] });
    expect(await readPool(unrelated.id)).toEqual(untouched);
    expect(await db.task.findFirstOrThrow({ where: { tenantId, id: oldTask.id } })).toMatchObject({ assigneeId: lawyer.userId });
    for (const kind of kinds) {
      const legacy = kind === 'ESCALATION_MANAGER' ? prior.escalationManagerLawyerIds : prior.escalationFounderLawyerIds;
      for (const at of [dates.past, new Date(effectiveAt.getTime() - 1)]) {
        expect(await reader.lawyers(tenantId, kind, legacy, at)).toEqual([lawyer.cardId, colleague.cardId]);
      }
    }
    await db.$transaction(tx => setActive(tx, lawyer, true));
    for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
      for (const at of [effectiveAt, dates.future, dates.later]) await expectReader(source, at, [colleague.cardId]);
    }
    expect(await grants.valid()).toEqual([grants.other]);
    expect(await assign((await task()).id, first.id)).toMatchObject({ assigneeId: staff.userId });
    await expect(assign((await task()).id, second.id)).rejects.toBeInstanceOf(ConflictException);
  });

  it('dondurma sonrası hesap açılması üyeliği geri vermez, yalnız güncel sürümle yönetici yeniden seçebilir', async () => {
    const dates = await seedB02();
    const grants = await seedDelegations();
    const pool = await createPool(lawyer);
    await db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(lawyer, 'FREEZE'));
      await setActive(tx, lawyer, false);
    });
    expect(await logs()).toMatchObject([{ metadata: { reason: 'FREEZE', poolIds: [pool.id], delegations: 2 } }]);
    const update = (actor: string, version: number) => pools.save(tenantId, actor, pool.id, {
      name: pool.name, memberUserIds: [lawyer.userId], version, idempotencyKey: randomUUID(),
    });
    await expect(update(admin.userId, pool.version + 1)).rejects.toBeInstanceOf(BadRequestException);
    await db.$transaction(tx => setActive(tx, lawyer, true));
    const open = await task();
    await expect(assign(open.id, pool.id)).rejects.toBeInstanceOf(ConflictException);
    await expect(update(admin.userId, pool.version)).rejects.toBeInstanceOf(ConflictException);
    await expect(update(colleague.userId, pool.version + 1)).rejects.toBeInstanceOf(ForbiddenException);
    expect(await readPool(pool.id)).toMatchObject({ version: pool.version + 1, members: [{ isActive: false }] });
    await update(admin.userId, pool.version + 1);
    expect(await readPool(pool.id)).toMatchObject({ version: pool.version + 2, members: [{ isActive: true }] });
    expect(await assign(open.id, pool.id)).toMatchObject({ assigneeId: lawyer.userId });
    await expectReader('LEGACY', dates.later, [colleague.cardId]);
    await expectReader('EFFECTIVE_DATED', dates.later, [colleague.cardId]);
    expect(await grants.valid()).toEqual([grants.other]);
  });

  it('avukat değişiminde yeni sorumlu ve bağlı hesabı dış işlem bitene kadar kilitlenir', async () => {
    const input = { ...departure(lawyer), replacementLawyerId: colleague.cardId };
    const pool = await createPool(lawyer, colleague);
    await db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, input);
      const conflict = { code: 'P2010', meta: { code: '55P03' } };
      await expect(blocker.$queryRaw`SELECT id FROM "Lawyer" WHERE id = ${colleague.cardId} FOR UPDATE NOWAIT`)
        .rejects.toMatchObject(conflict);
      await expect(blocker.$queryRaw`SELECT id FROM "User" WHERE id = ${colleague.userId} FOR UPDATE NOWAIT`)
        .rejects.toMatchObject(conflict);
    });
    expect((await readPool(pool.id)).members.filter(m => m.isActive).map(m => m.userId)).toEqual([colleague.userId]);
  });

  it('eksik veya geçersiz yeni sorumlu ayrılışta eski bağları değiştirmez', async () => {
    const pool = await createPool(lawyer);
    const before = await readPool(pool.id);
    for (const [replacementLawyerId, failure] of [[randomUUID(), NotFoundException],
      [lawyer.cardId, BadRequestException], ['', BadRequestException]] as const) {
      const input = { ...departure(lawyer), replacementLawyerId };
      await expect(db.$transaction(tx => revokeDistributionAccessInTx(tx, input))).rejects.toBeInstanceOf(failure);
    }
    expect(await readPool(pool.id)).toEqual(before);
    expect(await logs()).toEqual([]);
  });

  it('personel ayrılışı OP_STAFF_TYPE veya diğer kişilerin yetkisini değiştirmez', async () => {
    const dates = await seedB02();
    const grants = await seedDelegations();
    const pool = await createPool(staff, lawyer);
    const prior = await office();
    await db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(staff));
      await setActive(tx, staff, false);
    });
    expect(await logs()).toMatchObject([{ entityType: 'STAFF', entityId: staff.cardId, userId: admin.userId,
      metadata: { reason: 'OFFBOARDING', poolIds: [pool.id], delegations: 0, revoked: [], removedFrom: [] } }]);
    expect(await readPool(pool.id)).toMatchObject({ version: pool.version + 1, members: [{ isActive: false }, { isActive: true }] });
    expect(await rows()).toEqual(dates.initial);
    expect(await office()).toEqual(prior);
    expect(await delegations()).toEqual(grants.initial);
    await db.$transaction(tx => setActive(tx, staff, true));
    expect(await assign((await task()).id, pool.id)).toMatchObject({ assigneeId: lawyer.userId });
  });

  it('hesapsız avukatın yalnız kişisel bildirim üyeliklerini kaldırır', async () => {
    const { id } = await db.lawyer.create({ data: { tenantId, officeId, name: 'F05', surname: 'Test' } });
    const dates = await seedB02(id);
    const grants = await seedDelegations();
    const pool = await createPool(lawyer);
    const before = await readPool(pool.id);
    await db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, { ...departure(lawyer), cardId: id, userId: null });
      await tx.lawyer.update({ where: { tenantId, id }, data: { isActive: false } });
    });
    expect(await logs()).toMatchObject([{ entityId: id, metadata: { poolIds: [], delegations: 0 } }]);
    expect(await readPool(pool.id)).toEqual(before);
    expect(await delegations()).toEqual(grants.initial);
    await expectReader('LEGACY', dates.later, [colleague.cardId]);
    await expectReader('EFFECTIVE_DATED', dates.later, [colleague.cardId]);
    await db.lawyer.update({ where: { tenantId, id }, data: { isActive: true } });
    await confirmSelection(id);
    await expectReader('EFFECTIVE_DATED', dates.later, [id, colleague.cardId]);
  });

  it('yanlış veya eksik hesap, bilinmeyen kart ve ikinci kart bağlantısı işlemdeki değişiklikleri geri alır', async () => {
    const dates = await seedB02();
    const grants = await seedDelegations();
    const pool = await createPool(lawyer, staff);
    const before = await readPool(pool.id);
    const prior = await office();
    const revoke = (args: Partial<Departure>) => db.$transaction(async tx => {
      await tx.user.update({ where: { tenantId, id: lawyer.userId }, data: { isActive: false } });
      await revokeDistributionAccessInTx(tx, { ...departure(lawyer), ...args });
    });
    await expect(revoke({ userId: staff.userId })).rejects.toBeInstanceOf(ConflictException);
    await expect(revoke({ userId: null })).rejects.toBeInstanceOf(ConflictException);
    await expect(revoke({ cardId: randomUUID() })).rejects.toBeInstanceOf(NotFoundException);
    await expect(revoke({ actorUserId: randomUUID() })).rejects.toBeInstanceOf(ForbiddenException);
    await db.staffMember.create({ data: { tenantId, officeId, userId: lawyer.userId,
      firstName: 'F05', lastName: 'Test', staffType: 'DIGER' } });
    await expect(revoke({})).rejects.toBeInstanceOf(ConflictException);
    expect(await db.user.count({ where: { tenantId, id: lawyer.userId, isActive: true } })).toBe(1);
    expect(await readPool(pool.id)).toEqual(before);
    expect(await rows()).toEqual(dates.initial);
    expect(await office()).toEqual(prior);
    expect(await delegations()).toEqual(grants.initial);
    expect(await logs()).toEqual([]);
  });

  it('başka büronun kartı ve hesabı yerel aktörle değiştirilemez', async () => {
    const other = 'test-f05-departure-' + randomUUID();
    const pool = await createPool(lawyer);
    const before = await readPool(pool.id);
    try {
      await db.tenant.create({ data: { id: other, name: other, slug: other } });
      await db.office.create({ data: { tenantId: other, name: 'F05', opEmailEnabled: false, opSmsEnabled: false } });
      const actor = await db.user.create({ data: {
        tenantId: other, email: randomUUID() + '@example.test', name: 'F05', surname: 'Test', role: 'ADMIN',
      } });
      await expect(db.$transaction(tx => revokeDistributionAccessInTx(tx, {
        ...departure(lawyer), actorUserId: actor.id, tenantId: other,
      }))).rejects.toBeInstanceOf(NotFoundException);
      await expect(db.$transaction(tx => revokeDistributionAccessInTx(tx, {
        ...departure(lawyer), actorUserId: actor.id,
      }))).rejects.toBeInstanceOf(ForbiddenException);
      expect(await readPool(pool.id)).toEqual(before);
      expect(await logs()).toEqual([]);
      expect(await db.auditLog.count({ where: { tenantId: other } })).toBe(0);
      await seedB02();
      await db.$transaction(tx => revokeDistributionAccessInTx(tx, departure(lawyer)));
      await expect(selectLawyers(actor.id)).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      await db.auditLog.deleteMany({ where: { tenantId: other } });
      await db.user.deleteMany({ where: { tenantId: other } });
      await db.office.deleteMany({ where: { tenantId: other } });
      await db.tenant.deleteMany({ where: { id: other } });
    }
  });

  it('dış işlemde geç hata denetim, hesap, kart, havuz, devir ve iki bildirim kaynağını birlikte geri alır', async () => {
    const dates = await seedB02();
    const grants = await seedDelegations();
    const pool = await createPool(lawyer);
    const before = await readPool(pool.id);
    const prior = await office();
    const lateError = new Error('sentetik son adım hatası');
    await expect(db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(lawyer));
      await setActive(tx, lawyer, false);
      expect(await tx.auditLog.count({ where: { tenantId, action: 'DISTRIBUTION_ACCESS_REVOKED' } })).toBe(1);
      throw lateError;
    })).rejects.toBe(lateError);
    expect(await db.user.count({ where: { tenantId, id: lawyer.userId, isActive: true } })).toBe(1);
    expect(await db.lawyer.count({ where: { tenantId, id: lawyer.cardId, isActive: true } })).toBe(1);
    expect(await readPool(pool.id)).toEqual(before);
    expect(await rows()).toEqual(dates.initial);
    expect(await office()).toEqual(prior);
    expect(await delegations()).toEqual(grants.initial);
    expect(await logs()).toEqual([]);
  });

  it.each(['LAWYER', 'STAFF'] as const)('%s kartı, hesap ve yönetici kilitleri dış işlem bitmeden bırakılmaz', async type => {
    const card = type === 'LAWYER' ? lawyer : staff;
    await blocker.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(card));
      // Durum değişikliği yapmadan önce kilitler yalnız iptal işlevinden gelebilir.
      const busy = { code: 'P2010', meta: { code: '55P03' } };
      for (const userId of [card.userId, admin.userId]) {
        await expect(db.$queryRaw`SELECT id FROM "User" WHERE "tenantId" = ${tenantId} AND id = ${userId} FOR UPDATE NOWAIT`)
          .rejects.toMatchObject(busy);
      }
      const probe = type === 'LAWYER'
        ? db.$queryRaw`SELECT id FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND id = ${card.cardId} FOR UPDATE NOWAIT`
        : db.$queryRaw`SELECT id FROM "StaffMember" WHERE "tenantId" = ${tenantId} AND id = ${card.cardId} FOR UPDATE NOWAIT`;
      await expect(probe).rejects.toMatchObject(busy);
      await setActive(tx, card, false);
    }, { timeout: 15_000 });
  });

  it('son yönetici kilidini beklerken havuz kilitli, kişi satırı serbest kalır', async () => {
    const pool = await createPool(lawyer);
    let pending: Promise<unknown> | undefined;
    let queued = false;
    await blocker.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR NO KEY UPDATE`;
      pending = db.$transaction(
        inner => revokeDistributionAccessInTx(inner, departure(lawyer)), { timeout: 15_000 },
      ).catch(error => error);
      queued = await waitForBlockedWriter(tx);
      if (!queued) return;
      await tx.$queryRaw`SELECT id FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND id = ${lawyer.cardId} FOR UPDATE NOWAIT`;
      await tx.$executeRaw`SAVEPOINT pool_probe`;
      await expect(tx.$queryRaw`SELECT id FROM "AssignmentPool" WHERE id = ${pool.id} FOR UPDATE NOWAIT`)
        .rejects.toMatchObject({ code: 'P2010', meta: { code: '55P03' } });
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT pool_probe`;
    }, { timeout: 15_000 });
    const result = await pending;
    expect(queued).toBe(true);
    expect(result).toBeUndefined();
    expect(await readPool(pool.id)).toMatchObject({ members: [{ isActive: false }] });
  });

  async function waitForBlockedWriter(tx: Tx) {
    const deadline = Date.now() + 5_000;
    do {
      const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS blocked`;
      if (row.blocked) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    return false;
  }

  const selectLawyers = (actorUserId?: string, cardId = lawyer.cardId, reselectionFingerprint?: string) =>
    mutation.applyTargetState({
      tenantId, actorUserId, source: { mode: 'EXPLICIT', reselectionFingerprint, targetStates: {
        ESCALATION_MANAGER: [cardId, colleague.cardId], ESCALATION_FOUNDER: [cardId, colleague.cardId],
      } },
    });

  async function requireConfirmation(attempt: Promise<unknown>): Promise<string> {
    const error = await attempt.then(() => undefined, reason => reason);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getStatus()).toBe(409);
    const response = error.getResponse();
    expect(response).toEqual({
      code: 'POOL_RESELECTION_REQUIRED', message: expect.any(String),
      reselectionFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    return response.reselectionFingerprint;
  }

  async function confirmSelection(cardId = lawyer.cardId) {
    const proof = await requireConfirmation(selectLawyers(admin.userId, cardId));
    return selectLawyers(admin.userId, cardId, proof);
  }

  async function freezeThenReactivate() {
    await db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(lawyer, 'FREEZE'));
      await setActive(tx, lawyer, false);
    });
    await db.$transaction(tx => setActive(tx, lawyer, true));
  }

  it('F01 HTTP eski formu reddeder, yalnız güncel yönetici kararı üyeliği açar ve S2 alanları gizli kalır', async () => {
    await seedB02();
    await freezeThenReactivate();
    const secret = randomUUID();
    const fixture = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, validate: () => ({ JWT_SECRET: secret }) }),
        PassportModule.register({ defaultStrategy: 'jwt' }), JwtModule.register({ secret }), ErrorLogModule, OfficeModule,
      ],
      providers: [AuthService, JwtStrategy],
    }).overrideProvider(PrismaService).useValue(db).compile();
    const app = fixture.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    try {
      await app.listen(0, '127.0.0.1');
      const path = '/office/escalation-settings';
      const bearer = (sub: string) => 'Bearer ' + fixture.get(JwtService).sign({ sub, tokenVersion: 0 }, { expiresIn: '10m' });
      const http = request(app.getHttpServer());
      const form = { escalationManagerLawyerIds: [lawyer.cardId, colleague.cardId] };
      const put = (user: string, data: object) => http.put(path).set('Authorization', bearer(user)).send(data);
      const stale = await put(admin.userId, form).expect(409);
      expect(stale.body).toMatchObject({ code: 'POOL_RESELECTION_REQUIRED', reselectionFingerprint: expect.any(String) });
      const confirmed = { ...form, reselectionFingerprint: stale.body.reselectionFingerprint };
      await put(colleague.userId, confirmed).expect(403);
      expect((await office()).escalationManagerLawyerIds).toEqual([colleague.cardId]);
      const saved = await put(admin.userId, confirmed).expect(200);
      expect((await office()).escalationManagerLawyerIds).toEqual(form.escalationManagerLawyerIds);
      const current = await http.get(path).set('Authorization', bearer(admin.userId)).expect(200);
      for (const response of [current, saved]) {
        expect(JSON.stringify(response.body)).not.toMatch(/escalationManagerLawyerIds|escalationFounderLawyerIds|reselectionFingerprint/);
      }
    } finally {
      await app.close();
    }
  });

  it('iki özel alıcı listesi bulunmayan veya büro dışındaki kartı yeni seçim olarak yazmaz', async () => {
    const api = new OfficeService(prisma, audit);
    const before = await office();
    const missing = randomUUID();
    await expect(api.updateEscalationSettings(tenantId, {
      escalationTeamLeadLawyerIds: [lawyer.cardId, missing],
    }, admin.userId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(api.updatePoaExpirySettings(tenantId, {
      poaExpiryRecipientLawyerIds: [missing],
    }, admin.userId)).rejects.toBeInstanceOf(NotFoundException);
    const other = 'test-f05-other-' + randomUUID();
    await db.tenant.create({ data: { id: other, slug: other, name: other } });
    try {
      const foreign = await db.lawyer.create({
        data: { tenantId: other, name: 'F05', surname: 'Test', tckn: '10000000146' },
      });
      await expect(api.updatePoaExpirySettings(tenantId, {
        poaExpiryRecipientLawyerIds: [foreign.id],
      }, admin.userId)).rejects.toBeInstanceOf(NotFoundException);
      expect(await office()).toEqual(before);
    } finally {
      await db.lawyer.deleteMany({ where: { tenantId: other } });
      await db.tenant.deleteMany({ where: { id: other } });
    }
  });

  it('tur başından kalan kart ve hesap önbelleği kapanmış alıcıyı geri getirmez', async () => {
    const email = 'recipient@example.test';
    const card = await db.lawyer.update({ where: { id: lawyer.cardId, tenantId }, data: { email } });
    const user = await db.user.update({ where: { id: lawyer.userId, tenantId }, data: { email } });
    const owner = await db.case.create({ data: {
      tenantId, fileNumber: randomUUID(), type: 'GENERAL_EXECUTION', responsibleLawyerId: card.id,
    } });
    const legacy = await db.case.create({ data: {
      tenantId, fileNumber: randomUUID(), type: 'GENERAL_EXECUTION', sorumluPersonelId: user.id,
    } });
    const ct = new CaseTaskEscalationService(prisma, {} as never, {} as never, reader);
    const poa = new PoaExpiryDeliveryService(prisma, {} as never, reader);
    const current = await office();
    const tasks = [
      { caseId: legacy.id, case: { tenantId, sorumluPersonel: user } },
      { caseId: owner.id, case: { tenantId, responsibleLawyer: card } },
    ];
    const lookup = (task: typeof tasks[number]) => ct['resolveRecipients'](tenantId, current, task, 'RESPONSIBLE');
    for (const task of tasks) expect((await lookup(task)).emails[0].email).toBe(email);
    const links = { lawyers: [{ isPrimary: true, lawyer: card }] };
    expect((await poa['resolveRecipientsForPoa'](links, tenantId))[0].email).toBe(email);
    await db.user.update({ where: { tenantId, id: user.id }, data: { isActive: false } });
    await db.lawyer.update({ where: { tenantId, id: card.id }, data: { isActive: false } });
    for (const task of tasks) expect((await lookup(task)).emails).toEqual([]);
    expect((await poa['resolveRecipientsForPoa'](links, tenantId)).map(r => r.email)).not.toContain(email);
  });

  it('normal izin yalnız seçimi etkiler, alıcı üyeliği, devir ve sıra kaydı iptal olmaz', async () => {
    await seedB02();
    const grants = await seedDelegations();
    const pool = await createPool(lawyer, staff);
    const initial = await readPool(pool.id);
    const previous = await rows();
    const before = await office();
    const view = new CaseViewScopeService(prisma, scope);
    const transfers = new AbsenceTransferService(prisma, lifecycle(), new TaskAssignmentService(audit, availability, scope),
      new ResponsibleCandidatesService(prisma, audit, view), view);
    const service = new PersonAbsenceService(prisma, new OfficeApprovalService(prisma, audit), audit, transfers);
    const input = { tenantId, actorUserId: admin.userId, cardId: lawyer.cardId, cardType: 'LAWYER' as const };
    const absence = await service.create(input, { startsAt: turkeyToday(), substituteUserId: colleague.userId });
    expect(await readPool(pool.id)).toEqual(initial);
    const first = await task();
    expect(await assign(first.id, pool.id)).toMatchObject({ assigneeId: staff.userId });
    expect((await readPool(pool.id)).members).toEqual(initial.members);
    expect(await rows()).toEqual(previous);
    expect(await delegations()).toEqual(grants.initial);
    expect(await office()).toEqual(before);
    const period = await db.personAbsence.findFirstOrThrow({ where: { tenantId, id: absence.id } });
    await service.cancel(input, absence.id, { version: period.updatedAt.toISOString() });
    expect(await assign((await task()).id, pool.id)).toMatchObject({ assigneeId: lawyer.userId });
    expect(await rows()).toEqual(previous);
    expect(await delegations()).toEqual(grants.initial);
    expect(await logs()).toEqual([]);
  });

  function lifecycle() {
    const view = new CaseViewScopeService(prisma, scope);
    return new OfficeLifecycleService(prisma, new OfficeApprovalService(prisma, audit), audit,
      new TaskAssignmentService(audit, availability, scope), new ResponsibleCandidatesService(prisma, audit, view),
      view, scope, new PayoutApprovalPolicy(prisma));
  }

  it.each([true, false])('F04 dondurma etkin kartı yedek ve kişisel alıcılardan çıkarır (hesaplı: %s)', async hasUser => {
    const email = 'recipient@example.test';
    const cardId = lawyer.cardId;
    const card = await db.lawyer.update({
      where: { tenantId, id: cardId },
      data: { email, mobilePhone: 'test-phone', role: 'OWNER', lawyerRank: 'MANAGER', ...(!hasUser && { userId: null }) },
    });
    await seedB02();
    await db.office.update({
      where: { tenantId }, data: { escalationTeamLeadLawyerIds: [cardId], poaExpiryRecipientLawyerIds: [cardId] },
    });
    const command = (id: string) => ({ tenantId, actorUserId: admin.userId, cardId: id, cardType: 'LAWYER' as const });
    const service = lifecycle();
    await service.freezeAccess(command(colleague.cardId));
    const before = await office();
    const op = new OperationalEscalationService(prisma, {} as never, {} as never, {} as never, reader);
    const ct = new CaseTaskEscalationService(prisma, {} as never, {} as never, reader);
    const poa = new PoaExpiryDeliveryService(prisma, {} as never, reader);
    const links = { lawyers: [{ isPrimary: true, lawyer: card }] };
    process.env.OFFICE_WORK_POOL_READ_SOURCE = 'LEGACY';
    expect((await op['resolveRecipients'](tenantId, before, 'MANAGER')).emails).toHaveLength(1);
    expect((await ct['resolveRecipients'](tenantId, before, {}, 'TEAM_LEAD')).emails).toHaveLength(1);
    expect((await poa['resolveRecipientsForPoa'](links, tenantId))[0].email).toBe(email);

    const owner = await db.case.create({ data: {
      tenantId, fileNumber: randomUUID(), type: 'GENERAL_EXECUTION', responsibleLawyerId: cardId,
    } });
    const frozen = await service.freezeAccess(command(cardId));
    expect(await service.freezeAccess(command(cardId))).toEqual(frozen);
    const after = await office();
    expect(after).toMatchObject({ escalationManagerLawyerIds: [], escalationFounderLawyerIds: [],
      escalationTeamLeadLawyerIds: [], poaExpiryRecipientLawyerIds: [], opStaffTypes: ['DIGER'] });
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: cardId } })).isActive).toBe(true);
    for (const source of ['LEGACY', 'EFFECTIVE_DATED']) {
      process.env.OFFICE_WORK_POOL_READ_SOURCE = source;
      for (const tier of ['MANAGER', 'FOUNDER'] as const) {
        for (const snapshot of [before, after]) {
          expect(await op['resolveRecipients'](tenantId, snapshot, tier)).toEqual({ emails: [], phones: [] });
          expect(await ct['resolveRecipients'](tenantId, snapshot, {}, tier)).toEqual({ emails: [], phones: [] });
        }
      }
      expect((await ct['resolveRecipients'](tenantId, before, {}, 'TEAM_LEAD')).emails).toEqual([]);
      expect((await ct['resolveRecipients'](tenantId, before, { caseId: owner.id, case: { tenantId, responsibleLawyer: card } }, 'RESPONSIBLE')).emails).toEqual([]);
      const recipients = await poa['resolveRecipientsForPoa'](links, tenantId);
      expect(recipients.map(recipient => recipient.email)).not.toContain(email);
      expect(recipients.map(recipient => recipient.source)).toEqual(['ADMIN_FALLBACK']);
    }
    const settings = new OfficeService(prisma, audit);
    const blocked = { response: { code: 'OFFBOARDING_IN_PROGRESS' } };
    await expect(selectLawyers(admin.userId)).rejects.toMatchObject(blocked);
    await expect(settings.updateEscalationSettings(tenantId, {
      escalationTeamLeadLawyerIds: [cardId],
    }, admin.userId)).rejects.toMatchObject(blocked);
    await expect(settings.updatePoaExpirySettings(tenantId, {
      poaExpiryRecipientLawyerIds: [cardId],
    }, admin.userId)).rejects.toMatchObject(blocked);
    expect(await office()).toEqual(after);
  });

  it.each(['LEGACY', 'EFFECTIVE_DATED'])('%s — tur başındaki kişisel seçim dondurma ve dönüşten sonra geçersizdir', async source => {
    process.env.OFFICE_WORK_POOL_READ_SOURCE = source;
    const email = 'returned@example.test';
    await db.lawyer.update({ where: { tenantId, id: lawyer.cardId }, data: { email } });
    await seedB02();
    const snapshot = await db.office.update({
      where: { tenantId }, data: { escalationTeamLeadLawyerIds: [lawyer.cardId], poaExpiryRecipientLawyerIds: [lawyer.cardId] },
    });
    const op = new OperationalEscalationService(prisma, {} as never, {} as never, {} as never, reader);
    const ct = new CaseTaskEscalationService(prisma, {} as never, {} as never, reader);
    const poa = new PoaExpiryDeliveryService(prisma, {} as never, reader);
    const recipients = async () => [
      (await ct['resolveRecipients'](tenantId, snapshot, {}, 'TEAM_LEAD')).emails,
      (await ct['resolveRecipients'](tenantId, snapshot, {}, 'MANAGER')).emails,
      (await op['resolveRecipients'](tenantId, snapshot, 'FOUNDER')).emails,
      await poa['resolveRecipientsForPoa']({ lawyers: [] }, tenantId),
    ].map(list => list.some(row => row.email === email));
    expect(await recipients()).toEqual([true, true, true, true]);
    await freezeThenReactivate();
    expect(await recipients()).toEqual([false, false, false, false]);
  });

  it('F04 dondurma personel türüne dokunmadan yalnız dondurulan kartı süzer', async () => {
    await seedB02();
    const backup = await account('50000000050', 'STAFF');
    const set = async (id: string, email: string) => db.staffMember.update({ where: { id, tenantId }, data: { email } });
    const person = await set(staff.cardId, 'person@example.test');
    await set(backup.cardId, 'other@example.test');
    const current = await office();
    const op = new OperationalEscalationService(prisma, {} as never, {} as never, {} as never, reader);
    const ct = new CaseTaskEscalationService(prisma, {} as never, {} as never, reader);
    process.env.OFFICE_WORK_POOL_READ_SOURCE = 'LEGACY';
    expect((await op['resolveRecipients'](tenantId, current, 'STAFF')).emails).toHaveLength(2);
    const owner = await db.case.create({ data: {
      tenantId, fileNumber: randomUUID(), type: 'GENERAL_EXECUTION', responsibleStaffId: person.id,
    } });
    await lifecycle().freezeAccess({ tenantId, actorUserId: admin.userId, cardType: 'STAFF', cardId: staff.cardId });
    expect((await office()).opStaffTypes).toEqual(['DIGER']);
    for (const source of ['LEGACY', 'EFFECTIVE_DATED']) {
      process.env.OFFICE_WORK_POOL_READ_SOURCE = source;
      const result = await op['resolveRecipients'](tenantId, current, 'STAFF');
      expect(result.emails.map(item => item.email)).toEqual(['other@example.test']);
      const task = { caseId: owner.id, case: { tenantId, responsibleStaff: person } };
      expect((await ct['resolveRecipients'](tenantId, current, task, 'RESPONSIBLE')).emails).toEqual([]);
    }
  });

  it('iki özel alıcı seçimi ayrılışta aynı işlemde kalkar, eski form ve başka alana ait teyit geri getirmez', async () => {
    await seedB02();
    const service = new OfficeService(prisma, audit);
    const team = { escalationTeamLeadLawyerIds: [colleague.cardId, lawyer.cardId] };
    const override = { poaExpiryRecipientLawyerIds: [colleague.cardId, lawyer.cardId] };
    const saveTeam = (reselectionFingerprint?: string) =>
      service.updateEscalationSettings(tenantId, { ...team, reselectionFingerprint }, admin.userId);
    const saveOverride = (reselectionFingerprint?: string) => {
      const input = { ...override, reselectionFingerprint };
      return service.updatePoaExpirySettings(tenantId, input, admin.userId);
    };
    await saveTeam();
    await saveOverride();
    const prior = await office();
    await expect(db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(lawyer));
      throw new Error('late failure');
    })).rejects.toThrow('late failure');
    expect(await office()).toEqual(prior);
    await freezeThenReactivate();
    const off = await office();
    expect(off.escalationTeamLeadLawyerIds).toEqual([colleague.cardId]);
    expect(off.poaExpiryRecipientLawyerIds).toEqual([colleague.cardId]);
    expect((await logs())[0].metadata).toMatchObject({
      removedFrom: expect.arrayContaining(['escalationTeamLeadLawyerIds', 'poaExpiryRecipientLawyerIds']),
    });
    const teamProof = await requireConfirmation(saveTeam());
    const overrideProof = await requireConfirmation(saveOverride(teamProof));
    expect(overrideProof).not.toBe(teamProof);
    expect(await requireConfirmation(saveTeam(overrideProof))).toBe(teamProof);
    expect(await office()).toEqual(off);
    await saveTeam(teamProof);
    await saveOverride(overrideProof);
    expect(await office()).toMatchObject({ ...team, ...override });
    expect((await rows()).every(r => [...kinds, 'OP_STAFF_TYPE'].includes(r.poolKind))).toBe(true);
  });

  it('B02 aynı yönetici formu ayrılıştan sonra yeni karar sayılmaz, onay aktör, hedef ve son ayrılışa bağlıdır', async () => {
    const dates = await seedB02();
    const other = await account('50000000050', 'LAWYER', 'ADMIN');
    const service = new OfficeService(prisma, audit);
    const form = {
      escalationFounderLawyerIds: [lawyer.cardId, colleague.cardId],
      escalationManagerLawyerIds: [lawyer.cardId, colleague.cardId],
    };
    const save = (body: UpdateEscalationSettingsDto, actor = admin.userId) =>
      service.updateEscalationSettings(tenantId, body, actor);
    await save(form);
    await freezeThenReactivate();
    const before = await rows();
    const prior = await office();
    const proof = await requireConfirmation(save(form));
    const confirmed = { ...form, reselectionFingerprint: proof };
    expect(await requireConfirmation(save(form))).toBe(proof);
    expect(await requireConfirmation(save(confirmed, other.userId))).not.toBe(proof);
    expect(await requireConfirmation(save({ ...confirmed, escalationFounderLawyerIds: [] }))).not.toBe(proof);
    expect(await requireConfirmation(save({ ...confirmed, opStaffTypes: ['SEKRETER'] }))).not.toBe(proof);
    await expect(save(confirmed, colleague.userId)).rejects.toBeInstanceOf(ForbiddenException);
    expect(await rows()).toEqual(before);
    expect(await office()).toEqual(prior);

    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const parse = (body: object) => pipe.transform(body, { type: 'body', metatype: UpdateEscalationSettingsDto });
    await expect(parse({ ...form, reselectionFingerprint: { set: proof } })).rejects.toBeInstanceOf(BadRequestException);
    await save(await parse(confirmed));
    const auditRows = await db.auditLog.findMany({ where: { tenantId, entityType: 'OFFICE_SETTINGS' } });
    expect(auditRows).toHaveLength(2);
    expect(JSON.stringify(auditRows)).not.toContain(proof);
    expect(await office()).not.toHaveProperty('reselectionFingerprint');
    await expectReader('EFFECTIVE_DATED', dates.later, [lawyer.cardId, colleague.cardId]);
    await freezeThenReactivate();
    const next = await requireConfirmation(save(confirmed));
    expect(next).not.toBe(proof);
    for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
      await expectReader(source, dates.later, [colleague.cardId]);
    }
    await save({ ...confirmed, reselectionFingerprint: next });
    await expectReader('EFFECTIVE_DATED', dates.later, [lawyer.cardId, colleague.cardId]);
  });

  it.each([false, true])('B02 INDETERMINATE tekrarı commit sonrası ayrılışı geri alamaz (önceki onay %s)', async confirmed => {
    const dates = await seedB02(confirmed ? lawyer.cardId : admin.cardId);
    if (confirmed) await freezeThenReactivate();
    const proof = confirmed ? await requireConfirmation(selectLawyers(admin.userId)) : undefined;
    let attempts = 0;
    // Yalnız ilk başarılı commit'in yanıtı kaybolur. İki deneme arasında gerçek bir ayrılış daha olur.
    const client = new Proxy(db, {
      get(target, key) {
        if (key !== '$transaction') return Reflect.get(target, key);
        return async (...args: unknown[]) => {
          attempts++;
          const run = target.$transaction as unknown as (...args: unknown[]) => Promise<unknown>;
          const result = await run.apply(target, args);
          if (attempts === 1) {
            await freezeThenReactivate();
            throw { code: 'P1017' };
          }
          return result;
        };
      },
    });
    const retrying = new OfficeWorkPoolMutationService(client as unknown as PrismaService);
    // İlk seçimdeki diğer avukatın mevcut ve ileri tarihli üyelikleri korunur.
    const retained = confirmed ? [colleague.cardId] : [admin.cardId, colleague.cardId];
    const next = await requireConfirmation(retrying.applyTargetState({
      tenantId, actorUserId: admin.userId, source: { mode: 'EXPLICIT', reselectionFingerprint: proof, targetStates: {
        ESCALATION_MANAGER: [lawyer.cardId, ...retained], ESCALATION_FOUNDER: [lawyer.cardId, ...retained],
      } },
    }));
    expect(attempts).toBe(2);
    expect(next).not.toBe(proof);
    expect(await logs()).toHaveLength(confirmed ? 2 : 1);
    for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
      await expectReader(source, dates.later, retained);
    }
  });

  it('B02 dondurmanın arkasında bekleyen yönetici seçimi kişisel üyeliği geri açamaz', async () => {
    const dates = await seedB02();
    let queued = false;
    let pending: Promise<unknown> | undefined;
    await blocker.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(lawyer, 'FREEZE'));
      pending = selectLawyers(admin.userId).catch(error => error);
      queued = await waitForBlockedWriter(tx);
      await setActive(tx, lawyer, false);
    }, { timeout: 15_000 });
    const outcome = await pending;
    expect(queued).toBe(true);
    expect(outcome).toBeInstanceOf(ForbiddenException);
    expect(await rows()).toHaveLength(dates.initial.length);
    for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
      await expectReader(source, dates.later, [colleague.cardId]);
    }
  });

  it('B02 yeniden seçimi etkin kart, varsa etkin hesap ve açık yönetici kararına bağlıdır', async () => {
    const dates = await seedB02();
    await db.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(lawyer));
      await tx.lawyer.update({ where: { tenantId, id: lawyer.cardId }, data: { isActive: false } });
    });
    const before = await rows();
    const prior = await office();
    await expect(selectLawyers(admin.userId)).rejects.toBeInstanceOf(ForbiddenException);
    await db.lawyer.update({ where: { tenantId, id: lawyer.cardId }, data: { isActive: true } });
    await db.user.update({ where: { tenantId, id: lawyer.userId }, data: { isActive: false } });
    await expect(selectLawyers(admin.userId)).rejects.toBeInstanceOf(ForbiddenException);
    await db.user.update({ where: { tenantId, id: lawyer.userId }, data: { isActive: true } });
    await expect(selectLawyers()).rejects.toBeInstanceOf(ForbiddenException);
    await expect(new OfficeService(prisma, audit).updateEscalationSettings(tenantId, {
      escalationManagerLawyerIds: [lawyer.cardId], opStaffTypes: ['SEKRETER'], opReminderDays: 7,
    }, colleague.userId)).rejects.toMatchObject({ status: 403 });
    expect(await rows()).toEqual(before);
    expect(await office()).toEqual(prior);

    const result = await confirmSelection();
    const additions = (await rows()).filter(row => !before.some(old => old.id === row.id));
    expect(additions).toHaveLength(2);
    for (const row of additions) {
      expect(row).toMatchObject({ memberLawyerId: lawyer.cardId, createdByUserId: admin.userId,
        provenance: 'ADMIN_DECLARED', validFrom: result.effectiveAt, revokedAt: null });
    }
    // İki tarafta da mevcut üyeyi korumak yeni seçim değildir.
    await selectLawyers(colleague.userId);
    expect(await rows()).toHaveLength(before.length + 2);
    for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
      await expectReader(source, dates.later, [lawyer.cardId, colleague.cardId]);
    }
  });

  it('B02 tek yüzeydeki eski üyelik ne catch-up ne de yetkisiz açık seçimle geri yüklenir', async () => {
    await seedB02();
    await db.$transaction(tx => revokeDistributionAccessInTx(tx, departure(lawyer)));
    const before = await rows();
    // Yalnız legacy tarafında eski bir seçim var. Catch-up için yönetici kimliği de yeterli değildir.
    await db.office.update({ where: { tenantId }, data: {
      escalationManagerLawyerIds: [lawyer.cardId, colleague.cardId],
    } });
    await expect(mutation.applyTargetState({
      tenantId, actorUserId: admin.userId, source: { mode: 'ADOPT_LEGACY_SNAPSHOT' },
      membershipProvenance: 'LEGACY_CUTOVER_IMPORT',
    })).rejects.toBeInstanceOf(ForbiddenException);
    expect(await rows()).toEqual(before);
    await confirmSelection();
    // Yalnız dönemsel tarafta bulunan üyeyi legacy'ye taşımak da yeni bir seçimdir.
    const normalized = await rows();
    const drift = await db.office.update({ where: { tenantId }, data: {
      escalationFounderLawyerIds: [colleague.cardId],
    } });
    await expect(selectLawyers(colleague.userId)).rejects.toBeInstanceOf(ForbiddenException);
    expect(await office()).toEqual(drift);
    await confirmSelection();
    expect(await rows()).toEqual(normalized);
    expect((await office()).escalationFounderLawyerIds).toEqual([lawyer.cardId, colleague.cardId]);
  });

  it('B02 ayrılış kaydı olmayan ilk seçim ve rutin pasiflik mevcut davranışı korur', async () => {
    await seedB02();
    await db.$transaction(tx => revokeDistributionAccessInTx(tx, departure(lawyer)));
    const newcomer = await account('50000000050');
    await db.lawyer.update({ where: { tenantId, id: newcomer.cardId }, data: { isActive: false } });
    const { effectiveAt } = await selectLawyers(colleague.userId, newcomer.cardId);
    await expectReader('EFFECTIVE_DATED', effectiveAt, [newcomer.cardId, colleague.cardId]);
  });

  it.each(['INACTIVE', 'NO_OFFICE', 'STAFF', 'DUAL'] as const)(
    'B02 yönetici bağı %s olunca eski onay geçersizdir ve yeni onay verilemez',
    async kind => {
      await seedB02();
      await freezeThenReactivate();
      const before = await rows();
      const prior = await office();
      const proof = await requireConfirmation(selectLawyers(admin.userId));
      const where = { tenantId, id: admin.cardId };
      if (kind === 'STAFF' || kind === 'DUAL') {
        if (kind === 'STAFF') await db.lawyer.update({ where, data: { userId: null } });
        await db.staffMember.update({ where: { tenantId, id: staff.cardId }, data: { userId: admin.userId } });
      } else {
        await db.lawyer.update({ where, data: kind === 'INACTIVE' ? { isActive: false } : { officeId: null } });
      }
      await expect(selectLawyers(admin.userId, lawyer.cardId, proof)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(selectLawyers(admin.userId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await rows()).toEqual(before);
      expect(await office()).toEqual(prior);
    },
  );

  it('B02 kartsız yönetici seçim yapabilir, kullanıcı kilidini beklerken yeni bağlanan kartı atlayamaz', async () => {
    await seedB02();
    await freezeThenReactivate();
    const before = await rows();
    const { id } = await db.user.create({
      data: { tenantId, role: 'ADMIN', email: randomUUID() + '@example.test', name: 'F05', surname: 'Test' },
    });
    const proof = await requireConfirmation(selectLawyers(id));
    const attempt = () => selectLawyers(id, lawyer.cardId, proof);
    const where = { tenantId, id: admin.cardId };
    let pending: Promise<unknown> | undefined;
    let queued = false;
    await blocker.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE "tenantId" = ${tenantId} AND id = ${id} FOR UPDATE`;
      pending = attempt().catch(error => error);
      queued = await waitForBlockedWriter(tx);
      await tx.lawyer.update({ where, data: { userId: id, isActive: false } });
    }, { timeout: 15_000 });
    const outcome = await pending;
    expect(queued).toBe(true);
    expect(outcome).toBeInstanceOf(ForbiddenException);
    expect(await rows()).toEqual(before);
    await db.lawyer.update({ where, data: { userId: null } });
    await attempt();
    expect((await office()).escalationManagerLawyerIds).toEqual([lawyer.cardId, colleague.cardId]);
  });

  it.each([false, true])('B02 yeni kartlar hesaplardan önce sıralı kilitlenir (yeniden seçim %s)', async mixed => {
    await seedB02();
    if (mixed) await freezeThenReactivate();
    const y = await account('50000000050');
    const z = await account('60000000096');
    const [first, last] = await db.lawyer.findMany({
      where: { tenantId, id: { in: [y.cardId, z.cardId] } }, orderBy: { id: 'asc' }, select: { id: true },
    });
    // İlk kez seçilen pasif kart, aynı istekte bir yeniden seçim olsa da eski kurala tabidir.
    await db.lawyer.update({ where: { tenantId, id: first.id }, data: { isActive: false } });
    const targets = [last.id, first.id, lawyer.cardId, colleague.cardId];
    const choose = (reselectionFingerprint?: string) => mutation.applyTargetState({
      tenantId, actorUserId: admin.userId, source: { mode: 'EXPLICIT', reselectionFingerprint,
        targetStates: { ESCALATION_MANAGER: targets } },
    });
    const proof = mixed ? await requireConfirmation(choose()) : undefined;
    let pending: Promise<unknown> | undefined;
    let queued = false;
    let unlocked: { id: string }[] = [];
    let available: { id: string }[] = [];
    await blocker.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND id = ${last.id} FOR UPDATE`;
      pending = choose(proof).catch(error => error);
      queued = await waitForBlockedWriter(tx);
      unlocked = await tx.$queryRaw`SELECT id FROM "Lawyer"
        WHERE "tenantId" = ${tenantId} AND id = ${first.id} FOR UPDATE SKIP LOCKED`;
      available = await tx.$queryRaw`SELECT id FROM "User"
        WHERE "tenantId" = ${tenantId} AND id = ${admin.userId} FOR UPDATE SKIP LOCKED`;
    }, { timeout: 15_000 });
    const outcome = await pending;
    expect(queued).toBe(true);
    expect({ unlocked, available }).toEqual({ unlocked: [], available: [{ id: admin.userId }] });
    expect(outcome).toMatchObject({ effectiveAt: expect.any(Date) });
    expect((await office()).escalationManagerLawyerIds).toEqual(targets);
  });

  it.each(['ADMIN', 'USER', 'LAWYER', 'ACTOR_LAWYER'] as const)('B02 yeniden seçimi %s kilidinde bekler ve güncel durumu kullanır', async kind => {
    await seedB02();
    await db.$transaction(tx => revokeDistributionAccessInTx(tx, departure(lawyer)));
    const before = await rows();
    let queued = false;
    let pending: Promise<unknown> | undefined;
    await blocker.$transaction(async tx => {
      if (kind === 'LAWYER' || kind === 'ACTOR_LAWYER') {
        const id = kind === 'LAWYER' ? lawyer.cardId : admin.cardId;
        await tx.lawyer.update({ where: { tenantId, id }, data: { isActive: false } });
      } else {
        const id = kind === 'ADMIN' ? admin.userId : lawyer.userId;
        await tx.user.update({ where: { tenantId, id }, data: { isActive: false } });
      }
      pending = selectLawyers(admin.userId).catch(error => error);
      queued = await waitForBlockedWriter(tx);
    }, { timeout: 15_000 });
    const outcome = await pending;
    expect(queued).toBe(true);
    expect(outcome).toBeInstanceOf(ForbiddenException);
    expect(await rows()).toEqual(before);
  });

  const tasks = new TaskService(prisma, scope, audit);
  it.each([TaskStatus.PENDING, TaskStatus.IN_PROGRESS])('ayrılışla yarışan yeniden açma kapalı görevden eski atananı taşımaz (%s)', async status => {
    const { id } = await db.task.create({
      data: { tenantId, title: 'Kapalı', createdById: admin.userId, status: 'COMPLETED', assigneeId: staff.userId },
    });
    let pending: Promise<unknown> | undefined;
    let queued = false;
    await blocker.$transaction(async tx => {
      await revokeDistributionAccessInTx(tx, departure(staff));
      pending = tasks.update(tenantId, id, admin.userId, { status }).catch(error => error);
      queued = await waitForBlockedWriter(tx);
      await setActive(tx, staff, false);
    }, { timeout: 15_000 });
    expect(await pending).toBeInstanceOf(BadRequestException);
    expect(queued).toBe(true);
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: id } })).toBe(0);
    await expect(tasks.update(tenantId, id, admin.userId, { status })).rejects.toBeInstanceOf(BadRequestException);
    await expect(tasks.update(tenantId, id, admin.userId, { title: 'Düzenlendi' }))
      .resolves.toMatchObject({ status: 'COMPLETED', title: 'Düzenlendi', assigneeId: staff.userId });
    const assigneeId = status === TaskStatus.PENDING ? null : colleague.userId;
    await expect(tasks.update(tenantId, id, admin.userId, { status, assigneeId: assigneeId as string }))
      .resolves.toMatchObject({ status, assigneeId });
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: id, eventType: 'REOPENED' } })).toBe(1);
  });

  it.each(['ASSIGNEE', 'STATUS', 'CLOSE'] as const)('kilit beklerken atanan veya durum değiştiğinde yeniden açma planı geçersizdir (%s)', async change => {
    const { id } = await db.task.create({
      data: { tenantId, title: 'Güncel', createdById: admin.userId, status: change === 'CLOSE' ? 'PENDING' : 'COMPLETED', assigneeId: staff.userId },
    });
    let pending: Promise<unknown> | undefined;
    await blocker.$transaction(async tx => {
      await tx.task.update({ where: { id }, data: change === 'ASSIGNEE' ? { assigneeId: lawyer.userId }
        : { status: change === 'CLOSE' ? 'COMPLETED' : 'CANCELLED' } });
      pending = tasks.update(tenantId, id, admin.userId, { status: TaskStatus.IN_PROGRESS }).catch(error => error);
      expect(await waitForBlockedWriter(tx)).toBe(true);
    }, { timeout: 15_000 });
    expect(await pending).toBeInstanceOf(ConflictException);
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: id } })).toBe(0);
  });

  it('iptalden doğrudan kontrole gönderirken yetkili tek kontrolcü atanan olabilir, işi yapan olamaz', async () => {
    const { id } = await db.task.create({
      data: { tenantId, title: 'Kontrol', createdById: admin.userId, status: 'CANCELLED', assigneeId: admin.userId, reviewRequired: true },
    });
    await expect(tasks.update(tenantId, id, staff.userId, { status: TaskStatus.COMPLETED }))
      .resolves.toMatchObject({ status: 'IN_PROGRESS', reviewStatus: 'AWAITING', reviewSubmittedByUserId: staff.userId });
  });

  it('kontrollü işi açık duruma geri taşırken tek kontrolcüye atanmış bırakamaz', async () => {
    const { id } = await db.task.create({
      data: { tenantId, title: 'Kontrol', createdById: admin.userId, status: 'COMPLETED', assigneeId: admin.userId, reviewRequired: true },
    });
    await expect(tasks.update(tenantId, id, staff.userId, { status: TaskStatus.PENDING })).rejects.toBeInstanceOf(ConflictException);
  });

  it('ayrılışla yarışan yeni üyelik ve görev ataması kilitten sonra eski yetkiyi kullanamaz', async () => {
    const pool = await createPool(lawyer);
    const open = await task();
    // Beklemeyi süre üzerinden varsayma. Bağımsız istemci tek bağlantılı da olabileceğinden
    // her yarışçı ayrı işlemde aynı davranışla sınanır.
    let pending: Promise<unknown> | undefined;
    for (const operation of ['CREATE', 'ASSIGN'] as const) {
      const card = operation === 'CREATE' ? staff : lawyer;
      let queued = false;
      await blocker.$transaction(async tx => {
        await revokeDistributionAccessInTx(tx, departure(card));
        pending = (operation === 'CREATE' ? createPool(card) : assign(open.id, pool.id)).catch(error => error);
        queued = await waitForBlockedWriter(tx);
        await setActive(tx, card, false);
      }, { timeout: 15_000 });
      const outcome = await pending;
      expect(queued).toBe(true);
      expect(outcome).toBeInstanceOf(operation === 'CREATE' ? BadRequestException : ConflictException);
    }
    expect(await db.assignmentPool.count({ where: { tenantId } })).toBe(1);
    expect(await db.task.findFirstOrThrow({ where: { tenantId, id: open.id } })).toMatchObject({ assigneeId: null });
    expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId: open.id } })).toBe(0);
    expect(await readPool(pool.id)).toMatchObject({ version: pool.version + 1, lastMemberId: null, members: [{ isActive: false }] });
    expect(await logs()).toHaveLength(2);
  });

  /**
   * FINAL-R01 B08 — F04 (izin, ayrılış) ile F05 (dağıtım yetkisi, otomatik üretici) ARDIŞIK zinciri.
   * Parçalar yukarıda tek tek sınanır; burada aynı kişi için sırayla GERÇEK ürün servisleri çalışır:
   * PersonAbsenceService (izin), OfficeLifecycleService (dondurma, ayrılışı tamamlama), LawyerService ve
   * StaffService (kartın dönüşü, personel hesabının açılması), AssignmentPoolService, OfficeWorkPool yeniden
   * seçimi, TaskService ve müvekkil iletişim takibi üreticisi (ClientService.syncContactFollowUpTask).
   * Avukatın KAPATILMIŞ hesabını yeniden açan bir ürün ucu yoktur (yalnız yeni davet); en kötü durum olarak
   * aynı hesap doğrudan etkinleştirilir. Personelde gerçek hesap açma ucu kullanılır.
   */
  describe('FINAL-R01 B08 — F04 izin ve ayrılışı ile F05 dağıtım ve üretici çapraz zinciri', () => {
    type FollowUpClient = { id: string; phone?: string | null; email?: string | null; contactFollowUpStatus?: string | null };
    const syncContactFollowUpTask = (ClientService.prototype as unknown as {
      syncContactFollowUpTask(this: { prisma: unknown; audit: AuditService }, tenantId: string, client: FollowUpClient): Promise<unknown>;
    }).syncContactFollowUpTask;
    const produce = (clientId: string) => syncContactFollowUpTask.call({ prisma: db, audit }, tenantId, { id: clientId });
    const command = (card: Card) => ({ tenantId, actorUserId: admin.userId, cardId: card.cardId, cardType: card.cardType });
    const actor = () => ({ userId: admin.userId, role: 'ADMIN', requestId: randomUUID() });
    const historyOf = (taskId: string) => db.taskHistoryEvent.findMany({
      where: { tenantId, taskId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const availabilityOf = async (userId: string) =>
      (await db.$transaction(tx => availability.getAvailability(tx, tenantId, [userId], new Date()))).get(userId);
    const leaveState = async () => ({
      periods: await db.personAbsence.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      trail: await db.auditLog.findMany({ where: { tenantId, entityType: 'PERSON_ABSENCE' }, orderBy: { id: 'asc' } }),
    });
    const activeMembers = async (poolId: string) =>
      (await readPool(poolId)).members.filter(member => member.isActive).map(member => member.userId);
    function absences() {
      const view = new CaseViewScopeService(prisma, scope);
      const transfers = new AbsenceTransferService(prisma, lifecycle(), new TaskAssignmentService(audit, availability, scope),
        new ResponsibleCandidatesService(prisma, audit, view), view);
      return new PersonAbsenceService(prisma, new OfficeApprovalService(prisma, audit), audit, transfers);
    }

    afterEach(async () => {
      // Dış afterEach müvekkil satırını silmez; önce göreve bağlı satırlar kaldırılır.
      await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
      await db.task.deleteMany({ where: { tenantId } });
      await db.client.deleteMany({ where: { tenantId } });
    });

    /** Üreticinin gerçek görevi: yönetici kişiye atar, kişi kendisi kapatır (ikisi de TaskService). */
    async function closedProducerTask(card: Card) {
      const client = await db.client.create({ data: { tenantId, displayName: 'B08 Sentetik Müvekkil', type: 'COMPANY' } });
      await produce(client.id);
      const { id } = await db.task.findUniqueOrThrow({ where: { dedupeKey: contactTaskDedupeKey(client.id) } });
      await tasks.update(tenantId, id, admin.userId, { assigneeId: card.userId });
      await tasks.update(tenantId, id, card.userId, { status: TaskStatus.COMPLETED });
      const closed = await db.task.findUniqueOrThrow({ where: { id } });
      expect(closed).toMatchObject({ status: 'COMPLETED', assigneeId: card.userId, completedByUserId: card.userId });
      const history = await historyOf(id);
      expect(history.map(row => [row.eventType, row.actorType, row.actorUserId, row.toValue])).toEqual([
        ['CREATED', 'SYSTEM', null, 'PENDING'],
        ['ASSIGNEE_CHANGED', 'USER', admin.userId, card.userId],
        ['STATUS_CHANGED', 'USER', card.userId, 'COMPLETED'],
      ]);
      return { clientId: client.id, taskId: id, closed, history };
    }

    /**
     * Üretici yeniden tetiklenir. Beklenen: eski satırlar aynen durur, tek CREATED kalır, eklenenler yalnız
     * SYSTEM aktörlüdür ve tetikten ÖNCEYE tarihlenmez; kişiye yeni atama izi oluşmaz.
     */
    async function expectSystemRebirth(work: Awaited<ReturnType<typeof closedProducerTask>>, person: Card) {
      // İzin, ayrılış ve dönüş göreve de geçmişine de hiçbir şey yazmamıştır.
      expect(await db.task.findUniqueOrThrow({ where: { id: work.taskId } })).toEqual(work.closed);
      expect(await historyOf(work.taskId)).toEqual(work.history);
      const [{ startedAt }] = await db.$queryRaw<{ startedAt: Date }[]>`SELECT clock_timestamp()::timestamp(3) AS "startedAt"`;
      await produce(work.clientId);
      await produce(work.clientId);
      expect(await db.task.findUniqueOrThrow({ where: { id: work.taskId } })).toMatchObject({
        status: 'PENDING', assigneeId: null, completedAt: null, completedByUserId: null, createdAt: work.closed.createdAt,
      });
      const rows = await historyOf(work.taskId);
      expect(rows.slice(0, work.history.length)).toEqual(work.history);
      expect(rows.filter(row => row.eventType === 'CREATED')).toHaveLength(1);
      const added = rows.slice(work.history.length);
      expect(added.map(row => row.eventType).sort()).toEqual(['ASSIGNEE_CHANGED', 'DUE_DATE_CHANGED', 'REOPENED']);
      for (const row of added) {
        expect(row).toMatchObject({
          actorType: 'SYSTEM', actorUserId: null, actorRole: null, authoritySource: 'SYSTEM_PRODUCER',
          correlationId: added[0].correlationId, details: expect.objectContaining({ producer: 'CLIENT_CONTACT_FOLLOWUP' }),
        });
        expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
      }
      expect(added.find(row => row.eventType === 'ASSIGNEE_CHANGED')).toMatchObject({ fromValue: person.userId, toValue: null });
      expect(added.some(row => row.toValue === person.userId)).toBe(false);
      expect(await db.auditLog.findMany({ where: { tenantId, entityType: 'TASK', entityId: work.taskId, reasonCode: 'SYSTEM_REOPEN' } }))
        .toMatchObject([{ action: 'TASK_UPDATED', actorType: 'SYSTEM', userId: null, correlationId: added[0].correlationId }]);
    }

    /** Avukat kartı gerçek uçla geri döner; aynı hesabın açılması için ürün ucu olmadığından hesap doğrudan etkinleştirilir. */
    async function returnLawyer() {
      const card = await new LawyerService(prisma, audit, new OfficeApprovalService(prisma, audit))
        .reactivate(tenantId, lawyer.cardId, {}, { userId: admin.userId, requestId: randomUUID() });
      await db.user.update({ where: { tenantId, id: lawyer.userId }, data: { isActive: true } });
      return card;
    }

    /** Ç1 ve Ç5 ortak zinciri: izin → izin sürerken dondurma → ayrılışı tamamlama → kart ve hesabın dönüşü. */
    async function leaveFreezeReturn() {
      const dates = await seedB02();
      const grants = await seedDelegations();
      const shared = await createPool(lawyer, staff);
      const solo = await createPool(lawyer);
      const work = await closedProducerTask(lawyer);
      const measure = async () => {
        const sources: Record<string, string[][]> = {};
        for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
          process.env.OFFICE_WORK_POOL_READ_SOURCE = source;
          const current = await office();
          sources[source] = [
            await reader.lawyers(tenantId, 'ESCALATION_MANAGER', current.escalationManagerLawyerIds, dates.later),
            await reader.lawyers(tenantId, 'ESCALATION_FOUNDER', current.escalationFounderLawyerIds, dates.later),
          ];
        }
        return {
          availability: await availabilityOf(lawyer.userId), leave: await leaveState(), revocations: await logs(),
          surfaces: {
            shared: await activeMembers(shared.id), solo: await activeMembers(solo.id),
            versions: [(await readPool(shared.id)).version, (await readPool(solo.id)).version],
            sources, delegations: await grants.valid(),
          },
        };
      };
      const leave = absences();
      const absence = await leave.create(command(lawyer), { startsAt: turkeyToday(), substituteUserId: colleague.userId });
      const onLeave = await measure();

      const service = lifecycle();
      await service.freezeAccess(command(lawyer));
      const period = await db.personAbsence.findFirstOrThrow({ where: { tenantId, id: absence.id } });
      const cancelWhileFrozen: unknown = await leave.cancel(command(lawyer), absence.id, { version: period.updatedAt.toISOString() })
        .then(() => 'İPTAL EDİLDİ', error => error);
      const frozen = await measure();

      await service.complete(command(lawyer));
      const returnedCard = await returnLawyer();
      const returned = await measure();
      return { dates, grants, shared, solo, work, leave, absence, measure, onLeave, cancelWhileFrozen, frozen, returnedCard, returned };
    }

    it('Ç1: izin → izin sürerken dondurma → kart ve hesabın dönüşü; izin kaydı durur, üç dağıtım yüzeyi yeni yönetici seçimine kadar kapalı kalır', async () => {
      const run = await leaveFreezeReturn();
      const both = [lawyer.cardId, colleague.cardId];
      const alone = [colleague.cardId];

      // 1) İzin tek başına hiçbir dağıtım bağını kapatmaz; kişi yalnız "izinli" sayılır.
      expect(run.onLeave.availability).toEqual({ eligible: false, reason: 'ON_LEAVE' });
      expect(run.onLeave.surfaces).toEqual({
        shared: [lawyer.userId, staff.userId], solo: [lawyer.userId], versions: [run.shared.version, run.solo.version],
        sources: { LEGACY: [both, both], EFFECTIVE_DATED: [both, both] },
        delegations: [...run.grants.affected, run.grants.other].sort(),
      });
      expect(run.onLeave.revocations).toEqual([]);
      expect(run.onLeave.leave.periods).toMatchObject([{
        id: run.absence.id, lawyerId: lawyer.cardId, substituteUserId: colleague.userId, createdById: admin.userId, cancelledAt: null,
      }]);
      expect(run.onLeave.leave.trail).toMatchObject([{ action: 'PERSON_ABSENCE_CREATE', entityId: run.absence.id, userId: admin.userId }]);

      // 2) İzin sürerken dondurma: üç yüzey birlikte kapanır; izin kaydı ve izi aynen durur, dondurma sürerken değiştirilemez.
      const closed = {
        shared: [staff.userId], solo: [], versions: [run.shared.version + 1, run.solo.version + 1],
        sources: { LEGACY: [alone, alone], EFFECTIVE_DATED: [alone, alone] }, delegations: [run.grants.other],
      };
      expect(run.frozen.surfaces).toEqual(closed);
      expect(run.frozen.availability).toEqual({ eligible: false, reason: 'INACTIVE' });
      expect(run.frozen.revocations).toMatchObject([{
        entityType: 'LAWYER', entityId: lawyer.cardId, userId: admin.userId,
        metadata: { reason: 'FREEZE', poolIds: [run.shared.id, run.solo.id].sort(), delegations: 2 },
      }]);
      expect(run.frozen.leave).toEqual(run.onLeave.leave);
      expect(run.cancelWhileFrozen).toMatchObject({ response: { code: 'OFFBOARDING_IN_PROGRESS' } });

      // 3) Kart geri döner, hesap yeniden etkindir, izin sürmektedir: hiçbir üyelik ve devir kendiliğinden dönmez.
      expect(run.returnedCard).toMatchObject({ isActive: true, accountOpened: false });
      expect(await db.lawyer.findUniqueOrThrow({ where: { id: lawyer.cardId } })).toMatchObject({ isActive: true, userId: lawyer.userId });
      expect(await db.user.findUniqueOrThrow({ where: { id: lawyer.userId } })).toMatchObject({ isActive: true });
      expect(run.returned.availability).toEqual({ eligible: false, reason: 'ON_LEAVE' });
      expect(run.returned.leave).toEqual(run.onLeave.leave);
      expect(run.returned.surfaces).toEqual(closed);
      expect(run.returned.revocations).toEqual(run.frozen.revocations);

      // 4) İzin biter: kişi artık uygundur, ama yeni yönetici seçimi olmadan hiçbir sıraya girmez.
      const period = await db.personAbsence.findFirstOrThrow({ where: { tenantId, id: run.absence.id } });
      await run.leave.cancel(command(lawyer), run.absence.id, { version: period.updatedAt.toISOString() });
      expect(await availabilityOf(lawyer.userId)).toEqual({ eligible: true, reason: 'OK' });
      for (let turn = 0; turn < 3; turn++) {
        expect(await assign((await task()).id, run.shared.id)).toMatchObject({ assigneeId: staff.userId });
      }
      const waiting = await task();
      await expect(assign(waiting.id, run.solo.id)).rejects.toBeInstanceOf(ConflictException);
      await requireConfirmation(selectLawyers(admin.userId));
      expect((await run.measure()).surfaces).toEqual(closed);

      // 5) Yalnız güncel sürümle yapılan AÇIK yönetici seçimi kişiyi o sıraya geri alır; diğer yüzeyler kapalı kalır.
      await pools.save(tenantId, admin.userId, run.solo.id, {
        name: run.solo.name, memberUserIds: [lawyer.userId], version: run.solo.version + 1, idempotencyKey: randomUUID(),
      });
      expect(await assign(waiting.id, run.solo.id)).toMatchObject({ assigneeId: lawyer.userId });
      expect((await run.measure()).surfaces).toEqual({ ...closed, solo: [lawyer.userId], versions: [run.shared.version + 1, run.solo.version + 2] });
    });

    it('Ç5: zincirin sonunda görev geçmişinde tek CREATED kalır, yeniden açılış SYSTEM aktörlüdür, dönen kişiye atama izi ve tarihsel olay üretilmez', async () => {
      const run = await leaveFreezeReturn();
      await expectSystemRebirth(run.work, lawyer);
      // Yeniden doğan iş sırayla dağıtılınca da dönen kişiye gitmez; kişiye ait tek atama izi ayrılıştan önceki gerçek atamadır.
      expect(await assign(run.work.taskId, run.shared.id)).toMatchObject({ assigneeId: staff.userId });
      const rows = await historyOf(run.work.taskId);
      expect(rows.filter(row => row.eventType === 'ASSIGNEE_CHANGED' && row.toValue === lawyer.userId).map(row => row.id))
        .toEqual([run.work.history[1].id]);
      expect(rows.filter(row => row.eventType === 'CREATED')).toHaveLength(1);
    });

    it.each(['ASSIGNMENT_POOL', 'OFFICE_WORK_POOL'] as const)('Ç3: ayrılıştan sonra yalnız %s yeniden seçilirse diğer yüzey ve onay devri kendiliğinden açılmaz', async surface => {
      const dates = await seedB02();
      const grants = await seedDelegations();
      const pool = await createPool(lawyer);
      const service = lifecycle();
      await service.freezeAccess(command(lawyer));
      await service.complete(command(lawyer));
      await returnLawyer();
      const closedPool = await readPool(pool.id);
      const closedRows = await rows();
      const closedOffice = await office();
      expect(closedPool).toMatchObject({ version: pool.version + 1, members: [{ userId: lawyer.userId, isActive: false }] });
      for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) await expectReader(source, dates.later, [colleague.cardId]);

      if (surface === 'ASSIGNMENT_POOL') {
        await pools.save(tenantId, admin.userId, pool.id, {
          name: pool.name, memberUserIds: [lawyer.userId], version: closedPool.version, idempotencyKey: randomUUID(),
        });
        expect(await assign((await task()).id, pool.id)).toMatchObject({ assigneeId: lawyer.userId });
        // Görev sırasına dönüş kişisel bildirim üyeliğini (OfficeWorkPool) geri açmaz.
        expect(await rows()).toEqual(closedRows);
        expect(await office()).toEqual(closedOffice);
        for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) await expectReader(source, dates.later, [colleague.cardId]);
      } else {
        await confirmSelection();
        for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
          await expectReader(source, dates.later, [lawyer.cardId, colleague.cardId]);
        }
        // Kişisel bildirim üyeliğine dönüş görev sırasını (AssignmentPool) geri açmaz.
        expect(await readPool(pool.id)).toEqual(closedPool);
        await expect(assign((await task()).id, pool.id)).rejects.toBeInstanceOf(ConflictException);
      }
      // İki seçimden hiçbiri kapanan onay devrini geri getirmez; ayrılış kaydı tektir.
      expect(await grants.valid()).toEqual([grants.other]);
      expect((await delegations()).filter(row => grants.affected.includes(row.id)).every(row => row.revokedAt !== null)).toBe(true);
      expect(await logs()).toHaveLength(1);
    });

    it('Ç4: personel ayrılışı OP_STAFF_TYPE ve kişisel bildirim üyeliklerine dokunmaz; kişinin sıra üyeliği ile onay devri kapanır, dönüşten ve üretici yeniden doğuşundan sonra da kapalı kalır', async () => {
      const dates = await seedB02();
      const grants = await seedDelegations();
      // Ürün personel hesabını devir tarafı olarak kabul etmez (delegationPrincipals); kapanışı ölçmek için eski veri satırı ekilir.
      const people = await delegationPrincipals(db, tenantId);
      const legacy = {
        id: randomUUID(), tenantId, delegatorUserId: admin.userId, delegateUserId: staff.userId, createdById: admin.userId,
        delegatorProof: people.get(admin.userId)!.proof, delegateProof: '0'.repeat(64), actionCodes: ['CHANGE_STATUS'],
        startsAt: new Date(Date.now() - 3_600_000), endsAt: new Date(Date.now() + 86_400_000),
      };
      await db.approvalDelegation.create({ data: legacy });
      // Hesap açma ucu yalnız parolası olan kapalı hesabı açar.
      await db.user.update({ where: { id: staff.userId }, data: { passwordHash: randomUUID() } });
      const pool = await createPool(staff, lawyer);
      const work = await closedProducerTask(staff);
      const prior = await office();
      const staffService = new StaffService(prisma, audit, scope, new OfficeApprovalService(prisma, audit));

      await staffService.remove(staff.cardId, tenantId, actor());

      // F05 kapanışı: yalnız kişinin sıra üyeliği ve onay devri. revoked / removedFrom boş → revokeLawyer çağrılmadı.
      expect(await logs()).toMatchObject([{
        entityType: 'STAFF', entityId: staff.cardId, userId: admin.userId,
        metadata: { reason: 'OFFBOARDING', poolIds: [pool.id], delegations: 1, revoked: [], removedFrom: [] },
      }]);
      const closedPool = await readPool(pool.id);
      expect(closedPool).toMatchObject({
        version: pool.version + 1, members: [{ userId: staff.userId, isActive: false }, { userId: lawyer.userId, isActive: true }],
      });
      const revoked = await delegations();
      expect(revoked.filter(row => row.id !== legacy.id)).toEqual(grants.initial);
      expect(revoked.find(row => row.id === legacy.id)).toMatchObject({ revokedAt: expect.any(Date), revokedById: admin.userId });
      expect(await rows()).toEqual(dates.initial);
      expect(await office()).toEqual(prior);
      for (const source of ['LEGACY', 'EFFECTIVE_DATED'] as const) {
        await expectReader(source, dates.later, [lawyer.cardId, colleague.cardId]);
      }

      // Kart ve hesap gerçek uçlarla geri açılır.
      await staffService.reactivate(staff.cardId, tenantId, {
        staffType: 'DIGER', canCreateCase: false, canEditCase: false, canGenerateDocuments: false,
        canApproveDocuments: false, canSeeFinance: false, canApproveFinance: false,
        canPrepareCollectionDisposition: false, canSendNotifications: false, isDefaultForNewCases: false,
      }, actor());
      const review = await staffService.reviewAccountReopen(staff.cardId, tenantId, admin.userId);
      if (!review.reviewFingerprint) throw new Error('Hesap açma incelemesi eksik');
      await staffService.reopenAccount(staff.cardId, tenantId, { reviewFingerprint: review.reviewFingerprint, keepGrantIds: [] }, actor());
      expect(await db.staffMember.findUniqueOrThrow({ where: { id: staff.cardId } })).toMatchObject({ isActive: true, staffType: 'DIGER' });
      expect(await db.user.findUniqueOrThrow({ where: { id: staff.userId } })).toMatchObject({ isActive: true });
      expect(await availabilityOf(staff.userId)).toEqual({ eligible: true, reason: 'OK' });

      // Dönüş hiçbirini geri vermez: sıra yalnız diğer üyeye dağıtır, devir kapalıdır, tür ve bildirim üyelikleri aynıdır.
      expect(await readPool(pool.id)).toEqual(closedPool);
      for (let turn = 0; turn < 2; turn++) {
        expect(await assign((await task()).id, pool.id)).toMatchObject({ assigneeId: lawyer.userId });
      }
      expect(await delegations()).toEqual(revoked);
      expect(await rows()).toEqual(dates.initial);
      expect((await office()).opStaffTypes).toEqual(['DIGER']);
      expect(await logs()).toHaveLength(1);

      // Üretici yeniden doğuşu dönen personele atama yapmaz ve yukarıdaki kapanışları değiştirmez.
      await expectSystemRebirth(work, staff);
      expect(await activeMembers(pool.id)).toEqual([lawyer.userId]);
      expect(await delegations()).toEqual(revoked);
      expect(await rows()).toEqual(dates.initial);
    });
  });
});
