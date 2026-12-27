jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No external renderer in masked write acceptance'); } }));
/**
 * F08 R03 PR-9 (§3.17) — maskeli değer kaynağı ezemez: gerçek HTTP + PostgreSQL.
 *
 * Ölçülen kusur: iç liste yanıtı telefon / e-posta / kimliği maskeli döndürür; bu satırı olduğu
 * gibi geri yazan istemci (sihirbazdaki müvekkil penceresi) kimliksiz müvekkilde maskeli değeri
 * 200 ile kaynağa yazıyordu. Bu test liste satırını gerçekten okuyup geri yazar.
 *
 * Yetki, nesne kapsamı ve sürüm kapıları değişmez. Veri sentetiktir; canlı kabul iddiası taşımaz.
 */
import { randomUUID } from 'node:crypto';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClientController } from '../client.controller';
import { ClientService } from '../client.service';
import { AuditService } from '../../audit/audit.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F08 PR-9 masked write acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('F08 PR-9 — maskeli müvekkil yazımı reddedilir (gerçek HTTP / PostgreSQL)', () => {
  let db: PrismaService, app: INestApplication;
  let tenant: string, clientId: string, adminId: string;
  const phone = '+905551112233', email = 'synthetic@example.test', passport = 'P7654321';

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
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init(); await app.listen(0, '127.0.0.1');
  });

  beforeEach(async () => {
    tenant = `f08p9-${randomUUID()}`;
    await db.tenant.create({ data: { id: tenant, slug: tenant, name: 'Sentetik F08 PR-9' } });
    // Kimlik numarası (TCKN / VKN) olmayan müvekkil: maskeli telefon / e-posta bugüne kadar bu durumda yazılabiliyordu.
    clientId = (await db.client.create({ data: {
      tenantId: tenant, type: 'INDIVIDUAL', name: 'Sentetik Muvekkil', firstName: 'Sentetik', lastName: 'Muvekkil',
      identityNo: passport, isForeigner: true, email, phone,
      contacts: { create: [{ type: 'EMAIL', value: email }, { type: 'MOBILE', value: phone }] },
    } })).id;
    const caseId = (await db.case.create({ data: { tenantId: tenant, clientId, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    const admin = await db.user.create({ data: { tenantId: tenant, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Yonetici' } });
    const lawyer = await db.lawyer.create({ data: { tenantId: tenant, userId: admin.id, name: 'Sentetik', surname: 'Avukat', lawyerRank: 'PARTNER' } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    adminId = admin.id;
    await grantClientFinance(db, tenant, adminId, clientId); // Mali izin açıkça verilir (owner kararı 27.12.2026, soru 51-B; R06g Y1/Y2).
  });
  afterEach(async () => { jest.restoreAllMocks(); await db.tenant.delete({ where: { id: tenant } }); });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  const source = () => db.client.findUniqueOrThrow({ where: { id: clientId }, include: { contacts: { orderBy: { type: 'asc' } } } });
  const put = (body: Record<string, unknown>) => http(app.getHttpServer()).put(`/clients/${clientId}`).set('x-test-user-id', adminId).send(body);
  const auditCount = () => db.auditLog.count({ where: { tenantId: tenant } });

  it('liste satırını olduğu gibi geri yazan istek 400; kaynak telefon / e-posta / kimlik ve iletişim satırları değişmez', async () => {
    const row = (await http(app.getHttpServer()).get('/clients').set('x-test-user-id', adminId).expect(200)).body.data[0];
    expect(row).toMatchObject({ id: clientId, phone: '+905****33', email: 'sy****@example.test' });
    const before = await source();
    const audits = await auditCount();
    const res = await put({ firstName: row.firstName, lastName: row.lastName, phone: row.phone, email: row.email, identityNo: row.identityNo, expectedVersion: before.version }).expect(400);
    expect(res.body).toMatchObject({ reasonCode: 'CLIENT_MASKED_VALUE_REJECTED' });
    expect(res.body.fields).toEqual(expect.arrayContaining(['phone', 'email', 'identityNo']));
    for (const masked of [row.phone, row.email, row.identityNo]) expect(JSON.stringify(res.body)).not.toContain(masked);
    expect(await source()).toEqual(before);
    expect(await auditCount()).toBe(audits);
  });

  it.each([
    ['phone', { phone: '+905****33' }],
    ['email', { email: 'sy****@example.test' }],
    ['identityNo', { identityNo: 'P76****21' }],
    ['phones[0].value', { phones: [{ type: 'MOBILE', value: '+905****33', isPrimary: true }] }],
    ['emails[0].value', { emails: [{ type: 'EMAIL', value: 'sy****@example.test', isPrimary: true }] }],
  ])('yalnız %s maskeli gelse de 400; kayıt ve sürüm değişmez', async (field, body) => {
    const before = await source();
    const res = await put({ ...body, expectedVersion: before.version }).expect(400);
    expect(res.body).toMatchObject({ reasonCode: 'CLIENT_MASKED_VALUE_REJECTED', fields: [field] });
    expect(await source()).toEqual(before);
  });

  // tckn / vkn: HTTP'de DTO biçim denetimi (yalnız rakam) korumadan önce çalışır; neden kodu taşımaz
  // ama sonuç aynıdır — maskeli kimlik yazılmaz.
  it.each([
    ['tckn', { tckn: '100****46' }],
    ['vkn', { vkn: '123****90' }],
  ])('maskeli %s biçim denetiminde 400; kayıt ve sürüm değişmez', async (_field, body) => {
    const before = await source();
    const audits = await auditCount();
    await put({ ...body, expectedVersion: before.version }).expect(400);
    expect(await source()).toEqual(before);
    expect(await auditCount()).toBe(audits);
  });

  it('denetim gösterimindeki üç yıldızlı e-posta maskesi de 400; kayıt değişmez', async () => {
    const before = await source();
    const res = await put({ email: 's***@example.test', expectedVersion: before.version }).expect(400);
    expect(res.body).toMatchObject({ reasonCode: 'CLIENT_MASKED_VALUE_REJECTED', fields: ['email'] });
    expect(await source()).toEqual(before);
  });

  it('geçerli kullanıcı verisi yazılır: maskesiz telefon, e-posta ve iletişim listeleri 200', async () => {
    const before = await source();
    await put({
      phone: '+905559998877', email: 'yeni@example.test',
      phones: [{ type: 'MOBILE', value: '+905559998877', isPrimary: true }],
      emails: [{ type: 'EMAIL', value: 'yeni@example.test', isPrimary: true }],
      expectedVersion: before.version,
    }).expect(200);
    const after = await source();
    expect(after).toMatchObject({ phone: '+905559998877', email: 'yeni@example.test', identityNo: passport });
    expect(after.contacts.map(contact => contact.value).sort()).toEqual(['+905559998877', 'yeni@example.test']);
    expect(after.version).toBe(before.version + 1);
  });

  it('kimlik alanı gönderilmeyen güncelleme (ayarlar ekranının yolu) kaynağı korur ve yazılır', async () => {
    const before = await source();
    await put({ firstName: 'Guncel', expectedVersion: before.version }).expect(200);
    expect(await source()).toMatchObject({ firstName: 'Guncel', identityNo: passport, phone, email });
  });

  it('yetki ve kapsam kapıları maske denetiminden ÖNCE gelir: kapsam dışı aktör maskeli gövdeyle de 404 alır', async () => {
    const outsider = await db.user.create({ data: { tenantId: tenant, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Disarida' } });
    await db.lawyer.create({ data: { tenantId: tenant, userId: outsider.id, name: 'Sentetik', surname: 'Disarida' } });
    const before = await source();
    await http(app.getHttpServer()).put(`/clients/${clientId}`).set('x-test-user-id', outsider.id)
      .send({ phone: '+905****33', expectedVersion: before.version }).expect(404);
    expect(await source()).toEqual(before);
  });
});
