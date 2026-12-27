/**
 * Owner kararı 27.12.2026, soru 5 (B) — görev açma izninin KISITLI kurulumda verilmesi ve uygulanması.
 *
 * Gerçek AppModule + HTTP ve belgeli haklarla kurulmuş gerçek PostgreSQL rolü:
 *  1. Politikanın bugünkü hakları izin yazmaya yetmez: istek açık 403 alır, satır kalmaz, görev açma kapalı kalır (güvenli taraf).
 *  2. Yalnız `F03_PENDING_DB_WRITE_RIGHTS` hakkı eklenince yönetici izni verir ve geri alır; kişi ona göre dosyaya görev açar.
 *  3. Eklenen hak dardır: rol izin satırını silemez, sahibini / anahtarını / etkisini değiştiremez.
 *  4. Büro geneli görünüm izinleri bu kurulumda hakla da yazılamaz.
 * Bütün veri sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as request from 'supertest';
import { f03TestRole } from '../../../common/__tests__/f03-test-role';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 görev açma izni testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const KEY = 'office.case_tasks.create';

describeDb('F03 kısıtlı profil — dosyaya bağlı görev açma izni', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  let app: INestApplication;
  let restricted: PrismaClient;
  let tenantId: string;
  let caseId: string;
  let admin: Person;
  let lawyer: Person;
  type Person = { userId: string; lawyerId: string; token: string };

  async function person(name: string, role: 'ADMIN' | 'USER', password: string): Promise<Person> {
    const email = `${name}-${f03.suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId, email, name: 'Sentetik', surname: name, role, passwordHash: await bcrypt.hash(password, 4) } });
    const card = await db.lawyer.create({ data: { tenantId, userId: user.id, name: 'Sentetik', surname: name, email } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: card.id } });
    const login = await request(app.getHttpServer()).post('/api/auth/login').send({ email, password, tenantSlug: `izin-${f03.suffix}` }).expect(201);
    return { userId: user.id, lawyerId: card.id, token: login.body.token };
  }
  const post = (who: Person, path: string, body: object) => request(app.getHttpServer()).post(`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
  const allow = (key: string = KEY) => post(admin, '/office/view-all-permissions', { personType: 'lawyer', personId: lawyer.lawyerId, key, effect: 'ALLOW' });
  const revoke = () => post(admin, '/office/view-all-permissions/revoke', { personType: 'lawyer', personId: lawyer.lawyerId, key: KEY });
  const open = () => post(lawyer, '/tasks', { title: 'Sentetik bağlı görev', caseId });
  const grants = () => db.permissionGrant.count({ where: { tenantId } });

  beforeAll(async () => {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
    await f03.create();
    await f03.install();
    Object.assign(process.env, { DATABASE_URL: f03.url, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1', JWT_SECRET: randomUUID() + randomUUID() });
    restricted = new PrismaClient({ datasources: { db: { url: f03.url } } });
    const { AppModule } = await import('../../../app.module');
    const { PrismaService } = await import('../../../prisma/prisma.service');
    Logger.overrideLogger(false);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(restricted).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `izin-${f03.suffix}` } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `IZIN-${f03.suffix}`, type: 'GENERAL_EXECUTION' } })).id;
    const password = randomUUID();
    admin = await person('yonetici', 'ADMIN', password);
    lawyer = await person('avukat', 'USER', password);
  });

  afterAll(async () => {
    try {
      await app?.close();
      await restricted?.$disconnect();
      const own = { where: { tenantId } };
      await db.taskHistoryEvent.deleteMany(own);
      await db.permissionGrant.deleteMany(own);
      await db.auditLog.deleteMany(own);
      await db.errorLog.deleteMany(own);
      await db.task.deleteMany(own);
      await db.case.deleteMany(own);
      await db.lawyer.deleteMany(own);
      await db.user.deleteMany(own);
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await f03.drop();
      await db.$disconnect();
    }
  });

  it('ek hak kurulmadan: izin yazılamaz (açık 403, satır yok) ve kimse, yönetici dahil, dosyaya görev açamaz', async () => {
    const refused = await allow();
    expect([refused.status, refused.body.code]).toEqual([403, 'F03_ROLE_DENIED']);
    expect(await grants()).toBe(0);
    for (const who of [lawyer, admin]) {
      const task = await post(who, '/tasks', { title: 'Sentetik bağlı görev', caseId });
      expect([task.status, task.body.code]).toEqual([403, 'CASE_TASK_CREATE_NOT_ALLOWED']);
    }
    expect((await post(lawyer, '/tasks', { title: 'Sentetik dosyasız görev' })).status).toBe(201);
    expect(await db.task.count({ where: { tenantId, caseId } })).toBe(0);
  });

  describe('belgelenen ek hak kurulunca', () => {
    beforeAll(() => f03.grantPending());

    it('yönetici izni verir, kişi dosyaya görev açar; geri alınca yeniden kapanır; iki işlem de denetim izindedir', async () => {
      const given = await allow();
      expect({ status: given.status, body: given.status === 201 ? undefined : given.body }).toEqual({ status: 201, body: undefined });
      expect((await open()).status).toBe(201);
      const taken = await revoke();
      expect({ status: taken.status, revoked: taken.body.revoked }).toEqual({ status: 201, revoked: 1 });
      expect([(await open()).body.code, await db.task.count({ where: { tenantId, caseId } })]).toEqual(['CASE_TASK_CREATE_NOT_ALLOWED', 1]);
      expect(await db.auditLog.count({ where: { tenantId, userId: admin.userId, entityType: 'PERMISSION_GRANT' } })).toBe(2);
    });

    it('yönetici olmayan veremez; büro geneli görünüm izinleri bu kurulumda kapalı kalır', async () => {
      const before = await grants();
      const own = await post(lawyer, '/office/view-all-permissions', { personType: 'lawyer', personId: lawyer.lawyerId, key: KEY, effect: 'ALLOW' });
      expect([own.status, own.body.code]).toEqual([403, 'WORK_SCOPE_ADMIN_REQUIRED']);
      for (const key of ['office.tasks.view_all', 'office.expenses.view_all', 'office.cases.view_all']) {
        const response = await allow(key);
        expect([response.status, response.body.code]).toEqual([403, 'F03_READ_ONLY']);
      }
      expect(await grants()).toBe(before);
    });

    it('hak dardır: rol izin satırını silemez, sahibini, anahtarını ya da etkisini değiştiremez', async () => {
      for (const sql of [
        'DELETE FROM "PermissionGrant" WHERE false', 'UPDATE "PermissionGrant" SET "subjectUserId" = \'x\' WHERE false',
        'UPDATE "PermissionGrant" SET "permissionKey" = \'x\' WHERE false', 'UPDATE "PermissionGrant" SET "effect" = \'ALLOW\' WHERE false',
        'UPDATE "PermissionGrant" SET "validFrom" = now() WHERE false',
      ]) await expect(restricted.$executeRawUnsafe(sql)).rejects.toThrow(/42501|permission denied/);
    });
  });
});
