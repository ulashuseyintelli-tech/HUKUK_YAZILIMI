/**
 * F08 R03 PR-11 (§3.16 / §7.13) — müvekkil okumalarında iç içe vekâlet satırı iç dosya yolu taşımaz.
 * GET /clients, GET /clients?search= ve GET /clients/:id: `powerOfAttorneys[*].filePath` anahtarı HİÇ yoktur,
 * yerine `hasFile` döner; diğer iş alanları (dosya boyutu / türü, noter, durum) aynen kalır.
 * Gerçek HTTP + gerçek PostgreSQL; veri sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No external renderer in client read acceptance'); } }));
import { randomUUID } from 'node:crypto';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClientController } from '../client.controller';
import { ClientService } from '../client.service';
import { AuditService } from '../../audit/audit.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F08 client read POA projection requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('F08 R03 PR-11 — müvekkil okumalarında vekâlet satırı iç dosya yolu taşımaz (gerçek HTTP + PostgreSQL)', () => {
  let db: PrismaService, app: INestApplication;
  let tenant: string, clientId: string, actorUserId: string, withFileId: string, withoutFileId: string;
  const internalPath = 'storage/synthetic-internal/poa/sentetik-vekalet.pdf';

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } }); await db.$connect();
    const module = await Test.createTestingModule({ controllers: [ClientController], providers: [
      { provide: ClientService, useFactory: () => new ClientService(db, new AuditService(db), {} as any) },
      { provide: ClientIntakeLinkService, useValue: {} },
    ] }).overrideGuard(JwtAuthGuard).useValue({ async canActivate(context: any) {
      const req = context.switchToHttp().getRequest();
      const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user) throw new UnauthorizedException();
      req.user = user; return true;
    } }).compile();
    app = module.createNestApplication();
    await app.init(); await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    tenant = `f08-poa-read-test-${randomUUID()}`;
    await db.tenant.create({ data: { id: tenant, slug: tenant, name: 'Sentetik vekalet okuma burosu' } });
    clientId = (await db.client.create({ data: { tenantId: tenant, type: 'INDIVIDUAL', name: 'Sentetik Müvekkil',
      firstName: 'Sentetik', lastName: 'Müvekkil' } })).id;
    const caseId = (await db.case.create({ data: { tenantId: tenant, clientId, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    const user = await db.user.create({ data: { tenantId: tenant, role: 'USER', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Avukat' } });
    const lawyer = await db.lawyer.create({ data: { tenantId: tenant, userId: user.id, name: 'Sentetik', surname: 'Avukat', lawyerRank: 'LAWYER' } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    actorUserId = user.id;
    withFileId = (await db.clientPowerOfAttorney.create({ data: { tenantId: tenant, clientId, notaryName: 'Sentetik Noter',
      journalNo: 'S-1', filePath: internalPath, fileSize: 1234, mimeType: 'application/pdf' } })).id;
    withoutFileId = (await db.clientPowerOfAttorney.create({ data: { tenantId: tenant, clientId, notaryName: 'Sentetik Noter',
      journalNo: 'S-2' } })).id;
  });
  afterEach(async () => {
    if (!tenant) return;
    await db.taskHistoryEvent.deleteMany({ where: { tenantId: tenant } });
    await db.tenant.delete({ where: { id: tenant } });
  });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  const get = (path: string) => http(app.getHttpServer()).get(path).set('x-test-user-id', actorUserId);

  it.each([
    ['GET /clients', '/clients', true],
    ['GET /clients?search=', '/clients?search=Sentetik', true],
    ['GET /clients/:id', '', false],
  ] as const)('%s: filePath anahtarı yok, hasFile doğru, diğer iş alanları yerinde', async (_label, path, isList) => {
    const body = (await get(isList ? path : `/clients/${clientId}`).expect(200)).body.data;
    const row = isList ? body.find((c: any) => c.id === clientId) : body;
    expect(row).toBeDefined();
    const poas: any[] = row.powerOfAttorneys;
    expect(poas).toHaveLength(2);
    for (const poa of poas) expect(Object.keys(poa)).not.toContain('filePath');
    const withFile = poas.find(p => p.id === withFileId);
    const withoutFile = poas.find(p => p.id === withoutFileId);
    expect(withFile).toMatchObject({ hasFile: true, fileSize: 1234, mimeType: 'application/pdf', notaryName: 'Sentetik Noter', journalNo: 'S-1', status: 'ACTIVE' });
    expect(withoutFile).toMatchObject({ hasFile: false, journalNo: 'S-2', status: 'ACTIVE' });
    expect(JSON.stringify(body)).not.toContain(internalPath);
    expect(JSON.stringify(body)).not.toContain('filePath');
    // Yanıt projeksiyonu kalıcı veriyi değiştirmez.
    expect((await db.clientPowerOfAttorney.findUniqueOrThrow({ where: { id: withFileId } })).filePath).toBe(internalPath);
  });

  it('PUT /clients/:id yanıtı (yazma dönüşü): filePath anahtarı yok, hasFile doğru', async () => {
    await db.user.update({ where: { id: actorUserId }, data: { role: 'ADMIN' } });
    const version = (await db.client.findUniqueOrThrow({ where: { id: clientId } })).version;
    const res = await http(app.getHttpServer()).put(`/clients/${clientId}`).set('x-test-user-id', actorUserId)
      .send({ taxOffice: 'Sentetik Vergi Dairesi', expectedVersion: version });
    expect(res.status).toBe(200);
    expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).taxOffice).toBe('Sentetik Vergi Dairesi');
    const poas: any[] = (res.body.data ?? res.body).powerOfAttorneys;
    expect(poas).toHaveLength(2);
    for (const poa of poas) expect(Object.keys(poa)).not.toContain('filePath');
    expect(poas.find(p => p.id === withFileId)).toMatchObject({ hasFile: true, journalNo: 'S-1' });
    expect(poas.find(p => p.id === withoutFileId)).toMatchObject({ hasFile: false, journalNo: 'S-2' });
    expect(JSON.stringify(res.body)).not.toContain(internalPath);
    expect((await db.clientPowerOfAttorney.findUniqueOrThrow({ where: { id: withFileId } })).filePath).toBe(internalPath);
  });
});
