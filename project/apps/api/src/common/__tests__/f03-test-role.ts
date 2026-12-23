/**
 * Kısıtlı profil veritabanı testlerinin ortak rolü: yalnız belgeli yazma haklarını taşıyan, gerçekten oturum açan bir rol ve
 * `scripts/f03-guard-v1.sql` kurulumu. Parola her koşuda rastgeledir, hiçbir yere yazılmaz; `drop` hepsini kaldırır.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { F03_DB_WRITE_RIGHTS } from '../f03-write-matrix';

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

  return {
    suffix,
    role,
    owner,
    password,
    url: url.toString(),
    exists,

    /** Bütün tabloları okur; yazma hakları `F03_DB_WRITE_RIGHTS` ile aynıdır. */
    async create() {
      await db.$executeRawUnsafe(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${password}'`);
      await db.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await db.$executeRawUnsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`);
      for (const [table, rights] of Object.entries(F03_DB_WRITE_RIGHTS)) {
        const list = Object.entries(rights).map(([operation, columns]) =>
          operation + (columns === true ? '' : ` (${(columns as readonly string[]).map((column) => `"${column}"`).join(', ')})`));
        await db.$executeRawUnsafe(`GRANT ${list.join(', ')} ON public."${table}" TO "${role}"`);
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
