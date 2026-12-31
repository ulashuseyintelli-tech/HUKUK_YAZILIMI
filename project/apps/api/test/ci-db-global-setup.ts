/**
 * jest globalSetup — yalnız CI manifest koşucusu (scripts/run-ci-manifest.cjs) db/* listelerinde, liste başına BİR kez çağırır.
 *
 * Her jest işçisine TEST_DATABASE_URL'deki temiz veritabanının ayrı bir kopyasını kurar (`<ad>_w1`, `_w2`, …). Asıl veritabanına
 * hiçbir test yazmaz; sonraki liste de temiz kopyadan başlar. Kopyaları test/ci-db-global-teardown.ts kaldırır.
 *
 * Tek kullanımlık kopyada commit, WAL'ın diske yazılmasını beklemez (synchronous_commit = off). Listelerin süresinin büyük
 * bölümü ardışık küçük commit'lerdir. DEĞİŞMEYEN: işlem bütünlüğü, yalıtım düzeyi, kilitler, kısıtlar ve commit edilen verinin
 * öteki bağlantılara hemen görünmesi. Ayar yalnız sunucu ÇÖKERSE son commit'lerin kaybolmasına izin verir; hiçbir test sunucuyu
 * çökertmez. Yalnız CI'da (process.env.CI) yazılır: yerelde süre ölçümü olduğundan hızlı çıkmasın.
 *
 * Hedef denetimi tek yerdedir (test/test-db-env.ts): dev veritabanı ya da güvensiz ad burada da hata verir.
 */
import { adminClient, workerDatabases } from './ci-db-workers';

export default async function ciDbGlobalSetup(): Promise<void> {
  const { base, names } = workerDatabases();
  const admin = adminClient();
  try {
    for (const name of names) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}"`); // yarıda kesilmiş önceki koşudan kalmış olabilir
      await admin.$executeRawUnsafe(`CREATE DATABASE "${name}" TEMPLATE "${base}"`);
      if (process.env.CI) await admin.$executeRawUnsafe(`ALTER DATABASE "${name}" SET synchronous_commit = off`);
    }
  } finally {
    await admin.$disconnect();
  }
}
