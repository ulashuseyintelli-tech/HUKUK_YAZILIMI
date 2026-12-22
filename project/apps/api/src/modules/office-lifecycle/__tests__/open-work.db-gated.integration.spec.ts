import { ConflictException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import type { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { TaskAssignmentService } from '../../task/task-assignment.service';
import { PayoutApprovalPolicy } from '../../office-approval/client-payout-approval.policy';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ResponsibleCandidatesService } from '../../case/responsible-candidates.service';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { OfficeLifecycleService } from '../office-lifecycle.service';
import { readOpenWorkInTx } from '../open-work';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Open-work tests require TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

describeDb('F04 — açık iş envanteri (yalıtılmış PostgreSQL)', () => {
  jest.setTimeout(30_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = `test-f04-inventory-${randomUUID()}`;
  const other = `test-f04-other-${randomUUID()}`;
  const flag = process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED;
  const source = process.env.OFFICE_WORK_POOL_READ_SOURCE;
  const tenants = [tenantId, other];
  const user = (tenant: string) => db.user.create({
    data: { tenantId: tenant, email: `${randomUUID()}@example.test`, name: 'F04', surname: 'Test' },
  });
  const file = (tenant: string) => db.case.create({
    data: { tenantId: tenant, fileNumber: randomUUID(), type: 'GENERAL_EXECUTION' },
  });
  let cardId: string, userId: string, caseId: string, foreignId: string;
  const person = () => ({ tenantId, cardType: 'LAWYER' as const, cardId, userId });
  const reviewerCheck = new TaskAssignmentService();
  const fullAccess = () => ({ actorUserId: userId, admin: true, directApprover: true, payoutApprover: true });
  const read = (access = fullAccess()) => db.$transaction(tx => readOpenWorkInTx(tx, person(), reviewerCheck, access));
  const task = (data: Partial<Prisma.TaskUncheckedCreateInput>) => db.task.create({
    data: { tenantId, title: 'Özel içerik', caseId, assigneeId: userId, ...data },
  });

  beforeEach(async () => {
    delete process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED;
    process.env.OFFICE_WORK_POOL_READ_SOURCE = 'LEGACY';
    for (const id of tenants) await db.tenant.create({ data: { id, name: id, slug: id } });
    userId = (await user(tenantId)).id;
    cardId = (await db.lawyer.create({ data: { tenantId, userId, name: 'Test', surname: 'F04' } })).id;
    caseId = (await file(tenantId)).id;
    foreignId = (await file(other)).id;
  });

  afterEach(async () => {
    if (flag === undefined) delete process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED;
    else process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED = flag;
    if (source === undefined) delete process.env.OFFICE_WORK_POOL_READ_SOURCE;
    else process.env.OFFICE_WORK_POOL_READ_SOURCE = source;
    await db.icrabotTask.deleteMany({ where: { caseId: { in: [caseId, foreignId].filter(Boolean) } } });
    for (const id of tenants) {
      const where = { tenantId: id };
      await db.auditLog.deleteMany({ where });
      await db.officeApprovalRequest.deleteMany({ where });
      await db.uyapOperation.deleteMany({ where });
      await db.addressTask.deleteMany({ where });
      await db.task.deleteMany({ where });
      await db.case.deleteMany({ where });
      await db.debtor.deleteMany({ where });
      await db.officeWorkPoolMembership.deleteMany({ where });
      await db.office.deleteMany({ where });
      await db.staffMember.deleteMany({ where });
      await db.lawyer.deleteMany({ where });
      await db.user.deleteMany({ where });
      await db.tenant.deleteMany({ where: { id } });
    }
  });

  afterAll(async () => { await db.$disconnect(); });

  it('çift bağlı hesabın işi iki kartın birinde görüntülenemez', async () => {
    const staff = await db.staffMember.create({ data: { tenantId, userId, firstName: 'F04', lastName: 'Test', staffType: 'DIGER' } });
    await task({});
    await expect(read()).rejects.toMatchObject({ status: 404 });
    await expect(db.$transaction(tx => readOpenWorkInTx(tx, {
      tenantId, cardType: 'STAFF', cardId: staff.id, userId,
    }, reviewerCheck, fullAccess()))).rejects.toMatchObject({ status: 404 });
  });

  it('atamasız düzeltme yalnız açık gönderim bağı ile bilgi olarak görünür', async () => {
    const fields = { assigneeId: null, status: 'IN_PROGRESS', reviewStatus: 'REVISION_REQUESTED' } as const;
    const own = await task({ ...fields, reviewSubmittedByUserId: userId });
    await task(fields);
    const inventory = await read();
    expect(inventory.items).toEqual([
      expect.objectContaining({ id: own.id, kind: 'TASK', stage: 'REVISION_REQUESTED', resolution: 'INFO' }),
    ]);
    expect(inventory.counts.transfer).toBe(0);
  });

  it('boş büronun envanteri büro ayarı veya denetim izi oluşturmaz', async () => {
    const snapshot = await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return readOpenWorkInTx(tx, person(), reviewerCheck, fullAccess());
    });
    expect(snapshot.items).toEqual([]);
    expect(snapshot.counts.total).toBe(0);
    expect(snapshot.fingerprint).toEqual((await read()).fingerprint);
    expect(await db.office.count({ where: { tenantId } })).toBe(0);
    expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it('atanan, kontrolde, düzeltilen, havuza dönen ve otomatik kapanan işleri ayırır', async () => {
    const open = await task({ reviewStatus: null });
    const awaiting = await task({
      status: 'IN_PROGRESS', reviewStatus: 'AWAITING', reviewRequired: true,
      createdById: userId, reviewSubmittedByUserId: userId, reviewSubmittedAt: new Date(),
    });
    const correction = await task({ status: 'IN_PROGRESS', reviewStatus: 'REVISION_REQUESTED' });
    const rejected = await task({ assigneeId: null, reviewStatus: 'REJECTED', reviewSubmittedByUserId: userId });
    const auto = await task({ status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM' });
    const hidden = [
      await task({ status: 'CANCELLED' }), await task({ status: 'COMPLETED', resolutionType: 'MANUAL' }),
      await task({ assigneeId: null, reviewStatus: 'REJECTED' }), await task({ assigneeId: null }),
      await task({ tenantId: other, caseId: foreignId }),
    ];
    const snapshot = await read();
    expect(snapshot.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'TASK', id: open.id, stage: 'OPEN', resolution: 'TRANSFER' }),
      expect.objectContaining({ kind: 'TASK', id: awaiting.id, stage: 'AWAITING', noEligibleReviewer: true }),
      expect.objectContaining({ kind: 'TASK', id: correction.id, stage: 'REVISION_REQUESTED' }),
      expect.objectContaining({ kind: 'REJECTED_UNASSIGNED', id: rejected.id, resolution: 'INFO' }),
      expect.objectContaining({ kind: 'AUTO_SYSTEM', id: auto.id, resolution: 'INFO' }),
    ]));
    expect(snapshot.counts).toMatchObject({ transfer: 3, noEligibleReviewer: 1, byKind: { TASK: 3 } });
    for (const row of hidden) expect(snapshot.items.some(item => item.id === row.id)).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain('Özel içerik');
    expect((await read()).fingerprint).toBe(snapshot.fingerprint);
    await db.task.update({ where: { id: open.id }, data: { status: 'IN_PROGRESS' } });
    expect((await read()).fingerprint).not.toBe(snapshot.fingerprint);
  });

  it('hesapsız personelin operasyon sorumluluğu ve ekip kaydı ayrıdır, atanmamış görev yüklenmez', async () => {
    const staff = await db.staffMember.create({ data: { tenantId, firstName: 'F04', lastName: 'Test', staffType: 'DIGER' } });
    const target = { tenantId, cardType: 'STAFF' as const, cardId: staff.id, userId: null };
    const id = (await file(tenantId)).id;
    await db.case.update({ where: { id }, data: { responsibleStaffId: staff.id } });
    const member = await db.caseStaff.create({ data: { caseId: id, staffMemberId: staff.id, roleOnCase: 'KONTROL' } });
    await task({ caseId: id, assigneeId: null });
    const snapshot = await db.$transaction(tx => readOpenWorkInTx(tx, target, reviewerCheck, fullAccess()));
    expect(snapshot.items).toHaveLength(2);
    expect(snapshot.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, kind: 'OPERATION', resolution: 'TRANSFER' }),
      expect.objectContaining({ id: member.id, caseId: id, kind: 'CASE_STAFF', resolution: 'SEPARATE' }),
    ]));
    await db.caseStaff.update({ where: { id: member.id }, data: { canView: false } });
    expect((await db.$transaction(tx => readOpenWorkInTx(tx, target, reviewerCheck, fullAccess()))).fingerprint).not.toBe(snapshot.fingerprint);
  });

  it('hukuki sorumlu id olarak CaseLawyer taşır, yeni ekip bağı parmak izini değiştirir', async () => {
    const legal = await db.caseLawyer.create({ data: { caseId, lawyerId: cardId, isResponsible: true } });
    const first = await read();
    expect(first.items).toContainEqual(expect.objectContaining({
      id: legal.id, caseId, kind: 'LEGAL', resolution: 'TRANSFER',
    }));
    const recipient = await db.lawyer.create({ data: { tenantId, name: 'Test', surname: 'İkinci' } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: recipient.id } });
    expect((await read()).fingerprint).not.toEqual(first.fingerprint);
  });

  it('bekleyen onay, davet, UYAP, adres ve İcrabot yalnız kanıtlı bağlarla listelenir', async () => {
    const approval = await db.officeApprovalRequest.create({ data: {
      tenantId, requesterUserId: userId, actionCode: 'TEST', targetType: 'TEST', targetRef: 'test',
      savedIntent: { secret: 'Özel içerik' }, payloadHash: 'test',
    } });
    const invite = await db.userInvite.create({ data: {
      tenantId, userId, email: 'hidden@example.test', tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
    } });
    await db.userInvite.create({ data: {
      tenantId, userId, email: 'old@example.test', tokenHash: randomUUID(), expiresAt: new Date(0),
    } });
    const operation = { tenantId, caseId, actorUserId: userId, operationType: 'TEST' };
    await db.uyapOperation.create({ data: {
      ...operation, idempotencyKey: randomUUID(), internalState: 'AWAITING_APPROVAL', approverId: userId,
    } });
    await db.uyapOperation.create({ data: {
      ...operation, idempotencyKey: randomUUID(), internalState: 'AWAITING_SIGNATURE', signatureOwnerId: cardId,
    } });
    await db.uyapOperation.create({ data: {
      ...operation, idempotencyKey: randomUUID(), internalState: 'AWAITING_SIGNATURE',
    } });
    const debtor = await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'F04 Test', firstName: 'F04', lastName: 'Test' } });
    await db.addressTask.create({ data: {
      tenantId, debtorId: debtor.id, caseId, taskType: 'MANUAL_CLIENT_FOLLOWUP', status: 'OVERDUE', assignedToId: userId,
    } });
    for (const ref of [caseId, foreignId]) await db.icrabotTask.create({
      data: { caseId: ref, title: 'Özel içerik', assignee: userId },
    });
    const snapshot = await read();
    expect(snapshot.counts.byKind).toMatchObject({
      APPROVAL: 1, INVITE: 1, UYAP_APPROVAL: 1, UYAP_SIGNATURE: 1, ADDRESS: 1, ICRABOT: 1,
    });
    expect(snapshot.items).toContainEqual(expect.objectContaining({ kind: 'APPROVAL', id: approval.id, resolution: 'SEPARATE' }));
    expect(snapshot.items).toContainEqual(expect.objectContaining({ kind: 'INVITE', id: invite.id }));
    expect(JSON.stringify(snapshot)).not.toMatch(/Özel içerik|example\.test|tokenHash|savedIntent/);
    await db.userInvite.update({ where: { id: invite.id }, data: { revokedAt: new Date() } });
    expect((await read()).counts.byKind.INVITE).toBe(0);
  });

  const approval = (actionCode: string) => db.officeApprovalRequest.create({ data: {
    tenantId, requesterUserId: userId, actionCode, targetType: 'TEST', targetRef: randomUUID(),
    savedIntent: { test: true }, payloadHash: randomUUID(),
  } });

  it('davet ve onay eklenmesi yetkisiz aktörün liste, sayaç ve parmak izini değiştirmez', async () => {
    const actorUserId = (await user(tenantId)).id;
    const restricted = { actorUserId, admin: false, directApprover: false, payoutApprover: false };
    const empty = await read(restricted);
    const ordinary = await approval('TEST');
    const payout = await approval('CLIENT_PAYOUT_POST');
    const invite = await db.userInvite.create({ data: {
      tenantId, userId, email: 'restricted@example.test', tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
    } });
    expect(await read(restricted)).toEqual(empty);
    expect(empty.restricted.sort()).toEqual(['APPROVAL', 'INVITE']);

    const requester = await read({ ...restricted, actorUserId: userId });
    expect(requester.items.map(item => item.id).sort()).toEqual([ordinary.id, payout.id].sort());
    expect(requester.restricted).toEqual(['INVITE']);
    const admin = await read({ ...restricted, admin: true });
    expect(admin.items.map(item => item.id)).toEqual([invite.id]);
    expect(admin.restricted).toEqual(['APPROVAL']);
    const full = await read({ ...restricted, admin: true, directApprover: true, payoutApprover: true });
    expect(full.restricted).toEqual([]);
    expect(full.counts).toMatchObject({ total: 3, separate: 3, byKind: { INVITE: 1, APPROVAL: 2 } });
  });

  it.each([true, false])('genel onay yetkisi %s olduğunda yalnız yetkili olunan onay türü görünür', async directApprover => {
    const actorUserId = (await user(tenantId)).id;
    const partial = { actorUserId, admin: true, directApprover, payoutApprover: !directApprover };
    const visible = await approval(directApprover ? 'TEST' : 'CLIENT_PAYOUT_POST');
    const first = await read(partial);
    await approval(directApprover ? 'CLIENT_PAYOUT_POST' : 'TEST');
    expect(await read(partial)).toEqual(first);
    expect(first.items.map(item => item.id)).toEqual([visible.id]);
    expect(first.counts).toMatchObject({ total: 1, separate: 1, byKind: { APPROVAL: 1 } });
    expect(first.restricted).toEqual(['APPROVAL']);
  });

  const invalidBinding = { status: 404, response: { message: 'Kişi bulunamadı.' } };

  it.each(['PENDING', 'IN_PROGRESS'] as const)(
    '%s durumundaki yerel görev yabancı dosyaya bağlıysa envanter boş sayılamaz', async status => {
      await task({ status, caseId: foreignId });
      await expect(read()).rejects.toMatchObject(invalidBinding);
    },
  );

  it('yabancı kiracının görevi yerel hesaba işaret etse bile envanteri değiştirmez', async () => {
    const before = await read();
    await task({ tenantId: other, caseId: foreignId, status: 'IN_PROGRESS' });
    expect(await read()).toEqual(before);
  });

  it('dosyasız açık görev geçerlidir, yabancı dosyaya işaret eden kapalı iş bu devre girmez', async () => {
    const standalone = await task({ caseId: null });
    const before = await read();
    expect(before.items).toEqual([
      { id: standalone.id, kind: 'TASK', caseId: null, stage: 'OPEN', resolution: 'TRANSFER' },
    ]);
    await task({ status: 'CANCELLED', caseId: foreignId });
    await task({ status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM', caseId: foreignId });
    expect(await read()).toEqual(before);
  });

  it('bağlı personelin yabancı dosyaya atanan açık görevi de görünmez biçimde atlanamaz', async () => {
    const account = await user(tenantId);
    const staff = await db.staffMember.create({ data: {
      tenantId, userId: account.id, firstName: 'F04', lastName: 'Test', staffType: 'DIGER',
    } });
    await task({ assigneeId: account.id, caseId: foreignId });
    await expect(db.$transaction(tx => readOpenWorkInTx(tx, {
      tenantId, cardType: 'STAFF', cardId: staff.id, userId: account.id,
    }, reviewerCheck, fullAccess()))).rejects.toMatchObject(invalidBinding);
  });

  it('yabancı dosyada hukuki sorumluluğu olan avukat için boş envanter dönmez', async () => {
    await db.caseLawyer.create({ data: { caseId: foreignId, lawyerId: cardId, isResponsible: true } });
    await expect(read()).rejects.toMatchObject(invalidBinding);
  });

  it('yabancı dosyada operasyon sorumluluğu olan avukat için boş envanter dönmez', async () => {
    await db.case.update({ where: { id: foreignId }, data: { responsibleLawyerId: cardId } });
    await expect(read()).rejects.toMatchObject(invalidBinding);
  });

  it('yabancı dosyada operasyon sorumluluğu olan hesapsız personel için boş envanter dönmez', async () => {
    const staff = await db.staffMember.create({ data: { tenantId, firstName: 'F04', lastName: 'Test', staffType: 'DIGER' } });
    await db.case.update({ where: { id: foreignId }, data: { responsibleStaffId: staff.id } });
    await expect(db.$transaction(tx => readOpenWorkInTx(tx, {
      tenantId, cardType: 'STAFF', cardId: staff.id, userId: null,
    }, reviewerCheck, fullAccess()))).rejects.toMatchObject(invalidBinding);
  });

  it('kişisel alıcı listesinde son alıcıyı gösterir, ileri tarihli üyeliği kaybetmez', async () => {
    await db.office.create({ data: {
      tenantId, name: 'Test', escalationManagerLawyerIds: [cardId], poaExpiryRecipientLawyerIds: [cardId],
    } });
    await db.officeWorkPoolMembership.create({ data: {
      tenantId, poolKind: 'ESCALATION_FOUNDER', memberLawyerId: cardId,
      validFrom: new Date(Date.now() + 86_400_000), provenance: 'ADMIN_DECLARED',
    } });
    const snapshot = await read();
    expect(snapshot.items).toContainEqual(expect.objectContaining({
      kind: 'OFFICE_RECIPIENT', channel: 'ESCALATION_MANAGER', lastRecipient: true,
    }));
    expect(snapshot.items).toContainEqual(expect.objectContaining({ kind: 'OFFICE_RECIPIENT', channel: 'POA_EXPIRY' }));
    expect(snapshot.items).toContainEqual(expect.objectContaining({
      kind: 'OFFICE_RECIPIENT', channel: 'ESCALATION_FOUNDER', scheduled: true,
    }));
  });

  it('aynı büroda farklı hesaba veya başka büroda aynı karta ait bağ kabul edilmez', async () => {
    const account = await user(tenantId);
    await expect(db.$transaction(tx => readOpenWorkInTx(tx, {
      ...person(), userId: account.id,
    }, reviewerCheck, fullAccess()))).rejects.toMatchObject({ status: 404 });
    await expect(db.$transaction(tx => readOpenWorkInTx(tx, {
      ...person(), tenantId: other,
    }, reviewerCheck, fullAccess()))).rejects.toMatchObject({ status: 404 });
  });

  it('alıcı adı listede kalsa da iletişim kanalı yoksa son alıcı uyarısını kaldırmaz', async () => {
    const recipient = await db.lawyer.create({ data: { tenantId, name: 'Test', surname: 'Diğer' } });
    await db.office.create({ data: { tenantId, name: 'Test', escalationTeamLeadLawyerIds: [cardId, recipient.id] } });
    const initial = await read();
    expect(initial.items).toContainEqual(expect.objectContaining({ channel: 'TEAM_LEAD', lastRecipient: true }));
    await db.lawyer.update({ where: { id: recipient.id }, data: { email: 'team@example.test' } });
    const next = await read();
    expect(next.items).toContainEqual(expect.objectContaining({ channel: 'TEAM_LEAD', lastRecipient: false }));
    expect(initial.fingerprint).not.toBe(next.fingerprint);
    expect(JSON.stringify(next)).not.toContain('team@example.test');
  });

  async function prepareOffice() {
    const officeId = (await db.office.create({ data: { tenantId, name: 'Test' } })).id;
    const actorUserId = (await user(tenantId)).id;
    await db.user.update({ where: { id: actorUserId }, data: { role: 'ADMIN' } });
    await db.lawyer.create({ data: {
      tenantId, officeId, userId: actorUserId, name: 'Test', surname: 'F04', lawyerRank: 'PARTNER',
    } });
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma);
    const permission = new WorkScopePermissionService(prisma, audit);
    const view = new CaseViewScopeService(prisma, permission);
    const api = new OfficeLifecycleService(prisma, new OfficeApprovalService(prisma, audit), audit,
      new TaskAssignmentService(audit, undefined, permission), new ResponsibleCandidatesService(prisma, audit, view),
      view, permission, new PayoutApprovalPolicy(prisma));
    return { api, actorUserId };
  }

  it.each(['STAFF', 'LAWYER'] as const)('hesapsız %s kartı ayrılışta son alıcı uyarısını bastırmaz', async cardType => {
    const { api, actorUserId } = await prepareOffice();
    const staff = (email: string) => db.staffMember.create({ data: {
      tenantId, firstName: 'Test', lastName: 'F04', staffType: 'SEKRETER', email,
    } });
    const subject = cardType === 'LAWYER' ? cardId : (await staff('subject@example.test')).id;
    const backup = cardType === 'LAWYER' ? await db.lawyer.create({ data: {
      tenantId, name: 'Test', surname: 'F04', email: 'backup@example.test',
    } }) : await staff('backup@example.test');
    if (cardType === 'LAWYER') await db.office.update({
      where: { tenantId }, data: { escalationTeamLeadLawyerIds: [subject, backup.id] },
    });
    const input = { tenantId, cardId: subject, actorUserId, cardType };
    const channel = cardType === 'LAWYER' ? 'TEAM_LEAD' : 'OP_STAFF_TYPE';
    const before = await api.openWork(input);
    expect(before.items).toContainEqual(expect.objectContaining({ channel, lastRecipient: false }));
    await api.freezeAccess({ ...input, cardId: backup.id });
    const after = await api.openWork(input);
    expect(after.items).toContainEqual(expect.objectContaining({ channel, lastRecipient: true }));
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it('erişim dondurma gelecekte başlayacak alıcı bağını keser, tekrarda ikinci iz üretmez', async () => {
    const { api, actorUserId } = await prepareOffice();
    const start = new Date(Date.now() + 3600000);
    const binding = await db.officeWorkPoolMembership.create({ data: {
      tenantId, poolKind: 'ESCALATION_MANAGER', memberLawyerId: cardId, validFrom: start, provenance: 'ADMIN_DECLARED',
    } });
    const input = { tenantId, cardId, actorUserId, cardType: 'LAWYER' as const };
    expect((await api.openWork(input)).items).toContainEqual(expect.objectContaining({
      kind: 'OFFICE_RECIPIENT', scheduled: true, id: binding.id,
    }));
    const frozen = await api.freezeAccess(input);
    expect(await db.officeWorkPoolMembership.findUniqueOrThrow({ where: { id: binding.id } }))
      .toMatchObject({ revokedAt: start, revokedByUserId: actorUserId });
    expect((await api.openWork(input)).items.some(item => item.id === binding.id)).toBe(false);
    expect(await api.freezeAccess(input)).toEqual(frozen);
    expect(await db.auditLog.count({ where: { tenantId, action: 'DISTRIBUTION_ACCESS_REVOKED' } })).toBe(1);
  });

  it('etkin havuzun kişisel satırının süre değişikliği ve iptali veriye yansır', async () => {
    await db.office.create({ data: { tenantId, name: 'Test' } });
    const start = new Date(Date.now() - 1000);
    for (const poolKind of ['ESCALATION_MANAGER', 'ESCALATION_FOUNDER'] as const) {
      await db.officeWorkPoolEpoch.create({
        data: { tenantId, poolKind, knownFrom: start, provenance: 'TENANT_PROVISIONED' },
      });
    }
    const binding = await db.officeWorkPoolMembership.create({ data: {
      tenantId, poolKind: 'ESCALATION_MANAGER', memberLawyerId: cardId, validFrom: start, provenance: 'ADMIN_DECLARED',
    } });
    process.env.OFFICE_WORK_POOL_READ_SOURCE = 'EFFECTIVE_DATED';
    try {
      const initial = await read();
      expect(initial.items).toContainEqual(expect.objectContaining({ channel: 'ESCALATION_MANAGER' }));
      await db.officeWorkPoolMembership.update({
        where: { id: binding.id }, data: { validUntil: new Date(Date.now() + 60_000) },
      });
      const changed = await read();
      expect(changed.fingerprint).not.toBe(initial.fingerprint);
      await db.officeWorkPoolMembership.update({
        where: { id: binding.id }, data: { revokedAt: new Date(), revokedByUserId: userId },
      });
      expect((await read()).items.some(row => row.channel === 'ESCALATION_MANAGER')).toBe(false);
    } finally {
      process.env.OFFICE_WORK_POOL_READ_SOURCE = 'LEGACY';
    }
  });

  it('aynı kiracıdaki yabancı büroya işaret eden kartı reddeder', async () => {
    const office = await db.office.create({ data: { tenantId: other, name: 'Test' } });
    const malformed = await db.staffMember.create({
      data: { tenantId, officeId: office.id, firstName: 'Test', lastName: 'F04', staffType: 'DIGER' },
    });
    await expect(db.$transaction(tx => readOpenWorkInTx(tx, {
      tenantId, cardType: 'STAFF', cardId: malformed.id, userId: null,
    }, reviewerCheck, fullAccess()))).rejects.toMatchObject({ status: 404 });
  });

  it('kontrole veren kişi atananla karışmaz ve görünmeyen yönetici bağımsız kontrolcü sayılmaz', async () => {
    const assigned = await user(tenantId);
    const reviewer = await user(tenantId);
    await db.user.update({ where: { id: reviewer.id }, data: { role: 'ADMIN' } });
    const fileId = (await file(tenantId)).id;
    const row = await task({
      caseId: fileId, createdById: userId, assigneeId: assigned.id,
      status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'AWAITING', reviewSubmittedByUserId: userId,
    });
    const prisma = db as PrismaService;
    const audit = new AuditService(prisma);
    const assignment = new TaskAssignmentService(audit, undefined, new WorkScopePermissionService(prisma, audit));
    const inventory = () => db.$transaction(tx => readOpenWorkInTx(tx, person(), assignment, fullAccess()));
    process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED = 'true';
    try {
      const before = await inventory();
      expect(before.items).toContainEqual(expect.objectContaining({
        kind: 'TASK', id: row.id, resolution: 'INFO', stage: 'AWAITING', noEligibleReviewer: true,
      }));
      const staff = await db.staffMember.create({
        data: { tenantId, userId: reviewer.id, firstName: 'Test', lastName: 'F04', staffType: 'DIGER' },
      });
      await db.caseStaff.create({ data: { caseId: fileId, staffMemberId: staff.id, roleOnCase: 'KONTROL', canView: true } });
      const after = await inventory();
      expect(after.items.find(item => item.id === row.id)?.noEligibleReviewer).toBeUndefined();
      expect(after.fingerprint).not.toBe(before.fingerprint);
      const unchanged = await db.task.findUniqueOrThrow({ where: { id: row.id } });
      expect(unchanged).toMatchObject({ assigneeId: assigned.id, reviewSubmittedByUserId: userId, reviewStatus: 'AWAITING' });
    } finally {
      delete process.env.OFFICE_TASK_VIEW_SCOPE_ENABLED;
    }
  });

  it('uygunluk kontrolündeki teknik hatayı uygun kontrolcü yok sonucuna çevirmemeli', async () => {
    await task({ status: 'IN_PROGRESS', reviewStatus: 'AWAITING', reviewSubmittedByUserId: userId });
    const failure = new ConflictException('beklenmeyen hata');
    const delegation = { assertReviewerExists: jest.fn().mockRejectedValue(failure) };
    await expect(db.$transaction(tx => readOpenWorkInTx(tx, person(), delegation, fullAccess()))).rejects.toBe(failure);
  });
});
