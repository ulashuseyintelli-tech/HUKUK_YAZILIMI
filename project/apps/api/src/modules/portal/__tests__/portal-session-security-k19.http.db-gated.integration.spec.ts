/**
 * F09 K19 — portal çıkışı oturumu SUNUCUDA da kapatır; parola değiştirmede deneme sınırı vardır.
 * Gerçek HTTP + gerçek JWT + gerçek `PortalAuthGuard` + gerçek, tek kullanımlık PostgreSQL. Bütün veri sentetiktir.
 *
 * Kabul ölçütü (karar metni) → bu dosyadaki karşılığı:
 *  - "Çıkış sonrası eski belirteçle istek reddedilir" → [1];
 *  - "değiştirmede sınır aşılınca ret gelir, tek hatalı denemede meşru kullanıcı kilitlenmez" → [2];
 *  - "sınır süreç belleğine bağlıysa çok örnekli kurulum notu yazılır" → not `portal-password-change-limit.ts` başındadır;
 *    notun doğru olduğu [2] sonunda ölçülür (ikinci örnek ayrı sayar).
 */
// Giriş / sıfırlama hız sınırları bu kabulün dışındadır (kendi testleri var); süreç ömürlü zamanlayıcıları kurulmaz.
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import { randomUUID } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditService } from '../../audit/audit.service';
import { CredentialRecoveryRateLimitGuard } from '../../auth/guards/credential-recovery-rate-limit.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PortalLoginRateLimitGuard } from '../../auth/guards/login-rate-limit.guard';
import { ClientFinancialDisclosurePortalService } from '../client-financial-disclosure-portal.service';
import { PortalAuthGuard } from '../portal-auth.guard';
import { PortalController } from '../portal.controller';
import { PortalService } from '../portal.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F09 K19 HTTP kabulü tek kullanımlık TEST_DATABASE_URL ister; SKIP kabul değildir');
const dbDescribe = url ? describe : describe.skip;

const PASSWORD = 'SentetikK19Parola1!';
const WRONG = 'SentetikK19Yanlis1!';
const NEW_PASSWORD = 'SentetikK19Yeni1!';
const LIMIT = 10;
const BLOCK_SECONDS = 300;
const realNow = Date.now.bind(Date);
type Account = { tenantId: string; clientId: string; portalId: string; email: string };

