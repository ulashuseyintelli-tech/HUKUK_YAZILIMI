/**
 * jest setupFiles — test framework VE test-file modülleri (dolayısıyla @prisma/client require'ı)
 * YÜKLENMEDEN önce çalışır. DATABASE_URL'i fail-safe değere pinler → prod/.env sızıntısı engellenir.
 * bkz test/test-db-env.ts
 */
import { applyTestDatabaseEnv } from './test-db-env';

applyTestDatabaseEnv(process.env);
// CI koşucusu (run-ci-manifest.cjs) jest'i komut satırı yerine runCLI ile açar; jest komutunun yaptığı bu ayar orada boş kalır.
process.env.NODE_ENV ??= 'test';
