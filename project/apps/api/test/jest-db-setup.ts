/**
 * jest setupFiles — test framework VE test-file modülleri (dolayısıyla @prisma/client require'ı)
 * YÜKLENMEDEN önce çalışır. DATABASE_URL'i fail-safe değere pinler → prod/.env sızıntısı engellenir.
 * bkz test/test-db-env.ts
 */
import { applyTestDatabaseEnv } from './test-db-env';

applyTestDatabaseEnv(process.env);
// CI koşucusu (run-ci-manifest.cjs) jest'i komut satırı yerine runCLI ile açar; jest komutunun yaptığı bu ayar orada boş kalır.
process.env.NODE_ENV ??= 'test';
// Müvekkil bazında mali görme izni (owner kararı 27.12.2026, soru 17) varsayılan AÇIKTIR ve yalnız testte kapatılabilir. Kuraldan önce
// yazılmış testler kendi konularını izin kurmadan ölçer; kuralı ölçen testler anahtarı kendileri siler.
process.env.OFFICE_CLIENT_FINANCE_SCOPE ??= 'off';