dbDescribe('F09 K19 — portal oturum ve parola güvenliği (gerçek HTTP, JWT, PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaService;
  let app: INestApplication;
  let portal: PortalService;
  const tenants: string[] = [];
  let own: Account;
  let neighbour: Account;
  let foreign: Account;

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
    const audit = new AuditService(db);
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: 'sentetik-k19-test-imza-anahtari', signOptions: { expiresIn: '7d' } })],
      controllers: [PortalController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ClientFinancialDisclosurePortalService, useValue: {} },
        {
          provide: PortalService, inject: [JwtService],
          useFactory: (jwt: JwtService) => new PortalService(db, jwt, audit, {} as any, new ConfigService({}), { send: jest.fn() } as any),
        },
        PortalAuthGuard,
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => false })
      .overrideGuard(PortalLoginRateLimitGuard).useValue({ canActivate: () => true })
      .overrideGuard(CredentialRecoveryRateLimitGuard).useValue({ canActivate: () => true }).compile();
    portal = module.get(PortalService);
    app = module.createNestApplication(); app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init(); await app.listen(0, '127.0.0.1');
  });

  const account = async (tenantId: string): Promise<Account> => {
    const email = `${randomUUID()}@portal-k19.test`;
    const clientId = (await db.client.create({ data: { tenantId, type: 'PERSON', displayName: 'Sentetik K19', hasPortalAccess: true } })).id;
    const portalId = (await db.clientPortalUser.create({ data: { clientId, email, passwordHash: await bcrypt.hash(PASSWORD, 4) } })).id;
    await db.client.update({ where: { id: clientId }, data: { portalUserId: portalId } });
    return { tenantId, clientId, portalId, email };
  };
  const tenant = async () => {
    const id = `portal-k19-test-${randomUUID()}`;
    tenants.push(id);
    return (await db.tenant.create({ data: { id, slug: id, name: 'Sentetik K19' } })).id;
  };
  // Her test yeni hesap kullanır: deneme sayacı hesap başına olduğu için testler birbirini etkilemez.
  beforeEach(async () => {
    const tenantId = await tenant();
    own = await account(tenantId); neighbour = await account(tenantId); foreign = await account(await tenant());
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.clientPortalUser.deleteMany({ where: { client: { tenantId: { in: tenants } } } });
    await db.client.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await app?.close(); await db?.$disconnect();
  });

  const server = () => http(app.getHttpServer());
  const as = (request: http.Test, token?: string) => (token ? request.set('authorization', `Bearer ${token}`) : request);
  const login = async (who: Account, password = PASSWORD) =>
    (await server().post('/portal/login').send({ email: who.email, password }).expect(201)).body.token as string;
  const get = (path: string, token?: string) => as(server().get(path), token);
  const logout = (token?: string, body: object = {}) => as(server().post('/portal/logout'), token).send(body);
  const change = (token: string, oldPassword: string, newPassword = NEW_PASSWORD) =>
    as(server().post('/portal/change-password'), token).send({ oldPassword, newPassword });
  const row = (who: Account) => db.clientPortalUser.findUniqueOrThrow({ where: { id: who.portalId } });
  const audits = (who: Account) => db.auditLog.findMany({
    where: { tenantId: who.tenantId }, orderBy: { createdAt: 'asc' }, select: { action: true, entityType: true, entityId: true, userId: true },
  });
  const alive = async (token: string) => (await get('/portal/cases', token)).status === 200;

  describe('[1] çıkış sunucuda', () => {
    it('çıkış sonrası eski belirteç bütün korumalı uçlarda, geçersiz belirteçle aynı 401i alır; yeni giriş çalışır', async () => {
      const token = await login(own);
      const paths = ['/portal/cases', '/portal/notifications', '/portal/notifications/unread-count', '/portal/documents', '/portal/messages', '/portal/messages/unread-count', '/portal/poas'];
      for (const path of paths) await get(path, token).expect(200);
      expect((await logout(token).expect(201)).body).toEqual({ success: true });

      const garbage = (await get('/portal/cases', 'sentetik.gecersiz.belirtec').expect(401)).body;
      for (const path of paths) expect((await get(path, token).expect(401)).body).toEqual(garbage);
      const before = await row(own);
      expect((await as(server().post('/portal/messages'), token).send({ content: 'Sentetik' }).expect(401)).body).toEqual(garbage);
      expect((await change(token, PASSWORD).expect(401)).body).toEqual(garbage);
      expect((await logout(token).expect(401)).body).toEqual(garbage);
      expect(await row(own)).toEqual(before);
      expect(await db.portalMessage.count({ where: { clientId: own.clientId } })).toBe(0);

      expect(await alive(await login(own))).toBe(true);
    });

    it('hesabın öteki cihazdaki oturumu da kapanır; komşu müvekkilin ve başka büronun oturumu etkilenmez', async () => {
      const [here, otherDevice, next, abroad] = [await login(own), await login(own), await login(neighbour), await login(foreign)];
      await logout(here).expect(201);
      expect(await alive(otherDevice)).toBe(false);
      expect(await alive(next)).toBe(true);
      expect(await alive(abroad)).toBe(true);
    });

    it('yalnız oturum sürümü değişir (parola, erişim, sıfırlama bağlantısı, giriş kaydı aynı); tek denetim izi yazılır', async () => {
      await db.clientPortalUser.update({ where: { id: own.portalId }, data: { resetToken: 'sentetik-ozet', resetTokenExp: new Date(Date.now() + 3_600_000) } });
      const token = await login(own);
      const before = await row(own);
      const client = await db.client.findUniqueOrThrow({ where: { id: own.clientId } });
      await logout(token).expect(201);
      expect(await row(own)).toEqual({ ...before, tokenVersion: before.tokenVersion + 1, updatedAt: expect.any(Date) });
      expect(await db.client.findUniqueOrThrow({ where: { id: own.clientId } })).toEqual(client);
      expect(await audits(own)).toEqual([{ action: 'PORTAL_LOGOUT', entityType: 'CLIENT_PORTAL_USER', entityId: own.portalId, userId: null }]);
    });

    it('istemci başka hesabı kapatamaz: gövdedeki kimlik dikkate alınmaz', async () => {
      const [token, next] = [await login(own), await login(neighbour)];
      await logout(token, { id: neighbour.portalId, sub: neighbour.portalId, tokenVersion: 0 }).expect(201);
      expect(await alive(token)).toBe(false);
      expect(await alive(next)).toBe(true);
    });

    it('eşzamanlı çıkışlar tek artış ve tek iz yazar', async () => {
      const token = await login(own);
      const statuses = (await Promise.all(Array.from({ length: 6 }, () => logout(token)))).map(res => res.status);
      expect(statuses).toContain(201);
      expect(statuses.filter(status => status !== 201 && status !== 401)).toEqual([]);
      expect((await row(own)).tokenVersion).toBe(1);
      expect(await audits(own)).toHaveLength(1);

      // HTTP istekleri kapıda sıraya girebilir; altısı da kapıyı aynı sürümle geçmişse sonuç yine tektir.
      const next = await login(foreign);
      await Promise.all(Array.from({ length: 6 }, () => portal.logout({ id: foreign.portalId, tenantId: foreign.tenantId, tokenVersion: 0 })));
      expect((await row(foreign)).tokenVersion).toBe(1);
      expect(await audits(foreign)).toHaveLength(1);
      expect(await alive(next)).toBe(false);
    });

    it('geciken çıkış isteği, parola değişikliğinden sonra açılmış oturumu düşürmez', async () => {
      const token = await login(own);
      const { tokenVersion } = await row(own);
      await change(token, PASSWORD).expect(201);
      const fresh = await login(own, NEW_PASSWORD);
      await portal.logout({ id: own.portalId, tenantId: own.tenantId, tokenVersion });
      expect(await alive(fresh)).toBe(true);
      expect((await audits(own)).map(audit => audit.action)).toEqual(['PORTAL_PASSWORD_CHANGED']);
    });

    it('belirteçsiz, geçersiz ve kapatılmış hesabın belirteciyle çıkış 401 alır; satır değişmez', async () => {
      const token = await login(own);
      await db.clientPortalUser.update({ where: { id: own.portalId }, data: { isActive: false } });
      const before = await row(own);
      for (const sent of [undefined, 'sentetik.gecersiz.belirtec', token]) await logout(sent).expect(401);
      expect(await row(own)).toEqual(before);
      expect(await audits(own)).toEqual([]);
    });
  });

  describe('[2] parola değiştirmede deneme sınırı', () => {
    const wrong = async (token: string, times: number) => {
      for (let i = 0; i < times; i++) expect((await change(token, WRONG).expect(401)).body.message).toBe('Mevcut şifre yanlış');
    };
    /** Sunucu saatini ileri alır, ilerlemeler birikir (belirteç ömrü 7 gün; oturum geçerli kalır). */
    let ahead = 0;
    const advance = (seconds: number) => { ahead += seconds * 1000; jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead); };
    beforeEach(() => { ahead = 0; });

    it('tek hatalı deneme meşru kullanıcıyı kilitlemez: hemen ardından doğru parola kabul edilir', async () => {
      const token = await login(own);
      await wrong(token, 1);
      await change(token, PASSWORD).expect(201);
      expect(await alive(await login(own, NEW_PASSWORD))).toBe(true);
    });

    it('sınırın altında kalan denemeler doğru parolayla sıfırlanır', async () => {
      await wrong(await login(own), LIMIT - 1);
      await change(await login(own), PASSWORD).expect(201);
      const token = await login(own, NEW_PASSWORD);
      await wrong(token, LIMIT - 1);
      await change(token, NEW_PASSWORD, PASSWORD).expect(201);
    });

    it('sınır aşılınca 429: neden ve bekleme süresi yazar, doğru parola da denenmez; parola, oturum ve giriş etkilenmez', async () => {
      const token = await login(own);
      const compare = jest.spyOn(bcrypt, 'compare');
      await wrong(token, LIMIT);
      expect(compare).toHaveBeenCalledTimes(LIMIT); // olumlu kontrol: sayım servisin gerçek karşılaştırmasını görüyor
      const before = await row(own);
      for (const password of [WRONG, PASSWORD]) {
        const denied = await change(token, password).expect(429);
        expect(denied.body).toEqual({ statusCode: 429, message: 'Mevcut şifre çok fazla kez yanlış girildi. 5 dakika sonra tekrar deneyin.', retryAfter: expect.any(Number) });
        expect(denied.body.retryAfter).toBeGreaterThan(BLOCK_SECONDS - 60);
        expect(denied.body.retryAfter).toBeLessThanOrEqual(BLOCK_SECONDS);
      }
      expect(compare).toHaveBeenCalledTimes(LIMIT); // reddedilen iki istek parolayı denemedi
      expect(await row(own)).toEqual(before);
      expect(await audits(own)).toEqual([]);
      expect(await alive(token)).toBe(true);
      expect(await alive(await login(own))).toBe(true); // hesap kilidi değildir
    });

    it('süre dolunca doğru parola kabul edilir', async () => {
      const token = await login(own);
      await wrong(token, LIMIT);
      await change(token, PASSWORD).expect(429);
      advance(BLOCK_SECONDS + 1);
      await change(token, PASSWORD).expect(201);
    });

    it('denemeleri dakikalara yaymak sınırı aşmaz; beş dakikalık aradan sonra sayaç baştan başlar', async () => {
      const token = await login(own);
      await wrong(token, LIMIT - 1);
      advance(61);
      await wrong(token, 1);
      await change(token, WRONG).expect(429);

      const other = await login(neighbour);
      await wrong(other, LIMIT - 1);
      advance(BLOCK_SECONDS + 1);
      await wrong(other, 2);
      await change(other, PASSWORD).expect(201);
    });

    it('eşzamanlı istekler sınırı aşamaz: karşılaştırmaya en çok on deneme ulaşır', async () => {
      const token = await login(own);
      const compare = jest.spyOn(bcrypt, 'compare');
      const statuses = (await Promise.all(Array.from({ length: 30 }, () => change(token, WRONG)))).map(res => res.status);
      expect(statuses.filter(status => status === 401)).toHaveLength(LIMIT);
      expect(statuses.filter(status => status === 429)).toHaveLength(30 - LIMIT);
      expect(compare).toHaveBeenCalledTimes(LIMIT);
    });

    it('sınır hesap başınadır: aynı hesabın öteki oturumu da sayılır, komşu müvekkil etkilenmez', async () => {
      const [here, otherDevice, next] = [await login(own), await login(own), await login(neighbour)];
      await wrong(here, LIMIT);
      await change(otherDevice, PASSWORD).expect(429);
      await change(next, PASSWORD).expect(201);
    });

    it('kurala uymayan yeni şifre deneme sayılmaz (mevcut parola denenmemiştir)', async () => {
      const token = await login(own);
      for (let i = 0; i < LIMIT + 2; i++) await change(token, WRONG, 'kisa').expect(400);
      await change(token, PASSWORD).expect(201);
    });

    it('sayaç süreç belleğindedir: ikinci API örneği ayrı sayar (çok örnekli kurulum notu)', () => {
      const instance = () => {
        let loaded!: typeof import('../portal-password-change-limit');
        jest.isolateModules(() => { loaded = require('../portal-password-change-limit'); });
        return loaded;
      };
      const [first, second] = [instance(), instance()];
      for (let i = 0; i < LIMIT; i++) first.takePasswordChangeAttempt('sentetik-hesap');
      expect(() => first.takePasswordChangeAttempt('sentetik-hesap')).toThrow();
      expect(() => second.takePasswordChangeAttempt('sentetik-hesap')).not.toThrow();
    });
  });
});
