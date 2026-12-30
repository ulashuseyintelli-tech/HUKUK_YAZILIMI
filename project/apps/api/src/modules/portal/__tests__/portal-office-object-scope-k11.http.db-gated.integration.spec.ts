/**
 * F09 R03 K11 (= K-EK-19) — portalın büro tarafında TEK erişim kuralı. HTTP düzeyi + gerçek, tek kullanımlık PostgreSQL.
 *
 * Kabul ölçütü (karar metni) → bu dosyadaki karşılığı:
 *  - "Kapsam içi kullanıcı okur, yazar, okundu yapar ve belge kararı verir" → [1];
 *  - "kapsam dışı kullanıcı dördünde de aynı reddi alır ve kayıt değişmez" → [2] (yanıt, bulunmayan kaydınkiyle birebir);
 *  - dosyaya bağlı mesaj / belge yalnız O dosyada görevli olana açılır; liste, sayaç ve imleç aynı süzgeçtedir → [3];
 *  - "dosya bağı olmayan müvekkilin mesajını kimin okuyacağı tanımlıdır" → [4]: portal erişimini yöneten yetkili
 *    (PARTNER ya da büro işlemi onay yetkili avukat) okur ve okundu yapar; büro mesajı ve belge kararı müvekkil bir
 *    dosyaya bağlanana kadar kimseye açık değildir (yazma her zaman dosya kapsamı ister);
 *  - salt okuyucu, pasif ve başka büro kullanıcısı → [5]; görev, gönderim / karar sırasında geri alınırsa yazılmaz → [6].
 *
 * F09 K15 aynı kuralın üstüne kurulur → [7]: "Erişimi kapalı müvekkil listede "kapalı" işaretiyle görünür, geçmiş
 * sayfalanarak okunur, yazma reddedilir, kapsam dışı kullanıcı göremez."
 *
 * Y-18: portal hesabı açma / kapatma aynı kurala bağlıdır → [8] (yoksa kapsam dışı ortak hesabı kendi parolasıyla
 * yeniden açıp yazışmayı müvekkil gibi okuyabilir).
 *
 * Bütün veri sentetiktir. Kimlik taşıyıcıları sahte kimlikle değiştirilir; `ViewerWriteDenyGuard`, nesne kapsamı ve portal
 * yetkilisi yüklemi (`OfficeApprovalService.isApproverEligible`) GERÇEK çalışır.
 */
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PortalService } from '../portal.service';
import { PortalController } from '../portal.controller';
import { PortalAuthGuard } from '../portal-auth.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Portal office object scope acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

type Target = { clientId: string; messageId: string; documentId: string };
type Principal = 'staff' | 'viewer' | 'foreign-staff';

const MISSING: Target = { clientId: 'bulunmayan-muvekkil', messageId: 'bulunmayan-mesaj', documentId: 'bulunmayan-belge' };
const CLIENT_404 = { statusCode: 404, message: 'Müvekkil bulunamadı', error: 'Not Found' };
const MESSAGE_404 = { statusCode: 404, message: 'Mesaj bulunamadı', error: 'Not Found' };
const DOCUMENT_404 = { statusCode: 404, message: 'Belge bulunamadı', error: 'Not Found' };
const CASE_REFERENCE_400 = { statusCode: 400, message: 'Geçersiz dosya referansı', error: 'Bad Request' };

