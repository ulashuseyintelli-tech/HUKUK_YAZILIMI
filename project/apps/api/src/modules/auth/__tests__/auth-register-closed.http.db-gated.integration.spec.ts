import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';

import { PrismaService } from '@/prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuthController } from '../auth.controller';
import { AuthService } from '../auth.service';
import { LoginRateLimitGuard } from '../guards/login-rate-limit.guard';
import { OFFICE_PUBLIC_REGISTRATION_FLAG } from '../guards/public-registration-enabled.guard';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { PasswordResetService } from '../password-reset/password-reset.service';

/**
 * OK-02 (owner kararı Ek 108, 22.10.2026) — anonim büro kaydı ucu varsayılan KAPALI.
 * GERÇEK HTTP + GERÇEK ConfigService (process.env) + GERÇEK AuthService + tek kullanımlık PostgreSQL.
 *
 * - Bayrak tanımsız / "false" → 403; kiracı ve kullanıcı tablolarında satır OLUŞMAZ (toplam sayılar sabit).
 * - Bayrak "true" → mevcut davranış: 201, yeni kiracı + ADMIN kullanıcı + kanonik lookup kataloğu.
 *
 * Kapı: TEST_DATABASE_URL yoksa SKIP; CI'da DB yoksa yüksek sesle düşer (sessiz yeşil yok).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('OK-02 REGISTER-CLOSED DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

describeWithDisposableDb('OK-02 — POST /api/auth/register varsayılan KAPALI (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(120_000);

  let app: INestApplication;
  let prisma: PrismaService;
  const savedFlag = process.env[OFFICE_PUBLIC_REGISTRATION_FLAG];
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];

  const body = (tag: string) => ({
    firmName: `OK02 Sentetik ${tag} ${suffix}`,
    name: 'Sentetik',
    surname: 'Yonetici',
    email: `ok02-${tag}-${suffix}@example.test`,
    password: 'sentetik-parola-1',
    // K-A1 a′: kişi kartı zorunlu — avukat olmayan yönetici → personel kartı (sentetik geçerli TCKN)
    personType: 'STAFF',
    staffType: 'SEKRETER',
    tckn: '20000000046',
  });

  async function totals() {
    const [tenants, users] = await Promise.all([prisma.tenant.count(), prisma.user.count()]);
    return { tenants, users };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        JwtModule.register({ secret: 'ok02-db-gated-test-secret-at-least-32-bytes' }),
      ],
      controllers: [AuthController],
      providers: [
        AuthService,
        PrismaService,
        { provide: PasswordResetService, useValue: { isPasswordRecoveryEnabled: () => false } },
      ],
    })
      .overrideGuard(LoginRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.init();
    prisma = moduleRef.get(PrismaService);
  });

  afterEach(() => {
    if (savedFlag === undefined) delete process.env[OFFICE_PUBLIC_REGISTRATION_FLAG];
    else process.env[OFFICE_PUBLIC_REGISTRATION_FLAG] = savedFlag;
  });

  afterAll(async () => {
    // Kapalı durum testi kırılırsa (ör. kapı kaldırılırsa) yaratılan satırlar da temizlenir.
    const leaked = await prisma.tenant.findMany({
      where: { name: { startsWith: 'OK02 Sentetik', endsWith: suffix } },
      select: { id: true },
    });
    for (const { id } of leaked) if (!createdTenantIds.includes(id)) createdTenantIds.push(id);
    for (const tid of createdTenantIds) {
      await prisma.messageTemplate.deleteMany({ where: { tenantId: tid } });
      await prisma.lookupTakipTuru.deleteMany({ where: { tenantId: tid } });
      await prisma.lookupMahiyetTipi.deleteMany({ where: { tenantId: tid } });
      await prisma.lookupAsama.deleteMany({ where: { tenantId: tid } });
      await prisma.lookupRisk.deleteMany({ where: { tenantId: tid } });
      await prisma.lookupDurumEtiketi.deleteMany({ where: { tenantId: tid } });
      await prisma.user.deleteMany({ where: { tenantId: tid } });
      await prisma.tenant.deleteMany({ where: { id: tid } });
    }
    await app.close();
  });

  it.each([
    ['tanımsız (varsayılan)', undefined],
    ['"false"', 'false'],
  ])('bayrak %s → 403; kiracı / kullanıcı satırı OLUŞMAZ', async (_label, value) => {
    if (value === undefined) delete process.env[OFFICE_PUBLIC_REGISTRATION_FLAG];
    else process.env[OFFICE_PUBLIC_REGISTRATION_FLAG] = value;

    const dto = body(`kapali-${value ?? 'yok'}`);
    const before = await totals();
    const res = await request(app.getHttpServer()).post('/api/auth/register').send(dto).expect(403);

    expect(JSON.stringify(res.body)).not.toContain('token');
    expect(await totals()).toEqual(before);
    expect(await prisma.tenant.count({ where: { name: dto.firmName } })).toBe(0);
    expect(await prisma.user.count({ where: { email: dto.email } })).toBe(0);
  });

  it('bayrak "true" → mevcut davranış: 201, yeni kiracı + ADMIN + kanonik lookup', async () => {
    process.env[OFFICE_PUBLIC_REGISTRATION_FLAG] = 'true';
    const dto = body('acik');
    const before = await totals();

    const res = await request(app.getHttpServer()).post('/api/auth/register').send(dto).expect(201);
    const tenantId = res.body.tenant.id as string;
    createdTenantIds.push(tenantId);

    expect(await totals()).toEqual({ tenants: before.tenants + 1, users: before.users + 1 });
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    expect(tenant.name).toBe(dto.firmName);
    const users = await prisma.user.findMany({ where: { tenantId } });
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ email: dto.email, role: 'ADMIN' });
    // K-A1 a′: ilk hesap kişi kartıyla doğar — STAFF → StaffMember (userId bağlı, geçerli TCKN); Lawyer kartı AÇILMAZ
    const staff = await prisma.staffMember.findMany({ where: { tenantId } });
    expect(staff).toHaveLength(1);
    expect(staff[0]).toMatchObject({ userId: users[0].id, tckn: dto.tckn, staffType: 'SEKRETER' });
    expect(await prisma.lawyer.count({ where: { tenantId } })).toBe(0);
    expect(await prisma.lookupTakipTuru.count({ where: { tenantId, isActive: true } })).toBe(11);
    const templates = await prisma.messageTemplate.findMany({ where: { tenantId }, orderBy: { code: 'asc' } });
    expect(templates.map(row => row.code)).toEqual([
      'APPROVAL_REQUEST', 'APPROVAL_RESULT', 'CASE_OPENED', 'COLLECTION_INFO', 'DOSYA_DURUMU', 'EXPENSE_ACTUAL_POSTED',
      'EXPENSE_REMINDER', 'EXPENSE_REQUEST', 'EXPENSE_REQUEST_SMS', 'GENEL_BILGILENDIRME', 'INTAKE_LINK', 'PARTIAL_PAYMENT_BALANCE', 'PAYMENT_RECEIVED', 'STATEMENT_READY',
    ]);
    expect(templates.every(row => row.tenantId === tenantId && row.isSystem && row.isActive)).toBe(true);
    expect(templates.find(row => row.code === 'EXPENSE_REQUEST')?.body).toContain('{{accountHolder}}');
    expect(templates.find(row => row.code === 'STATEMENT_READY')?.body).toContain('Tutar ve ayrıntılar için büromuzla iletişime geçebilirsiniz.');
  });

  it('5b büroların kopyaları ayrıdır; eşzamanlı açık seed özelleştirilmiş/pasif satırı ezmez', async () => {
    process.env[OFFICE_PUBLIC_REGISTRATION_FLAG] = 'true';
    const first = await request(app.getHttpServer()).post('/api/auth/register').send(body('5b-a')).expect(201);
    const second = await request(app.getHttpServer()).post('/api/auth/register').send(body('5b-b')).expect(201);
    const a = first.body.tenant.id as string, b = second.body.tenant.id as string;
    createdTenantIds.push(a, b);
    const original = await prisma.messageTemplate.findUniqueOrThrow({ where: { tenantId_code: { tenantId: a, code: 'EXPENSE_REQUEST' } } });
    await prisma.messageTemplate.update({ where: { id: original.id }, data: { body: '5b tenant custom copy', isActive: false } });
    const before = await prisma.messageTemplate.findMany({ where: { tenantId: a }, orderBy: { code: 'asc' } });
    const templates = new MessageTemplateService(prisma);
    await Promise.all([templates.seedDefaultTemplates(a), templates.seedDefaultTemplates(a)]);
    expect(await prisma.messageTemplate.findMany({ where: { tenantId: a }, orderBy: { code: 'asc' } })).toEqual(before);
    const other = await prisma.messageTemplate.findMany({ where: { tenantId: b }, orderBy: { code: 'asc' } });
    expect(other).toHaveLength(14);
    expect(other.every(row => row.tenantId === b && !before.some(old => old.id === row.id))).toBe(true);
    expect(other.find(row => row.code === 'EXPENSE_REQUEST')).toMatchObject({ isActive: true });
    expect(other.find(row => row.code === 'EXPENSE_REQUEST')?.body).not.toBe('5b tenant custom copy');
  });

  it('5b şablon SQL yazımından sonraki hata tüm yeni büro/kullanıcı/kart/lookup/şablon kayıtlarını geri alır (HTTP + gerçek transaction)', async () => {
    process.env[OFFICE_PUBLIC_REGISTRATION_FLAG] = 'true';
    const allCounts = async () => ({
      tenants: await prisma.tenant.count(), users: await prisma.user.count(), staff: await prisma.staffMember.count(), lawyers: await prisma.lawyer.count(),
      templates: await prisma.messageTemplate.count(), takip: await prisma.lookupTakipTuru.count(), mahiyet: await prisma.lookupMahiyetTipi.count(),
      asama: await prisma.lookupAsama.count(), risk: await prisma.lookupRisk.count(), durum: await prisma.lookupDurumEtiketi.count(),
    });
    const before = await allCounts();
    const actualTransaction = prisma.$transaction.bind(prisma);
    let inserted = 0;
    const transactionSpy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (callback: any) =>
      actualTransaction(async tx => callback(new Proxy(tx, {
        get(target, key) {
          if (key !== 'messageTemplate') return Reflect.get(target, key);
          return new Proxy(target.messageTemplate, { get(delegate, method) {
            if (method !== 'createMany') return Reflect.get(delegate, method);
            return async (args: any) => {
              const result = await delegate.createMany(args);
              inserted = result.count;
              throw new Error('5B_TEMPLATE_INSERT_FAULT');
            };
          } });
        },
      })))) as never);
    try {
      const response = await request(app.getHttpServer()).post('/api/auth/register').send(body('5b-fault')).expect(500);
      expect(inserted).toBe(14); // fault reaches actual SQL write, not an earlier mock/fixture error
      expect(response.body).not.toHaveProperty('token');
    } finally { transactionSpy.mockRestore(); }
    expect(await allCounts()).toEqual(before);
    expect(await prisma.tenant.count({ where: { name: body('5b-fault').firmName } })).toBe(0);
  });
});
