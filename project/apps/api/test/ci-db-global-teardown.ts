/**
 * jest globalTeardown — test/ci-db-global-setup.ts'in kurduğu işçi veritabanlarını kaldırır; başka veritabanına dokunmaz.
 * CI_MANIFEST_KEEP_WORKER_DBS verilirse kopyalar incelenmek üzere bırakılır.
 */
import { adminClient, workerDatabases } from './ci-db-workers';

export default async function ciDbGlobalTeardown(): Promise<void> {
  if (process.env.CI_MANIFEST_KEEP_WORKER_DBS) return;
  const admin = adminClient();
  try {
    // FORCE: test dosyasının kapatmadığı bağlantı silmeyi engellemesin
    for (const name of workerDatabases().names) await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.$disconnect();
  }
}
