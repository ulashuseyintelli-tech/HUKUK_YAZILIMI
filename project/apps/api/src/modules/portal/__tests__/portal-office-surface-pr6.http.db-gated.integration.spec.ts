/**
 * F09 R03 PR-6 — portal büro yüzeyi (tercih 11; paket §7-9). HTTP düzeyi + gerçek, tek kullanımlık PostgreSQL.
 *
 * Ölçülenler:
 *  - büro mesaj okuması ve belge inceleme listesi yalnız izinli alanları döndürür (kimlik, adres, iç not, depolama yolu,
 *    iç inceleme alanı, teknik gönderen kimliği dış yanıtta yoktur); belge listesi müvekkil adı + dosya numarası taşır;
 *  - salt okuyucu (VIEWER) büro mesajı yazamaz; kimliksiz ve başka kiracı personeli reddedilir;
 *  - portal erişimi kapalı ya da pasif müvekkile büro mesajı yazılamaz (409);
 *  - iki mesaj gönderme ucunda metin / boş olmama / uzunluk doğrulaması;
 *  - mesaj + bildirim tek işlemdir; portal kapatma ile yarışta kapanmış portala mesaj kalmaz;
 *  - her ret hâlinde iş kaydı (mesaj, bildirim, denetim) OLUŞMAZ.
 *
 * Bütün veri sentetiktir. Kimlik taşıyıcıları (JWT / portal oturumu) sahte kimlikle değiştirilir; rota üzerindeki
 * `ViewerWriteDenyGuard` ve global doğrulama borusu (main.ts ile aynı ayar) GERÇEK çalışır.
 */
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import { randomUUID } from 'node:crypto';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PortalService } from '../portal.service';
import { PortalController } from '../portal.controller';
import { PortalAuthGuard } from '../portal-auth.guard';
import { PORTAL_MESSAGE_MAX_LENGTH } from '../dto/portal-message.dto';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../../auth/guards/viewer-write-deny.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { AuditService } from '../../audit/audit.service';
import { disableClientPortalAccessInTx } from '../../client/client-portal-access-state';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Portal office surface acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

// Yanıtta ASLA görünmemesi gereken sentetik işaretler (gerçek kimlik / adres değildir).
const SECRET = {
  tckn: 'SENTETIK-KIMLIK-PR6', vkn: 'SENTETIK-VERGI-PR6', address: 'SENTETIK-ADRES-PR6', notes: 'SENTETIK-IC-NOT-PR6',
  filePath: 'SENTETIK-DEPO-YOLU-PR6', reviewNote: 'SENTETIK-INCELEME-NOTU-PR6',
};
const MESSAGE_KEYS = ['content', 'createdAt', 'id', 'isRead', 'senderName', 'senderType'];
// F09 R03 K11: `clientHasCase` eklendi (dosyasız müvekkilin belgesi karara bağlanamaz; ekran nedeni söyler).
const DOCUMENT_KEYS = ['case', 'client', 'clientHasCase', 'createdAt', 'description', 'fileName', 'fileSize', 'id', 'mimeType', 'status', 'title', 'type'];
const INVALID_CONTENT: Array<[string, Record<string, unknown>]> = [
  ['alan yok', {}],
  ['null', { content: null }],
  ['sayı', { content: 42 }],
  ['nesne', { content: { text: 'x' } }],
  ['dizi', { content: ['x'] }],
  ['boş metin', { content: '' }],
  ['yalnız boşluk', { content: ' \n\t ' }],
  ['üst sınır + 1', { content: 'x'.repeat(PORTAL_MESSAGE_MAX_LENGTH + 1) }],
  ['fazladan alan', { content: 'Sentetik mesaj', senderId: 'baska-kisi' }],
];

