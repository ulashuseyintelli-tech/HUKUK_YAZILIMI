/**
 * Kısıtlı profil veritabanı testlerinin ortak rolü: yalnız belgeli okuma ve yazma haklarını taşıyan, gerçekten oturum açan bir
 * rol ve `scripts/f03-guard-v1.sql` kurulumu. Parola her koşuda rastgeledir, hiçbir yere yazılmaz; `drop` hepsini kaldırır.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { F03_DB_WRITE_RIGHTS, F03_PENDING_DB_WRITE_RIGHTS, type F03TableRights } from '../f03-write-matrix';
import { F03_TEST_RATE_READS, F03_TEST_ROLE_READS } from './f03-read-rights';

const INSTALL_FILE = resolve(__dirname, '../../../scripts/f03-guard-v1.sql');

export function f03TestRole(db: PrismaClient, testDatabaseUrl: string) {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const role = `f03_test_${suffix}`;
  const owner = `f03_test_owner_${suffix}`;
  const password = randomUUID();
  const url = new URL(testDatabaseUrl);
  url.username = role;
  url.password = password;
  const exists = async (name: string) => (await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_roles WHERE rolname = ${name}`).length > 0;

  const grant = (operation: string, columns: true | readonly string[]) =>
    operation + (columns === true ? '' : ` (${columns.map((column) => `"${column}"`).join(', ')})`);
  const grantWrites = async (tables: Readonly<Record<string, F03TableRights>>) => {
    for (const [table, rights] of Object.entries(tables)) {
      const list = Object.entries(rights).map(([operation, columns]) => grant(operation, columns));
      await db.$executeRawUnsafe(`GRANT ${list.join(', ')} ON public."${table}" TO "${role}"`);
    }
  };

  return {
    suffix,
    role,
    owner,
    password,
    url: url.toString(),
    exists,

    /**
     * Yazma hakları belgeli listeyle aynıdır (`F03_DB_WRITE_RIGHTS`); okuma hakları politikadan dardır (`F03_TEST_ROLE_READS`). Oran motorunun
     * okuduğu sütunlar ayrı listedendir (`F03_TEST_RATE_READS`; politika eki owner kararı bekler).
     */
    async create() {
      await db.$executeRawUnsafe(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${password}'`);
      await db.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      for (const [table, columns] of [...Object.entries(F03_TEST_ROLE_READS), ...Object.entries(F03_TEST_RATE_READS)]) {
        await db.$executeRawUnsafe(`GRANT ${grant('SELECT', columns)} ON public."${table}" TO "${role}"`);
      }
      await grantWrites(F03_DB_WRITE_RIGHTS);
    },

    /** Politikada HENÜZ olmayan ek hak (`F03_PENDING_DB_WRITE_RIGHTS`); `create` vermez, isteyen test açıkça kurar. */
    grantPending: () => grantWrites(F03_PENDING_DB_WRITE_RIGHTS),
    async revokePending() {
      for (const [table, { SELECT }] of Object.entries(F03_PENDING_DB_WRITE_RIGHTS)) {
        await db.$executeRawUnsafe(`REVOKE ${SELECT ? 'SELECT, ' : ''}INSERT, UPDATE, DELETE ON public."${table}" FROM "${role}"`);
      }
    },

    /** Operatörün çalıştıracağı dosyanın kendisi, aynı ayarlarla. */
    install: (appRole: string = role) => db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('f03.app_role', ${appRole}, true), set_config('f03.owner_role', ${owner}, true)`;
      await tx.$executeRawUnsafe(readFileSync(INSTALL_FILE, 'utf8'));
    }),

    async drop() {
      await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
      for (const name of [role, owner]) {
        if (!(await exists(name))) continue;
        await db.$executeRawUnsafe(`DROP OWNED BY "${name}"`);
        await db.$executeRawUnsafe(`DROP ROLE "${name}"`);
      }
    },
  };
}
