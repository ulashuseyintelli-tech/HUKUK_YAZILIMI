/**
 * Kısıtlı kurulumda dekont bölümü (owner kararı 27.12.2026, soru 8-A): gerçek AppModule, gerçek HTTP ve yalnız belgeli hakları taşıyan
 * gerçek PostgreSQL rolü. Yazım kapalı kalır, kapı açılmaz; liste ucu bunu nedeniyle söyler. Bütün veri sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as request from 'supertest';
import { f03TestRole } from '../../../common/__tests__/f03-test-role';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Dekont kısıtlı rol testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('Kısıtlı kurulumda dosya dekontu (8-A)', () => {
  jest.setTimeout(120_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hy-dekont-f03-')));
  let app: INestApplication;
  let restricted: PrismaClient;
  let token: string;
  let tenantId: string;
  let caseId: string;
  let documentId: string;
  const call = (method: 'get' | 'post', path: string) => request(app.getHttpServer())[method](`/api/cases/${caseId}/receipts${path}`).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
    await f03.create();
    await f03.install();
    Object.assign(process.env, { DATABASE_URL: f03.url, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1', JWT_SECRET: randomUUID() + randomUUID(), HUKUK_DATA_ROOT: root });
    restricted = new PrismaClient({ datasources: { db: { url: f03.url } } });
    // Profil içe aktarma anında okunur; uygulama bu yüzden ortam kurulduktan SONRA yüklenir.
    const { AppModule } = await import('../../../app.module');
    const { PrismaService } = await import('../../../prisma/prisma.service');
    Logger.overrideLogger(false);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(restricted).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');

    const password = randomUUID();
    const email = `dekont-${f03.suffix}@example.test`;
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `dekont-${f03.suffix}` } })).id;
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } })).id;
    const client = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Müvekkil', displayName: 'Sentetik Müvekkil' } });
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `DK-${f03.suffix}`, type: 'GENERAL_EXECUTION', caseClients: { create: { clientId: client.id } } } })).id;
    const user = await db.user.create({ data: { tenantId, email, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN', passwordHash: await bcrypt.hash(password, 4) } });
    const lawyer = await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name: 'Sentetik', surname: 'Yönetici', lawyerRank: 'PARTNER', email } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    documentId = (await db.caseDocument.create({ data: { caseId, documentType: 'OTHER', title: 'Sentetik gizli başlık', metadata: { kind: 'OFFICE_RECEIPT', clientId: client.id } } })).id;
    token = (await request(app.getHttpServer()).post('/api/auth/login').send({ email, password, tenantSlug: `dekont-${f03.suffix}` }).expect(201)).body.token;
  });

  afterAll(async () => {
    try {
      await app?.close();
      await restricted?.$disconnect();
      const own = { where: { tenantId } };
      await db.auditLog.deleteMany(own);
      await db.errorLog.deleteMany(own);
      await db.case.deleteMany(own);
      await db.client.deleteMany(own);
      await db.lawyer.deleteMany(own);
      await db.user.deleteMany(own);
      await db.office.deleteMany(own);
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await f03.drop();
      await db.$disconnect();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('düzenek: rolün dosya evrakını okuma ve yazma hakkı yoktur', async () => {
    await expect(restricted.caseDocument.findFirst()).rejects.toThrow(/42501|permission denied/);
    await expect(restricted.caseDocument.create({ data: { caseId, documentType: 'OTHER', title: 'x' } })).rejects.toThrow(/42501|permission denied/);
  });

  it('liste 200 döner, yüklemenin neden kapalı olduğunu söyler ve kayıtlı evraktan söz etmez', async () => {
    const res = await call('get', '');
    expect([res.status, res.body.canUpload, res.body.receipts, res.body.clients]).toEqual([200, false, [], []]);
    expect(res.body.notice).toMatch(/Bu kurulumda dosyaya dekont yüklenemez/);
    expect(JSON.stringify(res.body)).not.toContain('Sentetik gizli');
  });

  it('yükleme ve içerik 403 F03_READ_ONLY alır; kayıt, denetim satırı ve dosya oluşmaz', async () => {
    const upload = await call('post', '').attach('file', Buffer.from('%PDF-1.4 sentetik'), { filename: 'a.pdf', contentType: 'application/pdf' });
    const content = await call('get', `/${documentId}/content`);
    for (const res of [upload, content]) expect([res.status, res.body.code]).toEqual([403, 'F03_READ_ONLY']);
    expect(await db.caseDocument.count({ where: { caseId } })).toBe(1);
    expect(await db.auditLog.count({ where: { tenantId, action: 'CASE_RECEIPT_UPLOADED' } })).toBe(0);
    expect(existsSync(join(root, 'case-documents'))).toBe(false);
  });
});
