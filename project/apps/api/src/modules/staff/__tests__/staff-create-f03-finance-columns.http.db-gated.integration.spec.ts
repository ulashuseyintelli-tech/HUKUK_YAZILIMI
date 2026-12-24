/**
 * F03 kısıtlı profil — yeni personel ekleme (POST /staff).
 *
 * Kısıtlı profilin veritabanı rolü personel tablosunun üç mali yetki sütununa YAZAMAZ. Prisma, şemada
 * `@default(false)` olan sütunu değer verilmese de INSERT'e katar; bu yüzden ekleme 42501 ile 500 dönerdi.
 * Şemada varsayılan veritabanına bırakılınca (`dbgenerated()`) üç sütun INSERT'e girmez, değeri veritabanı yazar.
 *
 * Düzenek: gerçek denetleyici + F01 kapısı + servis (HTTP), tek kullanımlık PostgreSQL ve oturum AÇAMAYAN sentetik rol.
 * INSERT izni F03 izin listesindeki (politika 06) sütunlarla aynıdır; test izin EKLEMEZ. Kişiler sentetiktir.
 */
// Gerçek sınır modülü bir kez, kısıtlı kurulumun ortam değerleriyle değerlendirilir.
jest.mock('../../../common/f03-boundary', () => {
  const initial = process.env;
  process.env = { ...initial, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1' };
  try {
    return jest.requireActual('../../../common/f03-boundary');
  } finally {
    process.env = initial;
  }
});

import { randomUUID } from 'node:crypto';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import * as policy from '../../../common/f03-boundary';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditModule } from '../../audit/audit.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { StaffModule } from '../staff.module';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('F03 personel ekleme: CI, onaylı TEST_DATABASE_URL ister (atlama kabul değildir).');
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

const MALI = ['canSeeFinance', 'canApproveFinance', 'canPrepareCollectionDisposition'] as const;
/** F03 izin listesinde (politika 06) personel tablosuna INSERT izni olan sütunlar. Mali üçlü listede YOKTUR. */
const EKLENEBILIR = [
  'canApproveDocuments', 'canCreateCase', 'canEditCase', 'canGenerateDocuments', 'canSendNotifications', 'createdAt',
  'email', 'firstName', 'id', 'isActive', 'isDefaultForNewCases', 'lastName', 'mobilePhone', 'officeId', 'phone',
  'sortOrder', 'staffType', 'tenantId', 'updatedAt',
];

