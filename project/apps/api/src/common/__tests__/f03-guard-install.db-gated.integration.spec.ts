/**
 * K-EK-13 — `scripts/f03-guard-v1.sql`: kısıtlı profilin iletişim temizleme işlevini kuran sürümlü dosya.
 *
 * Dosyanın KENDİSİ gerçek PostgreSQL'de çalıştırılır: yanlış kurulumda hiçbir şey kalmaz, kurulan işlev F03 paketinde
 * kayıtlı işlevle aynıdır, yalnız uygulama rolü çağırabilir ve kapsam dışında hiçbir satır silmez. Açılış denetimi de aynı
 * rolün kendi bağlantısıyla, gerçek katalogdan ölçülür.
 */
jest.mock('../f03-boundary', () => ({ ...jest.requireActual('../f03-boundary'), limited: true }));

import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import type { PrismaService } from '../../prisma/prisma.service';
import { F03StartupCheck } from '../f03-startup-check';
import { f03TestRole } from './f03-test-role';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 kurulum testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

/** Kaynak: F03-Windows-Gecis-Hazirligi paketi, `R01/kimlik/channel.json`. */
const RECORDED = {
  definition: '3f6e423882dce5876c2cd64e28f7eeaa1ed4aba12c6a764777098610e0be789b',
  ownerRights: [
    'Case:id:SELECT', 'Case:tenantId:SELECT', 'CaseClient:caseId:SELECT', 'CaseClient:clientId:SELECT', 'CaseLawyer:caseId:SELECT',
    'CaseLawyer:lawyerId:SELECT', 'CaseStaff:canView:SELECT', 'CaseStaff:caseId:SELECT', 'CaseStaff:staffMemberId:SELECT', 'Client:id:SELECT',
    'Client:tenantId:SELECT', 'Client:version:SELECT', 'Client:xmin:SELECT', 'ClientContact:DELETE', 'ClientContact:clientId:SELECT',
    'ClientContact:type:SELECT', 'Lawyer:id:SELECT', 'Lawyer:isActive:SELECT', 'Lawyer:tenantId:SELECT', 'Lawyer:userId:SELECT',
    'StaffMember:id:SELECT', 'StaffMember:isActive:SELECT', 'StaffMember:tenantId:SELECT', 'StaffMember:userId:SELECT', 'User:id:SELECT',
    'User:isActive:SELECT', 'User:role:SELECT', 'User:tenantId:SELECT',
  ],
};