dbDescribe('F09 R03 PR-6 — portal büro yüzeyi (HTTP + PostgreSQL)', () => {
  let a: PrismaService;
  let b: PrismaService;
  let app: INestApplication;
  let tenantId: string;
  let foreignTenantId: string;
  let clientId: string;
  let otherClientId: string;
  let foreignClientId: string;
  let caseId: string;
  let otherCaseId: string;
  let foreignCaseId: string;
  let staffId: string;
  let foreignStaffId: string;
  let portalAccountId: string;
  let fileNumber: string;
  const service = (db: PrismaService = a) => new PortalService(db, {} as any, new AuditService(db), {} as any, {} as any, {} as any);

  beforeAll(async () => {
    a = new PrismaService({ datasources: { db: { url } } }); b = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([a.$connect(), b.$connect()]);
    const identity = { canActivate(context: any) {
      const req = context.switchToHttp().getRequest(); const principal = req.headers['x-test-principal'];
      if (principal === 'portal') req.portalUser = { id: portalAccountId, clientId, tenantId };
      else if (principal === 'staff' || principal === 'viewer' || principal === 'foreign-staff') req.user = {
        tenantId: principal === 'foreign-staff' ? foreignTenantId : tenantId,
        id: principal === 'foreign-staff' ? foreignStaffId : staffId, role: principal === 'viewer' ? 'VIEWER' : 'ADMIN', name: 'Sentetik Personel',
      };
      else throw new UnauthorizedException(); return true;
    } };
    // Gerçek servis; her çağrı o anki bağlantıyla (a) kurulur.
    const commands = new Proxy({}, { get: (_t, key) => (typeof (PortalService.prototype as any)[key] === 'function'
      ? (...args: any[]) => (service() as any)[key](...args) : undefined) });
    const module = await Test.createTestingModule({ controllers: [PortalController], providers: [
      { provide: PortalService, useValue: commands }, { provide: ClientFinancialDisclosurePortalService, useValue: {} },
    ] }).overrideGuard(PortalAuthGuard).useValue(identity).overrideGuard(JwtAuthGuard).useValue(identity)
      .overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    // main.ts ile aynı ayar: DTO doğrulaması HTTP'de gerçekten ölçülür.
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init(); await app.listen(0, '127.0.0.1');
  });

  beforeEach(async () => {
    tenantId = `pr6-test-${randomUUID()}`; foreignTenantId = `pr6-foreign-test-${randomUUID()}`;
    fileNumber = `PR6-${randomUUID()}`;
    await a.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik büro PR6' } });
    await a.tenant.create({ data: { id: foreignTenantId, slug: foreignTenantId, name: 'Sentetik yabancı büro PR6' } });
    clientId = (await a.client.create({ data: {
      tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Müvekkil', displayName: 'Sentetik Müvekkil',
      tckn: SECRET.tckn, vkn: SECRET.vkn, address: SECRET.address, notes: SECRET.notes, hasPortalAccess: true,
    } })).id;
    portalAccountId = (await a.clientPortalUser.create({ data: { clientId, email: `${randomUUID()}@example.test`, passwordHash: 'sentetik-giris-yok' } })).id;
    await a.client.update({ where: { id: clientId }, data: { portalUserId: portalAccountId } });
    otherClientId = (await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Başka', lastName: 'Sentetik', displayName: 'Başka Sentetik' } })).id;
    foreignClientId = (await a.client.create({ data: { tenantId: foreignTenantId, type: 'INDIVIDUAL', firstName: 'Yabancı', lastName: 'Sentetik', displayName: 'Yabancı Sentetik', hasPortalAccess: true } })).id;
    caseId = (await a.case.create({ data: { tenantId, clientId, type: 'GENERAL_EXECUTION', fileNumber } })).id;
    await a.caseClient.create({ data: { caseId, clientId } });
    otherCaseId = (await a.case.create({ data: { tenantId, clientId: otherClientId, type: 'GENERAL_EXECUTION', fileNumber: `PR6-BASKA-${randomUUID()}` } })).id;
    foreignCaseId = (await a.case.create({ data: { tenantId: foreignTenantId, clientId: foreignClientId, type: 'GENERAL_EXECUTION', fileNumber: `PR6-YABANCI-${randomUUID()}` } })).id;
    staffId = (await a.user.create({ data: { tenantId, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Personel' } })).id;
    // F09 R03 K11: büro işlemleri müvekkilin dosyasında görev ister; personel dosyanın avukatıdır, başka büro kullanıcısı gerçektir.
    const lawyer = await a.lawyer.create({ data: { tenantId, userId: staffId, name: 'Sentetik', surname: 'Avukat' } });
    await a.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    foreignStaffId = (await a.user.create({ data: { tenantId: foreignTenantId, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Yabancı', surname: 'Personel' } })).id;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const tenants = [tenantId, foreignTenantId]; const clients = [clientId, otherClientId, foreignClientId];
    await a.portalMessage.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.portalNotification.deleteMany({ where: { clientId: { in: clients } } });
    await a.portalDocument.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.clientPortalUser.deleteMany({ where: { clientId: { in: clients } } });
    await a.caseLawyer.deleteMany({ where: { caseId: { in: [caseId, otherCaseId, foreignCaseId] } } });
    await a.caseClient.deleteMany({ where: { caseId: { in: [caseId, otherCaseId, foreignCaseId] } } });
    await a.case.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.lawyer.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.client.deleteMany({ where: { tenantId: { in: tenants } } });
    await a.tenant.deleteMany({ where: { id: { in: tenants } } });
  });
  afterAll(async () => { await app?.close(); await Promise.all([a.$disconnect(), b.$disconnect()]); });

  /** İş kayıtlarının tam görüntüsü: ret hâlinde önce / sonra birebir aynı kalmalıdır. */
  async function records() {
    const tenants = [tenantId, foreignTenantId]; const clients = [clientId, otherClientId, foreignClientId];
    return {
      messages: await a.portalMessage.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: 'asc' } }),
      notifications: await a.portalNotification.findMany({ where: { clientId: { in: clients } }, orderBy: { id: 'asc' } }),
      audits: await a.auditLog.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: 'asc' } }),
    };
  }
  const office = (body: unknown, principal: string | null = 'staff', target = clientId) => {
    const request = http(app.getHttpServer()).post(`/portal/admin/messages/${target}`);
    return (principal ? request.set('x-test-principal', principal) : request).send(body as any);
  };
  const portal = (body: unknown) => http(app.getHttpServer()).post('/portal/messages').set('x-test-principal', 'portal').send(body as any);
  const staffGet = (path: string, principal = 'staff') => http(app.getHttpServer()).get(path).set('x-test-principal', principal);

  describe('izinli alan projeksiyonu', () => {
    it('büro mesaj okuması: müvekkil yalnız kimlik + görünen ad; mesaj satırında teknik alan yok', async () => {
      await a.portalMessage.create({ data: { clientId, tenantId, caseId, senderType: 'OFFICE', senderId: staffId, senderName: 'Sentetik Personel', content: 'Büro mesajı' } });
      await a.portalMessage.create({ data: { clientId, tenantId, senderType: 'CLIENT', senderId: clientId, senderName: 'Müvekkil', content: 'Müvekkil mesajı' } });
      const before = await records();
      const response = await staffGet(`/portal/admin/messages/${clientId}`).expect(200);
      expect(Object.keys(response.body).sort()).toEqual(['client', 'messages']);
      expect(response.body.client).toEqual({ id: clientId, displayName: 'Sentetik Müvekkil' });
      expect(response.body.messages).toHaveLength(2);
      for (const row of response.body.messages) expect(Object.keys(row).sort()).toEqual(MESSAGE_KEYS);
      const text = JSON.stringify(response.body);
      for (const value of [SECRET.tckn, SECRET.vkn, SECRET.address, SECRET.notes, staffId, tenantId, portalAccountId]) expect(text).not.toContain(value);
      expect(await records()).toEqual(before); // okuma hiçbir kaydı değiştirmez (4d)
    });

    it('büro mesaj okuması: başka kiracı personeli müvekkili göremez (404), kimliksiz 401', async () => {
      await staffGet(`/portal/admin/messages/${clientId}`, 'foreign-staff').expect(404);
      await http(app.getHttpServer()).get(`/portal/admin/messages/${clientId}`).expect(401);
    });

    it('belge inceleme listesi: müvekkil adı + dosya numarası var; depolama ve iç inceleme alanı yok', async () => {
      const row = (data: Record<string, unknown>) => a.portalDocument.create({ data: {
        tenantId, clientId, type: 'DIGER', title: 'Sentetik belge', fileName: 'sentetik.pdf', filePath: SECRET.filePath,
        fileSize: 12, mimeType: 'application/pdf', reviewNote: SECRET.reviewNote, ...data,
      } as any });
      const withCase = await row({ caseId, title: 'Dosyalı' });
      const withoutCase = await row({ title: 'Dosyasız' });
      await row({ caseId: otherCaseId, title: 'İlişkisiz dosya' });
      await row({ caseId: foreignCaseId, title: 'Yabancı dosya' });
      await row({ clientId: foreignClientId, title: 'Yabancı müvekkil' });
      await row({ status: 'APPROVED', title: 'İncelenmiş' });
      await a.portalDocument.create({ data: { tenantId: foreignTenantId, clientId: foreignClientId, type: 'DIGER', title: 'Başka büro', fileName: 'x.pdf', filePath: SECRET.filePath, fileSize: 1, mimeType: 'application/pdf' } });

      const response = await staffGet('/portal/admin/documents/pending').expect(200);
      const byId = new Map<string, any>(response.body.map((doc: any) => [doc.id, doc]));
      // F09 R03 K11: müvekkile bağlı olmayan dosyanın ve başka büronun müvekkiline işaretli satırlar kapsam dışıdır; önceki
      // sürümde numarasız / adsız listeleniyorlardı, artık hiç listelenmezler.
      expect([...byId.keys()].sort()).toEqual([withCase.id, withoutCase.id].sort());
      for (const doc of response.body) expect(Object.keys(doc).sort()).toEqual(DOCUMENT_KEYS);
      expect(byId.get(withCase.id)).toMatchObject({
        title: 'Dosyalı', fileName: 'sentetik.pdf', fileSize: 12, mimeType: 'application/pdf', status: 'PENDING', type: 'DIGER',
        client: { id: clientId, displayName: 'Sentetik Müvekkil' }, case: { id: caseId, fileNumber }, clientHasCase: true,
      });
      expect(byId.get(withoutCase.id).case).toBeNull();
      const text = JSON.stringify(response.body);
      for (const value of [SECRET.filePath, SECRET.reviewNote, SECRET.tckn, SECRET.address, SECRET.notes, tenantId, 'Yabancı Sentetik', 'PR6-BASKA-', 'PR6-YABANCI-']) expect(text).not.toContain(value);
      for (const key of ['filePath', 'reviewNote', 'reviewedBy', 'reviewedAt', 'tenantId', 'updatedAt']) expect(text).not.toContain(`"${key}"`);
    });

    it('belge inceleme listesi: başka kiracı personeli bu büronun belgesini görmez', async () => {
      await a.portalDocument.create({ data: { tenantId, clientId, type: 'DIGER', title: 'Sentetik', fileName: 's.pdf', filePath: SECRET.filePath, fileSize: 1, mimeType: 'application/pdf' } });
      const response = await staffGet('/portal/admin/documents/pending', 'foreign-staff').expect(200);
      expect(response.body).toEqual([]);
    });
  });

  describe('büro mesajı — yetki', () => {
    it('yetkili personel: 201, yanıt yalnız izinli alanlar, tek mesaj + tek bildirim', async () => {
      const response = await office({ content: '  Sentetik büro mesajı  ', caseId }).expect(201);
      expect(Object.keys(response.body).sort()).toEqual(MESSAGE_KEYS);
      expect(response.body).toMatchObject({ content: '  Sentetik büro mesajı  ', senderType: 'OFFICE', senderName: 'Sentetik Personel', isRead: false });
      const after = await records();
      expect(after.messages).toHaveLength(1);
      expect(after.messages[0]).toMatchObject({ id: response.body.id, clientId, tenantId, caseId, senderId: staffId, senderType: 'OFFICE', content: '  Sentetik büro mesajı  ' });
      expect(after.notifications).toHaveLength(1);
      expect(after.notifications[0]).toMatchObject({ clientId, caseId, type: 'MESAJ', title: 'Yeni Mesaj', linkUrl: '/portal/messages' });
    });

    it('salt okuyucu (VIEWER) yazamaz: 403 VIEWER_WRITE_DENIED, iş kaydı yok', async () => {
      const before = await records();
      const response = await office({ content: 'Sentetik' }, 'viewer').expect(403);
      expect(response.body.code).toBe('VIEWER_WRITE_DENIED');
      expect(await records()).toEqual(before);
    });

    it('kimliksiz 401; başka kiracı personeli 404; iş kaydı yok', async () => {
      const before = await records();
      await office({ content: 'Sentetik' }, null).expect(401);
      await office({ content: 'Sentetik' }, 'foreign-staff').expect(404);
      await office({ content: 'Sentetik' }, 'staff', foreignClientId).expect(404);
      expect(await records()).toEqual(before);
    });

    it('rota üzerindeki kapı bildirimi: JwtAuthGuard + ViewerWriteDenyGuard', () => {
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, PortalController.prototype.sendMessageToClient) ?? [];
      expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, ViewerWriteDenyGuard]));
    });
  });

  describe('tercih 11 — portal erişimi kapalı ya da pasif müvekkile büro mesajı yazılamaz', () => {
    it.each([
      ['portal erişimi kapalı', async () => { await a.client.update({ where: { id: clientId }, data: { hasPortalAccess: false } }); }],
      ['müvekkil pasif', async () => { await a.client.update({ where: { id: clientId }, data: { isActive: false } }); }],
      ['portal hesabı kapalı (bayrak açık kalmış)', async () => { await a.clientPortalUser.update({ where: { id: portalAccountId }, data: { isActive: false } }); }],
      ['portal hesabı yok (bayrak açık kalmış)', async () => { await a.clientPortalUser.delete({ where: { id: portalAccountId } }); }],
    ] as Array<[string, () => Promise<void>]>)('%s → 409 PORTAL_MESSAGE_RECIPIENT_CLOSED, iş kaydı yok', async (_label, arrange) => {
      await arrange();
      const before = await records();
      const response = await office({ content: 'Sentetik büro mesajı', caseId }).expect(409);
      expect(response.body.code).toBe('PORTAL_MESSAGE_RECIPIENT_CLOSED');
      expect(await records()).toEqual(before);
      expect(before.messages).toHaveLength(0);
    });

    it('gerçek kapatma akışından sonra (4a ortak yardımcısı) mesaj reddedilir; geçmiş okunur kalır', async () => {
      await office({ content: 'Kapanmadan önce' }).expect(201);
      await a.$transaction(tx => disableClientPortalAccessInTx(tx, new AuditService(a), tenantId, clientId, staffId, 'PORTAL_DISABLE'));
      const before = await records();
      await office({ content: 'Kapandıktan sonra' }).expect(409);
      expect(await records()).toEqual(before);
      const history = await staffGet(`/portal/admin/messages/${clientId}`).expect(200);
      expect(history.body.messages.map((row: any) => row.content)).toEqual(['Kapanmadan önce']);
    });
  });

  describe('mesaj içeriği doğrulaması — iki gönderme ucu', () => {
    it.each(INVALID_CONTENT)('büro ucu: %s → 400, iş kaydı yok', async (_label, body) => {
      const before = await records();
      await office(body).expect(400);
      expect(await records()).toEqual(before);
    });

    it.each(INVALID_CONTENT)('müvekkil ucu: %s → 400, iş kaydı yok', async (_label, body) => {
      const before = await records();
      await portal(body).expect(400);
      expect(await records()).toEqual(before);
    });

    it('tam üst sınır uzunluğu iki uçta da kabul edilir', async () => {
      const content = 'ş'.repeat(PORTAL_MESSAGE_MAX_LENGTH);
      await office({ content }).expect(201);
      const sent = await portal({ content }).expect(201);
      expect(Object.keys(sent.body).sort()).toEqual(MESSAGE_KEYS);
      expect((await records()).messages.map(row => row.content.length)).toEqual([PORTAL_MESSAGE_MAX_LENGTH, PORTAL_MESSAGE_MAX_LENGTH]);
    });

    it('müvekkil ucu geçerli içerikte bugünkü sözleşmeyi korur (bildirim üretmez)', async () => {
      const response = await portal({ content: 'Sentetik müvekkil mesajı', caseId }).expect(201);
      expect(response.body).toMatchObject({ content: 'Sentetik müvekkil mesajı', senderType: 'CLIENT', isRead: false });
      const after = await records();
      expect(after.messages).toHaveLength(1);
      expect(after.messages[0]).toMatchObject({ clientId, tenantId, caseId, senderType: 'CLIENT', senderId: clientId });
      expect(after.notifications).toHaveLength(0);
    });

    it('servis doğrudan çağrıldığında da (DTO yok) geçersiz içerik hiçbir okuma / yazım yapmadan reddedilir', async () => {
      const before = await records();
      for (const content of [undefined, null, 42, '', '   ', 'x'.repeat(PORTAL_MESSAGE_MAX_LENGTH + 1)]) {
        await expect(service().sendMessageFromOffice(clientId, tenantId, content as any, staffId, 'Sentetik Personel')).rejects.toMatchObject({ status: 400 });
        await expect(service().sendMessageFromClient(clientId, tenantId, content as any, 'Müvekkil')).rejects.toMatchObject({ status: 400 });
      }
      expect(await records()).toEqual(before);
    });

    it.each([
      ['başka müvekkilin dosyası', () => otherCaseId],
      ['başka kiracının dosyası', () => foreignCaseId],
      ['bulunmayan dosya', () => 'bulunmayan-dosya'],
      ['65 karakterlik referans', () => 'k'.repeat(65)],
    ] as Array<[string, () => string]>)('K1 gerilemesi — %s: iki uçta 400, iş kaydı yok', async (_label, ref) => {
      const before = await records();
      const one = await office({ content: 'Sentetik', caseId: ref() }).expect(400);
      const two = await portal({ content: 'Sentetik', caseId: ref() }).expect(400);
      expect(JSON.stringify([one.body, two.body])).not.toContain('PR6-');
      expect(await records()).toEqual(before);
    });
  });

  describe('atomiklik ve yarış', () => {
    function failAfterNotification() {
      return new Proxy(a, { get(target, key) {
        const wrap = (delegate: any) => new Proxy(delegate, { get(obj, op) {
          const method = obj[op]; if (op !== 'create') return typeof method === 'function' ? method.bind(obj) : method;
          return async (...args: any[]) => { await method.apply(obj, args); throw new Error('injected-db-failure'); };
        } });
        if (key === '$transaction') return (fn: any, options: any) => target.$transaction(tx => fn(new Proxy(tx, { get(inner, name) {
          const delegate = (inner as any)[name];
          if (name === 'portalNotification') return wrap(delegate);
          return typeof delegate === 'function' ? delegate.bind(inner) : delegate;
        } })), options);
        if (key === 'portalNotification') return wrap((target as any)[key]);
        const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
      } }) as PrismaService;
    }
    function interceptTransactions(db: PrismaService, hook: (tx: any, fn: any) => Promise<any>) {
      return new Proxy(db, { get(target, key) {
        if (key === '$transaction') return (fn: any, options: any) => target.$transaction(tx => hook(tx, fn), options);
        const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
      } }) as PrismaService;
    }
    async function waitForBlocked(pid: () => number | undefined) {
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        if (pid()) { const rows = await a.$queryRaw<Array<{ blocked: boolean }>>`SELECT cardinality(pg_blocking_pids(${pid()}::int)) > 0 AS blocked`; if (rows[0].blocked) return; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Beklenen PostgreSQL oturumu müvekkil satır kilidinde beklemedi');
    }
    const backendPid = async (tx: any) => Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid);

    it('bildirim yazımından sonra hata: mesaj da geri alınır (yarım kayıt ve kör tekrar zemini kalmaz)', async () => {
      const before = await records();
      await expect(service(failAfterNotification()).sendMessageFromOffice(clientId, tenantId, 'Sentetik', staffId, 'Sentetik Personel', caseId)).rejects.toThrow('injected-db-failure');
      expect(await records()).toEqual(before);
    });

    it('portal kapatma önce kilitler: bekleyen büro mesajı kapanmayı görür ve 409 alır', async () => {
      let held!: () => void, release!: () => void, pid: number | undefined;
      const ready = new Promise<void>(r => { held = r; }), proceed = new Promise<void>(r => { release = r; });
      const closing = b.$transaction(async tx => {
        await disableClientPortalAccessInTx(tx, new AuditService(b), tenantId, clientId, staffId, 'PORTAL_DISABLE');
        held(); await proceed;
      });
      await ready;
      const waiting = interceptTransactions(a, async (tx, fn) => { pid = await backendPid(tx); return fn(tx); });
      const send = service(waiting).sendMessageFromOffice(clientId, tenantId, 'Sentetik', staffId, 'Sentetik Personel');
      const denied = expect(send).rejects.toMatchObject({ status: 409, response: { code: 'PORTAL_MESSAGE_RECIPIENT_CLOSED' } });
      try { await waitForBlocked(() => pid); expect((await records()).messages).toHaveLength(0); } finally { release(); }
      await closing; await denied;
      const after = await records();
      expect(after.messages).toHaveLength(0); expect(after.notifications).toHaveLength(0);
      expect((await a.client.findUniqueOrThrow({ where: { id: clientId } })).hasPortalAccess).toBe(false);
    });

    it('büro mesajı önce kilitler: kapatma bekler; mesaj açık portala yazılmıştır, sonra portal kapanır', async () => {
      let held!: () => void, release!: () => void, pid: number | undefined;
      const ready = new Promise<void>(r => { held = r; }), proceed = new Promise<void>(r => { release = r; });
      const sending = interceptTransactions(a, async (tx, fn) => { const result = await fn(tx); held(); await proceed; return result; });
      const send = service(sending).sendMessageFromOffice(clientId, tenantId, 'Sentetik', staffId, 'Sentetik Personel');
      await ready;
      const closing = b.$transaction(async tx => {
        pid = await backendPid(tx);
        await disableClientPortalAccessInTx(tx, new AuditService(b), tenantId, clientId, staffId, 'PORTAL_DISABLE');
      });
      try { await waitForBlocked(() => pid); } finally { release(); }
      await send; await closing;
      const after = await records();
      expect(after.messages).toHaveLength(1); expect(after.notifications).toHaveLength(1);
      expect((await a.client.findUniqueOrThrow({ where: { id: clientId } })).hasPortalAccess).toBe(false);
      await office({ content: 'Kapandıktan sonra' }).expect(409);
      expect((await records()).messages).toHaveLength(1);
    });
  });
});
