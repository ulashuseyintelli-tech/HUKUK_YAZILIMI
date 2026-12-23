jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF transport is not exercised by permission acceptance'); } }));

import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { NotificationHistoryPermissionController } from '../notification-history-permission.controller';
import { NotificationHistoryPermissionService, NOTIFICATION_HISTORY_AUDIT_PERMISSION as KEY } from '../notification-history-permission.service';
import { ClientNotificationModule } from '../client-notification.module';
import { ClientNotificationHistoryAccessService } from '../client-notification-history-access.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Notification history permission acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Notification history permission management — ADMIN-only, exact key, audited PostgreSQL', () => {
  let a: PrismaService; let b: PrismaService; let app: INestApplication;
  let tenantId: string; let foreignTenant: string;
  let admin: string; let member: string; let viewer: string; let subject: string; let foreignUser: string;
  const service = (db = a, audit = new AuditService(db)) => new NotificationHistoryPermissionService(db, audit);
  const grant = (s = service(), body: any = {}, actor = admin, target = subject, tenant = tenantId) => s.grant(tenant, actor, target, body);
  const revoke = (s = service(), actor = admin, target = subject, tenant = tenantId) => s.revoke(tenant, actor, target, {});

  beforeAll(async () => {
    a = new PrismaService({ datasources: { db: { url } } }); b = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([a.$connect(), b.$connect()]);
    const module = await Test.createTestingModule({ controllers: [NotificationHistoryPermissionController], providers: [
      { provide: NotificationHistoryPermissionService, useValue: {
        grant: (...args: Parameters<NotificationHistoryPermissionService['grant']>) => service().grant(...args),
        revoke: (...args: Parameters<NotificationHistoryPermissionService['revoke']>) => service().revoke(...args),
        list: (...args: Parameters<NotificationHistoryPermissionService['list']>) => service().list(...args),
      } },
    ] }).overrideGuard(JwtAuthGuard).useValue({ async canActivate(context: any) {
      const req = context.switchToHttp().getRequest(); const user = await a.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user?.isActive) throw new UnauthorizedException();
      // Deliberately stale role claim; the service must authorize the current DB role instead.
      req.user = { ...user, role: 'ADMIN' }; return true;
    } }).compile();
    app = module.createNestApplication(); await app.init(); await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    tenantId = `history-grant-test-${randomUUID()}`; foreignTenant = `history-foreign-test-${randomUUID()}`;
    for (const id of [tenantId, foreignTenant]) await a.tenant.create({ data: { id, slug: id, name: 'Synthetic permission tenant' } });
    const user = async (role: 'ADMIN' | 'USER' | 'VIEWER', tenant = tenantId) => (await a.user.create({ data: { tenantId: tenant, role, email: `${randomUUID()}@example.test`, name: 'Synthetic', surname: 'Permission' } })).id;
    admin = await user('ADMIN'); member = await user('USER'); viewer = await user('VIEWER'); subject = await user('USER'); foreignUser = await user('ADMIN', foreignTenant);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    for (const tenant of [tenantId, foreignTenant]) {
      await a.auditLog.deleteMany({ where: { tenantId: tenant } }); await a.permissionGrant.deleteMany({ where: { tenantId: tenant } });
      await a.user.deleteMany({ where: { tenantId: tenant } }); await a.tenant.delete({ where: { id: tenant } });
    }
  });
  afterAll(async () => { await app?.close(); await Promise.all([a.$disconnect(), b.$disconnect()]); });
  async function snapshot() {
    return { grants: await a.permissionGrant.findMany({ where: { tenantId: { in: [tenantId, foreignTenant] } }, orderBy: { id: 'asc' } }), audits: await a.auditLog.findMany({ where: { tenantId: { in: [tenantId, foreignTenant] } }, orderBy: { id: 'asc' } }) };
  }

  it('production module registers the separate controller/service; only the exact key and explicit GLOBAL ALLOW are written', async () => {
    expect(Reflect.getMetadata('controllers', ClientNotificationModule)).toContain(NotificationHistoryPermissionController);
    expect(Reflect.getMetadata('providers', ClientNotificationModule)).toContain(NotificationHistoryPermissionService);
    const result = await grant(); const state = await snapshot();
    expect(result).toMatchObject({ subjectUserId: subject, permissionKey: KEY, effect: 'ALLOW', scope: 'GLOBAL', validUntil: null });
    expect(state.grants).toHaveLength(1); expect(state.grants[0]).toMatchObject({ tenantId, subjectUserId: subject, permissionKey: KEY, scope: 'GLOBAL', grantedByUserId: admin });
    expect(state.audits).toHaveLength(1); expect(state.audits[0]).toMatchObject({ tenantId, userId: admin, entityType: 'PERMISSION_GRANT', entityId: result.id, action: 'CREATE' });
  });

  it.each(['USER', 'VIEWER', 'INACTIVE_ADMIN', 'FOREIGN_ADMIN'])('%s cannot create or revoke permission records', async role => {
    const actor = role === 'USER' ? member : role === 'VIEWER' ? viewer : role === 'FOREIGN_ADMIN' ? foreignUser : admin;
    if (role === 'INACTIVE_ADMIN') await a.user.update({ where: { id: admin }, data: { isActive: false } });
    const before = await snapshot();
    await expect(grant(service(), {}, actor)).rejects.toMatchObject({ status: 403 });
    await expect(revoke(service(), actor)).rejects.toMatchObject({ status: 403 }); expect(await snapshot()).toEqual(before);
  });

  it('same-tenant ADMIN cannot grant/revoke a foreign target; invalid context cannot manufacture tenant authority', async () => {
    const before = await snapshot();
    await expect(grant(service(), {}, admin, foreignUser)).rejects.toMatchObject({ status: 404 });
    await expect(revoke(service(), admin, foreignUser)).rejects.toMatchObject({ status: 404 });
    await expect(grant(service(), {}, admin, subject, foreignTenant)).rejects.toMatchObject({ status: 403 });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['permissionKey', 'effect', 'scope', 'tenantId', 'subjectUserId', 'grantedByUserId', 'user'])('body cannot choose %s or request a nested ORM write', async field => {
    const before = await snapshot(); await expect(grant(service(), { [field]: { update: { role: 'ADMIN' } } })).rejects.toMatchObject({ status: 400 }); expect(await snapshot()).toEqual(before);
  });

  it.each([
    { validFrom: '2026-02-30T00:00:00Z' }, { validFrom: '2030-01-01' }, { validFrom: {} },
    { validFrom: '2030-01-02T00:00:00Z', validUntil: '2030-01-01T00:00:00Z' },
    { validUntil: '2000-01-01T00:00:00Z' }, { reason: [] },
  ])('invalid validity/reason %p cannot leave a grant or audit', async body => {
    const before = await snapshot(); await expect(grant(service(), body)).rejects.toMatchObject({ status: 400 }); expect(await snapshot()).toEqual(before);
  });

  it('future validity is recorded exactly and revoke expires active/future GLOBAL ALLOW without touching DENY or other permissions/scopes/tenants', async () => {
    const future = await grant(service(), { validFrom: '2030-01-01T00:00:00Z', validUntil: '2031-01-01T00:00:00Z' });
    const active = await grant();
    await a.permissionGrant.createMany({ data: [
      { tenantId, subjectUserId: subject, permissionKey: KEY, effect: 'DENY', scope: 'GLOBAL' },
      { tenantId, subjectUserId: subject, permissionKey: 'client.intake.review', scope: 'GLOBAL' },
      { tenantId, subjectUserId: subject, permissionKey: KEY, scope: 'TEAM' },
      { tenantId: foreignTenant, subjectUserId: foreignUser, permissionKey: KEY, scope: 'GLOBAL' },
    ] });
    const before = await snapshot(); const result = await revoke(); const after = await snapshot();
    expect(result.revoked).toBe(2); expect(after.grants).toHaveLength(before.grants.length);
    for (const row of before.grants) {
      const next = after.grants.find(x => x.id === row.id)!;
      if ([future.id, active.id].includes(row.id)) { expect(next.validUntil!.getTime()).toBeLessThanOrEqual(Date.now()); expect(next.effect).toBe('ALLOW'); }
      else expect(next).toEqual(row);
    }
    expect(after.audits).toHaveLength(before.audits.length + 1);
    expect((after.audits.find(row => row.action === 'UPDATE')!.newValues as any).expiredCount).toBe(2);
  });

  it('inactive subject cannot receive a new grant, but existing ALLOW can still be revoked', async () => {
    await grant(); await a.user.update({ where: { id: subject }, data: { isActive: false } }); const before = await snapshot();
    await expect(grant()).rejects.toMatchObject({ status: 404 }); expect(await snapshot()).toEqual(before);
    expect((await revoke()).revoked).toBe(1);
  });

  it('ADR-011 keeps free-text reasons on the grant entity and only presence/length/hash in revoke audit', async () => {
    const reason = 'synthetic-private-reason@example.test';
    const created = await grant(service(), { reason });
    expect((await a.permissionGrant.findUniqueOrThrow({ where: { id: created.id } })).reason).toBe(reason);
    await service().revoke(tenantId, admin, subject, { reason });
    const state = await snapshot();
    expect(JSON.stringify(state.audits)).not.toContain(reason);
    expect(state.audits.find(row => row.action === 'UPDATE')!.metadata).toEqual({
      reasonPresent: true, reasonLength: reason.length,
      reasonHash: createHash('sha256').update(reason).digest('hex'),
    });
  });

  it.each(['grant', 'revoke'] as const)('%s rolls back every permission change when the real audit insert is followed by an error', async command => {
    if (command === 'revoke') await grant();
    const audit = new AuditService(a); const write = audit.logInTransaction.bind(audit);
    jest.spyOn(audit, 'logInTransaction').mockImplementation(async (...args) => { await write(...args); throw new Error('injected-audit'); });
    const before = await snapshot();
    await expect(command === 'grant' ? grant(service(a, audit)) : revoke(service(a, audit))).rejects.toThrow('injected-audit');
    expect(await snapshot()).toEqual(before);
  });

  it.each(['grant', 'revoke'] as const)('concurrent grant/revoke with %s first preserves the serialized outcome across two pools', async first => {
    const winner = service(a); const waiter = service(b);
    let held!: () => void; let release!: () => void;
    const locked = new Promise<void>(r => { held = r; }); const proceed = new Promise<void>(r => { release = r; });
    const authorize = (winner as any).authorizeAndLock.bind(winner);
    jest.spyOn(winner as any, 'authorizeAndLock').mockImplementation(async (...args) => { await authorize(...args); held(); await proceed; });
    const one = first === 'grant' ? grant(winner) : revoke(winner); await locked;
    const two = first === 'grant' ? revoke(waiter) : grant(waiter); release(); await Promise.all([one, two]);
    const state = await snapshot(); expect(state.grants).toHaveLength(1); expect(state.audits).toHaveLength(2);
    expect(state.grants[0].validUntil === null).toBe(first === 'revoke');
  });

  it('HTTP rejects stale ADMIN claims for USER/VIEWER; authenticated current ADMIN can grant and revoke', async () => {
    const path = `/client-notifications/history-audit-permissions/${subject}`; const before = await snapshot();
    await http(app.getHttpServer()).post(path).send({}).expect(401);
    for (const actor of [member, viewer]) await http(app.getHttpServer()).post(path).set('x-test-user-id', actor).send({}).expect(403);
    expect(await snapshot()).toEqual(before);
    const accepted = await http(app.getHttpServer()).post(path).set('x-test-user-id', admin).send({}).expect(201);
    expect(accepted.body).toMatchObject({ permissionKey: KEY, scope: 'GLOBAL', subjectUserId: subject });
    const revoked = await http(app.getHttpServer()).post(`${path}/revoke`).set('x-test-user-id', admin).send({}).expect(201);
    expect(revoked.body.revoked).toBe(1); expect((await snapshot()).audits).toHaveLength(2);
  });

  // ── F09 K18: izin ekranının listesi ────────────────────────────────────────────────────────────────────────
  const LIST = '/client-notifications/history-audit-permissions';
  const list = (actor: string) => http(app.getHttpServer()).get(LIST).set('x-test-user-id', actor);
  const rowOf = async (userId: string) => (await list(admin).expect(200)).body.data.find((row: any) => row.userId === userId);

  it('F09 K18: listeyi yalnız güncel yönetici okur; başka büronun kullanıcısı, e-posta ve gerekçe dönmez, iz yazılmaz', async () => {
    await grant(service(), { reason: 'gizli-gerekce' });
    const before = await snapshot();
    await http(app.getHttpServer()).get(LIST).expect(401);
    for (const actor of [member, viewer]) await list(actor).expect(403);
    const { body } = await list(admin).expect(200);
    expect(body.data.map((row: any) => row.userId).sort()).toEqual([admin, member, subject].sort());
    for (const row of body.data) expect(Object.keys(row).sort()).toEqual(['access', 'effective', 'isActive', 'name', 'userId', 'validFrom', 'validUntil']);
    expect(JSON.stringify(body)).not.toMatch(/@example|gizli-gerekce/);
    expect(await snapshot()).toEqual(before);
  });

  it('F09 K18: liste yönetici / izinli / planlı / süresi dolmuş / ret durumunu ve bitişi olduğu gibi gösterir', async () => {
    expect(await rowOf(admin)).toMatchObject({ access: 'ADMIN', effective: true });
    expect(await rowOf(subject)).toMatchObject({ access: 'NONE', effective: false, validFrom: null, validUntil: null });
    await grant(service(), { validFrom: '2090-01-01T00:00:00Z', validUntil: '2091-01-01T00:00:00Z' });
    expect(await rowOf(subject)).toMatchObject({ access: 'SCHEDULED', effective: false, validFrom: '2090-01-01T00:00:00.000Z', validUntil: '2091-01-01T00:00:00.000Z' });
    const until = new Date(Date.now() + 86_400_000).toISOString();
    await grant(service(), { validUntil: until });
    expect(await rowOf(subject)).toMatchObject({ access: 'ALLOWED', effective: false, validUntil: until }); // büro profili yok: izin işlemez
    await a.permissionGrant.create({ data: { tenantId, subjectUserId: subject, permissionKey: KEY, effect: 'DENY', scope: 'GLOBAL' } });
    expect(await rowOf(subject)).toMatchObject({ access: 'DENIED', effective: false });
    await a.permissionGrant.create({ data: { tenantId, subjectUserId: member, permissionKey: KEY, scope: 'GLOBAL', validFrom: new Date('2020-01-01'), validUntil: new Date('2020-02-01') } });
    expect(await rowOf(member)).toMatchObject({ access: 'NONE' });
  });

  it('F09 K18: pasif hesabın süren izni listede kalır ki geri alınabilsin; geri alınınca listeden düşer', async () => {
    await grant(); await a.user.update({ where: { id: subject }, data: { isActive: false } });
    expect(await rowOf(subject)).toMatchObject({ access: 'ALLOWED', effective: false, isActive: false });
    await revoke(); expect(await rowOf(subject)).toBeUndefined();
  });

  it('F09 K18: izinsiz kullanıcı bildirim geçmişini göremez; izin verilince görür, geri alınınca yine göremez; iki değişiklik de iz yazar', async () => {
    const staff = await a.staffMember.create({ data: { tenantId, userId: subject, firstName: 'Per', lastName: 'K18', staffType: 'DIGER' } });
    const client = await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Synthetic', displayName: 'Synthetic' } });
    const file = await a.case.create({ data: { tenantId, fileNumber: randomUUID(), type: 'GENERAL_EXECUTION', clientId: client.id } });
    await a.clientNotification.create({ data: { tenantId, clientId: client.id, caseId: file.id, type: 'GENEL_BILGILENDIRME', channel: 'EMAIL', subject: 'Synthetic', body: 'Synthetic', status: 'SENT', sentById: admin } });
    const seen = async () => (await new ClientNotificationHistoryAccessService(a).read(tenantId, subject, { kind: 'client', id: client.id })).items.length;
    const post = (path: string) => http(app.getHttpServer()).post(LIST + '/' + path).set('x-test-user-id', admin).send({}).expect(201);
    try {
      expect(await seen()).toBe(0);
      await post(subject);
      expect([await seen(), (await rowOf(subject)).effective]).toEqual([1, true]);
      await post(subject + '/revoke');
      expect([await seen(), (await rowOf(subject)).access]).toEqual([0, 'NONE']);
      expect((await snapshot()).audits.map(row => [row.entityType, row.action, row.userId]).sort()).toEqual([
        ['PERMISSION_GRANT', 'CREATE', admin], ['PERMISSION_GRANT', 'UPDATE', admin],
      ]);
    } finally {
      await a.clientNotification.deleteMany({ where: { tenantId } }); await a.case.delete({ where: { id: file.id } });
      await a.client.delete({ where: { id: client.id } }); await a.staffMember.delete({ where: { id: staff.id } });
    }
  });
});
