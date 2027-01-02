/**
 * `scripts/f03-rights-r06.sql`: operatörün çalıştıracağı dosyanın KENDİSİ gerçek PostgreSQL rolüne uygulanır. Yanlış rolde hiçbir hak kalmaz;
 * doğru rolde yalnız listedeki sütunlar açılır, kapalı tablolar kapalı kalır. Tam yetkili kurulumda aynı tabloların hepsi yazılıp okunur.
 */
jest.mock('../f03-boundary', () => ({ ...jest.requireActual('../f03-boundary'), limited: true }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { metinOnayla } from '../../../test/belge-metni-onayi';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { readApprovedTexts } from '../../modules/template-engine/document-text-approval';
import { DOCUMENT_TEXT_KEYS } from '../../modules/template-engine/document-text-registry';
import type { PrismaService } from '../../prisma/prisma.service';
import { F03_RELEASE_CLOSED, F03_RELEASE_RIGHTS } from '../f03-release-rights';
import { f03TestRole } from './f03-test-role';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 ek hak testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const FILE = resolve(__dirname, '../../../scripts/f03-rights-r06.sql');

describeDb('F03 kısıtlı profil — R06 ek hak dosyası', () => {
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  const tables = [...Object.keys(F03_RELEASE_RIGHTS), ...Object.keys(F03_RELEASE_CLOSED)];
  const listed = Object.entries(F03_RELEASE_RIGHTS).flatMap(([table, rights]) => Object.entries(rights).flatMap(([operation, columns]) => columns.map((column) => `${table}.${column}:${operation}`)));
  let app: PrismaClient;
  let tenantId: string;
  let userId: string;

  const apply = (role: string) => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('f03.app_role', ${role}, true)`;
    await tx.$executeRawUnsafe(readFileSync(FILE, 'utf8'));
  });
  /** Rolün bu tablolardaki GERÇEK hakları, veritabanı kataloğundan. */
  const actual = async () => (await db.$queryRaw<{ item: string }[]>`
    SELECT c.relname || '.' || a.attname || ':' || o.name AS item
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE')) o(name)
    WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(${tables}) AND has_column_privilege(${f03.role}, c.oid, a.attnum, o.name)`).map((row) => row.item).sort();
  let before: string[];

  beforeAll(async () => {
    await f03.create();
    app = new PrismaClient({ datasources: { db: { url: f03.url } } });
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `f03-ek-hak-${f03.suffix}` } })).id;
    userId = (await db.user.create({ data: { tenantId, email: `ek-hak-${f03.suffix}@example.test`, name: 'Sentetik', surname: 'Kişi', passwordHash: 'x' } })).id;
    // Test rolü oran okuma ekini baştan taşır; dosyanın kendisi ölçülsün diye geri alınır.
    for (const table of ['rate_schedule', 'rate_proposal', 'rate_schedule_history'] as const) {
      await db.$executeRawUnsafe(`REVOKE SELECT (${F03_RELEASE_RIGHTS[table].SELECT!.map((column) => `"${column}"`).join(', ')}) ON public."${table}" FROM "${f03.role}"`);
    }
    before = await actual();
  });
  afterAll(async () => {
    await app?.$disconnect();
    await f03.drop();
    await db.tenant.deleteMany({ where: { id: tenantId } });
    await db.$disconnect();
  });

  it.each([
    ['rol yazılmamışsa', '', 'uygulamanın veritabanı rolü yazılmadı'],
    ['rol yoksa', 'f03_boyle_rol_yok', 'adında bir rol yok'],
    ['kısıtlı olmayan rolde', 'postgres-benzeri', 'kısıtlı uygulama rolü değildir'],
  ])('%s durur ve nedenini söyler', async (_name, given, reason) => {
    const role = given === 'postgres-benzeri' ? (await db.$queryRaw<{ name: string }[]>`SELECT current_user::text AS name`)[0].name : given;
    await expect(apply(role)).rejects.toThrow(reason);
    expect(await actual()).toEqual(before);
  });

  it('rolün kapalı tabloda ya da silmede fazla hakkı varsa hiçbir hak verilmez', async () => {
    for (const [extra, reason] of [
      ['SELECT ("id") ON public."OfficeLoss"', 'bu profilde kapalı olan public."OfficeLoss"'], ['DELETE ON public."PermissionGrant"', 'silme hakkı var'],
    ]) {
      await db.$executeRawUnsafe(`GRANT ${extra} TO "${f03.role}"`);
      try {
        const given = await actual();
        await expect(apply(f03.role)).rejects.toThrow(reason);
        expect(await actual()).toEqual(given);
      } finally {
        await db.$executeRawUnsafe(`REVOKE ${extra} FROM "${f03.role}"`);
      }
    }
    expect(await actual()).toEqual(before);
  });

  it('hak verilmeden onaylı belge metni okunamaz ve onaysız sayılır', async () => {
    await metinOnayla(db, tenantId, userId);
    expect((await readApprovedTexts(app as PrismaService, tenantId)).size).toBe(0);
  });

  it('doğru rolde yalnız listedeki haklar açılır; ikinci kez çalıştırmak bir şey değiştirmez', async () => {
    await apply(f03.role);
    const after = await actual();
    expect(after.filter((item) => !before.includes(item))).toEqual(listed.sort());
    expect(before.filter((item) => !after.includes(item))).toEqual([]);
    await apply(f03.role);
    expect(await actual()).toEqual(after);
  });

  it('uygulama rolüyle: listedekiler okunur, onay okunur; kapalı tablolar ve onay yazımı reddedilir', async () => {
    // Mali yetki geçmişinin büro denetimi (tetikleyici) uygulama rolünün var olan kullanıcı okuma hakkıyla çalışır
    const change = { tenantId, permissionKey: 'SENTETIK', action: 'ASSIGNED', subjectUserId: userId, actorUserId: userId, reason: 'Sentetik' };
    await expect(app.financeAuthorityChange.create({ data: change })).resolves.toMatchObject({ reason: 'Sentetik' });
    await expect(app.financeAuthorityChange.create({ data: { ...change, subjectUserId: 'baska-buro' } })).rejects.toThrow(/users of the tenant/);
    for (const [table, { SELECT = [] }] of Object.entries(F03_RELEASE_RIGHTS)) {
      if (SELECT.length) await app.$queryRawUnsafe(`SELECT ${SELECT.map((column) => `"${column}"`).join(', ')} FROM "${table}" LIMIT 1`);
    }
    expect([...(await readApprovedTexts(app as PrismaService, tenantId))].sort()).toEqual([...DOCUMENT_TEXT_KEYS].sort());
    await expect(metinOnayla(app, tenantId, userId)).rejects.toThrow(/permission denied|42501|denied access/);
    for (const table of Object.keys(F03_RELEASE_CLOSED)) {
      await expect(app.$queryRawUnsafe(`SELECT 1 FROM "${table}" LIMIT 1`)).rejects.toThrow(/permission denied/);
      await expect(app.$executeRawUnsafe(`INSERT INTO "${table}" DEFAULT VALUES`)).rejects.toThrow(/permission denied/);
    }
    for (const table of tables) await expect(app.$executeRawUnsafe(`DELETE FROM "${table}"`)).rejects.toThrow(/permission denied/);
  });

  it('tam yetkili kurulum: uygulamanın kendi rolü aynı tabloların hepsinde okur, yazar ve sıra üretecini kullanır', async () => {
    const missing = await db.$queryRaw<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(${tables})
        AND NOT (has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT') AND has_table_privilege(c.oid, 'UPDATE') AND has_table_privilege(c.oid, 'DELETE'))`;
    expect(missing).toEqual([]);
    expect((await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${tables})`).length).toBe(tables.length);
    const row = await db.ownerConfirmation.create({ data: { tenantId, subject: 'CALENDAR:2027', contentHash: 'x', content: {}, decision: 'CONFIRMED', decidedById: userId } });
    expect(row.sequence).toBeGreaterThan(0);
  });
});
