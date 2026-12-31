/** İşçi veritabanlarının adları ve onları kurup kaldıran bağlantı (ci-db-global-setup / -teardown). */
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl, workerDatabaseUrl } from './test-db-env';

function baseUrl(): string {
  const url = resolveTestDatabaseUrl();
  if (!url) throw new Error('db/* manifesti için TEST_DATABASE_URL zorunlu.');
  return url;
}

/** Ad doğrudan SQL'e yazılır; PostgreSQL 63 karakterden uzun adı sessizce kısaltır ve iki işçi aynı ada düşerdi. */
function databaseName(url: string): string {
  const name = new URL(url).pathname.slice(1);
  if (!/^[a-z0-9_]{1,63}$/i.test(name)) throw new Error(`Test veritabanı adı desteklenmiyor: '${name}'.`);
  return name;
}

export function workerDatabases(): { base: string; names: string[] } {
  const url = baseUrl();
  const workers = Number(process.env.CI_MANIFEST_DB_WORKERS);
  workerDatabaseUrl(url, 1, workers); // geçersiz işçi sayısı burada hata verir
  const names = Array.from({ length: workers }, (_, i) => databaseName(workerDatabaseUrl(url, i + 1, workers)));
  return { base: databaseName(url), names };
}

/** Kopyalama, kaynağa açık bağlantı kalmamasını ister → sunucunun `postgres` veritabanına bağlanır. */
export function adminClient(): PrismaClient {
  const url = new URL(baseUrl());
  url.pathname = '/postgres';
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}