describeDb('F03 kısıtlı profil: personel ekleme mali sütunlara yazmaz (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const role = `f03_test_${suffix}`;
  const tenantId = `test-f03-staff-${suffix}`;
  const sql: string[] = [];
  let full: PrismaClient;
  let restricted: PrismaClient;
  let fullApp: INestApplication;
  let restrictedApp: INestApplication;
  let adminId: string;

  async function open(db: PrismaClient): Promise<INestApplication> {
    const identity = {
      canActivate(context: ExecutionContext) {
        context.switchToHttp().getRequest().user = { id: adminId, role: 'ADMIN', tenantId };
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), PrismaModule, AuditModule, StaffModule],
    }).overrideProvider(PrismaService).useValue(db).overrideGuard(JwtAuthGuard).useValue(identity).compile();
    const app = moduleRef.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    return app;
  }

  const ekle = (app: INestApplication, body: Record<string, unknown>) =>
    request(app.getHttpServer()).post('/staff').send({ firstName: 'Sentetik', staffType: 'SEKRETER', ...body });
  const kayit = (lastName: string) => full.staffMember.findMany({
    where: { tenantId, lastName },
    select: { canCreateCase: true, canSeeFinance: true, canApproveFinance: true, canPrepareCollectionDisposition: true },
  });

  beforeAll(async () => {
    full = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await full.$connect();
    await full.$executeRawUnsafe(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
    await full.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    await full.$executeRawUnsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`);
    await full.$executeRawUnsafe(
      `GRANT INSERT (${EKLENEBILIR.map((column) => `"${column}"`).join(', ')}) ON public."StaffMember" TO "${role}"`,
    );
    const url = new URL(TEST_DB_URL);
    url.searchParams.set('options', `-c role=${role}`);
    const client = new PrismaClient({ datasources: { db: { url: url.toString() } }, log: [{ emit: 'event', level: 'query' }] });
    client.$on('query', (event) => { sql.push(event.query); });
    restricted = client as unknown as PrismaClient;
    await restricted.$connect();

    await full.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik büro' } });
    await full.office.create({ data: { tenantId, name: 'Sentetik büro' } });
    adminId = (await full.user.create({
      data: { tenantId, email: `f03-staff-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' },
    })).id;
    fullApp = await open(full);
    restrictedApp = await open(restricted);
  });

  beforeEach(() => { sql.length = 0; });
  afterEach(() => { Object.assign(policy, { limited: true }); });

  afterAll(async () => {
    await restrictedApp?.close();
    await fullApp?.close();
    await restricted?.$disconnect();
    if (!full) return;
    await full.staffMember.deleteMany({ where: { tenantId } });
    await full.user.deleteMany({ where: { tenantId } });
    await full.office.deleteMany({ where: { tenantId } });
    await full.tenant.deleteMany({ where: { id: tenantId } });
    // Rol küme düzeyindedir: izinleri ve kendisi bu koşuyla birlikte kalkar.
    await full.$executeRawUnsafe(`DROP OWNED BY "${role}"`);
    await full.$executeRawUnsafe(`DROP ROLE "${role}"`);
    await full.$disconnect();
  });

  it('düzenek: profil kısıtlı, bağlantı sentetik rolde ve rol üç mali sütuna yazamaz', async () => {
    expect(policy.limited).toBe(true);
    const [kim] = await restricted.$queryRaw<{ rol: string }[]>`SELECT current_user::text AS rol`;
    expect(kim.rol).toBe(role);
    for (const column of MALI) {
      const [izin] = await full.$queryRaw<{ yazar: boolean }[]>`
        SELECT has_column_privilege(${role}, 'public."StaffMember"', ${column}, 'INSERT') AS yazar`;
      expect({ column, yazar: izin.yazar }).toEqual({ column, yazar: false });
    }
  });

  it('personel eklenir (201); üç mali yetki veritabanı varsayılanıyla kapalı kalır', async () => {
    const res = await ekle(restrictedApp, { lastName: 'Eklenen', canCreateCase: true });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ canSeeFinance: false, canApproveFinance: false, canPrepareCollectionDisposition: false });
    expect(await kayit('Eklenen')).toEqual([
      { canCreateCase: true, canSeeFinance: false, canApproveFinance: false, canPrepareCollectionDisposition: false },
    ]);
    const insert = sql.find((query) => query.startsWith('INSERT INTO "public"."StaffMember"')) ?? '';
    const sutunlar = insert.slice(0, insert.indexOf(') VALUES'));
    expect(sutunlar).toContain('"canCreateCase"');
    for (const column of MALI) expect(sutunlar).not.toContain(`"${column}"`);
  });

  it.each(MALI)('%s istenirse 403 F03_FINANCE_LOCKED; kayıt oluşmaz', async (column) => {
    const res = await ekle(restrictedApp, { lastName: `Mali-${column}`, [column]: true });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('F03_FINANCE_LOCKED');
    expect(await kayit(`Mali-${column}`)).toEqual([]);
  });

  it('tam profil değişmez: istenen mali yetki yazılır, istenmeyen kapalı kalır', async () => {
    Object.assign(policy, { limited: false });
    const res = await ekle(fullApp, { lastName: 'Tam', canSeeFinance: true });
    expect(res.status).toBe(201);
    expect(await kayit('Tam')).toEqual([
      { canCreateCase: false, canSeeFinance: true, canApproveFinance: false, canPrepareCollectionDisposition: false },
    ]);
  });

  it('değer verilmeyen ekleme tam yetkili bağlantıda da veritabanı varsayılanını alır', async () => {
    await full.staffMember.create({ data: { tenantId, firstName: 'Sentetik', lastName: 'Varsayılan', staffType: 'DIGER' } });
    expect(await kayit('Varsayılan')).toEqual([
      { canCreateCase: false, canSeeFinance: false, canApproveFinance: false, canPrepareCollectionDisposition: false },
    ]);
  });
});
