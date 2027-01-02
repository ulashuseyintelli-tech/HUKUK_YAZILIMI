jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('F09 PR-8 kabulünde görüntü üretici yok'); } }));
// Hız sınırı bu kabulün dışındadır; gerçek modüllerin süreç ömürlü zamanlayıcıları kurulmaz (emsal: 4a kabulü).
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import 'reflect-metadata';
import { randomUUID, createHash } from 'node:crypto';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as http from 'supertest';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { AuditService } from '../../audit/audit.service';
import { ClientController } from '../../client/client.controller';
import { ClientService } from '../../client/client.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { PoaService } from '../../poa/poa.service';
import { ClientDisclosureProjectionForbiddenError } from '../../client-financial-disclosure/client-financial-disclosure-projection.contract';
import { ClientFinancialDisclosureProjectionService } from '../../client-financial-disclosure/client-financial-disclosure-projection.service';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { PortalService } from '../portal.service';
import { PortalController } from '../portal.controller';
import { PortalAuthGuard } from '../portal-auth.guard';
import { PORTAL_PASSWORD_MIN_LENGTH } from '../dto/portal-password.dto';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 R03 PR-8 — portal kimlik: pasif müvekkil OKUMA ANI kapısı (tercih 9) + ilk portal şifresi asgari uzunluk (tercih 10).
 * Gerçek HTTP + gerçek JWT + gerçek PostgreSQL; veri tamamen sentetiktir, e-posta sağlayıcısı sahte yakalayıcıdır.
 *
 * "Tarihsel pasif" kurulum: müvekkil satırı servis ATLANARAK pasifleştirilir (`Client.isActive=false`), portal hesabı satırı
 * `isActive=true` kalır — 4a teslimi öncesinde pasifleştirilmiş müvekkilin durumu. 4a yolunda (servis üzerinden pasifleştirme)
 * hesap aynı işlemde kapanır; o yol ayrı bölümde gerileme olarak ölçülür.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F09 PR-8 HTTP kabulü tek kullanımlık TEST_DATABASE_URL ister; SKIP kabul değildir');
const dbDescribe = url ? describe : describe.skip;
const PASSWORD = 'SentetikPr8Parola123!';
const OTHER_PASSWORD = 'SentetikPr8Diger123!';
const NEW_PASSWORD = 'SentetikPr8Yeni123!';
const RESET = 'sentetik-pr8-sifirlama-baglantisi';
const RESET_HASH = createHash('sha256').update(RESET).digest('hex');

