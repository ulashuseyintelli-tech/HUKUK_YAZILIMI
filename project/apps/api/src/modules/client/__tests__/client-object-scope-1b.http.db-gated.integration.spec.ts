jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No renderer in 1b acceptance'); } }));
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthGuard } from '@nestjs/passport';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { OfficeF01AuthorizationGuard } from '../../office-approval/office-f01-authorization.guard';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { AuditService } from '../../audit/audit.service';
import { ClientController } from '../client.controller';
import { ClientService } from '../client.service';
import { ClientAddressController } from '../client-address.controller';
import { ClientAddressService } from '../client-address.service';
import { ClientConsentController } from '../client-consent.controller';
import { ClientConsentService } from '../client-consent.service';
import { ClientKvkkRightsController } from '../client-kvkk-rights.controller';
import { ClientDisclosureService } from '../client-disclosure.service';
import { ClientDataSubjectRequestService } from '../client-data-subject-request.service';
import { ClientLegalHoldController } from '../client-legal-hold.controller';
import { ClientLegalHoldService } from '../client-legal-hold.service';
import { ClientSpecialCategoryController } from '../client-special-category.controller';
import { ClientSpecialCategoryService } from '../client-special-category.service';
import { ClientPoaCapabilityController } from '../client-poa-capability.controller';
import { ClientPoaCapabilityService } from '../client-poa-capability.service';
import { PoaController } from '../../poa/poa.controller';
import { PoaService } from '../../poa/poa.service';
import { ClientApprovalController } from '../../client-approval/client-approval.controller';
import { ClientApprovalService } from '../../client-approval/client-approval.service';
import { ClientIntakeLinkController } from '../../client-intake-link/client-intake-link.controller';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { ClientNotificationController } from '../../client-notification/client-notification.controller';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { ClientNotificationAuthorityAdapter } from '../../client-notification/client-notification-authority.adapter';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { ClientNotificationHistoryAccessService } from '../../client-notification/client-notification-history-access.service';
import { NotificationDispatchController } from '../../client-notification/notification-dispatch.controller';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { PoaExpiryDeliveryService } from '../../automation/poa-expiry-delivery.service';
import { ClientNotificationModule } from '../../client-notification/client-notification.module';
import { assertClientObjectScope } from '../client-object-scope';
import { ClientCasesReadService } from '../client-cases-read.service';
import { disableClientPortalAccessInTx } from '../client-portal-access-state';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { grantClientFinance } from '../../../../test/finance-access';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('1b acceptance requires disposable TEST_DATABASE_URL; integration SKIP is not acceptance');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('1b canonical Client object boundary — real Nest HTTP and PostgreSQL', () => {
  jest.setTimeout(90_000);
  let db: PrismaService; let app: INestApplication; let audit: AuditService; let core: ClientService;
  let poa: PoaService; let notifications: ClientNotificationService; let dispatcher: NotificationDispatcherService;
  let history: ClientNotificationHistoryAccessService;
  let tenant: string; let foreignTenant: string; let clientId: string; let otherId: string; let caseId: string; let otherCase: string;
  let admin: string; let staffUser: string; let partner: string; let viewer: string; let outsider: string;
  let addressId: string; let otherAddress: string; let poaId: string; let otherPoa: string; let holdId: string; let dsarId: string; let approvalId: string; let linkId: string;
  const storage = { assertContained: jest.fn(() => { throw new Error('No file access allowed in rejected request'); }) };
  const office = { getOfficeIdentity: async () => ({ name: 'Synthetic office' }) };
  const factory = <T>(provide: new (...args: any[]) => T, build: () => T) => ({ provide, useFactory: build });

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } }); await db.$connect();
    audit = new AuditService(db);
    const approval = new OfficeApprovalService(db, audit);
    notifications = new ClientNotificationService(db, office as any);
    dispatcher = new NotificationDispatcherService(db, notifications, {} as any);
    history = new ClientNotificationHistoryAccessService(db);
    poa = new PoaService(db, audit, approval, storage as any);
    const providers = [
      { provide: AuditService, useValue: audit }, { provide: OfficeApprovalService, useValue: approval },
      ClientService, { provide: PrismaService, useValue: db }, { provide: PoaExpiryDeliveryService, useValue: {} }, { provide: PoaService, useValue: poa },
      { provide: ClientNotificationService, useValue: notifications }, { provide: NotificationDispatcherService, useValue: dispatcher },
      // Üründeki kablolama: masraf görünümü (soru 17-B) kapsam servisini ister; servis yoksa okuma kapalıdır (403).
      factory(ClientCasesReadService, () => new ClientCasesReadService(db, new CaseViewScopeService(db, new WorkScopePermissionService(db, audit)))),
      factory(ClientAddressService, () => new ClientAddressService(db, audit, approval)),
      factory(ClientConsentService, () => new ClientConsentService(db, audit)),
      factory(ClientDisclosureService, () => new ClientDisclosureService(db, audit, approval)),
      factory(ClientDataSubjectRequestService, () => new ClientDataSubjectRequestService(db, audit, approval)),
      factory(ClientLegalHoldService, () => new ClientLegalHoldService(db, audit, approval)),
      factory(ClientSpecialCategoryService, () => new ClientSpecialCategoryService(db, audit, approval)),
      factory(ClientPoaCapabilityService, () => new ClientPoaCapabilityService(db, audit)),
      factory(ClientApprovalService, () => new ClientApprovalService(db, dispatcher, office as any)),
      factory(ClientIntakeLinkService, () => new ClientIntakeLinkService(db, dispatcher, office as any, audit)),
      factory(ClientNotificationAuthorityAdapter, () => new ClientNotificationAuthorityAdapter(approval, audit)),
      { provide: ClientNotificationHistoryAccessService, useValue: history }, { provide: MessageTemplateService, useValue: {} },
    ];
    const auth = { async canActivate(ctx: any) {
      const req = ctx.switchToHttp().getRequest();
      const actor = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!actor) throw new UnauthorizedException();
      req.user = actor; return true; // Test identity seam only; actor/profile/object checks use the real DB.
    } };
    const module = await Test.createTestingModule({ controllers: [
      ClientKvkkRightsController, ClientLegalHoldController, ClientSpecialCategoryController, ClientPoaCapabilityController,
      ClientAddressController, ClientConsentController, ClientController, PoaController, ClientApprovalController,
      ClientIntakeLinkController, ClientNotificationController, NotificationDispatchController,
    ], providers }).overrideGuard(JwtAuthGuard).useValue(auth).overrideGuard(AuthGuard('jwt')).useValue(auth)
      .overrideGuard(OfficeF01AuthorizationGuard).useValue({ canActivate: () => { throw new Error('Template policy is outside 1b'); } }).compile();
    core = module.get(ClientService);
    app = module.createNestApplication(); app.useLogger(false); await app.init(); await app.listen(0, '127.0.0.1');
  });

  async function actor(kind: 'lawyer' | 'staff' | 'none', role: 'ADMIN' | 'USER' | 'VIEWER', assigned: boolean, t = tenant, rank: 'LAWYER' | 'PARTNER' = 'LAWYER') {
    const u = await db.user.create({ data: { tenantId: t, role, email: `${randomUUID()}@example.test`, name: 'Synthetic', surname: '1b actor' } });
    if (kind === 'lawyer') {
      const l = await db.lawyer.create({ data: { tenantId: t, userId: u.id, name: 'Synthetic', surname: 'Lawyer', lawyerRank: rank } });
      if (assigned) await db.caseLawyer.create({ data: { caseId, lawyerId: l.id } });
    }
    if (kind === 'staff') {
      const s = await db.staffMember.create({ data: { tenantId: t, userId: u.id, firstName: 'Synthetic', lastName: 'Staff', staffType: 'SEKRETER' } });
      if (assigned) await db.caseStaff.create({ data: { caseId, staffMemberId: s.id, roleOnCase: 'SEKRETER', canView: true } });
    }
    return u.id;
  }
  beforeEach(async () => {
    tenant = `scope-1b-test-${randomUUID()}`; foreignTenant = `scope-1b-foreign-test-${randomUUID()}`;
    for (const id of [tenant, foreignTenant]) await db.tenant.create({ data: { id, slug: id, name: 'Synthetic 1b acceptance' } });
    clientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Allowed Client', firstName: 'Allowed', lastName: 'Client', tckn: '10000000146', phone: '5551112233' } })).id;
    otherId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Other secret client', firstName: 'Other', lastName: 'Secret', tckn: '20000000046' } })).id;
    caseId = (await db.case.create({ data: { tenantId: tenant, clientId, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    otherCase = (await db.case.create({ data: { tenantId: tenant, clientId: otherId, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    await db.caseClient.createMany({ data: [{ caseId, clientId }, { caseId: otherCase, clientId: otherId }] });
    admin = await actor('lawyer', 'ADMIN', true); staffUser = await actor('staff', 'USER', true);
    partner = await actor('lawyer', 'USER', true, tenant, 'PARTNER'); viewer = await actor('lawyer', 'VIEWER', true);
    outsider = await actor('lawyer', 'ADMIN', false, tenant, 'PARTNER');
    // Soru 17-B: `admin` iki müvekkilde de mali izinlidir (öteki dosyadaki ret dosya ilişkisinden gelir); ötekiler yalnız `clientId`de.
    await grantClientFinance(db, tenant, admin, clientId, otherId);
    for (const who of [partner, staffUser]) await grantClientFinance(db, tenant, who, clientId);
    addressId = (await db.clientAddress.create({ data: { clientId, street: 'Allowed street', city: 'Test', isPrimary: false } })).id;
    otherAddress = (await db.clientAddress.create({ data: { clientId: otherId, street: 'Other street', city: 'Test', isPrimary: false } })).id;
    await db.clientAddress.createMany({ data: [clientId, otherId].map(id => ({ clientId: id, street: 'Existing primary', city: 'Test', isPrimary: true })) });
    poaId = (await db.clientPowerOfAttorney.create({ data: { tenantId: tenant, clientId, notaryName: 'Test notary', dateIssued: new Date(), status: 'ACTIVE', isActive: true } })).id;
    otherPoa = (await db.clientPowerOfAttorney.create({ data: { tenantId: tenant, clientId: otherId, notaryName: 'Other notary', dateIssued: new Date(), status: 'ACTIVE', isActive: true, filePath: 'unread-test-file.pdf' } })).id;
    holdId = (await db.clientLegalHold.create({ data: { tenantId: tenant, clientId: otherId, scopeType: 'CLIENT', status: 'ACTIVE', reason: 'Test preservation', placedByUserId: outsider, placedAt: new Date() } })).id;
    dsarId = (await db.clientDataSubjectRequest.create({ data: { tenantId: tenant, clientId: otherId, type: 'INFORMATION', channel: 'WRITTEN', receivedAt: new Date(), dueAt: new Date(), createdByUserId: outsider } })).id;
    approvalId = (await db.clientApprovalRequest.create({ data: { tenantId: tenant, clientId: otherId, caseId: otherCase, subjectType: 'OPERATION', status: 'DRAFT', requestedById: outsider } })).id;
    linkId = (await db.clientIntakeLink.create({ data: { tenantId: tenant, clientId: otherId, caseId: otherCase, tokenHash: randomUUID(), status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), createdById: outsider } })).id;
    storage.assertContained.mockClear();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    // Only this test's synthetic tenants; the surrounding PostgreSQL itself is disposable.
    await db.taskHistoryEvent.deleteMany({ where: { tenantId: { in: [tenant, foreignTenant] } } });
    await db.clientApprovalRequest.deleteMany({ where: { tenantId: tenant } });
    await db.clientIntakeLinkDelivery.deleteMany({ where: { tenantId: tenant } });
    await db.clientIntakeLink.deleteMany({ where: { tenantId: tenant } });
    await db.clientLegalHold.deleteMany({ where: { tenantId: tenant } });
    await db.clientSpecialCategoryRecord.deleteMany({ where: { tenantId: tenant } });
    await db.clientPowerOfAttorney.deleteMany({ where: { tenantId: tenant } });
    for (const id of [tenant, foreignTenant]) await db.tenant.delete({ where: { id } });
  });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });
  const req = (method: 'get' | 'post' | 'put' | 'delete', path: string, who = admin, body?: object) => {
    const r = http(app.getHttpServer())[method](path).set('x-test-user-id', who);
    return body === undefined ? r : r.send(body);
  };
  const update = (body: object, who = admin, id = clientId) => req('put', `/clients/${id}`, who, { expectedVersion: 0, ...body });
  async function snapshot() {
    const where = { tenantId: tenant }; const child = { client: { tenantId: tenant } };
    const models: [string, any][] = [
      ['client', where], ['clientContact', child], ['clientAddress', child], ['clientPowerOfAttorney', where],
      ['clientConsent', where], ['clientDisclosureDelivery', where], ['clientDataSubjectRequest', where], ['clientLegalHold', where],
      ['clientSpecialCategoryRecord', where], ['clientApprovalRequest', where], ['clientIntakeLink', where], ['clientIntakeLinkDelivery', where],
      ['clientNotification', where], ['auditLog', where], ['task', where],
    ];
    return Object.fromEntries(await Promise.all(models.map(async ([name, filter]) => [name, await (db as any)[name].findMany({ where: filter, orderBy: { id: 'asc' } })])));
  }

  it.each(['STAFF', 'LAWYER'] as const)('%s relationship allows an existing standard update, with atomic audit', async kind => {
    await update({ phone: '5559998877' }, kind === 'STAFF' ? staffUser : admin).expect(200);
    expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).phone).toBe('5559998877');
    expect(await db.auditLog.count({ where: { tenantId: tenant, action: 'CLIENT_UPDATE' } })).toBe(1);
  });
  it.each(['ADMIN_NO_LINK', 'NO_PROFILE', 'INACTIVE_PROFILE', 'INACTIVE_ACCOUNT', 'VIEWER', 'FOREIGN', 'CANNOT_VIEW', 'LEGACY_ONLY'] as const)('%s cannot mutate; all observed records stay unchanged', async kind => {
    let who = outsider;
    if (kind === 'NO_PROFILE') who = await actor('none', 'ADMIN', false);
    if (kind === 'INACTIVE_PROFILE') { who = admin; await db.lawyer.updateMany({ where: { userId: who }, data: { isActive: false } }); }
    if (kind === 'INACTIVE_ACCOUNT') { who = admin; await db.user.update({ where: { id: who }, data: { isActive: false } }); }
    if (kind === 'VIEWER') who = viewer;
    if (kind === 'FOREIGN') who = await actor('none', 'ADMIN', false, foreignTenant);
    if (kind === 'CANNOT_VIEW') { who = staffUser; await db.caseStaff.updateMany({ where: { caseId }, data: { canView: false } }); }
    if (kind === 'LEGACY_ONLY') { who = admin; await db.caseClient.deleteMany({ where: { caseId, clientId } }); }
    const before = await snapshot(); const res = await update({ phone: 'rejected' }, who);
    expect([403, 404]).toContain(res.status); expect(await snapshot()).toEqual(before);
  });
  it('missing direct service actor cannot bypass scope or write', async () => {
    const before = await snapshot();
    await expect(core.update(clientId, tenant, { phone: 'no actor' }, undefined as any)).rejects.toBeDefined();
    await expect(assertClientObjectScope(db, tenant, undefined, clientId)).rejects.toMatchObject({ status: 403 });
    expect(await snapshot()).toEqual(before);
  });
  it('missing target Client cannot become an unfiltered Prisma lookup', async () => {
    const before = await snapshot();
    await expect(assertClientObjectScope(db, tenant, admin, undefined as any)).rejects.toMatchObject({ status: 404 });
    expect(await snapshot()).toEqual(before);
  });
  it.each(['ACTOR', 'TENANT', 'CASE'] as const)('%s identity cannot be a Prisma operator object', async kind => {
    const operator = { not: '' } as any; const before = await snapshot();
    await expect(assertClientObjectScope(db, kind === 'TENANT' ? operator : tenant,
      kind === 'ACTOR' ? operator : admin, clientId, kind === 'CASE' ? operator : undefined))
      .rejects.toMatchObject({ status: kind === 'CASE' ? 404 : 403 });
    expect(await snapshot()).toEqual(before);
  });
  it('object relation does not grant sensitive update or lifecycle authority to ordinary Staff/ADMIN', async () => {
    const before = await snapshot();
    await update({ firstName: 'Denied identity' }, staffUser).expect(403);
    await update({ isActive: false }, admin).expect(403);
    expect(await snapshot()).toEqual(before);
  });
  it('keeps same-value lifecycle no-op, actual deactivation and authorized reactivation distinct', async () => {
    const before = await db.client.findUniqueOrThrow({ where: { id: clientId } });
    await update({ isActive: true }, staffUser).expect(200);
    expect(await db.client.findUniqueOrThrow({ where: { id: clientId } })).toEqual(before);
    await update({ isActive: false }, partner).expect(200);
    expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).isActive).toBe(false);
    await update({ isActive: true, expectedVersion: (await db.client.findUniqueOrThrow({ where: { id: clientId } })).version }, partner).expect(200);
    expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).isActive).toBe(true);
  });
  it('update duplicate outside scope exposes neither the other id nor name', async () => {
    const before = await snapshot(); const res = await update({ tckn: '20000000046' }).expect(409);
    expect(res.body.code).toBe('DUPLICATE_IDENTITY'); expect(res.body).not.toHaveProperty('existingClient');
    expect(JSON.stringify(res.body)).not.toContain(otherId); expect(JSON.stringify(res.body)).not.toContain('Other secret client');
    expect(await snapshot()).toEqual(before);
  });
  it('update duplicate in scope retains its existing minimal id/name contract', async () => {
    const l = await db.lawyer.findFirstOrThrow({ where: { userId: admin } });
    await db.caseLawyer.create({ data: { caseId: otherCase, lawyerId: l.id } });
    const res = await update({ tckn: '20000000046' }).expect(409);
    expect(res.body.existingClient).toEqual({ id: otherId, name: 'Other secret client' });
  });
  it('keeps fresh Client creation allowed without an existing CaseClient and does not reactivate through create', async () => {
    const newUser = await actor('none', 'USER', false);
    const created = await req('post', '/clients', newUser, { type: 'PERSON', firstName: 'New', lastName: 'Client' }).expect(201);
    expect(created.body.data.id).toBeTruthy();
    await req('get', `/clients/${created.body.data.id}`, newUser).expect(404);
    const before = await snapshot();
    await req('post', '/clients', newUser, { type: 'PERSON', tckn: '20000000046', firstName: 'Other', lastName: 'Client' }).expect(409);
    expect(await snapshot()).toEqual(before);
  });
  it('audit insertion followed by error rolls back Client/contact/address changes and audit together', async () => {
    const before = await snapshot(); const original = audit.logInTransaction.bind(audit);
    jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx, input) => { await original(tx, input); throw new Error('1b post-audit fault'); });
    await update({ phone: 'rollback', phones: [{ type: 'MOBILE', value: '5559998877' }] }).expect(500);
    expect(await snapshot()).toEqual(before);
  });
  it('rechecks relation inside the actual transaction after the preflight relation is removed', async () => {
    const original = db.$transaction.bind(db); const before = await snapshot();
    jest.spyOn(db, '$transaction').mockImplementationOnce((async (callback: any, ...rest: any[]) => {
      await db.caseLawyer.deleteMany({ where: { caseId, lawyer: { userId: admin } } });
      return original(callback, ...rest);
    }) as any);
    await update({ phone: 'stale authority' }).expect(404);
    expect(await snapshot()).toEqual(before);
  });
  it.each(['NO_OP', 'CONTACTS_ONLY'] as const)('%s rejects scope loss before zero-write fallback', async kind => {
    const original = db.$transaction.bind(db); const before = await snapshot(); let reached = false;
    jest.spyOn(db, '$transaction').mockImplementationOnce((async (callback: any, ...rest: any[]) => original(async tx => {
      const client = new Proxy(tx.client, { get(target, property, receiver) {
        if (property !== 'updateMany') return Reflect.get(target, property, receiver);
        return async (args: any) => {
          reached = true;
          await db.caseLawyer.deleteMany({ where: { caseId, lawyer: { userId: admin } } });
          const result = await target.updateMany(args);
          expect(result.count).toBe(0); // Reach the real guarded write, not an earlier rejection.
          return result;
        };
      } });
      return callback(new Proxy(tx, { get(target, property, receiver) {
        if (property === 'client') return client;
        if (property === '$queryRaw' && kind === 'NO_OP') return async (...args: any[]) => {
          reached = true;
          await db.caseLawyer.deleteMany({ where: { caseId, lawyer: { userId: admin } } });
          return (target.$queryRaw as any)(...args);
        };
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      } }));
    }, ...rest)) as any);
    await update(kind === 'NO_OP' ? { isActive: true } : { phones: [{ type: 'MOBILE', value: '5558887799' }] }).expect(404);
    expect(reached).toBe(true); expect(await snapshot()).toEqual(before);
  });
  it.each(['timeline', 'action-catalog', 'operating-snapshot', 'cases', 'addresses', 'consents', 'disclosure-deliveries', 'effective-capabilities'] as const)('%s cannot bypass root Client scope', async sub => {
    const before = await snapshot(); await req('get', `/clients/${otherId}/${sub}`).expect(404); expect(await snapshot()).toEqual(before);
  });
  it('validates nested address parent and preserves address standard/elevated boundaries', async () => {
    const before = await snapshot();
    await req('put', `/clients/${clientId}/addresses/${otherAddress}`, admin, { street: 'wrong parent' }).expect(404);
    expect(await snapshot()).toEqual(before);
    await req('put', `/clients/${clientId}/addresses/${addressId}`, staffUser, { street: 'Allowed update' }).expect(200);
    await req('post', `/clients/${clientId}/addresses/${addressId}/archive`, staffUser, {}).expect(403);
  });
  it.each(['POA', 'HOLD', 'DSAR', 'APPROVAL', 'LINK'] as const)('%s record-only endpoint resolves its real parent and denies cross-object write', async kind => {
    const before = await snapshot();
    if (kind === 'POA') await req('put', `/poa/${otherPoa}`, admin, { notaryName: 'denied' }).expect(404);
    if (kind === 'HOLD') await req('post', `/clients/legal-holds/${holdId}/request-release`, admin, { releaseReason: 'denied' }).expect(404);
    if (kind === 'DSAR') await req('post', `/clients/data-subject-requests/${dsarId}/start-review`, admin, {}).expect(404);
    if (kind === 'APPROVAL') await req('post', `/client-approvals/${approvalId}/send`, admin, {}).expect(404);
    if (kind === 'LINK') await req('post', `/client-intake-links/${linkId}/revoke`, admin, {}).expect(404);
    expect(await snapshot()).toEqual(before);
  });
  it('POA download denies before storage access and raw internal validity read remains separate', async () => {
    await req('get', `/poa/${otherPoa}/download`).expect(404); expect(storage.assertContained).not.toHaveBeenCalled();
    expect((await poa.findOne(otherPoa, tenant)).clientId).toBe(otherId);
  });
  it('particular-case actions require the relation in that exact case, not another linked case', async () => {
    await db.caseClient.create({ data: { caseId: otherCase, clientId } });
    const before = await snapshot();
    await req('post', `/client-approvals/case/${otherCase}`, admin, { clientId, subjectType: 'OPERATION' }).expect(404);
    await req('post', `/client-intake-links/case/${otherCase}`, admin, { clientId }).expect(404);
    await req('post', `/clients/${clientId}/template-notifications/send`, admin, { caseId: otherCase, templateCode: 'DOSYA_DURUMU' }).expect(404);
    await req('post', `/clients/${clientId}/document-requests/send`, admin, { caseId: otherCase, documentCodes: ['GENEL_BELGE'] }).expect(404);
    expect(await snapshot()).toEqual(before);
  });
  it('dosya listesi `assigned=true` ile yalnız aktörün görevli olduğu, komutların kabul edeceği dosyaları döner', async () => {
    const link = await db.caseClient.create({ data: { caseId: otherCase, clientId } });
    try {
      const ids = async (query: string) => ((await req('get', `/clients/${clientId}/cases${query}`).expect(200)).body.cases as Array<{ id: string }>).map((row) => row.id);
      expect((await ids('')).sort()).toEqual([caseId, otherCase].sort());
      expect(await ids('?assigned=true')).toEqual([caseId]);
      await req('get', `/clients/${clientId}/cases?assigned=belki`).expect(400);
    } finally { await db.caseClient.delete({ where: { id: link.id } }); }
  });
  it('direct workspace notification services reject missing or unrelated actor before dispatch or idempotency writes', async () => {
    const send = jest.spyOn(dispatcher, 'dispatch'); const before = await snapshot();
    await expect(core.sendPoaReminder(otherId, tenant, admin)).rejects.toMatchObject({ status: 404 });
    await expect(core.sendTemplateNotification(otherId, tenant, admin, '1b', { templateCode: 'DOSYA_DURUMU' } as any)).rejects.toMatchObject({ status: 404 });
    await expect(core.sendDocumentRequest(otherId, tenant, admin, '1b', { documentCodes: ['GENEL_BELGE'] } as any)).rejects.toMatchObject({ status: 404 });
    await expect(core.sendPoaReminder(clientId, tenant)).rejects.toMatchObject({ status: 403 });
    expect(send).not.toHaveBeenCalled(); expect(await snapshot()).toEqual(before);
  });
  it('retains optional null case semantics without weakening canonical Client scope', async () => {
    const send = jest.spyOn(dispatcher, 'dispatch').mockResolvedValue({ status: 'sent' } as any);
    await req('post', `/clients/${clientId}/template-notifications/send`, admin, { templateCode: 'GENEL_BILGILENDIRME', caseId: null })
      .set('idempotency-key', '1b-null-case').expect(201);
    expect(send).toHaveBeenCalledWith(tenant, admin, expect.objectContaining({ clientId, caseId: undefined }));
    // Dosya durumu bildirimi dosya bilgisi taşır: dosya seçilmeden gönderilmez (R04 Y-63).
    await req('post', `/clients/${clientId}/template-notifications/send`, admin, { templateCode: 'DOSYA_DURUMU', caseId: null })
      .set('idempotency-key', '1b-null-case-status').expect(400);
    expect(send).toHaveBeenCalledTimes(1);
    await req('post', `/clients/${clientId}/legal-holds`, admin, { scopeType: 'CLIENT', caseId: null, reason: 'Synthetic optional case' }).expect(201);
    const calls = send.mock.calls.length;
    await req('post', `/clients/${otherId}/template-notifications/send`, admin, { templateCode: 'DOSYA_DURUMU', caseId: null })
      .set('idempotency-key', '1b-null-other').expect(404);
    expect(send).toHaveBeenCalledTimes(calls);
  });
  it('manual contact backfill retains elevated authority and only scans canonical in-scope Clients', async () => {
    const sync = jest.spyOn(core as any, 'syncContactFollowUpTaskSafe').mockResolvedValue(true);
    const result = await core.backfillContactFollowUp(tenant, { tenantId: tenant, userId: partner, role: 'USER' });
    expect(result.scanned).toBe(1); expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.mock.calls[0][1]).toMatchObject({ id: clientId });
    expect(await db.auditLog.count({ where: { tenantId: tenant, entityId: otherId } })).toBe(0);
    await expect(core.backfillContactFollowUp(tenant, { tenantId: tenant, userId: staffUser, role: 'USER' })).rejects.toMatchObject({ status: 403 });
  });
  it('out-of-scope sends/resend/bulk stop before transport, filesystem or success audit', async () => {
    const email = jest.spyOn(notifications, 'sendEmail'); const sms = jest.spyOn(notifications, 'sendSms');
    const bulk = jest.spyOn(notifications, 'sendBulkEmail'); const resend = jest.spyOn(dispatcher, 'resend');
    const before = await snapshot();
    await expect(notifications.sendEmailForActor(tenant, admin, { clientId: otherId, subject: 'test', body: 'test' } as any)).rejects.toMatchObject({ status: 404 });
    await expect(notifications.sendSmsForActor(tenant, admin, { clientId: otherId, message: 'test' } as any)).rejects.toMatchObject({ status: 404 });
    await expect(notifications.sendBulkEmailForActor(tenant, admin, { recipients: [clientId, otherId], subject: 'test', message: 'test', type: 'clients' })).rejects.toMatchObject({ status: 404 });
    await expect(dispatcher.resendForActor(tenant, admin, { clientId: otherId, templateCode: 'TEST', type: 'TEST', refType: 'TEST', refId: 'TEST', tokens: {} })).rejects.toMatchObject({ status: 404 });
    expect(email).not.toHaveBeenCalled(); expect(sms).not.toHaveBeenCalled(); expect(bulk).not.toHaveBeenCalled(); expect(resend).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });
  it('retains scoped consent grant/revoke and rolls back a child grant after audit failure', async () => {
    const path = `/clients/${clientId}/consents`; const body = { activity: 'GREETING_AND_OPTIONAL_COMMUNICATION' };
    const before = await snapshot(); const original = audit.logInTransaction.bind(audit);
    const fault = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx, input) => { await original(tx, input); throw new Error('1b child audit fault'); });
    await req('post', path, staffUser, body).expect(500); expect(await snapshot()).toEqual(before); fault.mockRestore();
    await req('post', path, staffUser, body).expect(201);
    expect((await req('get', path, staffUser).expect(200)).body).toHaveLength(1);
    await req('post', `${path}/revoke`, staffUser, body).expect(201);
    expect((await db.clientConsent.findFirstOrThrow({ where: { tenantId: tenant, clientId } })).status).toBe('REVOKED');
  });
  it('preserves legal-hold maker/checker within scope', async () => {
    await proveTestIdentities(db, tenant, [admin, partner]);
    const placed = await req('post', `/clients/${clientId}/legal-holds`, admin, { scopeType: 'CLIENT', reason: 'Synthetic hold' }).expect(201);
    await req('post', `/clients/legal-holds/${placed.body.id}/request-release`, admin, { releaseReason: 'Synthetic release' }).expect(201);
    await req('post', `/clients/legal-holds/${placed.body.id}/approve-release`, admin, {}).expect(403);
    await req('post', `/clients/legal-holds/${placed.body.id}/approve-release`, partner, {}).expect(201);
    expect((await db.clientLegalHold.findUniqueOrThrow({ where: { id: placed.body.id } })).status).toBe('RELEASED');
  });
  it('preserves scoped decision-ledger creation and event transition without external-client authority', async () => {
    const transport = jest.spyOn(dispatcher, 'dispatch').mockResolvedValue({ status: 'sent' } as any);
    const created = await req('post', `/client-approvals/case/${caseId}`, admin, { clientId, subjectType: 'OPERATION' }).expect(201);
    await req('post', `/client-approvals/${created.body.id}/send`, admin, {}).expect(201);
    const row = await db.clientApprovalRequest.findUniqueOrThrow({ where: { id: created.body.id }, include: { events: true } });
    expect(row.status).toBe('SENT'); expect(row.events).toHaveLength(2);
    // Provider configuration is deliberately absent; no real transport is used by this acceptance.
    expect(transport.mock.calls.length).toBeLessThanOrEqual(1);
  });
  it.each(['sent', 'failed', 'skipped'] as const)('CL-R15 legacy HTTP reports safe %s outcome without undoing link creation', async status => {
    const transport = jest.spyOn(dispatcher, 'dispatch').mockResolvedValue({ status, dedupeKey: 'private-dedupe', error: 'unsafe https://x/intake/do-not-expose' });
    const before = await db.clientIntakeLink.count({ where: { tenantId: tenant } });
    const created = await req('post', `/client-intake-links/case/${caseId}`, admin, { clientId, scope: ['ADDRESS'] }).expect(201);
    expect(created.body.emailDispatchStatus).toBe(status);
    expect(created.body.intakeUrl).toContain(created.body.rawToken);
    expect(created.body.link).not.toHaveProperty('tokenHash');
    expect(JSON.stringify(created.body)).not.toMatch(/private-dedupe|do-not-expose/);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await db.clientIntakeLink.count({ where: { tenantId: tenant } })).toBe(before + 1);
    const read = await req('get', `/client-intake-links/${created.body.link.id}`, admin).expect(200);
    expect(read.body).not.toHaveProperty('rawToken');
    expect(read.body).not.toHaveProperty('intakeUrl');
    expect(read.body).not.toHaveProperty('tokenHash');
  });

  it('CL-R15 legacy HTTP leaves uncertain dispatch unknown and does not rewrite expiry on reads', async () => {
    const transport = jest.spyOn(dispatcher, 'dispatch').mockRejectedValue(new Error('unsafe https://x/intake/do-not-expose'));
    const created = await req('post', `/client-intake-links/case/${caseId}`, admin, { clientId, scope: ['ADDRESS'] }).expect(201);
    expect(created.body.emailDispatchStatus).toBe('unknown');
    expect(JSON.stringify(created.body)).not.toContain('do-not-expose');
    await db.clientIntakeLink.update({ where: { id: created.body.link.id }, data: { expiresAt: new Date('2020-01-01T00:00:00Z') } });
    const list = await req('get', `/client-intake-links/case/${caseId}`, admin).expect(200);
    expect(list.body.find((link: any) => link.id === created.body.link.id)).toMatchObject({ status: 'ACTIVE', expiresAt: '2020-01-01T00:00:00.000Z' });
    expect((await db.clientIntakeLink.findUniqueOrThrow({ where: { id: created.body.link.id } })).status).toBe('ACTIVE');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('preserves scoped legacy and workspace intake entry points while enforcing exact-case scope', async () => {
    jest.spyOn(dispatcher, 'dispatch').mockResolvedValue({ status: 'sent' } as any);
    const created = await req('post', `/client-intake-links/case/${caseId}`, admin, { clientId }).expect(201);
    expect(created.body.link.clientId).toBe(clientId);
    const read = await req('get', `/client-intake-links/${created.body.link.id}`, admin).expect(200);
    expect(read.body).not.toHaveProperty('tokenHash');
    await req('post', `/client-intake-links/${created.body.link.id}/revoke`, admin, {}).expect(201);
    const workspace = await req('post', `/clients/${clientId}/cases/${caseId}/intake-links`, admin, { scope: ['ADDRESS'] }).expect(201);
    expect(workspace.body.data.link.clientId).toBe(clientId);
  });


  describe('FIND-C4 model A — real HTTP, CAS and PostgreSQL rollback', () => {
    beforeEach(async () => {
      // Fixture only: prevent an unrelated contact-follow-up transition from adding another revision.
      await db.client.update({ where: { id: clientId }, data: { email: 'cas@example.invalid', contactFollowUpStatus: 'WAIVED' } });
    });
    const cas = (body: object, who = admin) => req('put', '/clients/' + clientId, who, body);
    const readVersion = async () => (await db.client.findUniqueOrThrow({ where: { id: clientId } })).version;
    it('detail and list expose the same read snapshot without granting mutation authority', async () => {
      const detail = await req('get', '/clients/' + clientId).expect(200);
      const list = await req('get', '/clients').expect(200);
      expect(detail.body.data.version).toBe(0);
      const rows = Array.isArray(list.body) ? list.body : list.body.data;
      expect(rows.find((r: any) => r.id === clientId).version).toBe(detail.body.data.version);
      await cas({ phone: 'denied', expectedVersion: 0 }, outsider).expect(404);
    });
    it.each([undefined, null, '0', -1, 0.5, {}, [], 2147483648])('rejects invalid expectedVersion %p with 400 and zero effects', async expectedVersion => {
      const before = await snapshot();
      await cas({ phone: 'never written', expectedVersion }).expect(400);
      expect(await snapshot()).toEqual(before);
    });
    it('direct service entry rejects missing version without a write or successful audit', async () => {
      const before = await snapshot();
      await expect(core.update(clientId, tenant, { phone: 'never written' }, { userId: admin, tenantId: tenant, role: 'ADMIN' })).rejects.toMatchObject({ status: 400 });
      expect(await snapshot()).toEqual(before);
    });
    it('rejects stale full or contact payload and accepts an explicitly reread fresh revision', async () => {
      await cas({ expectedVersion: 0, phone: '5559998877' }).expect(200);
      const before = await snapshot();
      const stale = await cas({ expectedVersion: 0, phone: 'lost update', emails: [{ type: 'EMAIL', value: 'lost@example.invalid' }] }).expect(409);
      expect(stale.body.code).toBe('CLIENT_VERSION_CONFLICT');
      expect(await snapshot()).toEqual(before);
      await cas({ expectedVersion: await readVersion(), phone: '5558887766' }).expect(200);
      expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).phone).toBe('5558887766');
    });
    it.each(['CORE', 'CONTACTS_ONLY'] as const)('%s concurrent actors have one winner, one 409 and one atomic audit', async kind => {
      const original = db.$transaction.bind(db);
      let arrived = 0; let release!: () => void;
      const rendezvous = new Promise<void>(resolve => { release = resolve; });
      const timer = setTimeout(() => release(), 10_000);
      jest.spyOn(db, '$transaction').mockImplementation((async (callback: any, ...rest: any[]) => {
        if (typeof callback === 'function' && arrived < 2) {
          arrived++; if (arrived === 2) release(); await rendezvous;
        }
        return original(callback, ...rest);
      }) as any);
      const payload = (value: string) => kind === 'CORE'
        ? { expectedVersion: 0, phone: value }
        : { expectedVersion: 0, phones: [{ type: 'MOBILE', value }], emails: [] };
      try {
        const results = await Promise.all([cas(payload('5551118877'), admin), cas(payload('5552228877'), staffUser)]);
        expect(arrived).toBe(2);
        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        expect(results.find(r => r.status === 409)!.body.code).toBe('CLIENT_VERSION_CONFLICT');
        const winner = results[0].status === 200 ? 0 : 1;
        const value = winner === 0 ? '5551118877' : '5552228877';
        const client = await db.client.findUniqueOrThrow({ where: { id: clientId }, include: { contacts: true } });
        expect(client.version).toBe(1);
        if (kind === 'CORE') expect(client.phone).toBe(value);
        else expect(client.contacts.filter(c => c.type === 'MOBILE').map(c => c.value)).toEqual([value]);
        const logs = await db.auditLog.findMany({ where: { tenantId: tenant, action: 'CLIENT_UPDATE' } });
        expect(logs).toHaveLength(1); expect(logs[0].userId).toBe(winner === 0 ? admin : staffUser);
      } finally { clearTimeout(timer); }
    });
    it('fresh true no-op preserves the Client row; stale no-op is a zero-effect 409', async () => {
      const before = await db.client.findUniqueOrThrow({ where: { id: clientId } });
      const sync = jest.spyOn(core as any, 'syncContactFollowUpTask');
      await cas({ expectedVersion: 0, isActive: true }, staffUser).expect(200);
      expect(await db.client.findUniqueOrThrow({ where: { id: clientId } })).toEqual(before);
      expect(sync).not.toHaveBeenCalled();
      await cas({ expectedVersion: 0, phone: '5559998877' }).expect(200);
      const afterWinner = await snapshot();
      await cas({ expectedVersion: 0, isActive: true }, staffUser).expect(409);
      expect(await snapshot()).toEqual(afterWinner);
    });
    it('consent revocation invalidates an earlier read version before any subsequent edit', async () => {
      const activity = 'GREETING_AND_OPTIONAL_COMMUNICATION';
      await req('post', '/clients/' + clientId + '/consents', admin, { activity }).expect(201);
      await db.client.update({ where: { id: clientId }, data: { sendBirthdayGreeting: true } });
      const old = await readVersion();
      await req('post', '/clients/' + clientId + '/consents/revoke', admin, { activity }).expect(201);
      expect(await readVersion()).toBe(old + 1);
      const before = await snapshot();
      await cas({ expectedVersion: old, sendBirthdayGreeting: true }).expect(409);
      expect(await snapshot()).toEqual(before);
    });
    it('existing portal-disable writer invalidates stale Client edits without changing session policy', async () => {
      const account = await db.clientPortalUser.create({ data: { clientId, email: 'portal-' + randomUUID() + '@example.invalid', passwordHash: 'synthetic-only' } });
      await db.client.update({ where: { id: clientId }, data: { hasPortalAccess: true, portalUserId: account.id } });
      const old = await readVersion();
      await db.$transaction(tx => disableClientPortalAccessInTx(tx, audit, tenant, clientId, admin, 'PORTAL_DISABLE'));
      expect(await readVersion()).toBe(old + 1);
      const before = await snapshot();
      await cas({ expectedVersion: old, phone: 'never written' }).expect(409);
      expect(await snapshot()).toEqual(before);
    });
  });

  describe('CL-R11 K16 and K17 timeline intersection — actual reader and SQL', () => {
    const stamp = new Date('2026-11-01T12:00:00.000Z');
    const key = 'client.notification-history.audit';
    const timeline = (who: string, query = 'sources=client_notification&limit=25', target = clientId) => req('get', '/clients/'+target+'/timeline?'+query, who);
    const note = (id: string, data: Record<string, any> = {}) => db.clientNotification.create({data:{
      id: tenant+':r11:'+id, tenantId:tenant, clientId, caseId, type:'GENEL_BILGILENDIRME', channel:'EMAIL', status:'SENT',
      subject:'PRIVATE SUBJECT '+id, body:'PRIVATE BODY TR330006100519786457841326', metadata:{tokens:{officeIban:'TR330006100519786457841326'},secret:'PRIVATE TOKEN'},
      createdAt:stamp, sentAt:stamp, sentById:admin, ...data,
    }});
    const grant = (who: string, data: Record<string, any> = {}) => db.permissionGrant.create({data:{tenantId:tenant,subjectUserId:who,permissionKey:key,scope:'GLOBAL',effect:'ALLOW',...data}});
    const existing = (who: string) => req('get','/client-notifications/client/'+clientId,who);
    const ids = (rows: any[]) => rows.map(row=>row.id).sort();
    async function secondCase() {
      const other = await db.case.create({data:{tenantId:tenant,clientId,type:'GENERAL_EXECUTION',fileNumber:randomUUID()}});
      await db.caseClient.create({data:{caseId:other.id,clientId}}); return other.id;
    }
    it('resolves the explicit reader injection in Nest and exports its existing provider', () => {
      expect((core as any).notificationHistory).toBe(history);
      expect(Reflect.getMetadata('self:paramtypes',ClientService)).toContainEqual({index:5,param:ClientNotificationHistoryAccessService});
      expect(Reflect.getMetadata('exports',ClientNotificationModule)).toContain(ClientNotificationHistoryAccessService);
    });
    it('keeps a linked secretary out of notification history without hiding other selected sources or writing', async () => {
      const n=await note('general');
      const link=await db.clientIntakeLink.create({data:{tenantId:tenant,clientId,caseId,tokenHash:randomUUID(),status:'ACTIVE',expiresAt:new Date(Date.now()+60000),createdById:admin}});
      const delivery=await db.clientIntakeLinkDelivery.create({data:{tenantId:tenant,clientId,caseId,intakeLinkId:link.id,idempotencyKey:randomUUID(),dedupeKey:randomUUID(),createdById:admin,status:'SENT',notificationId:n.id}});
      const before=await snapshot();
      const r=await timeline(staffUser,'sources=client_notification,client_intake_link_delivery').expect(200);
      expect(r.body.data).toHaveLength(1); expect(r.body.data[0]).toMatchObject({id:delivery.id,source:'client_intake_link_delivery'});
      expect(JSON.stringify(r.body)).not.toContain('PRIVATE SUBJECT'); expect((await existing(staffUser).expect(200)).body).toEqual([]);
      expect(await snapshot()).toEqual(before);
    });
    it('selects status-only expense fields in SQL for accounting and never retrieves subject/body', async () => {
      const staff=await db.staffMember.findUniqueOrThrow({where:{userId:staffUser}});
      await db.caseStaff.updateMany({where:{staffMemberId:staff.id,caseId},data:{roleOnCase:'MUHASEBE'}});
      const expense=await note('expense',{type:'MASRAF_ISTEK'}); await note('general');
      const selections: any[]=[]; const original=db.$transaction.bind(db);
      jest.spyOn(db,'$transaction').mockImplementation(((callback:any,...rest:any[])=>original(async tx=>{
        const actual=tx.clientNotification.findMany.bind(tx.clientNotification);
        const notifications=new Proxy(tx.clientNotification,{get(target,property,receiver){return property==='findMany'?async(args:any)=>{selections.push(args);return actual(args);}:Reflect.get(target,property,receiver);}});
        return callback(new Proxy(tx,{get(target,property,receiver){return property==='clientNotification'?notifications:Reflect.get(target,property,receiver);}}));
      },...rest)) as any);
      const before=await snapshot(); const r=await timeline(staffUser).expect(200);
      expect(ids(r.body.data)).toEqual([expense.id]); expect(JSON.stringify(r.body)).not.toMatch(/PRIVATE SUBJECT|PRIVATE BODY|PRIVATE TOKEN|TR330006/);
      expect(selections).toHaveLength(1); expect(Object.keys(selections[0].select).sort()).toEqual(['caseId','channel','createdAt','deliveredAt','id','sentAt','status','type']);
      expect(ids((await existing(staffUser).expect(200)).body)).toEqual([expense.id]); expect(await snapshot()).toEqual(before);
    });
    it('limits a case lawyer to that case even when another case has the same Client', async () => {
      const allowed=await note('allowed'); await note('unassigned',{caseId:await secondCase()});
      const result=await timeline(partner).expect(200);
      expect(ids(result.body.data)).toEqual([allowed.id]); expect(result.body.data[0].title).toBe(allowed.subject);
      expect(ids((await existing(partner).expect(200)).body)).toEqual([allowed.id]);
      expect(result.body.data[0]).not.toHaveProperty('body'); expect(result.body.data[0]).not.toHaveProperty('metadata');
    });
    it.each(['ALLOW','DENY','EXPIRED','FUTURE','REVOKED'] as const)('follows existing GLOBAL grant state %s', async state => {
      const row=await note('grant');
      const g=await grant(staffUser,state==='EXPIRED'?{validUntil:new Date(Date.now()-1000)}:state==='FUTURE'?{validFrom:new Date(Date.now()+60000)}:{});
      if(state==='DENY')await grant(staffUser,{effect:'DENY'});
      if(state==='REVOKED')await db.permissionGrant.update({where:{id:g.id},data:{validUntil:new Date(Date.now()-1000)}});
      const result=await timeline(staffUser).expect(200); const expected=state==='ALLOW'?[row.id]:[];
      expect(ids(result.body.data)).toEqual(expected); expect(ids((await existing(staffUser).expect(200)).body)).toEqual(expected);
      if(!expected.length)expect(result.body.pageInfo).toMatchObject({hasNextPage:false,nextCursor:null});
    });
    it.each(['ASSISTANT','INTERN_RANK','INTERN_ROLE','AMBIGUOUS_PROFILE'] as const)('%s cannot turn Client scope into content access', async kind => {
      const who=await actor('lawyer','USER',true); const lawyer=await db.lawyer.findUniqueOrThrow({where:{userId:who}}); await note('denied');
      if(kind==='ASSISTANT')await db.caseLawyer.updateMany({where:{lawyerId:lawyer.id,caseId},data:{role:'ASSISTANT'}});
      if(kind==='INTERN_RANK')await db.lawyer.update({where:{id:lawyer.id},data:{lawyerRank:'INTERN'}});
      if(kind==='INTERN_ROLE')await db.lawyer.update({where:{id:lawyer.id},data:{role:'INTERN'}});
      if(kind==='AMBIGUOUS_PROFILE'){await db.staffMember.create({data:{tenantId:tenant,userId:who,firstName:'Synthetic',lastName:'Duplicate',staffType:'MUHASEBE'}});await grant(who);}
      expect((await timeline(who).expect(200)).body.data).toEqual([]); expect((await existing(who).expect(200)).body).toEqual([]);
    });
    it.each(['VIEWER','INACTIVE_ACCOUNT','INACTIVE_PROFILE','FOREIGN','ADMIN_NO_LINK','MISSING_ACTOR'] as const)('K16 still rejects %s before notification access', async kind => {
      await note('root-denied'); let who=staffUser; let status=403;
      if(kind==='VIEWER'){who=viewer;await grant(who);}
      if(kind==='INACTIVE_ACCOUNT')await db.user.update({where:{id:who},data:{isActive:false}});
      if(kind==='INACTIVE_PROFILE'){await db.staffMember.update({where:{userId:who},data:{isActive:false}});status=404;}
      if(kind==='FOREIGN'){who=await actor('staff','USER',false,foreignTenant);status=404;}
      if(kind==='ADMIN_NO_LINK'){who=outsider;status=404;}
      if(kind==='MISSING_ACTOR'){who='';status=401;}
      const before=await snapshot(); const read=jest.spyOn(history,'readForTimeline');
      await timeline(who).expect(status); expect(read).not.toHaveBeenCalled(); expect(await snapshot()).toEqual(before);
    });
    it('rejects malformed notification case associations and preserves ADMIN caseless history', async () => {
      const valid=await note('valid'),caseless=await note('caseless',{caseId:null});
      await note('wrong-client-case',{caseId:otherCase}); await note('dangling',{caseId:randomUUID()});
      const foreignClient=await db.client.create({data:{tenantId:foreignTenant,type:'PERSON',name:'Foreign'}});
      const foreignCase=await db.case.create({data:{tenantId:foreignTenant,clientId:foreignClient.id,type:'GENERAL_EXECUTION',fileNumber:randomUUID()}});
      await note('foreign-case',{caseId:foreignCase.id});
      expect(ids((await timeline(admin).expect(200)).body.data)).toEqual([valid.id,caseless.id].sort());
      expect(ids((await timeline(partner).expect(200)).body.data)).toEqual([valid.id]);
    });
    it('filters inaccessible rows before paging and exhausts 75 equal-time allowed notifications without loss/duplicates', async () => {
      const deniedCase=await secondCase();
      const expected=[] as string[];
      for(let i=0;i<75;i++){const row=await note('visible-'+String(i).padStart(3,'0'));expected.push(row.id);}
      for(let i=0;i<85;i++)await note('hidden-'+i,{caseId:deniedCase,createdAt:new Date(stamp.getTime()+60000),sentAt:new Date(stamp.getTime()+60000)});
      let cursor:string|null=null; const found=[] as string[];
      for(let page=0;page<20;page++){
        const r: http.Response=await timeline(partner,'sources=client_notification&limit=7'+(cursor?'&cursor='+encodeURIComponent(cursor):'')).expect(200);
        found.push(...r.body.data.map((row:any)=>row.id)); if(!r.body.pageInfo.hasNextPage){expect(r.body.pageInfo.nextCursor).toBeNull();break;}
        expect(r.body.data).toHaveLength(7); cursor=r.body.pageInfo.nextCursor; expect(cursor).toBeTruthy();
      }
      expect(found).toEqual(expected.sort().reverse()); expect(new Set(found).size).toBe(75);
    });
    it('orders the bounded notification scan by the actual timeline occurrence, not creation time', async () => {
      const recent=await note('recent-delivery',{createdAt:new Date('2026-01-01'),sentAt:new Date('2026-01-02'),deliveredAt:new Date('2026-01-05')});
      for(let i=0;i<8;i++)await note('newer-created-'+i,{createdAt:new Date('2026-01-03'),sentAt:new Date('2026-01-03')});
      expect((await timeline(admin,'sources=client_notification&limit=1').expect(200)).body.data[0].id).toBe(recent.id);
    });
    it.each(['client_document_request','client_notification','intake_submission'] as const)('preserves mixed-source tie cursor semantics at %s', async source => {
      const row=await note('tie'); const cursor=Buffer.from(JSON.stringify({occurredAt:stamp.toISOString(),source,id:row.id})).toString('base64url');
      const r=await timeline(admin,'sources=client_notification&cursor='+cursor).expect(200);
      expect(ids(r.body.data)).toEqual(source==='client_document_request'?[row.id]:[]);
    });
    it('keeps the K17 public 50 limit, array and masked O-4 content while timeline still supports its existing 100 limit', async () => {
      const n=await note('o4'); const full=await existing(admin).expect(200);
      expect(Array.isArray(full.body)).toBe(true); expect(full.body[0].body).not.toContain('TR330006100519786457841326');
      expect(full.body[0].metadata.tokens.officeIban).not.toBe('TR330006100519786457841326');
      expect((await db.clientNotification.findUniqueOrThrow({where:{id:n.id}})).body).toContain('TR330006100519786457841326');
      await req('get','/client-notifications/client/'+clientId+'?limit=51',admin).expect(400);
      await timeline(admin,'sources=client_notification&limit=100').expect(200);
    });
  });

});
