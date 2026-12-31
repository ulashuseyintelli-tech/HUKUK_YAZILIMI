/**
 * jest setupFiles — test framework VE test-file modülleri (dolayısıyla @prisma/client require'ı)
 * YÜKLENMEDEN önce çalışır. DATABASE_URL'i fail-safe değere pinler → prod/.env sızıntısı engellenir.
 * bkz test/test-db-env.ts
 */
import { applyTestDatabaseEnv, resolveTestDatabaseUrl, workerDatabaseUrl } from './test-db-env';

// CI koşucusu db/* listelerini jest işçileriyle koşar; her işçi yalnız kendi veritabanını görür. Jest her test dosyasına ortamın
// ayrı bir kopyasını verir; ad bu yüzden her dosyada ana adresten yeniden kurulur.
if (process.env.CI_MANIFEST_DB_WORKERS) {
  process.env.TEST_DATABASE_URL = workerDatabaseUrl(
    resolveTestDatabaseUrl(),
    Number(process.env.JEST_WORKER_ID),
    Number(process.env.CI_MANIFEST_DB_WORKERS),
  );
}
applyTestDatabaseEnv(process.env);
// CI koşucusu (run-ci-manifest.cjs) jest'i komut satırı yerine runCLI ile açar; jest komutunun yaptığı bu ayar orada boş kalır.
process.env.NODE_ENV ??= 'test';