describeDb('f03_guard kurulum dosyası, sürüm 1 (K-EK-13)', () => {
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  const schemas = async () => (await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_namespace WHERE nspname = 'f03_guard'`).length;
  const startupCheck = () => new F03StartupCheck(app as PrismaService).onModuleInit();
  let app: PrismaClient;
  let tenantId: string;

  beforeAll(async () => {
    // Tek kullanımlık test veritabanı: yarıda kalmış bir koşunun şeması varsa temizlenir.
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
    await f03.create();
    app = new PrismaClient({ datasources: { db: { url: f03.url } } });
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `f03-kurulum-${f03.suffix}` } })).id;
  });

  afterAll(async () => {
    await app?.$disconnect();
    await f03.drop();
    await db.case.deleteMany({ where: { tenantId } });
    await db.client.deleteMany({ where: { tenantId } });
    await db.lawyer.deleteMany({ where: { tenantId } });
    await db.user.deleteMany({ where: { tenantId } });
    await db.office.deleteMany({ where: { tenantId } });
    await db.tenant.deleteMany({ where: { id: tenantId } });
    await db.$disconnect();
  });

  it.each([
    ['uygulama rolü yazılmamışsa', '', 'uygulamanın veritabanı rolü yazılmadı'],
    ['rol yoksa', `f03_olmayan_${f03.suffix}`, 'adında bir rol yok'],
    ['rol iletişim satırlarını zaten silebiliyorsa (kısıtlı rol değil)', 'pg_database_owner', 'kısıtlı uygulama rolü değildir'],
  ])('%s hiçbir şey kurmadan nedenini söyler', async (_name, role, reason) => {
    // Üçüncü durum için yerleşik bir role yalnız bu testte silme hakkı verilir.
    if (role === 'pg_database_owner') await db.$executeRawUnsafe('GRANT DELETE ON public."ClientContact" TO pg_database_owner');
    try {
      await expect(f03.install(role)).rejects.toThrow(reason);
    } finally {
      if (role === 'pg_database_owner') await db.$executeRawUnsafe('REVOKE DELETE ON public."ClientContact" FROM pg_database_owner');
    }
    expect({ schemas: await schemas(), owner: await f03.exists(f03.owner) }).toEqual({ schemas: 0, owner: false });
  });

  it('kurulumdan önce açılış denetimi işlevin olmadığını söyler', async () => {
    await expect(startupCheck()).rejects.toThrow('F03_GUARD_MISSING');
  });

  it('kurulan işlev F03 paketinde kayıtlı işlevle aynıdır; sahibinin hakları da aynıdır', async () => {
    await f03.install();
    const [{ definition, comment }] = await db.$queryRaw<{ definition: string; comment: string }[]>`
      SELECT encode(sha256(convert_to(replace(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'), quote_literal(${f03.role}), quote_literal('APP')), 'UTF8')), 'hex') AS definition,
        obj_description(p.oid, 'pg_proc') AS comment
      FROM pg_proc p WHERE p.oid = 'f03_guard.clear_channels(text,text,text,integer,boolean,boolean)'::regprocedure`;
    expect(definition).toBe(RECORDED.definition);
    expect(comment).toBe('F03 kısıtlı profil, kurulum tanımı sürüm 1');

    const rights = await db.$queryRaw<{ item: string }[]>`
      SELECT c.relname || ':' || a.attname || ':' || x.privilege_type AS item
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid CROSS JOIN LATERAL aclexplode(a.attacl) x JOIN pg_roles r ON r.oid = x.grantee WHERE r.rolname = ${f03.owner}
      UNION ALL SELECT c.relname || ':' || x.privilege_type
        FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x JOIN pg_roles r ON r.oid = x.grantee WHERE r.rolname = ${f03.owner}`;
    expect(rights.map((row) => row.item).sort()).toEqual([...RECORDED.ownerRights].sort());
  });

  it('işlevi yalnız uygulama rolü çağırabilir; sahibi oturum açamaz, uygulama rolü şemaya nesne koyamaz', async () => {
    const [state] = await db.$queryRaw<Record<string, boolean>[]>`
      SELECT has_function_privilege('public', p.oid, 'EXECUTE') AS "herkes",
        has_function_privilege(${f03.role}::name, p.oid, 'EXECUTE') AS "uygulama",
        has_schema_privilege(${f03.role}::name, 'f03_guard', 'CREATE') AS "uygulamaEkler",
        has_schema_privilege(${f03.owner}::name, 'f03_guard', 'CREATE') AS "sahipEkler",
        o.rolcanlogin AS "sahipGirer", o.rolname = ${f03.owner} AS "sahip"
      FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
      WHERE p.oid = 'f03_guard.clear_channels(text,text,text,integer,boolean,boolean)'::regprocedure`;
    expect(state).toEqual({ herkes: false, uygulama: true, uygulamaEkler: false, sahipEkler: false, sahipGirer: false, sahip: true });
  });

  it('açılış denetimi kurulu işlevi kabul eder; hak ya da imza eksikse kabul etmez', async () => {
    await expect(startupCheck()).resolves.toBeUndefined();
    const signature = 'f03_guard.clear_channels(text,text,text,integer,boolean,boolean)';
    for (const [broken, repaired, reason] of [
      [`REVOKE EXECUTE ON FUNCTION ${signature} FROM "${f03.role}"`, `GRANT EXECUTE ON FUNCTION ${signature} TO "${f03.role}"`, 'F03_GUARD_DENIED'],
      [`REVOKE USAGE ON SCHEMA f03_guard FROM "${f03.role}"`, `GRANT USAGE ON SCHEMA f03_guard TO "${f03.role}"`, 'F03_GUARD_DENIED'],
      [`ALTER FUNCTION ${signature} RENAME TO clear_channels_old`, `ALTER FUNCTION ${signature.replace('channels', 'channels_old')} RENAME TO clear_channels`, 'F03_GUARD_MISSING'],
    ]) {
      await db.$executeRawUnsafe(broken);
      await expect(startupCheck()).rejects.toThrow(reason);
      await db.$executeRawUnsafe(repaired);
    }
    await expect(startupCheck()).resolves.toBeUndefined();
  });

  // R06b S26: rol portal hesabının parola / oturum sütunlarını okuyabiliyorsa kısıtlı profil açılmaz; tek sütun ya da bütün tablo fark etmez.
  it.each(['passwordHash', 'tokenVersion', 'resetToken', 'resetTokenExp', 'twoFactorSecret', null])('rol portal hesabını okuyabiliyorsa açılmaz (%s)', async (column) => {
    const right = column ? `SELECT ("${column}")` : 'SELECT';
    await db.$executeRawUnsafe(`GRANT ${right} ON public."ClientPortalUser" TO ${column ? `"${f03.role}"` : 'PUBLIC'}`);
    try {
      const refusal = await startupCheck().then(() => '', (error: Error) => error.message);
      expect(refusal).toMatch(/^F03_PORTAL_READABLE: Kısıtlı profil açılamaz\./);
      expect(refusal).not.toContain(f03.role);
    } finally {
      await db.$executeRawUnsafe(`REVOKE ${right} ON public."ClientPortalUser" FROM ${column ? `"${f03.role}"` : 'PUBLIC'}`);
    }
    await expect(startupCheck()).resolves.toBeUndefined();
  });

  it('ikinci çalıştırma kurulu tanıma dokunmaz', async () => {
    const oid = () => db.$queryRaw`SELECT 'f03_guard.clear_channels(text,text,text,integer,boolean,boolean)'::regprocedure::oid::text AS oid`;
    const before = await oid();
    await expect(f03.install()).rejects.toThrow('şeması zaten var');
    expect(await oid()).toEqual(before);
  });

  it('kapsam dışı çağrıda hiçbir satır silinmez; doğru çağrı yalnız istenen türleri siler', async () => {
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } })).id;
    const user = await db.user.create({ data: { tenantId, email: `kurulum-${f03.suffix}@example.test`, name: 'Sentetik', surname: 'Avukat', passwordHash: 'sentetik' } });
    const lawyer = await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name: 'Sentetik', surname: 'Avukat' } });
    const client = await db.client.create({
      data: {
        tenantId, type: 'INDIVIDUAL', name: 'Sentetik Müvekkil', displayName: 'Sentetik Müvekkil', firstName: 'Sentetik', lastName: 'Müvekkil',
        contacts: { create: [{ type: 'MOBILE', value: '5550000001' }, { type: 'EMAIL', value: 'sentetik@example.test' }] },
      },
    });
    const caseRow = await db.case.create({ data: { tenantId, fileNumber: `F03K-${f03.suffix}`, type: 'GENERAL_EXECUTION', caseClients: { create: { clientId: client.id } } } });
    const contacts = async () => (await db.clientContact.findMany({ where: { clientId: client.id }, orderBy: { type: 'asc' }, select: { type: true } })).map((row) => row.type);
    /** Uygulamanın yaptığı gibi: önce müvekkil sürümü artırılır, aynı işlemde işlev çağrılır. */
    const clear = (actor: string, tenant = tenantId, touch = true, connection = app) => connection.$transaction(async (tx) => {
      const { version } = touch
        ? await tx.client.update({ where: { id: client.id }, data: { version: { increment: 1 } }, select: { version: true } })
        : await tx.client.findUniqueOrThrow({ where: { id: client.id }, select: { version: true } });
      return tx.$queryRaw`SELECT f03_guard.clear_channels(${tenant}::text, ${client.id}::text, ${actor}::text, ${version}::integer, true, false) AS n`;
    });

    // Dosyaya bağlı olmayan kullanıcı, başka büro, aynı işlemde güncellenmemiş müvekkil ve doğrudan silme.
    await expect(clear(user.id)).rejects.toThrow('F03_CONTACT_SCOPE');
    await db.caseLawyer.create({ data: { caseId: caseRow.id, lawyerId: lawyer.id } });
    await expect(clear(user.id, 'baska-buro')).rejects.toThrow('F03_CONTACT_SCOPE');
    await expect(clear(user.id, tenantId, false)).rejects.toThrow('F03_CONTACT_SCOPE');
    await expect(app.clientContact.deleteMany({ where: { clientId: client.id } })).rejects.toThrow('permission denied');
    // Çalıştırma hakkı olan başka rol de (burada yönetici) reddedilir: işlev yalnız kurulumda yazılan rol içindir.
    await expect(clear(user.id, tenantId, true, db)).rejects.toThrow('F03_CONTACT_SCOPE');
    expect(await contacts()).toEqual(['EMAIL', 'MOBILE']);

    expect(await clear(user.id)).toEqual([{ n: 1 }]);
    expect(await contacts()).toEqual(['EMAIL']);
  });
});
