/**
 * jest globalSetup — yalnız CI manifest koşucusu (scripts/run-ci-manifest.cjs) db/* listelerinde, liste başına BİR kez çağırır.
 *
 * Tek kullanımlık test veritabanında commit, WAL'ın diske yazılmasını beklemez (synchronous_commit = off). Listelerin
 * süresinin büyük bölümü ardışık küçük commit'lerdir. DEĞİŞMEYEN: işlem bütünlüğü, yalıtım düzeyi, kilitler, kısıtlar ve
 * commit edilen verinin öteki bağlantılara hemen görünmesi. Ayar yalnız sunucu ÇÖKERSE son commit'lerin kaybolmasına izin
 * verir; hiçbir test sunucuyu çökertmez.
 *
 * Ayar veritabanında KALICIDIR; bu yüzden yalnız CI'da (process.env.CI) yazılır: yereldeki bir test veritabanı sonradan süre
 * ölçümünde kullanılırsa sonuç olduğundan hızlı çıkmasın.
 *
 * Hedef denetimi tek yerdedir (test/test-db-env.ts): dev veritabanı ya da güvensiz ad burada da hata verir.
 */
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from './test-db-env';

export default async function ciDbGlobalSetup(): Promise<void> {
  const url = resolveTestDatabaseUrl();
  if (!url) throw new Error('db/* manifesti için TEST_DATABASE_URL zorunlu.');
  if (!process.env.CI) return;
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    await db.$executeRawUnsafe(
      `DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET synchronous_commit = off', current_database()); END $$`,
    );
  } finally {
    await db.$disconnect();
  }
}