dbDescribe('F09 R03 PR-8 — pasif müvekkil okuma anı kapısı + ilk şifre asgari 8 (gerçek HTTP, JWT, PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaService; let app: INestApplication; let audit: AuditService; let portal: PortalService;
  let approval: OfficeApprovalService; let jwt: JwtService; let config: ConfigService;
  let tenant: string; let foreign: string; let clientId: string; let caseId: string; let caseClientId: string; let portalId: string; let email: string;
  let otherClientId: string; let otherEmail: string; let foreignEmail: string;
  let partner: string; let ordinary: string; let versionId: string;
  const emails = { send: jest.fn(async () => ({ success: true, provider: 'pr8-sahte-yakalayici' })) };

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } }, transactionOptions: { timeout: 20_000, maxWait: 20_000 } });
    await db.$connect(); audit = new AuditService(db);
    approval = new OfficeApprovalService(db, audit);
    const core = new ClientService(db, audit, approval);
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: 'sentetik-pr8-test-imza-anahtari', signOptions: { expiresIn: '1h' } })],
      controllers: [ClientController, PortalController],
      providers: [
        { provide: PrismaService, useValue: db }, { provide: AuditService, useValue: audit },
        { provide: OfficeApprovalService, useValue: approval }, { provide: ClientService, useValue: core },
        { provide: ClientIntakeLinkService, useValue: {} }, { provide: PoaService, useValue: {} },
        // FD okuma uçları GERÇEK adaptör + gerçek projeksiyonla ölçülür.
        { provide: ClientFinancialDisclosurePortalService, useValue: new ClientFinancialDisclosurePortalService(db) },
        { provide: ConfigService, useValue: new ConfigService({ PUBLIC_PORTAL_BASE_URL: 'https://portal.test.invalid' }) },
        { provide: PortalService, useFactory: (jwt: JwtService, config: ConfigService) => new PortalService(db, jwt, audit, approval, config, emails as any), inject: [JwtService, ConfigService] },
        PortalAuthGuard,
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: async (ctx: any) => {
      const req = ctx.switchToHttp().getRequest(); const id = req.headers['x-test-user-id'];
      if (typeof id !== 'string') throw new UnauthorizedException();
      const user = await db.user.findUnique({ where: { id } });
      if (!user?.isActive) throw new UnauthorizedException(); req.user = user; return true;
    } }).overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true }).compile();
    portal = module.get(PortalService); jwt = module.get(JwtService); config = module.get(ConfigService);
    app = module.createNestApplication(); app.useLogger(false);
    // `main.ts` ile AYNI seçenekler: DTO doğrulaması üretimdeki gibi çalışır.
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init(); await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  async function actor(role: 'USER' | 'ADMIN', rank: 'PARTNER' | 'LAWYER', tid = tenant) {
    const u = await db.user.create({ data: { tenantId: tid, role, email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'PR8 aktor' } });
    const l = await db.lawyer.create({ data: { tenantId: tid, userId: u.id, name: 'Sentetik', surname: 'PR8 Avukat', lawyerRank: rank } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: l.id } });
    return u.id;
  }
  const sql = (q: string) => db.$executeRawUnsafe(q);
  /** Yayımlanmış tek FD sürümü (güncel) — yalnız portal okuma yolunun ölçümü için; tutarlar uydurmadır. */
  async function seedPublishedDisclosure() {
    const k = randomUUID(); const rootId = `pr8-root-${k}`; const vId = `pr8-v-${k}`;
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('pr8-col-${k}','${tenant}','${caseId}',1200.40,'TRY','TAHSILAT'::"CollectionType",'2026-07-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'pr8-idem-${k}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('pr8-disp-${k}','${tenant}','${caseId}','pr8-col-${k}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${caseClientId}','POSTED'::"CollectionDispositionStatus",1200.40,'TRY','2026-07-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt")
      VALUES ('pr8-dl-${k}','pr8-disp-${k}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.10,now())`);
    await sql(`INSERT INTO "ClientFinancialDisclosure"("id","tenantId","caseId","caseClientId","collectionDispositionId","currency","createdAt","updatedAt")
      VALUES ('${rootId}','${tenant}','${caseId}','${caseClientId}','pr8-disp-${k}','TRY',now(),now())`);
    await sql(`INSERT INTO "ClientFinancialDisclosureVersion"
      ("id","tenantId","disclosureId","version","status","sourceCollectionId","sourceCollectionAmount","sourceCollectionDate",
       "dispositionTotalAmount","dispositionPostedAt","currency","totalCollected","clientNetAmount","snapshotHash","sourceFingerprint",
       "sendIdempotencyKey","officeApprovedById","officeApprovedAt","contentApprovedById","contentApprovedAt",
       "notificationContent","notificationContentHash","approvedRecipientEmail","providerMessageId","providerAcceptedAt",
       "publishedAt","createdAt","updatedAt")
      VALUES ('${vId}','${tenant}','${rootId}',1,'PUBLISHED'::"ClientFinancialDisclosureStatus",
       'pr8-src-${k}',1200.40,'2026-07-01T09:30:00Z',1200.40,'2026-07-02T10:00:00Z','TRY',1200.40,900.10,
       '${'e'.repeat(64)}','${'f'.repeat(64)}','pr8-sik-${k}',
       'pr8-onayci-1','2026-07-03T10:00:00Z','pr8-onayci-2','2026-07-04T10:00:00Z',
       'SENTETIK METIN','${'0'.repeat(64)}','pr8-${k}@example.test','PR8-SAGLAYICI','2026-07-05T10:00:00Z',
       '2026-07-05T10:00:00Z', now(), now())`);
    await sql(`INSERT INTO "ClientFinancialDisclosureLine"("id","tenantId","disclosureVersionId","type","amount","sourceDispositionLineId","sortOrder","createdAt")
      VALUES ('pr8-l-${k}','${tenant}','${vId}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.10,'pr8-dl-${k}',0,now())`);
    await sql(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = '${vId}' WHERE "id" = '${rootId}'`);
    return vId;
  }

  beforeEach(async () => {
    jest.restoreAllMocks(); emails.send.mockClear();
    tenant = `portal-pr8-test-${randomUUID()}`; foreign = `portal-pr8-foreign-test-${randomUUID()}`;
    for (const id of [tenant, foreign]) await db.tenant.create({ data: { id, slug: id, name: 'Sentetik PR8 kabul' } });
    email = `${randomUUID()}@portal-pr8.test`; otherEmail = `${randomUUID()}@portal-pr8.test`; foreignEmail = `${randomUUID()}@portal-pr8.test`;
    clientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Sentetik PR8', displayName: 'Sentetik PR8', firstName: 'Sentetik', lastName: 'PR8', email, hasPortalAccess: true } })).id;
    caseId = (await db.case.create({ data: { tenantId: tenant, clientId, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    caseClientId = (await db.caseClient.create({ data: { caseId, clientId } })).id;
    partner = await actor('USER', 'PARTNER'); ordinary = await actor('ADMIN', 'LAWYER');
    await grantClientFinance(db, tenant, partner, clientId); // Mali izin açıkça verilir (owner kararı 27.12.2026, soru 51-B; R06g Y1/Y2).
    portalId = (await db.clientPortalUser.create({ data: { clientId, email, passwordHash: await bcrypt.hash(PASSWORD, 4), resetToken: RESET_HASH, resetTokenExp: new Date(Date.now() + 3_600_000) } })).id;
    await db.client.update({ where: { id: clientId }, data: { portalUserId: portalId } });
    // Etkilenmemesi gereken komşular: aynı kiracıda başka AKTİF müvekkil + başka kiracıda AKTİF müvekkil.
    otherClientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Sentetik PR8 komsu', displayName: 'Sentetik PR8 komsu', hasPortalAccess: true } })).id;
    await db.clientPortalUser.create({ data: { clientId: otherClientId, email: otherEmail, passwordHash: await bcrypt.hash(OTHER_PASSWORD, 4) } });
    const foreignClient = await db.client.create({ data: { tenantId: foreign, type: 'PERSON', name: 'Sentetik PR8 yabanci', displayName: 'Sentetik PR8 yabanci', hasPortalAccess: true } });
    await db.clientPortalUser.create({ data: { clientId: foreignClient.id, email: foreignEmail, passwordHash: await bcrypt.hash(OTHER_PASSWORD, 4) } });
    versionId = await seedPublishedDisclosure();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (!tenant || !foreign) return;
    const tids = [tenant, foreign];
    await db.auditLog.deleteMany({ where: { tenantId: { in: tids } } });
    await db.taskHistoryEvent.deleteMany({ where: { tenantId: { in: tids } } });
    await db.task.deleteMany({ where: { tenantId: { in: tids } } });
    await sql(`DELETE FROM "ClientFinancialDisclosureLine" WHERE "tenantId" = '${tenant}'`);
    await sql(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = NULL WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureVersion" WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosure" WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE "dispositionId" IN (SELECT "id" FROM "CollectionDisposition" WHERE "tenantId" = '${tenant}')`);
    await sql(`DELETE FROM "CollectionDisposition" WHERE "tenantId" = '${tenant}'`);
    await sql(`DELETE FROM "Collection" WHERE "tenantId" = '${tenant}'`);
    await db.clientPortalUser.deleteMany({ where: { client: { tenantId: { in: tids } } } });
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: { in: tids } } } });
    await db.caseClient.deleteMany({ where: { case: { tenantId: { in: tids } } } });
    await db.case.deleteMany({ where: { tenantId: { in: tids } } });
    await db.client.deleteMany({ where: { tenantId: { in: tids } } });
    await db.lawyer.deleteMany({ where: { tenantId: { in: tids } } });
    await db.user.deleteMany({ where: { tenantId: { in: tids } } });
    for (const id of tids) await db.tenant.delete({ where: { id } });
  });

  const server = () => http(app.getHttpServer());
  const office = (method: 'post' | 'put' | 'delete', path: string, who = partner, body?: object) => {
    const r = server()[method](path).set('x-test-user-id', who); return body === undefined ? r : r.send(body);
  };
  const login = (address = email, password = PASSWORD) => server().post('/portal/login').send({ email: address, password });
  const get = (path: string, token: string) => server().get(path).set('authorization', `Bearer ${token}`);
  const PROTECTED_READS = () => ['/portal/cases', '/portal/notifications', '/portal/financial-disclosures', '/portal/financial-disclosures/history', `/portal/financial-disclosures/${versionId}`];
  /** Servis ATLANARAK pasifleştirme: portal hesabı satırı açık kalır (tarihsel pasif). */
  const makeHistoricalPassive = () => db.client.update({ where: { id: clientId }, data: { isActive: false } });
  async function snapshot(id = clientId) {
    return {
      client: await db.client.findUnique({ where: { id }, select: { isActive: true, hasPortalAccess: true, portalUserId: true, version: true } }),
      account: await db.clientPortalUser.findUnique({ where: { clientId: id }, select: { id: true, isActive: true, tokenVersion: true, passwordHash: true, resetToken: true, resetTokenExp: true, lastLoginAt: true, loginCount: true } }),
      audits: await db.auditLog.count({ where: { tenantId: { in: [tenant, foreign] } } }),
    };
  }

  describe('aktif müvekkil (olumlu)', () => {
    it('giriş, korumalı okuma ve FD güncel / geçmiş / tek kayıt çalışır', async () => {
      const signed = await login().expect(201);
      for (const path of PROTECTED_READS()) await get(path, signed.body.token).expect(200);
      const current = await get('/portal/financial-disclosures', signed.body.token).expect(200);
      expect(current.body.items.map((i: { disclosureId: string }) => i.disclosureId)).toEqual([versionId]);
    });
    it('şifre sıfırlama isteği token yazar ve tek e-posta gönderir; tamamlama yeni şifreyi kurar', async () => {
      await server().post('/portal/forgot-password').send({ email }).expect(201, { success: true });
      const afterRequest = await snapshot();
      expect(afterRequest.account?.resetToken).not.toBe(RESET_HASH); expect(afterRequest.account?.resetToken).toEqual(expect.any(String));
      expect(emails.send).toHaveBeenCalledTimes(1);
      await db.clientPortalUser.update({ where: { id: portalId }, data: { resetToken: RESET_HASH, resetTokenExp: new Date(Date.now() + 3_600_000) } });
      await server().post('/portal/reset-password').send({ token: RESET, password: NEW_PASSWORD }).expect(201);
      await login(email, NEW_PASSWORD).expect(201); await login(email, PASSWORD).expect(401);
    });
  });

  describe('tarihsel pasif müvekkil — tercih 9 (olumsuz; hiçbir satır değişmez)', () => {
    it('giriş reddedilir: yanıt yanlış parola dalıyla BİREBİR aynıdır, giriş kaydı yazılmaz', async () => {
      const wrong = await login(email, 'SentetikYanlisParola1!').expect(401);
      await makeHistoricalPassive(); const before = await snapshot();
      const denied = await login().expect(401);
      expect(denied.body).toEqual(wrong.body);
      expect(denied.body.token).toBeUndefined();
      expect(await snapshot()).toEqual(before);
    });
    it('AÇIK OTURUM reddedilir: pasifleşmeden önce alınmış JWT hiçbir korumalı uçta geçmez (FD okuması dahil)', async () => {
      const signed = await login().expect(201);
      for (const path of PROTECTED_READS()) await get(path, signed.body.token).expect(200);
      const garbage = await get('/portal/cases', 'sentetik.gecersiz.isaret').expect(401);
      await makeHistoricalPassive(); const before = await snapshot();
      for (const path of PROTECTED_READS()) {
        const denied = await get(path, signed.body.token).expect(401);
        expect(denied.body).toEqual(garbage.body); // müvekkil durumu yanıta yansımaz
        expect(JSON.stringify(denied.body)).not.toContain(versionId);
      }
      await server().post('/portal/change-password').set('authorization', `Bearer ${signed.body.token}`).send({ oldPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
      expect(await snapshot()).toEqual(before);
    });
    it('şifre sıfırlama isteği sessiz kalır: token yazılmaz, e-posta gitmez, yanıt bilinmeyen adresle aynıdır', async () => {
      const unknown = await server().post('/portal/forgot-password').send({ email: `${randomUUID()}@portal-pr8.test` }).expect(201);
      await makeHistoricalPassive(); const before = await snapshot(); emails.send.mockClear();
      const denied = await server().post('/portal/forgot-password').send({ email }).expect(201);
      expect(denied.body).toEqual(unknown.body); expect(denied.body).toEqual({ success: true });
      expect(emails.send).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });
    it('şifre sıfırlama tamamlama reddedilir: pasifleşmeden önce yazılmış GEÇERLİ token parolayı değiştirmez, tüketilmez', async () => {
      const invalid = await server().post('/portal/reset-password').send({ token: 'sentetik-olmayan-token', password: NEW_PASSWORD }).expect(400);
      await makeHistoricalPassive(); const before = await snapshot();
      const denied = await server().post('/portal/reset-password').send({ token: RESET, password: NEW_PASSWORD }).expect(400);
      expect(denied.body).toEqual(invalid.body);
      expect(await snapshot()).toEqual(before);
      expect(before.account?.resetToken).toBe(RESET_HASH);
    });
    it('sıfırlama isteği okuma ile yazım arasında müvekkil pasifleşirse token yazılmaz (koşullu yazım)', async () => {
      // Gerçek veritabanı üzerinde ince sarmalayıcı: hesap AKTİF müvekkille okunur, okuma döner dönmez müvekkil pasifleşir.
      // Böylece okuma anı kontrolü geçilir ve yalnız koşullu yazımın (WHERE client.isActive) davranışı ölçülür.
      let reads = 0;
      const delegate = new Proxy(db.clientPortalUser, { get: (target: any, prop) => prop !== 'findFirst' ? target[prop] : async (args: unknown) => {
        const row = await target.findFirst(args); reads += 1; await makeHistoricalPassive(); return row;
      } });
      const racing = new Proxy(db, { get: (target: any, prop) => {
        if (prop === 'clientPortalUser') return delegate;
        const value = target[prop]; return typeof value === 'function' ? value.bind(target) : value;
      } });
      const service = new PortalService(racing as never, jwt, audit, approval, config, emails as any);
      await expect(service.createResetToken(email)).resolves.toEqual({ success: true });
      expect(reads).toBe(1);
      const after = await snapshot();
      expect(after.client?.isActive).toBe(false); expect(after.account?.resetToken).toBe(RESET_HASH);
      expect(emails.send).not.toHaveBeenCalled();
    });
    it('FD projeksiyonu servis doğrudan çağrıldığında da reddeder (kapıdan bağımsız savunma)', async () => {
      const projection = new ClientFinancialDisclosureProjectionService(db);
      await expect(projection.getCurrentSurface({ portalUserId: portalId, tenantId: tenant })).resolves.toMatchObject({ surface: 'CURRENT' });
      await makeHistoricalPassive();
      for (const read of [
        () => projection.getCurrentSurface({ portalUserId: portalId, tenantId: tenant }),
        () => projection.getHistorySurface({ portalUserId: portalId, tenantId: tenant }),
        () => projection.getById({ portalUserId: portalId, tenantId: tenant }, versionId),
      ]) await expect(read()).rejects.toBeInstanceOf(ClientDisclosureProjectionForbiddenError);
    });
    it('aynı kiracıdaki başka aktif müvekkil ve başka kiracı etkilenmez', async () => {
      await makeHistoricalPassive();
      for (const address of [otherEmail, foreignEmail]) {
        const signed = await login(address, OTHER_PASSWORD).expect(201);
        await get('/portal/cases', signed.body.token).expect(200);
        await get('/portal/financial-disclosures', signed.body.token).expect(200);
      }
      const neighbour = await snapshot(otherClientId);
      expect(neighbour.client).toMatchObject({ isActive: true, hasPortalAccess: true }); expect(neighbour.account?.isActive).toBe(true);
    });
  });

  describe('yeniden etkinleştirme', () => {
    it('4a yolu (servis üzerinden pasifleştirme): yeniden etkinleştirme portalı AÇMAZ — giriş, eski oturum, sıfırlama, FD kapalı kalır', async () => {
      const signed = await login().expect(201);
      await office('delete', `/clients/${clientId}`).expect(200);
      const version = (await db.client.findUniqueOrThrow({ where: { id: clientId } })).version;
      await office('put', `/clients/${clientId}`, partner, { expectedVersion: version, isActive: true }).expect(200);
      const state = await snapshot();
      expect(state.client?.isActive).toBe(true); expect(state.client?.hasPortalAccess).toBe(false); expect(state.account?.isActive).toBe(false);
      await login().expect(401);
      for (const path of PROTECTED_READS()) await get(path, signed.body.token).expect(401);
      emails.send.mockClear();
      await server().post('/portal/forgot-password').send({ email }).expect(201, { success: true });
      expect(emails.send).not.toHaveBeenCalled();
      await server().post('/portal/reset-password').send({ token: RESET, password: NEW_PASSWORD }).expect(400);
      expect(await snapshot()).toEqual(state);
    });
    /**
     * FINAL-R01 B06-d1 — dayanak: karar günlüğü `CLIENT-PORTAL-DEACTIVATION-4A-SA01` ve Charter §50.3 ("Client yeniden
     * etkinleştirilince portal hesabı kendiliğinden açılmaz. Ayrı mevcut portal açma yetkisi gerekir").
     * Bu blok F09 R03 PR-8'de "ÖLÇÜM (bilinen sınır)" adıyla bugünkü kusurlu davranışı (tarihsel pasif müvekkil yeniden
     * etkinleştirilince erişim geri döner: giriş 201, eski oturum 200) KAYDEDİYORDU; o testin kendi notunda öngörüldüğü gibi
     * beklentiler BİLİNÇLİ olarak "erişim kapalı kalır" yönüne çevrildi. Kayıt başına ve yalnız gerçek pasif → aktif
     * geçişinde; toplu kapatma / geri doldurma YOKTUR (o kol owner kararıdır).
     */
    describe('FINAL-R01 B06-d1 — tarihsel pasif müvekkil: yeniden etkinleştirme açık kalmış hesabı aynı işlemde kapatır', () => {
      const disableAudits = (id = clientId) => db.auditLog.findMany({
        where: { tenantId: tenant, entityId: id, action: 'CLIENT_PORTAL_ACCESS_DISABLE' }, select: { userId: true, metadata: true },
      });
      /** Güncel sürümle `isActive:true` gönderir ve beklenen durum kodunu doğrular. */
      const reactivate = async (status: number, who = partner, id = clientId) => {
        const { version } = await db.client.findUniqueOrThrow({ where: { id } });
        return office('put', `/clients/${id}`, who, { expectedVersion: version, isActive: true }).expect(status);
      };

      it('OLUMLU: hesap pasif, bayrak kapalı, belirteç sürümü artar, sıfırlama bağı silinir; giriş ve eski oturum 401; tek denetim kaydı', async () => {
        const signed = await login().expect(201);
        await makeHistoricalPassive();
        await login().expect(401); await get('/portal/cases', signed.body.token).expect(401);
        const before = await snapshot(); const neighbourBefore = await snapshot(otherClientId);
        expect(before.client).toMatchObject({ isActive: false, hasPortalAccess: true }); expect(before.account?.isActive).toBe(true);
        expect(await disableAudits()).toEqual([]);

        const res = await reactivate(200);
        const after = await snapshot();
        expect(after.client).toMatchObject({ isActive: true, hasPortalAccess: false, portalUserId: portalId });
        expect(after.account).toEqual({ ...before.account, isActive: false, tokenVersion: before.account!.tokenVersion + 1, resetToken: null, resetTokenExp: null });
        // Yanıttaki sürüm kalıcı sürümle aynıdır (ekranın sonraki yazımı bayat sürümle çakışmaz).
        expect(res.body.data.version).toBe(after.client!.version);
        // Erişim geri DÖNMEZ: giriş, pasifleşmeden önceki oturum, sıfırlama isteği ve eski sıfırlama bağı.
        await login().expect(401);
        for (const path of PROTECTED_READS()) await get(path, signed.body.token).expect(401);
        emails.send.mockClear();
        await server().post('/portal/forgot-password').send({ email }).expect(201, { success: true });
        expect(emails.send).not.toHaveBeenCalled();
        await server().post('/portal/reset-password').send({ token: RESET, password: NEW_PASSWORD }).expect(400);
        expect((await snapshot()).account).toEqual(after.account);
        // Tek denetim kaydı: ayrı kaynak etiketi, kişi ile; gizli değer taşımaz.
        const rows = await disableAudits();
        expect(rows).toHaveLength(1);
        expect(rows[0].userId).toBe(partner);
        expect(rows[0].metadata).toMatchObject({ portalAction: 'DISABLE', source: 'CLIENT_REACTIVATION', accountRevoked: true });
        for (const secret of [PASSWORD, RESET, RESET_HASH, signed.body.token, email]) expect(JSON.stringify(rows)).not.toContain(secret);
        // Aynı kiracıdaki başka müvekkil ve başka kiracı etkilenmez.
        expect(await snapshot(otherClientId)).toMatchObject({ client: neighbourBefore.client, account: neighbourBefore.account });
        for (const address of [otherEmail, foreignEmail]) await login(address, OTHER_PASSWORD).expect(201);
      });

      it('OLUMLU: sonrasında portal yalnız mevcut yetkili açma işlemiyle açılır (yetkisiz aktör açamaz)', async () => {
        const signed = await login().expect(201);
        await makeHistoricalPassive();
        await reactivate(200);
        const closed = await snapshot();
        expect(closed.account?.isActive).toBe(false);
        await office('post', '/portal/admin/create-user', ordinary, { clientId, email, password: NEW_PASSWORD }).expect(403);
        expect((await snapshot()).account).toEqual(closed.account);
        await office('post', '/portal/admin/create-user', partner, { clientId, email, password: NEW_PASSWORD }).expect(201);
        const opened = await snapshot();
        expect(opened.client?.hasPortalAccess).toBe(true);
        expect(opened.account).toMatchObject({ isActive: true, tokenVersion: closed.account!.tokenVersion + 1 });
        const fresh = await login(email, NEW_PASSWORD).expect(201);
        await get('/portal/cases', fresh.body.token).expect(200);
        // Pasifleşmeden önceki oturum ve eski parola yetkili açmadan sonra da geçersizdir.
        await get('/portal/cases', signed.body.token).expect(401); await login(email, PASSWORD).expect(401);
      });

      it('KARŞI ÖRNEK: değişmeyen isActive:true yankısı açık hesaba dokunmaz, kapatma denetim kaydı yazmaz', async () => {
        const signed = await login().expect(201);
        const before = await snapshot();
        await reactivate(200); // müvekkil zaten aktif: gerçek geçiş yok
        const after = await snapshot();
        expect(after.client).toEqual(before.client); expect(after.account).toEqual(before.account);
        expect(await disableAudits()).toEqual([]);
        await login().expect(201); await get('/portal/cases', signed.body.token).expect(200);
      });

      it('KARŞI ÖRNEK: hesabı olmayan tarihsel pasif müvekkilde hesap icat edilmez, kapatma denetim kaydı oluşmaz', async () => {
        await db.client.update({ where: { id: clientId }, data: { portalUserId: null, hasPortalAccess: false } });
        await db.clientPortalUser.delete({ where: { id: portalId } });
        await makeHistoricalPassive();
        await reactivate(200);
        const after = await snapshot();
        expect(after.account).toBeNull();
        expect(after.client).toMatchObject({ isActive: true, hasPortalAccess: false, portalUserId: null });
        expect(await disableAudits()).toEqual([]);
        expect(await db.clientPortalUser.count({ where: { clientId } })).toBe(0);
      });

      it('KARŞI ÖRNEK: 4a yolunda zaten kapatılmış hesap yeniden etkinleştirmede ikinci kez kapatılmaz (sürüm artmaz, ikinci kayıt yok)', async () => {
        await office('delete', `/clients/${clientId}`).expect(200);
        const closed = await snapshot();
        expect(closed.account?.isActive).toBe(false);
        expect((await disableAudits()).map(row => (row.metadata as { source?: string }).source)).toEqual(['CLIENT_DEACTIVATION']);
        await reactivate(200);
        const after = await snapshot();
        expect(after.client).toMatchObject({ isActive: true, hasPortalAccess: false });
        expect(after.account).toEqual(closed.account);
        expect((await disableAudits()).map(row => (row.metadata as { source?: string }).source)).toEqual(['CLIENT_DEACTIVATION']);
      });

      it('OLUMSUZ: kapatma denetim kaydı yazılamazsa yeniden etkinleştirme de geri alınır (tek işlem)', async () => {
        await makeHistoricalPassive();
        const before = await snapshot();
        const original = audit.logInTransaction.bind(audit);
        jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx: any, entry: any) => {
          if (entry?.action === 'CLIENT_PORTAL_ACCESS_DISABLE') throw new Error('sentetik denetim yazım hatası');
          return original(tx, entry);
        });
        await reactivate(500);
        jest.restoreAllMocks();
        expect(await snapshot()).toEqual(before);
        expect(before.client?.isActive).toBe(false);
        await login().expect(401);
      });

      it('OLUMSUZ: yaşam döngüsü yetkisi olmayan aktör yeniden etkinleştiremez (403); müvekkil ve hesap değişmez', async () => {
        await makeHistoricalPassive();
        const before = await snapshot();
        await reactivate(403, ordinary);
        expect(await snapshot()).toEqual(before);
      });

      /**
       * İnceleme sonrası (P-03): bayrak ile hesap durumunun AYRIŞTIĞI iki tarihsel kayıt biçimi. Bu iki test bugünkü
       * davranışı ÖLÇÜP sabitler (yeni kural koymaz): her iki biçimde de yeniden etkinleştirme sonunda bayrak kapalı,
       * hesap kapalı ve tek `CLIENT_REACTIVATION` denetim kaydı vardır; erişim geri dönmez.
       */
      const followUpStatus = async () => (await db.client.findUniqueOrThrow({ where: { id: clientId }, select: { contactFollowUpStatus: true } })).contactFollowUpStatus;

      it('KARIŞIK DURUM (bayrak açık + hesap kapalı): bayrak kapanır, kapalı hesaba dokunulmaz, tek denetim kaydı (accountRevoked:false)', async () => {
        const signed = await login().expect(201);
        await makeHistoricalPassive();
        await db.clientPortalUser.update({ where: { id: portalId }, data: { isActive: false } });
        const before = await snapshot();
        expect(before.client).toMatchObject({ isActive: false, hasPortalAccess: true }); expect(before.account?.isActive).toBe(false);

        const res = await reactivate(200);
        const after = await snapshot();
        expect(after.client).toMatchObject({ isActive: true, hasPortalAccess: false, portalUserId: portalId });
        // Ölçülen sürüm artışı 3: güncelleme (+1) + bayrağın kapanması (+1) + işlem SONRASI iletişim takip görevi
        // senkronu (+1; bu düzenekte müvekkilin telefonu yok, durum ACTIVE olur). Yanıt kalıcı son sürümü taşır.
        expect(await followUpStatus()).toBe('ACTIVE');
        expect(after.client!.version).toBe(before.client!.version + 3);
        expect(res.body.data.version).toBe(after.client!.version);
        // Zaten kapalı hesap satırı AYNEN kalır: belirteç sürümü artmaz, satırdaki eski sıfırlama bağı silinmez.
        expect(after.account).toEqual(before.account);
        expect(after.account?.resetToken).toBe(RESET_HASH);
        const rows = await disableAudits();
        expect(rows).toHaveLength(1);
        expect(rows[0].userId).toBe(partner);
        expect(rows[0].metadata).toMatchObject({ portalAction: 'DISABLE', source: 'CLIENT_REACTIVATION', accountRevoked: false });
        // Erişim geri dönmez; satırda kalan eski sıfırlama bağı kapalı hesapta parolayı değiştirmez ve tüketilmez.
        await login().expect(401);
        for (const path of PROTECTED_READS()) await get(path, signed.body.token).expect(401);
        emails.send.mockClear();
        await server().post('/portal/forgot-password').send({ email }).expect(201, { success: true });
        expect(emails.send).not.toHaveBeenCalled();
        await server().post('/portal/reset-password').send({ token: RESET, password: NEW_PASSWORD }).expect(400);
        expect((await snapshot()).account).toEqual(before.account);
        await login(email, NEW_PASSWORD).expect(401);
      });

      it('KARIŞIK DURUM (bayrak kapalı + hesap açık): açık hesap kapanır, belirteç sürümü artar, bayrak kapalı kalır, tek denetim kaydı (accountRevoked:true)', async () => {
        const signed = await login().expect(201);
        await makeHistoricalPassive();
        await db.client.update({ where: { id: clientId }, data: { hasPortalAccess: false } });
        const before = await snapshot();
        expect(before.client).toMatchObject({ isActive: false, hasPortalAccess: false }); expect(before.account?.isActive).toBe(true);

        const res = await reactivate(200);
        const after = await snapshot();
        expect(after.client).toMatchObject({ isActive: true, hasPortalAccess: false, portalUserId: portalId });
        // Bayrak zaten kapalı: yardımcı müvekkil sürümünü ARTIRMAZ. Ölçülen artış 2: güncelleme (+1) + işlem
        // SONRASI iletişim takip görevi senkronu (+1; öteki karışık durumdan tam bir eksik).
        expect(await followUpStatus()).toBe('ACTIVE');
        expect(after.client!.version).toBe(before.client!.version + 2);
        expect(res.body.data.version).toBe(after.client!.version);
        expect(after.account).toEqual({ ...before.account, isActive: false, tokenVersion: before.account!.tokenVersion + 1, resetToken: null, resetTokenExp: null });
        const rows = await disableAudits();
        expect(rows).toHaveLength(1);
        expect(rows[0].userId).toBe(partner);
        expect(rows[0].metadata).toMatchObject({ portalAction: 'DISABLE', source: 'CLIENT_REACTIVATION', accountRevoked: true });
        await login().expect(401);
        for (const path of PROTECTED_READS()) await get(path, signed.body.token).expect(401);
        await server().post('/portal/reset-password').send({ token: RESET, password: NEW_PASSWORD }).expect(400);
        expect((await snapshot()).account).toEqual(after.account);
      });
    });
  });

  describe('ilk portal şifresi — tercih 10', () => {
    let freshClientId: string; let freshEmail: string;
    beforeEach(async () => {
      freshEmail = `${randomUUID()}@portal-pr8.test`;
      freshClientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Sentetik PR8 yeni', displayName: 'Sentetik PR8 yeni' } })).id;
      await grantClientFinance(db, tenant, partner, freshClientId);
    });
    const create = (password: unknown, who = partner, id = freshClientId, address = freshEmail) => office('post', '/portal/admin/create-user', who, { clientId: id, email: address, password });
    const SHORT = 'Abc1234'; // 7 karakter
    const MINIMAL = 'Abc12345'; // 8 karakter

    it('tek tanım: asgari uzunluk sıfırlama ve değiştirme ile aynı sabittir', () => {
      expect(PORTAL_PASSWORD_MIN_LENGTH).toBe(8); expect(SHORT).toHaveLength(PORTAL_PASSWORD_MIN_LENGTH - 1); expect(MINIMAL).toHaveLength(PORTAL_PASSWORD_MIN_LENGTH);
    });
    it.each([['7 karakter', SHORT], ['boş dize', ''], ['metin olmayan değer', 12345678]])('%s reddedilir: hesap, erişim bayrağı, sürüm ve denetim kaydı oluşmaz', async (_label, password) => {
      const before = await snapshot(freshClientId);
      const denied = await create(password).expect(400);
      expect(JSON.stringify(denied.body)).toContain(`Şifre en az ${PORTAL_PASSWORD_MIN_LENGTH} karakter olmalıdır`);
      const after = await snapshot(freshClientId);
      expect(after).toEqual(before); expect(after.account).toBeNull(); expect(after.client).toMatchObject({ hasPortalAccess: false, portalUserId: null, version: 0 });
    });
    it('8 karakter kabul edilir ve o şifreyle giriş yapılır; denetim kaydı kişi ile yazılır', async () => {
      await create(MINIMAL).expect(201);
      const state = await snapshot(freshClientId);
      expect(state.account?.isActive).toBe(true); expect(state.client?.hasPortalAccess).toBe(true);
      const rows = await db.auditLog.findMany({ where: { tenantId: tenant, entityId: freshClientId, action: 'CLIENT_PORTAL_ACCESS_ENABLE' }, select: { userId: true } });
      expect(rows).toEqual([{ userId: partner }]);
      await login(freshEmail, MINIMAL).expect(201);
    });
    it('kapalı hesabı yeniden açarken de 7 karakter reddedilir: hesap kapalı, oturum sürümü ve parola aynı kalır', async () => {
      await office('post', '/portal/admin/disable-user', partner, { clientId }).expect(201);
      const before = await snapshot();
      expect(before.account?.isActive).toBe(false);
      await create(SHORT, partner, clientId, email).expect(400);
      expect(await snapshot()).toEqual(before);
      await create(MINIMAL, partner, clientId, email).expect(201);
      expect((await snapshot()).account).toMatchObject({ isActive: true, tokenVersion: before.account!.tokenVersion + 1 });
      await login(email, MINIMAL).expect(201); await login(email, PASSWORD).expect(401);
    });
    it('servis doğrudan çağrıldığında da kural geçerlidir ve yetki sırası korunur (yetkisiz → 403, yetkili + kısa → 400)', async () => {
      const before = await snapshot(freshClientId);
      await expect(portal.createPortalUser(freshClientId, freshEmail, SHORT, tenant, { userId: ordinary })).rejects.toMatchObject({ status: 403 });
      await expect(portal.createPortalUser(freshClientId, freshEmail, SHORT, tenant, { userId: partner })).rejects.toMatchObject({ status: 400, message: `Şifre en az ${PORTAL_PASSWORD_MIN_LENGTH} karakter olmalıdır` });
      await expect(portal.createPortalUser(freshClientId, freshEmail, '', tenant, { userId: partner })).rejects.toMatchObject({ status: 400 });
      expect(await snapshot(freshClientId)).toEqual(before);
    });
    it('yetkisiz aktör geçerli uzunlukla da hesap açamaz (403); pasif müvekkile geçerli şifreyle de açılmaz (409)', async () => {
      const before = await snapshot(freshClientId);
      await create(MINIMAL, ordinary).expect(403);
      expect(await snapshot(freshClientId)).toEqual(before);
      await db.client.update({ where: { id: freshClientId }, data: { isActive: false } });
      const passive = await snapshot(freshClientId);
      await create(MINIMAL).expect(409);
      expect(await snapshot(freshClientId)).toEqual(passive);
    });
    it('başka kiracının aktörü bu kiracının müvekkiline hesap açamaz', async () => {
      const foreignCase = await db.case.create({ data: { tenantId: foreign, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } });
      const u = await db.user.create({ data: { tenantId: foreign, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'PR8 yabanci' } });
      const l = await db.lawyer.create({ data: { tenantId: foreign, userId: u.id, name: 'Sentetik', surname: 'PR8 Yabanci', lawyerRank: 'PARTNER' } });
      await db.caseLawyer.create({ data: { caseId: foreignCase.id, lawyerId: l.id } });
      const before = await snapshot(freshClientId);
      await create(MINIMAL, u.id).expect(404);
      expect(await snapshot(freshClientId)).toEqual(before);
    });
  });

  /**
   * FINAL-R01 B06-a2 — maskeli e-posta portal hesabına yazılamaz (F08 R03 §3.17 "maskeli değer kaynağı ezemez" ilkesinin
   * portal hesabı tablosuna uygulanması). Ölçülen kusur: büro müvekkil listesi e-postayı maskeli döndürür ("sy****@alan");
   * "Portal Erişimi" penceresi alanı o değerle önden dolduruyor ve sunucu hiçbir denetim yapmadan giriş adresi olarak
   * yazıyordu. Kural müvekkil güncellemesindekiyle AYNI: üç ya da daha çok ardışık yıldız. Genel e-posta biçim denetimi
   * EKLENMEDİ (kapsam dışı).
   */
  describe('FINAL-R01 B06-a2 — maskeli e-posta portal hesabına yazılmaz', () => {
    let freshClientId: string; let freshEmail: string;
    const MINIMAL = 'Abc12345';
    const MASKED_LIST = 'sy****@example.test'; // iç liste gösterimi (dört yıldız)
    const MASKED_AUDIT = 's***@example.test'; // denetim gösterimi (üç yıldız)
    beforeEach(async () => {
      freshEmail = `${randomUUID()}@portal-pr8.test`;
      freshClientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Sentetik a2 yeni', displayName: 'Sentetik a2 yeni' } })).id;
      await grantClientFinance(db, tenant, partner, freshClientId);
    });
    const create = (address: unknown, who = partner, id = freshClientId, password = MINIMAL) => office('post', '/portal/admin/create-user', who, { clientId: id, email: address, password });
    const expectMaskRejection = (body: any, masked: string) => {
      expect(body).toMatchObject({ reasonCode: 'CLIENT_MASKED_VALUE_REJECTED', fields: ['email'] });
      expect(JSON.stringify(body)).not.toContain(masked); // yanıt yalnız alan adını taşır, değeri taşımaz
    };

    it.each([['liste gösterimi (dört yıldız)', MASKED_LIST], ['denetim gösterimi (üç yıldız)', MASKED_AUDIT], ['yalnız yıldız', '****']])(
      'OLUMSUZ: %s 400 ile reddedilir; hesap, erişim bayrağı, sürüm ve denetim kaydı oluşmaz', async (_label, masked) => {
        const before = await snapshot(freshClientId);
        const denied = await create(masked).expect(400);
        expectMaskRejection(denied.body, masked);
        const after = await snapshot(freshClientId);
        expect(after).toEqual(before); expect(after.account).toBeNull();
        expect(after.client).toMatchObject({ hasPortalAccess: false, portalUserId: null, version: 0 });
        expect(await db.clientPortalUser.count({ where: { email: masked } })).toBe(0);
      });

    it('OLUMSUZ: büro listesinden OKUNAN maskeli e-posta ile kapalı hesap yeniden açılamaz; hesap kapalı, e-posta ve parola eski değerinde kalır', async () => {
      // Pencerenin gerçek kaynağı: GET /clients satırı (e-posta maskeli gelir).
      const list = await server().get('/clients').set('x-test-user-id', partner).expect(200);
      const row = list.body.data.find((c: { id: string }) => c.id === clientId);
      expect(row.email).toMatch(/\*{3,}/); expect(row.email).not.toBe(email);
      await office('post', '/portal/admin/disable-user', partner, { clientId }).expect(201);
      const before = await snapshot();
      expect(before.account?.isActive).toBe(false);
      const denied = await create(row.email, partner, clientId).expect(400);
      expectMaskRejection(denied.body, row.email);
      expect(await snapshot()).toEqual(before);
      expect((await db.clientPortalUser.findUniqueOrThrow({ where: { clientId } })).email).toBe(email);
      await login().expect(401);
    });

    it('OLUMLU: geçerli e-posta ile hesap açılır, adres aynen yazılır ve o adresle giriş yapılır', async () => {
      await create(freshEmail).expect(201);
      const state = await snapshot(freshClientId);
      expect(state.account?.isActive).toBe(true); expect(state.client?.hasPortalAccess).toBe(true);
      expect((await db.clientPortalUser.findUniqueOrThrow({ where: { clientId: freshClientId } })).email).toBe(freshEmail);
      await login(freshEmail, MINIMAL).expect(201);
    });

    it('OLUMLU: kapalı hesap geçerli (maskesiz) e-posta ile yeniden açılır', async () => {
      await office('post', '/portal/admin/disable-user', partner, { clientId }).expect(201);
      await create(email, partner, clientId).expect(201);
      expect((await snapshot()).account?.isActive).toBe(true);
      await login(email, MINIMAL).expect(201);
    });

    it.each([['tek yıldız', 'a*b'], ['iki yıldız', 'a**b']])('KARŞI ÖRNEK: yerel kısmında %s bulunan adres maske sayılmaz (kalıp en az üç ardışık yıldız)', async (_label, local) => {
      const address = `${local}.${randomUUID()}@portal-pr8.test`;
      await create(address).expect(201);
      expect((await db.clientPortalUser.findUniqueOrThrow({ where: { clientId: freshClientId } })).email).toBe(address);
    });

    it('yetki sırası korunur: yetkisiz aktör maskeli e-postayla da 403 görür (maske iletisini değil); başka kiracı 404', async () => {
      const before = await snapshot(freshClientId);
      const denied = await create(MASKED_LIST, ordinary).expect(403);
      expect(denied.body.reasonCode).toBeUndefined();
      const other = await db.user.create({ data: { tenantId: foreign, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'PR8 yabanci' } });
      await db.lawyer.create({ data: { tenantId: foreign, userId: other.id, name: 'Sentetik', surname: 'PR8 Yabanci', lawyerRank: 'PARTNER' } });
      await expect(portal.createPortalUser(freshClientId, MASKED_LIST, MINIMAL, foreign, { userId: other.id })).rejects.toMatchObject({ status: 404 });
      expect(await snapshot(freshClientId)).toEqual(before);
    });

    it('servis doğrudan çağrıldığında da kural geçerlidir (yetkisiz → 403, yetkili + maskeli → 400)', async () => {
      const before = await snapshot(freshClientId);
      await expect(portal.createPortalUser(freshClientId, MASKED_LIST, MINIMAL, tenant, { userId: ordinary })).rejects.toMatchObject({ status: 403 });
      await expect(portal.createPortalUser(freshClientId, MASKED_LIST, MINIMAL, tenant, { userId: partner })).rejects.toMatchObject({
        status: 400, response: { reasonCode: 'CLIENT_MASKED_VALUE_REJECTED', fields: ['email'] },
      });
      expect(await snapshot(freshClientId)).toEqual(before);
    });
  });
});
