/**
 * K-EK-25 — bozuk yedekten dönüş: `scripts/verified-restore.cjs` gerçek PostgreSQL ve gerçek `pg_dump` / `pg_restore` ile.
 *
 * Kabul ölçütü: bozuk arşiv provasında hedef ad hiç değişmez. Her denemeden önce ve sonra bu testin bütün veritabanlarının adı
 * VE kimliği (oid) ile hedefin içindeki işaret satırı karşılaştırılır. Veritabanlarını test açar ve kaldırır; veri sentetiktir.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Geri yükleme testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const CLI = resolve(__dirname, '../../../scripts/verified-restore.cjs');
const ROWS = 3000;

describeDb('Doğrulanmış geri yükleme (K-EK-25)', () => {
  jest.setTimeout(120_000);
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const source = `kaynak_test_${suffix}`;
  const target = `hedef_test_${suffix}`;
  const directory = mkdtempSync(join(tmpdir(), 'kek25-db-'));
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const good = join(directory, 'saglam.dump');
  // Araçlar sunucunun kapsayıcısından alınır (sürüm aynıdır); sunucu kapsayıcıda değilse PATH'teki araçlar kullanılır.
  const published = `:${new URL(TEST_DB_URL || 'http://x').port || 5432}->`;
  const container = spawnSync('docker', ['ps', '--format', '{{.Names}} {{.Ports}}'], { encoding: 'utf8' }).stdout
    ?.split('\n').find((line) => line.includes(published))?.split(' ')[0];

  function run(command: 'backup' | 'restore', database: string, archive: string, tools = container) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, command, `--database=${database}`, `--archive=${archive}`, ...(tools ? [`--container=${tools}`] : [])], { encoding: 'utf8' });
    return { status, output: stdout + stderr };
  }

  async function sql<T = unknown>(database: string, ...statements: string[]): Promise<T[]> {
    const url = new URL(TEST_DB_URL);
    url.pathname = `/${database}`;
    const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    try {
      let rows: T[] = [];
      for (const statement of statements) rows = await client.$queryRawUnsafe<T[]>(statement);
      return rows;
    } finally {
      await client.$disconnect();
    }
  }

  const databases = async () => Object.fromEntries((await db.$queryRaw<{ name: string; oid: string }[]>`
    SELECT datname::text AS name, oid::text AS oid FROM pg_database WHERE datname LIKE ${`%${suffix}%`} ORDER BY 1`).map((row) => [row.name, row.oid]));
  const state = async () => ({ databases: await databases(), marker: await sql(target, 'SELECT deger FROM isaret') });

  /** Arşivin değiştirilmiş kopyası; kaydın içeriği istenirse başka bir yedekten gelir, özeti istenirse yeniden hesaplanır. */
  function variant(name: string, bytes: Buffer, { from = good, digest }: { from?: string; digest: 'kayıttaki' | 'yeniden' }) {
    const path = join(directory, `${name}.dump`);
    const record = JSON.parse(readFileSync(`${from}.json`, 'utf8'));
    writeFileSync(path, bytes);
    writeFileSync(`${path}.json`, JSON.stringify(digest === 'kayıttaki' ? record : { ...record, sha256: createHash('sha256').update(bytes).digest('hex') }));
    return path;
  }
  const truncated = () => readFileSync(good).subarray(0, readFileSync(good).length / 2);
  const flipped = () => {
    const bytes = readFileSync(good);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    return bytes;
  };

  /** Betik reddeder; hiçbir veritabanının adı, kimliği ve hedefin içeriği değişmez, geçici veritabanı kalmaz. */
  async function expectRefused(archive: string, reason: string | RegExp) {
    const before = await state();
    const { status, output } = run('restore', target, archive);
    expect({ status, output }).toEqual({ status: 1, output: expect.stringMatching(reason) });
    expect(await state()).toEqual(before);
    expect(before.marker).toEqual([{ deger: 'yedekten önceki hedef' }]);
  }

  beforeAll(async () => {
    await db.$executeRawUnsafe(`CREATE DATABASE "${source}"`);
    await db.$executeRawUnsafe(`CREATE DATABASE "${target}"`);
    await sql(target, 'CREATE TABLE isaret (deger text)', `INSERT INTO isaret VALUES ('yedekten önceki hedef')`);
    await sql(
      source,
      'CREATE TABLE "Dosya" (id int PRIMARY KEY)',
      // Son CHECK, `BETWEEN` nedeniyle geri yüklemede başka ayraçlarla yazılır; sağlam arşiv yine de kabul edilmelidir.
      `CREATE TABLE "Kalem" (id int PRIMARY KEY, "dosyaId" int NOT NULL REFERENCES "Dosya"(id), metin text NOT NULL,
        CONSTRAINT "Kalem_aralik" CHECK (id BETWEEN 1 AND 100000 AND metin <> ''))`,
      'CREATE UNIQUE INDEX "Kalem_tek" ON "Kalem" ("dosyaId", metin) WHERE id > 0',
      `CREATE FUNCTION degismez() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'değişmez'; END $$`,
      'CREATE TRIGGER "Kalem_degismez" BEFORE UPDATE ON "Kalem" FOR EACH ROW EXECUTE FUNCTION degismez()',
      'INSERT INTO "Dosya" SELECT generate_series(1, 10)',
      `INSERT INTO "Kalem" SELECT n, 1 + n % 10, md5(n::text) FROM generate_series(1, ${ROWS}) n`,
    );
    expect(run('backup', source, good)).toEqual({ status: 0, output: expect.stringContaining('GEÇTİ: yedek alındı') });
  });

  afterAll(async () => {
    for (const name of Object.keys(await databases())) await db.$executeRawUnsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await db.$disconnect();
    rmSync(directory, { recursive: true });
  });

  it('yarıda kesilmiş ve tek baytı değişmiş arşivi, özeti tutmadığı için sunucuya dokunmadan reddeder', async () => {
    await expectRefused(variant('kesik', truncated(), { digest: 'kayıttaki' }), 'özeti kaydındakiyle aynı değil');
    await expectRefused(variant('bozuk', flipped(), { digest: 'kayıttaki' }), 'özeti kaydındakiyle aynı değil');
  });

  it('bozukluk özetten önce olmuşsa yükleme geçici adda durur; hedef ad değişmez, yarı dolu veritabanı kalmaz', async () => {
    await expectRefused(variant('kesik-ozetli', truncated(), { digest: 'yeniden' }), /pg_restore hata verdi[\s\S]*Hedef değişmedi/);
    await expectRefused(variant('bozuk-ozetli', flipped(), { digest: 'yeniden' }), /pg_restore hata verdi[\s\S]*Hedef değişmedi/);
  });

  it('hatasız yüklenen ama satırı ve kısıtı eksik arşivi sayım ve kısıt denetiminde reddeder', async () => {
    const less = join(directory, 'eksik.dump');
    await sql(source, `DELETE FROM "Kalem" WHERE id = ${ROWS}`, 'ALTER TABLE "Kalem" DROP CONSTRAINT "Kalem_dosyaId_fkey"');
    expect(run('backup', source, less).status).toBe(0);
    const archive = variant('eksik-kayitli', readFileSync(less), { digest: 'yeniden' });
    await expectRefused(archive, new RegExp(
      `kayıtla aynı değil:[\\s\\S]*satır public\\."Kalem": kayıtta ${ROWS}; yüklenende ${ROWS - 1}[\\s\\S]*kısıt public\\."Kalem" Kalem_dosyaId_fkey: kayıtta FOREIGN KEY .*; yüklenende yok[\\s\\S]*Hedef değişmedi`,
    ));
  });

  it('dökümün taşımadığı veritabanı ayarı varsa sessizce kaybetmez; adını yazıp durur', async () => {
    const configured = join(directory, 'ayarli.dump');
    await db.$executeRawUnsafe(`ALTER DATABASE "${source}" SET lock_timeout TO '7s'`);
    expect(run('backup', source, configured).status).toBe(0);
    await expectRefused(configured, /veritabanı ayarı -: kayıtta \{lock_timeout=7s\}; yüklenende yok/);
  });

  it('hedefe bağlı oturum varken yükleme doğrulansa da ad değişmez', async () => {
    const url = new URL(TEST_DB_URL);
    url.pathname = `/${target}`;
    const application = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    await application.$queryRaw`SELECT 1`;
    try {
      await expectRefused(good, /açık oturum var\. Hedefi kullanan uygulamayı durdurup[\s\S]*Hedef değişmedi/);
    } finally {
      await application.$disconnect();
    }
  });

  it('sağlam arşivde hedef ad doğrulanmış veriyi gösterir; önceki veritabanı silinmez', async () => {
    const before = await databases();
    const { status, output } = run('restore', target, good);
    expect({ status, output }).toEqual({ status: 0, output: expect.stringContaining(`GEÇTİ: ${target} doğrulanmış yedekten açıldı. Önceki veritabanı silinmedi: ${target}_onceki_`) });

    const after = await databases();
    const previous = Object.keys(after).find((name) => after[name] === before[target])!;
    expect(output).toContain(previous);
    expect(Object.keys(after).sort()).toEqual([source, target, previous].sort());
    expect(await sql(previous, 'SELECT deger FROM isaret')).toEqual([{ deger: 'yedekten önceki hedef' }]);
    expect(await sql(target, 'SELECT count(*)::int AS n FROM "Kalem"')).toEqual([{ n: ROWS }]);
    await expect(sql(target, `INSERT INTO "Kalem" VALUES (${ROWS + 1}, 999, 'olmayan dosya')`)).rejects.toThrow('Kalem_dosyaId_fkey');
    await expect(sql(target, `UPDATE "Kalem" SET metin = 'x' WHERE id = 1`)).rejects.toThrow('değişmez');
  });

  it('hedef hiç yoksa doğrulanmış yedekle açılır', async () => {
    const lost = `kayip_test_${suffix}`;
    expect(run('restore', lost, good)).toEqual({ status: 0, output: expect.stringMatching(new RegExp(`GEÇTİ: ${lost} doğrulanmış yedekten açıldı\\.\\s*$`)) });
    expect(await sql(lost, 'SELECT count(*)::int AS n FROM "Kalem"')).toEqual([{ n: ROWS }]);
  });

  it('yedek var olan dosyanın üzerine yazılmaz; yarıda kalan yedek dosyası bırakılmaz', () => {
    const digest = createHash('sha256').update(readFileSync(good)).digest('hex');
    expect(run('backup', source, good)).toEqual({ status: 1, output: expect.stringContaining('üzerine yazılmaz') });
    expect(createHash('sha256').update(readFileSync(good)).digest('hex')).toBe(digest);

    const failed = join(directory, 'yarim.dump');
    expect(run('backup', source, failed, `olmayan-kapsayici-${suffix}`).status).toBe(1);
    expect([existsSync(failed), existsSync(`${failed}.json`)]).toEqual([false, false]);
  });
});
