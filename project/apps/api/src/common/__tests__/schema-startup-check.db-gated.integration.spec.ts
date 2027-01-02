/**
 * Kurulum provası 27.12.2026, B8 — migration'ı eksik veritabanıyla API açılmaz ve nedenini yazar.
 *
 * Eksik şema gerçek PostgreSQL'de kurulur: değişiklik ve denetim aynı işlemdedir, sonda geri sarılır. Kısıtlı kurulum, F03 test rolüne
 * geçilerek ölçülür. Gerçek AppModule'ün denetimi açılışta çağırdığı ayrıca sınanır.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { AppModule } from '../../app.module';
import type { PrismaService } from '../../prisma/prisma.service';
import { SchemaStartupCheck } from '../schema-startup-check';
import { f03TestRole } from './f03-test-role';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('kapsam dışı'); } }));

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Açılış şema denetimi testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('açılış şema denetimi (B8)', () => {
  jest.setTimeout(120_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const warnings = () => warn.mock.calls.map(([text]) => String(text)).filter((text) => text.startsWith('DB_MIGRATION_PENDING'));
  class Rollback extends Error {}

  /** `change` uygulanmış şemada açılış denetimi; sonuç hata iletisi ya da null. Değişiklik kalıcı olmaz. */
  async function check(change: string[], restricted: boolean): Promise<string | null> {
    let result: string | null = null;
    await db.$transaction(async (tx) => {
      for (const sql of change) await tx.$executeRawUnsafe(sql);
      if (restricted) await tx.$executeRawUnsafe(`SET LOCAL ROLE "${f03.role}"`);
      result = await new SchemaStartupCheck(tx as unknown as PrismaService).onModuleInit().then(() => null, (error: Error) => error.message);
      throw new Rollback();
    }, { timeout: 60_000 }).catch((error) => { if (!(error instanceof Rollback)) throw error; });
    return result;
  }

  beforeAll(() => f03.create());
  beforeEach(() => warn.mockClear());
  afterAll(async () => { await f03.drop(); await db.$disconnect(); warn.mockRestore(); });

  describe.each([['tam kurulum', false], ['kısıtlı kurulum', true]])('%s', (_name, restricted) => {
    it('güncel veritabanıyla uyarısız açılır', async () => {
      expect(await check([], restricted)).toBeNull();
      expect(warnings()).toEqual([]);
    });

    it('sürümün tablosu yoksa açılmaz; eksik olanı ve yapılacak işi yazar', async () => {
      const message = await check(['DROP TABLE public."UnownedExpense" CASCADE'], restricted);
      expect(message).toMatch(/^DB_SCHEMA_BEHIND: Uygulama açılamaz\. .* eksik: UnownedExpense tablosu\. .*`prisma migrate deploy`/);
    });

    it('tek sütun ya da tek seçenek değeri eksikse de açılmaz', async () => {
      expect(await check(['ALTER TABLE public."Client" DROP COLUMN "displayName" CASCADE'], restricted)).toContain('eksik: Client.displayName. ');
      expect(await check([`ALTER TYPE public."UserRole" RENAME VALUE 'VIEWER' TO 'ESKI'`], restricted)).toContain('eksik: UserRole=VIEWER. ');
    });

    it('fazladan tablo ve sütun engel değildir (eski sürüme dönüş)', async () => {
      expect(await check(['CREATE TABLE public."YeniSurumTablosu" (id text)', 'ALTER TABLE public."Client" ADD COLUMN "yeniSurumSutunu" text'], restricted)).toBeNull();
    });
  });

  it('yalnız kural ekleyen migration bekliyorsa tam kurulum adıyla uyarır, kısıtlı rol geçmişi okuyamaz', async () => {
    const pending = [`UPDATE public._prisma_migrations SET finished_at = NULL WHERE migration_name = '20261227120100_unowned_expense'`];
    expect(await check(pending, false)).toBeNull();
    expect(warnings()).toEqual([expect.stringContaining('20261227120100_unowned_expense')]);
    warn.mockClear();
    expect(await check(pending, true)).toBeNull();
    expect(warnings()).toEqual([]);
  });

  it('AppModule denetimi açılışta çalıştırır', () => {
    expect(Reflect.getMetadata('providers', AppModule)).toContain(SchemaStartupCheck);
  });
});