dbDescribe('F09 R03 K11 — portal büro işlemlerinde tek müvekkil / dosya erişim kuralı (HTTP + PostgreSQL)', () => {
  let a: PrismaService;
  let b: PrismaService;
  let app: INestApplication;
  let root: string;
  let bucket: string;
  let tenantId: string;
  let foreignTenantId: string;
  let caseId: string;
  let otherCaseId: string;
  let linked: Target;
  let noCase: Target;
  let caseMessageId: string;
  let caseDocumentId: string;
  let lawyerId: string;
  let otherLawyerId: string;
  let staffId: string;
  let blindStaffId: string;
  let unrelatedAdminId: string;
  let partnerId: string;
  let assignedPartnerId: string;
  let delegateId: string;
  let idleLawyerId: string;
  let foreignPartnerId: string;
  const originalRoot = process.env.HUKUK_DATA_ROOT;
  const service = (db: PrismaService = a) => new PortalService(
    db, {} as any, new AuditService(db), new OfficeApprovalService(db, new AuditService(db)), {} as any, {} as any,
  );

  beforeAll(async () => {
    a = new PrismaService({ datasources: { db: { url } } }); b = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([a.$connect(), b.$connect()]);
    // Kimlik: kiracı ve rol "belirteçten", kullanıcı kimliği başlıktan gelir; DB'deki rol / bağ GERÇEK okunur.
    const identity = { canActivate(context: any) {
      const req = context.switchToHttp().getRequest(); const principal = req.headers['x-test-principal'];
      if (principal !== 'staff' && principal !== 'viewer' && principal !== 'foreign-staff') throw new UnauthorizedException();
      req.user = {
        tenantId: principal === 'foreign-staff' ? foreignTenantId : tenantId,
        id: req.headers['x-test-actor-id'], role: principal === 'viewer' ? 'VIEWER' : 'ADMIN', name: 'Sentetik Personel',
      };
      return true;
    } };
    const commands = new Proxy({}, { get: (_t, key) => (typeof (PortalService.prototype as any)[key] === 'function'
      ? (...args: any[]) => (service() as any)[key](...args) : undefined) });
    const module = await Test.createTestingModule({ controllers: [PortalController], providers: [
      { provide: PortalService, useValue: commands }, { provide: ClientFinancialDisclosurePortalService, useValue: {} },
    ] }).overrideGuard(PortalAuthGuard).useValue(identity).overrideGuard(JwtAuthGuard).useValue(identity)
      .overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init(); await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => { await app?.close(); await Promise.all([a.$disconnect(), b.$disconnect()]); });

  const user = async (tenant: string, role: 'ADMIN' | 'USER' | 'VIEWER', extra: Record<string, unknown> = {}) =>
    (await a.user.create({ data: { tenantId: tenant, role, email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Kullanıcı', ...extra } as any })).id;
  const lawyerProfile = async (tenant: string, userId: string, extra: Record<string, unknown> = {}) =>
    (await a.lawyer.create({ data: { tenantId: tenant, userId, name: 'Sentetik', surname: 'Avukat', ...extra } as any })).id;
  const lawyerOn = async (userId: string, onCase: string) => {
    await a.caseLawyer.create({ data: { caseId: onCase, lawyerId: await lawyerProfile(tenantId, userId) } });
  };
  const staffOn = async (userId: string, onCase: string, canView: boolean) => {
    const member = await a.staffMember.create({ data: { tenantId, userId, firstName: 'Sentetik', lastName: 'Personel', staffType: 'SEKRETER' } as any });
    await a.caseStaff.create({ data: { caseId: onCase, staffMemberId: member.id, roleOnCase: 'KONTROL', canView } });
  };
  const portalClient = async (displayName: string) => {
    const id = (await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: displayName, displayName, hasPortalAccess: true } })).id;
    const account = await a.clientPortalUser.create({ data: { clientId: id, email: `${randomUUID()}@example.test`, passwordHash: 'sentetik-giris-yok' } });
    await a.client.update({ where: { id }, data: { portalUserId: account.id } });
    return id;
  };
  const message = async (clientId: string, content: string, onCase?: string) => (await a.portalMessage.create({ data: {
    clientId, tenantId, caseId: onCase, senderType: 'CLIENT', senderId: clientId, senderName: 'Sentetik Müvekkil', content,
  } })).id;
  const document = async (clientId: string, title: string, onCase?: string) => {
    const path = join(bucket, `portal-${randomUUID()}.pdf`); fs.writeFileSync(path, '%PDF-sentetik K11 belgesi');
    return (await a.portalDocument.create({ data: {
      tenantId, clientId, caseId: onCase, type: 'DIGER', title, fileName: 'sentetik.pdf', filePath: path, fileSize: 24, mimeType: 'application/pdf',
    } })).id;
  };

  beforeEach(async () => {
    tenantId = `k11-test-${randomUUID()}`; foreignTenantId = `k11-foreign-test-${randomUUID()}`;
    await a.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik büro K11' } });
    await a.tenant.create({ data: { id: foreignTenantId, slug: foreignTenantId, name: 'Sentetik yabancı büro K11' } });
    root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'f09-k11-portal-doc-')));
    process.env.HUKUK_DATA_ROOT = root;
    bucket = join(root, 'portal-documents', tenantId); fs.mkdirSync(bucket, { recursive: true });

    const linkedClientId = await portalClient('Dosyalı Müvekkil');
    const noCaseClientId = await portalClient('Dosyasız Müvekkil');
    caseId = (await a.case.create({ data: { tenantId, clientId: linkedClientId, type: 'GENERAL_EXECUTION', fileNumber: `K11-${randomUUID()}` } })).id;
    otherCaseId = (await a.case.create({ data: { tenantId, clientId: linkedClientId, type: 'GENERAL_EXECUTION', fileNumber: `K11-BASKA-${randomUUID()}` } })).id;
    await a.caseClient.create({ data: { caseId, clientId: linkedClientId } });
    await a.caseClient.create({ data: { caseId: otherCaseId, clientId: linkedClientId } });

    lawyerId = await user(tenantId, 'USER'); await lawyerOn(lawyerId, caseId);
    otherLawyerId = await user(tenantId, 'USER'); await lawyerOn(otherLawyerId, otherCaseId);
    staffId = await user(tenantId, 'USER'); await staffOn(staffId, caseId, true);
    blindStaffId = await user(tenantId, 'USER'); await staffOn(blindStaffId, caseId, false);
    unrelatedAdminId = await user(tenantId, 'ADMIN');
    partnerId = await user(tenantId, 'ADMIN'); await lawyerProfile(tenantId, partnerId, { lawyerRank: 'PARTNER' });
    assignedPartnerId = await user(tenantId, 'USER');
    await a.caseLawyer.create({ data: { caseId, lawyerId: await lawyerProfile(tenantId, assignedPartnerId, { lawyerRank: 'PARTNER' }) } });
    delegateId = await user(tenantId, 'USER'); await lawyerProfile(tenantId, delegateId, { canApproveOfficeActions: true });
    idleLawyerId = await user(tenantId, 'USER'); await lawyerProfile(tenantId, idleLawyerId);
    foreignPartnerId = await user(foreignTenantId, 'ADMIN'); await lawyerProfile(foreignTenantId, foreignPartnerId, { lawyerRank: 'PARTNER' });

    // Portal hesabı açmak mali izin ister; reddedilmesi beklenen aktörler de izinlidir, ret dosya kuralından gelir (soru 51-B; R06g Y1).
    for (const who of [partnerId, assignedPartnerId, delegateId, unrelatedAdminId]) await grantClientFinance(a, tenantId, who, linkedClientId, noCaseClientId);
    linked = { clientId: linkedClientId, messageId: await message(linkedClientId, 'Genel mesaj'), documentId: await document(linkedClientId, 'Genel belge') };
    caseMessageId = await message(linkedClientId, 'Öteki dosyanın mesajı', otherCaseId);
    caseDocumentId = await document(linkedClientId, 'Öteki dosyanın belgesi', otherCaseId);
    noCase = { clientId: noCaseClientId, messageId: await message(noCaseClientId, 'Dosyasız müvekkilin mesajı'), documentId: await document(noCaseClientId, 'Dosyasız müvekkilin belgesi') };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const tenants = [tenantId, foreignTenantId];
    const clients = (await a.client.findMany({ where: { tenantId: { in: tenants } }, select: { id: true } })).map(row => row.id);
    const cases = (await a.case.findMany({ where: { tenantId: { in: tenants } }, select: { id: true } })).map(row => row.id);
    await a.portalMessage.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.portalNotification.deleteMany({ where: { clientId: { in: clients } } });
    await a.portalDocument.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.clientPortalUser.deleteMany({ where: { clientId: { in: clients } } });
    await a.caseStaff.deleteMany({ where: { caseId: { in: cases } } });
    await a.caseLawyer.deleteMany({ where: { caseId: { in: cases } } });
    await a.caseClient.deleteMany({ where: { caseId: { in: cases } } });
    await a.case.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.staffMember.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.lawyer.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.client.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.tenant.deleteMany({ where: { id: { in: tenants } } });
    // Yalnız bu testin kendi dosyaları ve boşalan dizinleri; özyinelemeli fiziksel silme yok.
    for (const name of fs.readdirSync(bucket)) fs.unlinkSync(join(bucket, name));
    fs.rmdirSync(bucket); fs.rmdirSync(join(root, 'portal-documents')); fs.rmdirSync(root);
    if (originalRoot === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = originalRoot;
  });

  /** İş kayıtlarının tam görüntüsü: okuma / ret hâlinde önce ve sonra birebir aynı kalmalıdır. */
  async function records() {
    const tenants = [tenantId, foreignTenantId];
    return {
      messages: await a.portalMessage.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: 'asc' } }),
      documents: await a.portalDocument.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: 'asc' } }),
      notifications: await a.portalNotification.findMany({ where: { clientId: { in: [linked.clientId, noCase.clientId] } }, orderBy: { id: 'asc' } }),
      audits: await a.auditLog.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: 'asc' } }),
    };
  }
  const get = (path: string, actorId: string, principal: Principal = 'staff') =>
    http(app.getHttpServer()).get(path).set('x-test-principal', principal).set('x-test-actor-id', actorId);
  const post = (path: string, actorId: string, body: unknown = {}, principal: Principal = 'staff') =>
    http(app.getHttpServer()).post(path).set('x-test-principal', principal).set('x-test-actor-id', actorId).send(body as any);
  const read = (actorId: string, target: Target, query = '', principal?: Principal) => get(`/portal/admin/messages/${target.clientId}${query}`, actorId, principal);
  const write = (actorId: string, target: Target, body: unknown = { content: 'Sentetik büro mesajı' }, principal?: Principal) => post(`/portal/admin/messages/${target.clientId}`, actorId, body, principal);
  const markRead = (actorId: string, target: Target, principal?: Principal) => post(`/portal/admin/messages/${target.clientId}/${target.messageId}/read`, actorId, {}, principal);
  const decide = (kind: 'approve' | 'reject', actorId: string, target: Target, principal?: Principal) => post(`/portal/admin/documents/${target.documentId}/${kind}`, actorId, {}, principal);
  const content = (actorId: string, target: Target, principal?: Principal) => get(`/portal/admin/documents/${target.documentId}/content`, actorId, principal);
  const pendingIds = async (actorId: string, principal?: Principal) =>
    ((await get('/portal/admin/documents/pending', actorId, principal).expect(200)).body as any[]).map(row => row.id).sort();
  const clientRows = async (actorId: string, principal?: Principal) =>
    (await get('/portal/admin/messages/clients', actorId, principal).expect(200)).body as any[];
  const contents = async (actorId: string, target: Target) =>
    ((await read(actorId, target).expect(200)).body.messages as any[]).map(row => row.content);

  describe('[1] kapsam içi kullanıcı dört işlemi de yapar', () => {
    it.each([
      ['dosyanın avukatı', () => lawyerId],
      ['görme yetkili dosya personeli', () => staffId],
    ] as Array<[string, () => string]>)('%s: okur, yazar, okundu yapar, belge kararı verir; her yazımın izi kendi adınadır', async (_label, actor) => {
      expect((await clientRows(actor())).map(row => row.id)).toEqual([linked.clientId]);
      expect(await pendingIds(actor())).toEqual([linked.documentId]);
      expect(await contents(actor(), linked)).toEqual(['Genel mesaj']);

      await write(actor(), linked, { content: 'Yanıt', caseId }).expect(201);
      const sent = await a.portalMessage.findFirstOrThrow({ where: { tenantId, senderType: 'OFFICE' } });
      expect(sent).toMatchObject({ clientId: linked.clientId, caseId, senderId: actor(), content: 'Yanıt' });

      await markRead(actor(), linked).expect(201);
      expect((await a.portalMessage.findUniqueOrThrow({ where: { id: linked.messageId } })).isRead).toBe(true);

      await content(actor(), linked).expect(200);
      await decide('approve', actor(), linked).expect(201);
      expect(await a.portalDocument.findUniqueOrThrow({ where: { id: linked.documentId } })).toMatchObject({ status: 'APPROVED', reviewedBy: actor() });
      const audits = await a.auditLog.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
      expect(audits.map(row => [row.entityType, row.action, row.userId])).toEqual([['PortalMessage', 'READ', actor()], ['PortalDocument', 'APPROVE', actor()]]);
    });

    it('ret kararı da kapsam içinde verilir', async () => {
      await decide('reject', lawyerId, linked).expect(201);
      expect((await a.portalDocument.findUniqueOrThrow({ where: { id: linked.documentId } })).status).toBe('REJECTED');
    });
  });

  describe('[2] kapsam dışı kullanıcı her işlemde aynı reddi alır, kayıt değişmez', () => {
    it.each([
      ['dosyaya bağlı olmayan ADMIN', () => unrelatedAdminId, 'staff'],
      ['dosyaya bağlı olmayan PARTNER (portal yetkilisi)', () => partnerId, 'staff'],
      ['görme yetkisi olmayan dosya personeli', () => blindStaffId, 'staff'],
      ['dosyası olmayan avukat', () => idleLawyerId, 'staff'],
      ['başka büronun ortağı', () => foreignPartnerId, 'foreign-staff'],
    ] as Array<[string, () => string, Principal]>)('%s: 404 ve yanıt, bulunmayan kaydınkiyle birebir aynı', async (_label, actor, principal) => {
      const before = await records();
      for (const target of [linked, MISSING]) {
        expect((await read(actor(), target, '', principal).expect(404)).body).toEqual(CLIENT_404);
        expect((await write(actor(), target, undefined, principal).expect(404)).body).toEqual(CLIENT_404);
        expect((await write(actor(), target, { content: 'Sentetik', caseId }, principal).expect(404)).body).toEqual(CLIENT_404);
        expect((await markRead(actor(), target, principal).expect(404)).body).toEqual(CLIENT_404);
        expect((await decide('approve', actor(), target, principal).expect(404)).body).toEqual(DOCUMENT_404);
        expect((await decide('reject', actor(), target, principal).expect(404)).body).toEqual(DOCUMENT_404);
        expect((await content(actor(), target, principal).expect(404)).body).toEqual(DOCUMENT_404);
      }
      expect((await clientRows(actor(), principal)).map(row => row.id)).not.toContain(linked.clientId);
      expect(await pendingIds(actor(), principal)).not.toContain(linked.documentId);
      expect(await records()).toEqual(before);
    });

    it('karara bağlanmış belge kapsam dışına "daha önce incelenmiş" demez (404); kapsam içine 409 der', async () => {
      await decide('approve', lawyerId, linked).expect(201);
      const before = await records();
      expect((await decide('reject', unrelatedAdminId, linked).expect(404)).body).toEqual(DOCUMENT_404);
      expect((await decide('reject', staffId, linked).expect(409)).body.message).toBe('Bu belge daha önce incelenmiş');
      expect(await records()).toEqual(before);
    });

    it('portalı kapalı müvekkil kapsam dışına "kapalı" demez (404); kapsam içine 409 der', async () => {
      await a.client.update({ where: { id: linked.clientId }, data: { hasPortalAccess: false } });
      const before = await records();
      expect((await write(unrelatedAdminId, linked).expect(404)).body).toEqual(CLIENT_404);
      expect((await write(lawyerId, linked).expect(409)).body.code).toBe('PORTAL_MESSAGE_RECIPIENT_CLOSED');
      expect(await records()).toEqual(before);
    });
  });

  describe('[3] bir dosyaya bağlı mesaj / belge yalnız o dosyada görevli olana açılır', () => {
    it('konuşma, okunmamış sayısı, son mesaj ve bekleyen liste aynı süzgeçtedir', async () => {
      expect(await contents(lawyerId, linked)).toEqual(['Genel mesaj']);
      expect(await contents(otherLawyerId, linked)).toEqual(['Genel mesaj', 'Öteki dosyanın mesajı']);
      expect((await clientRows(lawyerId))[0]).toMatchObject({ id: linked.clientId, unreadCount: 1, lastMessage: { content: 'Genel mesaj' } });
      expect((await clientRows(otherLawyerId))[0]).toMatchObject({ id: linked.clientId, unreadCount: 2, lastMessage: { content: 'Öteki dosyanın mesajı' } });
      expect(await pendingIds(lawyerId)).toEqual([linked.documentId]);
      expect(await pendingIds(otherLawyerId)).toEqual([linked.documentId, caseDocumentId].sort());
    });

    it('öteki dosyanın mesajı imleç, okundu ve dosya işareti olarak da kullanılamaz; bulunmayanla aynı yanıt', async () => {
      const hidden = { ...linked, messageId: caseMessageId, documentId: caseDocumentId };
      const before = await records();
      expect((await read(lawyerId, linked, `?before=${caseMessageId}`).expect(404)).body).toEqual(MESSAGE_404);
      expect((await read(lawyerId, linked, '?before=bulunmayan-mesaj').expect(404)).body).toEqual(MESSAGE_404);
      expect((await markRead(lawyerId, hidden).expect(404)).body).toEqual(MESSAGE_404);
      expect((await markRead(lawyerId, { ...linked, messageId: 'bulunmayan-mesaj' }).expect(404)).body).toEqual(MESSAGE_404);
      expect((await write(lawyerId, linked, { content: 'Sentetik', caseId: otherCaseId }).expect(400)).body).toEqual(CASE_REFERENCE_400);
      expect((await write(lawyerId, linked, { content: 'Sentetik', caseId: 'bulunmayan-dosya' }).expect(400)).body).toEqual(CASE_REFERENCE_400);
      expect((await decide('approve', lawyerId, hidden).expect(404)).body).toEqual(DOCUMENT_404);
      expect((await content(lawyerId, hidden).expect(404)).body).toEqual(DOCUMENT_404);
      expect(await records()).toEqual(before);

      await markRead(otherLawyerId, hidden).expect(201);
      await write(otherLawyerId, linked, { content: 'Dosya yanıtı', caseId: otherCaseId }).expect(201);
      await decide('approve', otherLawyerId, hidden).expect(201);
    });

    it('gösterilen her mesaj okundu yapılabilir (okuma ile okundu aynı kuraldadır)', async () => {
      for (const actor of [lawyerId, otherLawyerId, staffId]) {
        for (const row of (await read(actor, linked).expect(200)).body.messages) {
          await markRead(actor, { ...linked, messageId: row.id }).expect(201);
        }
        expect((await clientRows(actor))[0].unreadCount).toBe(0);
      }
    });
  });

  describe('[4] dosya bağı olmayan müvekkil — kim okur', () => {
    it.each([
      ['PARTNER', () => partnerId],
      ['büro işlemi onay yetkili avukat', () => delegateId],
    ] as Array<[string, () => string]>)('%s okur ve okundu yapar; satır dosyasız olduğunu söyler', async (_label, actor) => {
      expect(await clientRows(actor())).toEqual([expect.objectContaining({ id: noCase.clientId, clientHasCase: false, unreadCount: 1 })]);
      expect(await contents(actor(), noCase)).toEqual(['Dosyasız müvekkilin mesajı']);
      await markRead(actor(), noCase).expect(201);
      expect((await clientRows(actor()))[0].unreadCount).toBe(0);
      expect(await a.auditLog.findMany({ where: { tenantId }, select: { action: true, userId: true, entityId: true } }))
        .toEqual([{ action: 'READ', userId: actor(), entityId: noCase.messageId }]);
      const pending = (await get('/portal/admin/documents/pending', actor()).expect(200)).body;
      expect(pending).toEqual([expect.objectContaining({ id: noCase.documentId, clientHasCase: false, case: null })]);
    });

    it('okuyan yetkili yazamaz ve karar veremez: 409 açık neden, kayıt değişmez; belge içeriği açılmaz', async () => {
      const before = await records();
      for (const actor of [partnerId, delegateId]) {
        const send = await write(actor, noCase).expect(409);
        expect(send.body).toEqual({ code: 'PORTAL_CLIENT_CASE_REQUIRED', message: 'Müvekkilin bağlı olduğu bir dosya yok. Mesaj göndermek için önce bu müvekkille dosya açılmalıdır.' });
        for (const kind of ['approve', 'reject'] as const) {
          const denied = await decide(kind, actor, noCase).expect(409);
          expect(denied.body).toEqual({ code: 'PORTAL_CLIENT_CASE_REQUIRED', message: 'Müvekkilin bağlı olduğu bir dosya yok. Belgeyi karara bağlamak için önce bu müvekkille dosya açılmalıdır.' });
        }
        expect((await content(actor, noCase).expect(404)).body).toEqual(DOCUMENT_404);
      }
      expect(await records()).toEqual(before);
    });

    it.each([
      ['ADMIN', () => unrelatedAdminId, 'staff'],
      ['başka dosyada görevli avukat', () => lawyerId, 'staff'],
      ['başka dosyada görevli personel', () => staffId, 'staff'],
      ['dosyası olmayan avukat', () => idleLawyerId, 'staff'],
      ['başka büronun ortağı', () => foreignPartnerId, 'foreign-staff'],
    ] as Array<[string, () => string, Principal]>)('%s hiçbirini yapamaz: bulunmayan kayıtla aynı 404', async (_label, actor, principal) => {
      const before = await records();
      expect((await read(actor(), noCase, '', principal).expect(404)).body).toEqual(CLIENT_404);
      expect((await write(actor(), noCase, undefined, principal).expect(404)).body).toEqual(CLIENT_404);
      expect((await markRead(actor(), noCase, principal).expect(404)).body).toEqual(CLIENT_404);
      expect((await decide('approve', actor(), noCase, principal).expect(404)).body).toEqual(DOCUMENT_404);
      expect((await decide('reject', actor(), noCase, principal).expect(404)).body).toEqual(DOCUMENT_404);
      expect((await clientRows(actor(), principal)).map(row => row.id)).not.toContain(noCase.clientId);
      expect(await pendingIds(actor(), principal)).not.toContain(noCase.documentId);
      expect(await records()).toEqual(before);
    });

    it('dosya açılınca istisna biter: dosyada görevli kişi okur, yazar, karar verir; yetkili artık göremez', async () => {
      const opened = (await a.case.create({ data: { tenantId, clientId: noCase.clientId, type: 'GENERAL_EXECUTION', fileNumber: `K11-YENI-${randomUUID()}` } })).id;
      await a.caseClient.create({ data: { caseId: opened, clientId: noCase.clientId } });
      const lawyer = await a.lawyer.findFirstOrThrow({ where: { userId: idleLawyerId } });
      await a.caseLawyer.create({ data: { caseId: opened, lawyerId: lawyer.id } });

      expect((await read(partnerId, noCase).expect(404)).body).toEqual(CLIENT_404);
      expect((await markRead(partnerId, noCase).expect(404)).body).toEqual(CLIENT_404);
      expect((await write(partnerId, noCase).expect(404)).body).toEqual(CLIENT_404);
      expect((await decide('approve', partnerId, noCase).expect(404)).body).toEqual(DOCUMENT_404);

      expect(await clientRows(idleLawyerId)).toEqual([expect.objectContaining({ id: noCase.clientId, clientHasCase: true })]);
      expect(await contents(idleLawyerId, noCase)).toEqual(['Dosyasız müvekkilin mesajı']);
      await markRead(idleLawyerId, noCase).expect(201);
      await write(idleLawyerId, noCase).expect(201);
      await decide('approve', idleLawyerId, noCase).expect(201);
    });
  });

  describe('[4b] yalnız eski Case.clientId alanıyla bağlı müvekkil dosyasız SAYILMAZ', () => {
    it('yetkilinin dosyasız istisnası uygulanmaz; eski bağ görevliye de erişim vermez: herkese bulunmayanla aynı 404', async () => {
      const legacyClientId = await portalClient('Eski Bağlı Müvekkil');
      const legacyCaseId = (await a.case.create({ data: { tenantId, clientId: legacyClientId, type: 'GENERAL_EXECUTION', fileNumber: `K11-ESKI-${randomUUID()}` } })).id;
      const legacyLawyerId = await user(tenantId, 'USER'); await lawyerOn(legacyLawyerId, legacyCaseId);
      const legacy: Target = {
        clientId: legacyClientId, messageId: await message(legacyClientId, 'Dosyaya işaretli mesaj', legacyCaseId),
        documentId: await document(legacyClientId, 'Dosyaya işaretli belge', legacyCaseId),
      };
      const before = await records();
      for (const actor of [partnerId, delegateId, legacyLawyerId]) {
        expect((await read(actor, legacy).expect(404)).body).toEqual(CLIENT_404);
        expect((await write(actor, legacy).expect(404)).body).toEqual(CLIENT_404);
        expect((await markRead(actor, legacy).expect(404)).body).toEqual(CLIENT_404);
        expect((await decide('approve', actor, legacy).expect(404)).body).toEqual(DOCUMENT_404);
        expect((await clientRows(actor)).map(row => row.id)).not.toContain(legacyClientId);
        expect(await pendingIds(actor)).not.toContain(legacy.documentId);
      }
      expect(await records()).toEqual(before);

      // Kanonik bağ kurulunca olağan kural işler.
      await a.caseClient.create({ data: { caseId: legacyCaseId, clientId: legacyClientId } });
      expect(await contents(legacyLawyerId, legacy)).toEqual(['Dosyaya işaretli mesaj']);
      expect((await read(partnerId, legacy).expect(404)).body).toEqual(CLIENT_404);
    });
  });

  describe('[5] salt okuyucu, pasif ve kiracısı uyuşmayan kullanıcı', () => {
    it('hiçbir kayda bakılmadan 403: kayıt var / yok ayrımı yapılamaz, kayıt değişmez', async () => {
      const viewer = await user(tenantId, 'VIEWER'); await lawyerOn(viewer, caseId); // dosyaya bağlı olsa da salt okuyucu
      const passive = await user(tenantId, 'USER', { isActive: false }); await lawyerOn(passive, caseId);
      const before = await records();
      for (const [actor, principal] of [[viewer, 'staff'], [passive, 'staff'], ['bulunmayan-kullanici', 'staff'], [lawyerId, 'foreign-staff']] as Array<[string, Principal]>) {
        for (const target of [linked, noCase, MISSING]) {
          for (const request of [read(actor, target, '', principal), write(actor, target, undefined, principal), markRead(actor, target, principal),
            decide('approve', actor, target, principal), decide('reject', actor, target, principal), content(actor, target, principal)]) {
            expect((await request.expect(403)).body).toEqual({ code: 'CLIENT_READ_DENIED' });
          }
        }
        expect((await get('/portal/admin/messages/clients', actor, principal).expect(403)).body).toEqual({ code: 'CLIENT_READ_DENIED' });
        expect((await get('/portal/admin/documents/pending', actor, principal).expect(403)).body).toEqual({ code: 'CLIENT_READ_DENIED' });
      }
      // Belirteçteki rol de salt okuyucuysa yazma rotasının mevcut kapısı önce konuşur.
      expect((await write(viewer, linked, undefined, 'viewer').expect(403)).body.code).toBe('VIEWER_WRITE_DENIED');
      expect(await records()).toEqual(before);
    });
  });

  /** İşlem açıldıktan sonra, ilk yazımdan önce aktörün dosya görevini öteki bağlantıdan kaldırır. */
  const revokedAtStart = (actorId = lawyerId) => new Proxy(a, { get(target, key) {
    if (key === '$transaction') return (fn: any, options: any) => target.$transaction(async tx => {
      await b.caseLawyer.deleteMany({ where: { caseId, lawyer: { userId: actorId } } });
      return fn(tx);
    }, options);
    const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
  } }) as PrismaService;

  describe('[6] görev, işlem sırasında geri alınırsa', () => {
    it.each([
      ['büro mesajı', (s: PortalService) => s.sendMessageFromOffice(linked.clientId, tenantId, 'Sentetik', lawyerId, 'Sentetik Personel')],
      ['dosyaya bağlı büro mesajı', (s: PortalService) => s.sendMessageFromOffice(linked.clientId, tenantId, 'Sentetik', lawyerId, 'Sentetik Personel', caseId)],
      ['okundu', (s: PortalService) => s.markClientMessageAsRead(linked.clientId, tenantId, linked.messageId, lawyerId)],
      ['belge kararı', (s: PortalService) => s.reviewDocument(linked.documentId, tenantId, lawyerId, true)],
    ] as Array<[string, (s: PortalService) => Promise<unknown>]>)('%s yazılmaz: 404, kayıt değişmez', async (_label, run) => {
      const before = await records();
      await expect(run(service(revokedAtStart()))).rejects.toMatchObject({ status: 404 });
      expect(await records()).toEqual(before);
    });
  });

  describe('[7] F09 K15 — portalı kapalı müvekkilin yazışması salt okunur kalır', () => {
    const CLOSED_409 = { code: 'PORTAL_MESSAGE_RECIPIENT_CLOSED', message: 'Portal erişimi kapalı ya da pasif müvekkile mesaj gönderilemez' };
    const setClient = (data: Record<string, unknown>) => a.client.update({ where: { id: linked.clientId }, data });
    const setAccount = (isActive: boolean) => a.clientPortalUser.updateMany({ where: { clientId: linked.clientId }, data: { isActive } });
    /** Büro ekranındaki gerçek kapatma yolu (dosyada görevli portal yetkilisi; Y-18). */
    const closePortal = () => service().disablePortalUser(linked.clientId, tenantId, { userId: assignedPartnerId });
    /** Aynı dosyada görevli avukatın görebileceği ek müvekkil. */
    const onCase = async (clientId: string, ...cases: string[]) => {
      for (const id of cases) await a.caseClient.create({ data: { caseId: id, clientId } });
      return clientId;
    };

    it.each([
      ['erişimi büro ekranından kapatılan', () => closePortal()],
      ['pasifleştirilen', async () => { await setClient({ isActive: false, hasPortalAccess: false }); await setAccount(false); }],
      ['kuraldan önce pasifleşmiş, erişim işareti açık kalmış', () => setClient({ isActive: false })],
      ['yalnız portal hesabı kapalı olan', () => setAccount(false)],
    ] as Array<[string, () => Promise<unknown>]>)('%s müvekkil listede "kapalı" işaretiyle kalır, geçmişi okunur, yazma 409 alır', async (_label, close) => {
      expect(await clientRows(lawyerId)).toEqual([expect.objectContaining({ id: linked.clientId, portalClosed: false })]);
      await close();
      const before = await records();
      for (const actor of [lawyerId, staffId]) {
        expect(await clientRows(actor)).toEqual([expect.objectContaining({
          id: linked.clientId, displayName: 'Dosyalı Müvekkil', portalClosed: true, clientHasCase: true, unreadCount: 1,
          lastMessage: expect.objectContaining({ content: 'Genel mesaj', senderType: 'CLIENT' }),
        })]);
        expect(await contents(actor, linked)).toEqual(['Genel mesaj']);
        expect((await write(actor, linked).expect(409)).body).toEqual(CLOSED_409);
        expect((await write(actor, linked, { content: 'Sentetik', caseId }).expect(409)).body).toEqual(CLOSED_409);
      }
      expect(await records()).toEqual(before);
    });

    it('liste satırı portal hesabına ait hiçbir alan taşımaz', async () => {
      await closePortal();
      expect(Object.keys((await clientRows(lawyerId))[0]).sort())
        .toEqual(['clientHasCase', 'displayName', 'id', 'lastMessage', 'portalClosed', 'type', 'unreadCount']);
    });

    it('geçmiş sayfalanarak okunur: ilk sayfa en yeni 50, gerisi before ile; okuma kayıt değiştirmez', async () => {
      const base = Date.now() - 3_600_000;
      await a.portalMessage.deleteMany({ where: { tenantId } });
      await a.portalMessage.createMany({ data: Array.from({ length: 60 }, (_, i) => ({
        clientId: linked.clientId, tenantId, senderType: i % 2 ? 'OFFICE' : 'CLIENT', senderId: linked.clientId, senderName: 'Sentetik',
        content: `Yazışma ${i}`, createdAt: new Date(base + i * 1000),
      })) });
      await closePortal();
      const before = await records();
      const first = (await read(lawyerId, linked).expect(200)).body.messages as any[];
      expect(first.map(row => row.content)).toEqual(Array.from({ length: 50 }, (_, i) => `Yazışma ${i + 10}`));
      const older = (await read(lawyerId, linked, `?before=${first[0].id}`).expect(200)).body.messages as any[];
      expect(older.map(row => row.content)).toEqual(Array.from({ length: 10 }, (_, i) => `Yazışma ${i}`));
      expect((await clientRows(lawyerId))[0].lastMessage.content).toBe('Yazışma 59');
      expect(await records()).toEqual(before);
    });

    it('kapanmadan önce gelmiş okunmamış mesaj okundu yapılabilir; sayaç açık kalmaz', async () => {
      await closePortal();
      await markRead(lawyerId, linked).expect(201);
      expect((await clientRows(lawyerId))[0]).toMatchObject({ portalClosed: true, unreadCount: 0 });
    });

    it.each([
      ['dosyaya bağlı olmayan ADMIN', () => unrelatedAdminId, 'staff'],
      ['dosyada görevli olmayan portal yetkilisi', () => partnerId, 'staff'],
      ['görme yetkisi olmayan dosya personeli', () => blindStaffId, 'staff'],
      ['başka büronun ortağı', () => foreignPartnerId, 'foreign-staff'],
    ] as Array<[string, () => string, Principal]>)('%s kapalı müvekkili listede göremez; geçmiş ve yazma, bulunmayan müvekkille aynı 404', async (_label, actor, principal) => {
      await closePortal();
      const before = await records();
      expect((await clientRows(actor(), principal)).map(row => row.id)).not.toContain(linked.clientId);
      for (const target of [linked, MISSING]) {
        expect((await read(actor(), target, '', principal).expect(404)).body).toEqual(CLIENT_404);
        expect((await read(actor(), target, `?before=${linked.messageId}`, principal).expect(404)).body).toEqual(CLIENT_404);
        expect((await write(actor(), target, undefined, principal).expect(404)).body).toEqual(CLIENT_404);
      }
      expect(await records()).toEqual(before);
    });

    it('dosyası olmayan kapalı müvekkilin geçmişini yalnız portal yetkilisi görür', async () => {
      await service().disablePortalUser(noCase.clientId, tenantId, { userId: partnerId });
      for (const actor of [partnerId, delegateId]) {
        expect(await clientRows(actor)).toEqual([expect.objectContaining({ id: noCase.clientId, clientHasCase: false, portalClosed: true, unreadCount: 1 })]);
        expect(await contents(actor, noCase)).toEqual(['Dosyasız müvekkilin mesajı']);
      }
      expect((await clientRows(lawyerId)).map(row => row.id)).toEqual([linked.clientId]);
    });

    it('okunacak yazışması olmayan kapalı müvekkil ve portalı hiç açılmamış müvekkil listeye eklenmez', async () => {
      const silent = await onCase(await portalClient('Yazışmasız Müvekkil'), caseId);
      const never = await onCase((await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Portalsız Müvekkil' } })).id, caseId);
      const ids = async () => (await clientRows(lawyerId)).map(row => row.id);
      expect((await ids()).sort()).toEqual([linked.clientId, silent].sort()); // portalı açıkken yazışmasız da listelenir (bugünkü davranış)
      await service().disablePortalUser(silent, tenantId, { userId: assignedPartnerId });
      expect(await ids()).toEqual([linked.clientId]);
      expect(await ids()).not.toContain(never);
    });

    it('kapalı müvekkilin yalnız öteki dosyaya bağlı yazışması varsa, o dosyayı görmeyene varlığı da söylenmez', async () => {
      const split = await onCase(await portalClient('İki Dosyalı Müvekkil'), caseId, otherCaseId);
      await message(split, 'Yalnız öteki dosyada', otherCaseId);
      await service().disablePortalUser(split, tenantId, { userId: assignedPartnerId });
      expect((await clientRows(lawyerId)).map(row => row.id)).not.toContain(split);
      expect((await clientRows(otherLawyerId)).find(row => row.id === split)).toMatchObject({ portalClosed: true, lastMessage: { content: 'Yalnız öteki dosyada' } });
    });

    it('erişim yeniden açılınca işaret kalkar ve yazma çalışır', async () => {
      await closePortal();
      await setClient({ hasPortalAccess: true }); await setAccount(true);
      expect((await clientRows(lawyerId))[0]).toMatchObject({ id: linked.clientId, portalClosed: false });
      await write(lawyerId, linked).expect(201);
    });
  });

  describe('[8] Y-18 — portal hesabı açma / kapatma aynı dosya kuralına bağlıdır', () => {
    /** Kapsam dışı ile bulunmayan aynı yanıtı alır; ekranlar bu metni olduğu gibi gösterir. */
    const ACCOUNT_404 = { statusCode: 404, message: 'Müvekkil bulunamadı ya da bu müvekkilin dosyasında görevli değilsiniz', error: 'Not Found' };
    const AUTHORITY_403 = { statusCode: 403, message: 'Portal erişimi yönetimi için yetki yok (PARTNER veya yetkilendirilmiş avukat gerekir)', error: 'Forbidden' };
    const NEW_EMAIL = () => `y18-${randomUUID()}@example.test`;

    const open = (actor: string, clientId: string, principal?: Principal, email = NEW_EMAIL()) =>
      post('/portal/admin/create-user', actor, { clientId, email, password: 'Sentetik-Parola-1' }, principal);
    const close = (actor: string, clientId: string, principal?: Principal) => post('/portal/admin/disable-user', actor, { clientId }, principal);
    const account = (clientId: string) => a.clientPortalUser.findUnique({ where: { clientId } });
    const state = async () => ({
      ...(await records()),
      clients: await a.client.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      accounts: await a.clientPortalUser.findMany({ where: { client: { tenantId } }, orderBy: { id: 'asc' } }),
    });
    const closeDirectly = async (clientId: string) => {
      await a.clientPortalUser.update({ where: { clientId }, data: { isActive: false } });
      await a.client.update({ where: { id: clientId }, data: { hasPortalAccess: false } });
    };

    it.each([
      ['dosyada görevli olmayan ortak', () => partnerId, 'staff'],
      ['dosyada görevli olmayan onay yetkili avukat', () => delegateId, 'staff'],
      ['dosyada görevli olmayan ADMIN', () => unrelatedAdminId, 'staff'],
      ['başka büronun ortağı', () => foreignPartnerId, 'foreign-staff'],
    ] as Array<[string, () => string, Principal]>)('%s: yazışma 404 iken hesabı kapatıp kendi parolasıyla yeniden açamaz', async (_label, actor, principal) => {
      const before = await state();
      expect((await read(actor(), linked, '', principal).expect(404)).body).toEqual(CLIENT_404);
      for (const clientId of [linked.clientId, MISSING.clientId]) {
        expect((await close(actor(), clientId, principal).expect(404)).body).toEqual(ACCOUNT_404);
        expect((await open(actor(), clientId, principal).expect(404)).body).toEqual(ACCOUNT_404);
      }
      expect(await state()).toEqual(before);

      // Hesap zaten kapalıysa ikinci halka da kapalıdır.
      await closeDirectly(linked.clientId);
      const closed = await state();
      expect((await open(actor(), linked.clientId, principal).expect(404)).body).toEqual(ACCOUNT_404);
      expect(await state()).toEqual(closed);
    });

    it('dosyada görevli yetkili kapatır ve yeniden açar; iki işlemin izi kendi adınadır', async () => {
      await close(assignedPartnerId, linked.clientId).expect(201);
      expect(await account(linked.clientId)).toMatchObject({ isActive: false, tokenVersion: 1 });
      const email = NEW_EMAIL();
      expect((await open(assignedPartnerId, linked.clientId, 'staff', email).expect(201)).body).toMatchObject({ success: true, _reactivated: true });
      expect(await account(linked.clientId)).toMatchObject({ isActive: true, email, tokenVersion: 2 });
      expect((await a.auditLog.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } })).map(row => [row.action, row.entityId, row.userId])).toEqual([
        ['CLIENT_PORTAL_ACCESS_DISABLE', linked.clientId, assignedPartnerId], ['CLIENT_PORTAL_ACCESS_ENABLE', linked.clientId, assignedPartnerId],
      ]);
    });

    it('dosyası olan müvekkile ilk hesabı da yalnız dosyada görevli yetkili açar', async () => {
      await a.client.update({ where: { id: linked.clientId }, data: { hasPortalAccess: false, portalUserId: null } });
      await a.clientPortalUser.delete({ where: { clientId: linked.clientId } });
      expect((await open(partnerId, linked.clientId).expect(404)).body).toEqual(ACCOUNT_404);
      expect(await account(linked.clientId)).toBeNull();
      await open(assignedPartnerId, linked.clientId).expect(201);
      expect(await account(linked.clientId)).toMatchObject({ isActive: true });
    });

    it.each([['PARTNER', () => partnerId], ['büro işlemi onay yetkili avukat', () => delegateId]] as Array<[string, () => string]>)(
      'dosyasız müvekkilde bugünkü kural sürer: %s kapatır ve açar', async (_label, actor) => {
        await close(actor(), noCase.clientId).expect(201);
        await open(actor(), noCase.clientId).expect(201);
        expect(await account(noCase.clientId)).toMatchObject({ isActive: true, tokenVersion: 2 });
      });

    it('portal yetkisi olmayan kullanıcı bugünkü 403 yanıtını alır; salt okuyucu ortak da açıp kapatamaz', async () => {
      const viewer = await user(tenantId, 'VIEWER');
      await a.caseLawyer.create({ data: { caseId, lawyerId: await lawyerProfile(tenantId, viewer, { lawyerRank: 'PARTNER' }) } });
      const before = await state();
      for (const [actor, clientId] of [[lawyerId, linked.clientId], [staffId, linked.clientId], [idleLawyerId, noCase.clientId], [viewer, linked.clientId], [viewer, MISSING.clientId]]) {
        expect((await close(actor, clientId).expect(403)).body).toEqual(AUTHORITY_403);
        expect((await open(actor, clientId).expect(403)).body).toEqual(AUTHORITY_403);
      }
      expect(await state()).toEqual(before);
    });

    it('yalnız eski Case.clientId ile bağlı müvekkil dosyasız sayılmaz: ortak hesabı açıp kapatamaz', async () => {
      await a.case.create({ data: { tenantId, clientId: noCase.clientId, type: 'GENERAL_EXECUTION', fileNumber: `Y18-ESKI-${randomUUID()}` } });
      const before = await state();
      expect((await close(partnerId, noCase.clientId).expect(404)).body).toEqual(ACCOUNT_404);
      expect((await open(partnerId, noCase.clientId).expect(404)).body).toEqual(ACCOUNT_404);
      expect(await state()).toEqual(before);
    });

    it('müvekkil kimliği metin değilse hiçbir müvekkille eşleşmez', async () => {
      const before = await state();
      for (const body of [{}, { clientId: { not: '' } }, { clientId: '' }]) {
        expect((await post('/portal/admin/disable-user', partnerId, body).expect(404)).body).toEqual(ACCOUNT_404);
      }
      expect(await state()).toEqual(before);
    });

    it.each(['kapatma', 'yeniden açma', 'ilk açma'])('görev işlem sırasında geri alınırsa %s yazılmaz', async kind => {
      if (kind === 'yeniden açma') await closeDirectly(linked.clientId);
      if (kind === 'ilk açma') {
        await a.client.update({ where: { id: linked.clientId }, data: { hasPortalAccess: false, portalUserId: null } });
        await a.clientPortalUser.delete({ where: { clientId: linked.clientId } });
      }
      const before = await state();
      const racing = service(revokedAtStart(assignedPartnerId));
      await expect(kind === 'kapatma'
        ? racing.disablePortalUser(linked.clientId, tenantId, { userId: assignedPartnerId })
        : racing.createPortalUser(linked.clientId, NEW_EMAIL(), 'Sentetik-Parola-1', tenantId, { userId: assignedPartnerId }),
      ).rejects.toMatchObject({ status: 404, message: ACCOUNT_404.message });
      expect(await state()).toEqual(before);
    });

    it.each(['kapatma', 'yeniden açma'])('dosyasız müvekkile o sırada dosya açılıyorsa %s kilitte bekler, sonra 404 alır', async kind => {
      if (kind === 'yeniden açma') await closeDirectly(noCase.clientId);
      const before = await account(noCase.clientId);
      let pending!: Promise<unknown>;
      await b.$transaction(async tx => {
        const opened = await tx.case.create({ data: { tenantId, type: 'GENERAL_EXECUTION', fileNumber: `Y18-YARIS-${randomUUID()}` } });
        await tx.caseClient.create({ data: { caseId: opened.id, clientId: noCase.clientId } });
        pending = (kind === 'kapatma'
          ? service().disablePortalUser(noCase.clientId, tenantId, { userId: partnerId })
          : service().createPortalUser(noCase.clientId, NEW_EMAIL(), 'Sentetik-Parola-1', tenantId, { userId: partnerId })
        ).then(() => 'YAZILDI', error => error);
        for (let i = 0; ; i++) {
          const [{ waiting }] = await tx.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
          if (waiting) break;
          if (i > 200) throw new Error('portal yazımı müvekkil kilidinde beklemedi');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }, { timeout: 15_000 });
      expect(await pending).toMatchObject({ status: 404, message: ACCOUNT_404.message });
      expect(await account(noCase.clientId)).toEqual(before);
      expect(await a.auditLog.count({ where: { tenantId } })).toBe(0);
    });
  });
});
