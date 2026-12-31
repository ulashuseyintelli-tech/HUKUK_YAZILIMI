/**
 * `scripts/geri-donus/1..3`: operatörün çalıştıracağı dosyaların KENDİSİ gerçek PostgreSQL'de. Her durum tek işlemde koşar ve geri alınır;
 * paylaşılan test veritabanı değişmez (S17-A, D10-01, D10-03).
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { f03TestRole } from './f03-test-role';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Geri dönüş kilidi testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const script = (name: string) => readFileSync(resolve(__dirname, '../../../scripts', name), 'utf8');
const KILIT = script('geri-donus/1-mali-kilit.sql');
const DENETIM = script('geri-donus/2-geri-donus-denetimi.sql');
const AC = script('geri-donus/3-mali-kilit-ac.sql');
const HAKLAR = script('f03-rights-r06.sql');
const ILETI = { timeout: 60_000, maxWait: 20_000 };

describeDb('Geri dönüş kilidi', () => {
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  type Tx = Prisma.TransactionClient;
  const GERI_AL = new Error('işlem geri alınır');

  /** Gövde ne yaparsa yapsın işlem geri alınır; gövdedeki beklenti hatası olduğu gibi yükselir. */
  const denemede = async (body: (tx: Tx) => Promise<void>) => {
    await db.$transaction(async (tx) => { await body(tx); throw GERI_AL; }, ILETI).catch((error) => { if (error !== GERI_AL) throw error; });
  };
  /** Beklenen ret işlemi düşürmesin diye kayıt noktasında koşar; ret yoksa null. */
  const ret = async (tx: Tx, sql: string): Promise<string | null> => {
    await tx.$executeRawUnsafe('SAVEPOINT adim');
    try {
      await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT adim');
      return null;
    } catch (error) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT adim');
      return String((error as Error).message);
    }
  };
  const rol = (tx: Tx, name: string) => tx.$queryRaw`SELECT set_config('f03.app_role', ${name}, true)`;
  /** Tablo, hak, kısıt, dizin ve tetikleyiciler: açılınca birebir aynı olmalı. */
  const katalog = (tx: Tx) => tx.$queryRaw<{ satir: string }[]>`
    SELECT 'T ' || c.relname || ' ' || c.relkind::text || ' ' || coalesce(c.relacl::text, '-') AS satir FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
    UNION ALL SELECT 'K ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT 'G ' || t.tgname || ' ' || t.tgenabled::text || ' ' || c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal
    ORDER BY 1`;

  afterAll(async () => { await db.$disconnect(); });

  it('tam kurulum: belge, UYAP ve faiz verisi dahil kapanır; açılınca şema ve veri aynıdır', () => denemede(async (tx) => {
    const tenant = await tx.tenant.create({ data: { name: 'Sentetik büro', slug: `geri-donus-${randomUUID()}` } });
    const user = await tx.user.create({ data: { tenantId: tenant.id, email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Kişi', passwordHash: 'x' } });
    const once = await katalog(tx);

    expect(await ret(tx, DENETIM)).toContain('Mali kilit kurulu değil');
    expect(await ret(tx, KILIT)).toBeNull();
    expect(await ret(tx, DENETIM)).toBeNull();
    expect(await ret(tx, KILIT)).toContain('Mali kilit zaten kurulu');

    for (const table of ['Collection', 'ClientPayout', 'LedgerEntry', 'ClaimItem', 'Due', 'CaseInstrument', 'CaseJudgment', 'CaseLease', 'rate_schedule', 'InterestRate', 'interest_calculation_log', 'DocumentArtifact']) {
      expect([table, await ret(tx, `SELECT 1 FROM public."${table}"`)]).toEqual([table, expect.stringContaining('does not exist')]);
    }
    expect(await ret(tx, `INSERT INTO public."AuditLog" ("id", "tenantId", "action", "entityType") VALUES ('${randomUUID()}', '${tenant.id}', 'SENTETIK', 'Sentetik')`)).toBeNull();
    expect(await ret(tx, 'SELECT * FROM public."AuditLog"')).toContain('denetim kaydı eski sürümde okunamaz');
    const izin = (key: string) => ret(tx, `INSERT INTO public."PermissionGrant" ("id", "tenantId", "subjectUserId", "permissionKey", "scope", "effect", "grantedByUserId", "updatedAt") VALUES ('${randomUUID()}', '${tenant.id}', '${user.id}', '${key}', 'GLOBAL', 'ALLOW', '${user.id}', now())`);
    expect(await izin('office.finance.second_approver')).toContain('eski sürümde mali izin yazılamaz');
    expect(await izin('office.client_finance.view:sentetik')).toContain('eski sürümde mali izin yazılamaz');

    expect(await ret(tx, AC)).toBeNull();
    expect(await katalog(tx)).toEqual(once);
    expect(await tx.auditLog.count({ where: { tenantId: tenant.id, action: 'SENTETIK' } })).toBe(1);
  }), 90_000);

  it.each(['ClaimItem', 'rate_schedule', 'Collection'])('%s kilidin dışında kalmışsa denetim durur, açma betiği de durur', (table) => denemede(async (tx) => {
    expect(await ret(tx, KILIT)).toBeNull();
    await tx.$executeRawUnsafe(`ALTER TABLE hy_mali_kilit."${table}" SET SCHEMA public`);
    expect(await ret(tx, DENETIM)).toContain('Mali kilit eksik');
    expect(await ret(tx, AC)).toContain('Beklenen 58 tablo yerine 57');
  }), 90_000);

  it('kısıtlı rol yazılıp kısıtlı kurulum bulunamazsa hiçbir şey kilitlenmez', () => denemede(async (tx) => {
    await tx.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
    await rol(tx, 'sentetik_rol');
    expect(await ret(tx, KILIT)).toContain('kısıtlı kurulum (f03_guard) yok');
    expect(await ret(tx, 'SELECT 1 FROM public."ClaimItem"')).toBeNull();
  }), 90_000);

  it('kısıtlı kurulum: yazılı sıra tek başına yeter; izin yazma hakkı kilitle kalkar, yeni sürümde geri gelir', async () => {
    const f03 = f03TestRole(db, TEST_DB_URL);
    try {
      await f03.create();
      await f03.install();
      await denemede(async (tx) => {
        const yazabilir = async () => (await tx.$queryRaw<{ v: boolean }[]>`SELECT has_any_column_privilege(${f03.role}, 'public."PermissionGrant"', 'INSERT') AS v`)[0].v;
        await rol(tx, f03.role);
        expect(await ret(tx, HAKLAR)).toBeNull();
        expect(await yazabilir()).toBe(true);
        const once = await katalog(tx);

        await rol(tx, '');
        expect(await ret(tx, KILIT)).toContain('f03.app_role yazılmadı');
        await rol(tx, 'boyle_rol_yok');
        expect(await ret(tx, KILIT)).toContain('Kısıtlı rol bulunamadı');
        expect(await yazabilir()).toBe(true);

        await rol(tx, f03.role);
        expect(await ret(tx, KILIT)).toBeNull();
        expect(await yazabilir()).toBe(false);
        expect(await ret(tx, DENETIM)).toBeNull();
        await tx.$executeRawUnsafe(`GRANT INSERT ("id") ON public."PermissionGrant" TO "${f03.role}"`);
        expect(await ret(tx, DENETIM)).toContain('hâlâ mali izin yazabiliyor');
        await tx.$executeRawUnsafe(`REVOKE INSERT ON public."PermissionGrant" FROM "${f03.role}"`);
        await rol(tx, '');
        expect(await ret(tx, DENETIM)).toContain('f03.app_role yazılmadı');

        await rol(tx, f03.role);
        expect(await ret(tx, AC)).toBeNull();
        expect(await ret(tx, HAKLAR)).toBeNull();
        expect(await yazabilir()).toBe(true);
        expect(await katalog(tx)).toEqual(once);
      });
    } finally {
      await f03.drop();
    }
  }, 120_000);
});
