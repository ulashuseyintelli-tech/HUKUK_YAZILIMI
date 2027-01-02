// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir
// (CI emsali: case-create-instrument-admission.http.db-gated.integration.spec.ts).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { StorageModule } from '../../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { ErrorLogModule } from '../../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../../metrics-registry/metrics-registry.module';
import { CaseModule } from '../../case.module';

/** K-20: talep biçimi ve kur günü yalnız avukatın yazdığıyla saklanır; hiçbir varsayılan yazılmaz. Tutarlar sentetik. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('FX-CLAIM DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

/** JwtStrategy → validateUser sözleşmesi: req.user DB'den okunan tam User satırı; pasif kullanıcı reddedilir. */
class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({
      where: { id: String(req.headers['x-test-user-id']) },
      include: { tenant: true },
    });
    if (!user || !user.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeWithDisposableDb('Döviz talep biçimi (HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let tenantId: string;
  let adminId: string;
  const suffix = randomUUID().slice(0, 8);
  const savedManualFlag = process.env.MANUAL_CASE_INSTRUMENTS;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        StorageModule,
        ErrorLogModule,
        MetricsRegistryModule,
        CaseModule,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new DbUserIdentityGuard(() => prisma))
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();

    tenantId = `test-ci-fxclaim-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI FXCLAIM', slug: tenantId } });
    const admin = await prisma.user.create({
      data: { tenantId, email: `admin-${suffix}@example.test`, name: 'admin', surname: 'FXCLAIM', role: 'ADMIN' },
    });
    adminId = admin.id;
    await prisma.office.create({ data: { tenantId, name: 'CI FXCLAIM ofis' } });
  });

  beforeEach(() => {
    process.env.MANUAL_CASE_INSTRUMENTS = 'true';
  });

  afterAll(async () => {
    await app?.close();
    if (savedManualFlag === undefined) delete process.env.MANUAL_CASE_INSTRUMENTS;
    else process.env.MANUAL_CASE_INSTRUMENTS = savedManualFlag;
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  const call = (method: 'post' | 'put', path: string, body: object) =>
    request(app.getHttpServer())[method](path).set('x-test-user-id', adminId).send(body);
  const openCase = (label: string, body: Record<string, unknown>) =>
    call('post', '/cases', {
      fileNumber: `CI-FX-${label}-${suffix}`, type: 'GENERAL_EXECUTION', interestType: 'YASAL', startDate: '2026-02-01', currency: 'USD', subCategory: 'DOVIZ',
      dues: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 1000, dueDate: '2026-01-15' }], ...body,
    });
  const stored = (id: string) => prisma.case.findUniqueOrThrow({ where: { id } });

  it('seçim yapılmadan açılan dosyada talep biçimi, kur günü ve kur cümlesi yazılmaz', async () => {
    const res = await openCase('bos', {});
    expect(res.status).toBe(201);
    const row = await stored(res.body.id);
    expect([row.fxClaimForm, row.fxRateType, row.exchangeDate, row.exchangeRateType, row.fxTlEquivalent]).toEqual([null, null, null, null, null]);
    expect(row.interestDescription).not.toMatch(/kur|fiili/);
  });

  it('seçilen talep biçimi, kur ve Türk Lirası karşılığı saklanır; cümle seçime uyar', async () => {
    const res = await openCase('tam', {
      fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'DOVIZ_SATIS', exchangeDate: '2026-02-01', fxRate: 41.25, fxRateSource: 'Sentetik kur listesi', fxTlEquivalent: 41250,
    });
    expect(res.status).toBe(201);
    const row = await stored(res.body.id);
    expect(row).toMatchObject({ fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'DOVIZ_SATIS', exchangeRateType: 'ODEME_TARIHI', fxRateSource: 'Sentetik kur listesi' });
    expect([Number(row.fxRate), Number(row.fxTlEquivalent)]).toEqual([41.25, 41250]);
    expect(row.interestDescription).toContain('ABD Doları döviz satış kuru');
  });

  it.each([
    ['tl', { currency: 'TRY', subCategory: 'GENEL', fxClaimForm: 'AYNEN_ODEME' }],
    ['gecersiz', { fxClaimForm: 'ODEME_TARIHI' }],
    ['vade', { fxClaimForm: 'VADE_KURU' }],
    ['gun', { fxTlEquivalent: 5 }],
    ['olmayan-gun', { exchangeDate: '2026-02-30' }],
    ['saatli-gun', { exchangeDate: '2026-02-01T23:00:00-05:00' }],
    ['kucuk-kur', { exchangeDate: '2026-02-01', fxRate: 0.0000001, fxRateSource: 'x' }],
    ['buyuk-kur', { exchangeDate: '2026-02-01', fxRate: 1e15, fxRateSource: 'x' }],
    ['kucuk-tl', { exchangeDate: '2026-02-01', fxClaimForm: 'TL_KARSILIGI', fxTlEquivalent: 0.001 }],
    ['dusuk-karsilik', { exchangeDate: '2026-02-01', fxClaimForm: 'TL_KARSILIGI', fxRate: 41.25, fxRateSource: 'x', fxTlEquivalent: 5 }],
  ])('tutarsız istek reddedilir ve dosya oluşmaz: %s', async (label, body) => {
    const before = await prisma.case.count({ where: { tenantId } });
    expect((await openCase(label, body)).status).toBe(400);
    expect(await prisma.case.count({ where: { tenantId } })).toBe(before);
  });

  it('takip tarihi kurunda takip tarihi tek başına değişemez; ret iletisindeki sıra ya da birlikte değişim çalışır (E-6)', async () => {
    const kur = { exchangeDate: '2026-02-01', fxRate: 41.25, fxRateSource: 'Sentetik', fxTlEquivalent: 41250 };
    const id = (await openCase('takip', { fxClaimForm: 'TAKIP_TARIHI_KURU', ...kur })).body.id as string;
    const put = (body: object) => call('put', `/cases/${id}`, body);
    const refused = await put({ caseDate: '2026-02-10' });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain('önce kur gününü');
    expect((await stored(id)).caseDate!.toISOString()).toContain('2026-02-01');
    // Aynı gün ya da ilgisiz alan engellenmez
    expect((await put({ caseDate: '2026-02-01', notes: 'x' })).status).toBe(200);

    expect((await put({ exchangeDate: null, fxRate: null, fxRateSource: null, fxTlEquivalent: null })).status).toBe(200);
    expect((await put({ caseDate: '2026-02-10' })).status).toBe(200);
    expect((await put({ ...kur, exchangeDate: '2026-02-10' })).status).toBe(200);
    expect((await put({ caseDate: '2026-02-12', exchangeDate: '2026-02-12' })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ caseDate: new Date('2026-02-12T00:00:00Z'), exchangeDate: new Date('2026-02-12T00:00:00Z') });
  });

  it('düzenlemede kur günü, tutar sınırı ve karşılık da denetlenir (E-7, E-8, E-9)', async () => {
    const id = (await openCase('duzen', {})).body.id as string;
    const kur = { exchangeDate: '2026-02-01', fxRate: 41.25, fxRateSource: 'Sentetik' };
    for (const body of [{ exchangeDate: '2026-02-30' }, { ...kur, fxRate: 1e15 }, { ...kur, fxTlEquivalent: 5 }]) {
      expect((await call('put', `/cases/${id}`, body)).status).toBe(400);
    }
    expect((await call('put', `/cases/${id}`, { ...kur, fxTlEquivalent: 41250 })).status).toBe(200);
    expect((await stored(id)).exchangeDate).toEqual(new Date('2026-02-01T00:00:00Z'));
  });

  it('eski dosyada seçim sonradan yapılır: eski kur cümlesi yenilenir, elle yazılan cümle korunur', async () => {
    const id = (await openCase('eski', {})).body.id as string;
    // Alan eklenmeden önce açılmış dosyanın kaydı
    await prisma.case.update({
      where: { id },
      data: { exchangeRateType: 'ODEME_TARIHI', interestDescription: 'fiili ödeme tarihindeki T.C. Merkez Bankası ABD Doları efektif satış kuru üzerinden Türk Lirası karşılığının tahsili talebidir.' },
    });
    expect((await call('put', `/cases/${id}`, { fxClaimForm: 'VADE_KURU' })).status).toBe(400);
    expect((await call('put', `/cases/${id}`, { fxClaimForm: 'AYNEN_ODEME' })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ fxClaimForm: 'AYNEN_ODEME', exchangeRateType: null, interestDescription: 'alacağın aynen ABD Doları olarak ödenmesi talebidir.' });

    await prisma.case.update({ where: { id }, data: { interestDescription: 'Elle yazılmış talep' } });
    expect((await call('put', `/cases/${id}`, { fxClaimForm: null })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ fxClaimForm: null, interestDescription: 'Elle yazılmış talep' });
  });
});
