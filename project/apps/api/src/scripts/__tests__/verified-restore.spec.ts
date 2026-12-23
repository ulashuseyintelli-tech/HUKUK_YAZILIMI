/**
 * K-EK-25 — `scripts/verified-restore.cjs` yalnız bu bilgisayardaki tek kullanımlık sunucuda çalışır ve doğrulanamayan
 * arşivde sunucuya hiç bağlanmaz.
 *
 * Betiğin kendisi ayrı süreç olarak çalıştırılır; hiçbir veritabanı gerekmez (adres kapalı bir porttur). Gerçek yükleme ve
 * ad değişimi `verified-restore.db-gated.integration` testindedir.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI = resolve(__dirname, '../../../scripts/verified-restore.cjs');
const { assertNoWorkDatabase } = jest.requireActual(CLI) as { assertNoWorkDatabase(names: string[]): void };

const PASSWORD = 'sentetik-parola';
const LOCAL = `postgresql://postgres:${PASSWORD}@127.0.0.1:1/hukuk_test`;

describe('Doğrulanmış geri yükleme — güvenlik denetimi (K-EK-25)', () => {
  jest.setTimeout(60_000);
  const directory = mkdtempSync(join(tmpdir(), 'kek25-'));
  const archive = join(directory, 'yedek.dump');
  const bytes = Buffer.from('sentetik arşiv');

  beforeAll(() => {
    writeFileSync(archive, bytes);
    writeFileSync(`${archive}.json`, JSON.stringify({ sha256: createHash('sha256').update(bytes).digest('hex') }));
  });
  afterAll(() => rmSync(directory, { recursive: true }));

  function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env: { ...process.env, TEST_DATABASE_URL: LOCAL, ...env },
    });
    return { status, stdout, stderr };
  }
  const restore = (database: string, env?: NodeJS.ProcessEnv, file = archive) => run(['restore', `--database=${database}`, `--archive=${file}`], env);

  it.each<[string, string, NodeJS.ProcessEnv, string]>([
    ['TEST_DATABASE_URL yoksa (DATABASE_URL yazılı olsa bile)', 'hedef_test', { TEST_DATABASE_URL: '', DATABASE_URL: LOCAL }, 'TEST_DATABASE_URL yazılmadı'],
    ['sunucu başka bilgisayardaysa', 'hedef_test', { TEST_DATABASE_URL: LOCAL.replace('127.0.0.1', '192.0.2.10') }, 'sunucu bu bilgisayarda değil'],
    ['canlı sistemin portunda', 'hedef_test', { TEST_DATABASE_URL: LOCAL.replace(':1/', ':5433/') }, '5433 canlı sistemin portudur'],
    ['üretim ortamında', 'hedef_test', { NODE_ENV: 'production' }, 'üretim ortamında çalışmaz'],
    ['hedef geliştirme veritabanıysa', 'hukuk_db', {}, 'tek kullanımlık bir veritabanı adı değil'],
    ["'test' ayrı bir sözcük değilse", 'hukuk_latest', {}, 'tek kullanımlık bir veritabanı adı değil'],
    ['ad SQL taşıyorsa', 'x_test"; DROP DATABASE "y', {}, 'tek kullanımlık bir veritabanı adı değil'],
    ['ad, geçici adın sığmayacağı kadar uzunsa', `test_${'x'.repeat(36)}`, {}, 'en çok 40 karakterdir'],
  ])('%s çalışmaz ve nedenini yazar', (_name, database, env, reason) => {
    const { status, stdout, stderr } = restore(database, env);
    expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
    expect(stderr).toMatch(/^GEÇMEDİ: güvenlik denetimi: /);
    expect(stderr).toContain(reason);
    expect(stderr).not.toContain(PASSWORD);
  });

  it('yedek alırken de aynı kurallar geçerlidir', () => {
    expect(run(['backup', '--database=hukuk_db', `--archive=${join(directory, 'yeni.dump')}`])).toMatchObject({
      status: 1, stderr: expect.stringContaining('tek kullanımlık bir veritabanı adı değil'),
    });
  });

  it('sunucuda çalışma veritabanı varsa o sunucuya dokunmaz', () => {
    expect(() => assertNoWorkDatabase(['postgres', 'hukuk_test'])).not.toThrow();
    expect(() => assertNoWorkDatabase(['postgres', 'hukuk_db', 'hukuk_test'])).toThrow('tek kullanımlık sunucu değil');
  });

  it('özeti tutmayan ya da kaydı olmayan arşivde sunucuya hiç bağlanmaz', () => {
    const damaged = join(directory, 'bozuk.dump');
    writeFileSync(damaged, bytes.subarray(1));
    expect(restore('hedef_test', {}, damaged)).toMatchObject({ status: 1, stderr: expect.stringMatching(/kaydı .* yok ya da okunamadı.* Hiçbir veritabanına dokunulmadı/) });
    writeFileSync(`${damaged}.json`, JSON.stringify({ sha256: createHash('sha256').update(bytes).digest('hex') }));
    expect(restore('hedef_test', {}, damaged)).toMatchObject({ status: 1, stderr: expect.stringMatching(/özeti kaydındakiyle aynı değil.* Hiçbir veritabanına dokunulmadı/) });
  });

  it('adresin içindeki `host` ayarı denetlenen sunucunun yerine geçemez', () => {
    const { status, stderr } = restore('hedef_test', { TEST_DATABASE_URL: `${LOCAL}?host=192.0.2.10` });
    expect(status).toBe(1);
    expect(stderr).toContain('127.0.0.1:1');
    expect(stderr).not.toMatch(/192\.0\.2\.10|sentetik-parola/);
  });

  it.each([[[]], [['restore']], [['sil', '--database=hedef_test', '--archive=x']], [['restore', '--database=hedef_test', '--archive=x', '--zorla']]])(
    'eksik ya da bilinmeyen komutta kullanımı yazar: %j', (args) => {
      expect(run(args)).toMatchObject({ status: 1, stderr: expect.stringMatching(/^GEÇMEDİ: kullanım: .*<backup\|restore>/) });
    },
  );
});
