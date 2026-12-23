#!/usr/bin/env node
'use strict';
/**
 * Doğrulanmış geri yükleme provası (K-EK-25).
 *
 * `pg_restore` bozuk arşivde hata verir ama hedefi yarı dolu bırakır. Bu betik arşivi hedefin üstüne hiç yüklemez:
 *   1. Arşivin SHA-256 özeti, yedek alınırken yazılan kayıtla (`<arşiv>.json`) karşılaştırılır.
 *   2. Arşiv geçici bir veritabanına yüklenir.
 *   3. Tablo başına satır sayısı, kısıtlar, indeksler, tetikleyiciler ve veritabanı ayarları kayıtla karşılaştırılır.
 *   4. Hepsi tutarsa iki ad TEK işlemde değişir. Önceki veritabanı silinmez; yeni adı yazdırılır.
 * Bir adım geçmezse geçici veritabanı silinir, hedef ad değişmez ve çıkış kodu 1 olur.
 *
 * Yalnız tek kullanımlık sunucu içindir (kurallar `disposableServer` içinde); canlıda çalışmaz.
 * Önce hedefi kullanan uygulama durdurulur: açık bağlantı varken ad değişmez.
 * Betik yarıda kesilirse `<hedef>_yukleme_…` adlı veritabanı kalabilir; hedef değildir.
 *
 * Kullanım (`apps/api` dizininde; TEST_DATABASE_URL tek kullanımlık sunucuyu gösterir):
 *   node scripts/verified-restore.cjs backup  --database=<kaynak> --archive=<dosya>
 *   node scripts/verified-restore.cjs restore --database=<hedef>  --archive=<dosya>
 * pg_dump / pg_restore bu bilgisayarda yoksa sunucunun kapsayıcısındakiler kullanılır: --container=<ad>
 */
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { parseArgs } = require('node:util');

const USAGE = 'node scripts/verified-restore.cjs <backup|restore> --database=<ad> --archive=<dosya> [--container=<ad>]';
const HOUR = 3_600_000;

/** Nedeni operatöre yazılacak beklenen ret. */
class Refused extends Error {}

/** Yalnız bu bilgisayardaki tek kullanımlık sunucu. Adresin ek ayarları (`?host=…`) bağlantıya taşınmaz. */
function disposableServer(database, container) {
  const refuse = (reason) => { throw new Refused(`güvenlik denetimi: ${reason}`); };
  if (process.env.NODE_ENV === 'production') refuse('üretim ortamında çalışmaz (NODE_ENV=production).');
  let url;
  try {
    url = new URL(process.env.TEST_DATABASE_URL);
  } catch {
    refuse('TEST_DATABASE_URL yazılmadı ya da okunamadı; DATABASE_URL bilerek kullanılmaz.');
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) refuse('sunucu bu bilgisayarda değil.');
  if (url.port === '5433') refuse('5433 canlı sistemin portudur.');
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(database) || !/(^|_)test(_|$)/.test(database)) {
    refuse(`'${database}' tek kullanımlık bir veritabanı adı değil. Ad 'test' sözcüğünü taşımalı; yalnız küçük harf, rakam ve _ içerebilir, en çok 40 karakterdir.`);
  }
  const port = url.port || '5432';
  return {
    container,
    user: decodeURIComponent(url.username),
    env: { PGHOST: url.hostname.replace(/[[\]]/g, ''), PGPORT: port, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password) },
    open(name) {
      const address = new URL(`postgresql://${url.hostname}:${port}/${name}?connection_limit=1`);
      address.username = url.username;
      address.password = url.password;
      const { PrismaClient } = require('@prisma/client');
      return new PrismaClient({ datasources: { db: { url: address.toString() } } });
    },
  };
}

function assertNoWorkDatabase(names) {
  if (names.includes('hukuk_db')) throw new Refused('güvenlik denetimi: sunucuda çalışma veritabanı (hukuk_db) var; tek kullanımlık sunucu değil.');
}

/** pg_dump / pg_restore. Bağlantı bilgisi komut satırına yazılmaz; hata çıktısının yalnız ilk satırı aktarılır. */
function runTool(server, tool, args, stdio) {
  const [command, leading] = server.container
    ? ['docker', ['exec', '-i', server.container, tool, `--username=${server.user}`]]
    : [tool, []];
  return new Promise((resolve, reject) => {
    let errors = '';
    const child = spawn(command, [...leading, ...args], { stdio: [...stdio, 'pipe'], env: { ...process.env, ...server.env } });
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('error', () => reject(new Refused(`${command} çalıştırılamadı. PostgreSQL araçları bu bilgisayarda yoksa --container=<kapsayıcı adı> yazın.`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Refused(`${tool} hata verdi (kod ${code}): ${errors.trim().split('\n')[0].slice(0, 300)}`))));
  });
}

async function withFile(path, flags, use) {
  const file = fs.openSync(path, flags);
  try {
    return await use(file);
  } finally {
    fs.closeSync(file);
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Veritabanının ne taşıdığı: satır sayıları, bütünlük kuralları ve dökümün taşımadığı veritabanı ayarları. Satır içeriği okunmaz.
 * Kural metinleri ayraçsız karşılaştırılır: PostgreSQL yeniden yüklenen `(a AND b) AND c` ifadesini `a AND b AND c` yazar.
 */
async function measure(tx) {
  // Adlar şemasıyla yazılsın: ölçüm, oturumun arama yoluna bağlı olmasın.
  await tx.$executeRawUnsafe('SET LOCAL search_path TO pg_catalog');
  const rules = await tx.$queryRawUnsafe(`
    WITH own AS (SELECT oid FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'),
         db AS (SELECT * FROM pg_database WHERE datname = current_database())
    SELECT 'satır ' || oid::regclass::text AS item, NULL AS value, oid::regclass::text AS "table" FROM pg_class
      WHERE relkind = 'r' AND relnamespace IN (SELECT oid FROM own)
    UNION ALL SELECT format('kısıt %s %s', conrelid::regclass, conname), translate(pg_get_constraintdef(oid), '()', ''), NULL FROM pg_constraint
      WHERE connamespace IN (SELECT oid FROM own)
    UNION ALL SELECT format('indeks %s', c.oid::regclass), translate(pg_get_indexdef(c.oid), '()', ''), NULL FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indisvalid AND c.relnamespace IN (SELECT oid FROM own)
    UNION ALL SELECT format('tetikleyici %s %s', t.tgrelid::regclass, t.tgname), translate(pg_get_triggerdef(t.oid), '()', '') || ' ' || t.tgenabled::text, NULL
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace IN (SELECT oid FROM own)
    UNION ALL SELECT 'veritabanı sahibi', pg_get_userbyid(datdba)::text, NULL FROM db
    UNION ALL SELECT 'veritabanı dili', concat_ws(' ', pg_encoding_to_char(encoding), datcollate, datctype, datlocprovider), NULL FROM db
    UNION ALL SELECT 'veritabanı hakları', datacl::text, NULL FROM db WHERE datacl IS NOT NULL
    UNION ALL SELECT format('veritabanı ayarı %s', s.setrole::regrole), s.setconfig::text, NULL FROM pg_db_role_setting s JOIN db ON db.oid = s.setdatabase`);
  const content = {};
  for (const { item, value, table } of rules) {
    content[item] = table ? String((await tx.$queryRawUnsafe(`SELECT count(*) AS n FROM ONLY ${table}`))[0].n) : value;
  }
  return content;
}

function differences(expected, actual) {
  const found = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter((item) => expected[item] !== actual[item])
    .map((item) => `\n  - ${item}: kayıtta ${expected[item] ?? 'yok'}; yüklenende ${actual[item] ?? 'yok'}`);
  return found.length > 10 ? [...found.slice(0, 10), `\n  - … ve ${found.length - 10} fark daha`] : found;
}

/** Döküm ve sayım aynı anlık görüntüden alınır; o sırada yazan olsa da ikisi birbirini tutar. */
async function backup(server, database, archive) {
  if (fs.existsSync(archive)) throw new Refused(`${archive} zaten var; yedeğin üzerine yazılmaz.`);
  const source = server.open(database);
  let created = false;
  try {
    const record = await source.$transaction(async (tx) => {
      const [{ snapshot }] = await tx.$queryRawUnsafe('SELECT pg_export_snapshot() AS snapshot');
      const [create] = await tx.$queryRawUnsafe(`SELECT pg_get_userbyid(datdba)::text AS owner, pg_encoding_to_char(encoding)::text AS encoding,
        datcollate::text AS collate, datctype::text AS ctype FROM pg_database WHERE datname = current_database()`);
      await withFile(archive, 'wx', (file) => {
        created = true;
        return runTool(server, 'pg_dump', ['--format=custom', `--snapshot=${snapshot}`, `--dbname=${database}`], ['ignore', file]);
      });
      return { create, content: await measure(tx) };
    }, { isolationLevel: 'RepeatableRead', timeout: HOUR });
    fs.writeFileSync(`${archive}.json`, JSON.stringify({ sha256: await sha256(archive), ...record }, null, 1), { flag: 'wx' });
  } catch (error) {
    if (created) fs.unlinkSync(archive); // yarım dosya yedek sanılmasın
    throw error;
  } finally {
    await source.$disconnect();
  }
  return `yedek alındı: ${archive} ve kaydı ${archive}.json. Kayıt arşivle birlikte saklanır; onsuz geri yükleme yapılmaz.`;
}

async function restore(server, target, archive) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(`${archive}.json`, 'utf8'));
  } catch {
    throw new Refused(`arşivin kaydı (${archive}.json) yok ya da okunamadı; içerik doğrulanamaz. Hiçbir veritabanına dokunulmadı.`);
  }
  if ((await sha256(archive)) !== record.sha256) {
    throw new Refused('arşivin özeti kaydındakiyle aynı değil: dosya bozuk, eksik ya da değiştirilmiş. Hiçbir veritabanına dokunulmadı.');
  }

  const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Istanbul' }).replace(/\D/g, '');
  const temporary = `${target}_yukleme_${stamp}`;
  const previous = `${target}_onceki_${stamp}`;
  const admin = server.open('postgres');
  const identities = async () => new Map((await admin.$queryRawUnsafe('SELECT datname::text AS name, oid::text AS oid FROM pg_database')).map((row) => [row.name, row.oid]));
  try {
    const before = await identities();
    assertNoWorkDatabase([...before.keys()]);
    const { owner, encoding, collate, ctype } = record.create;
    const [{ statement }] = await admin.$queryRaw`SELECT format('CREATE DATABASE %I OWNER %I TEMPLATE template0 ENCODING %L LC_COLLATE %L LC_CTYPE %L',
      ${temporary}::text, ${owner}::text, ${encoding}::text, ${collate}::text, ${ctype}::text) AS statement`;
    await admin.$executeRawUnsafe(statement);
    // Buradan sonraki her hatada yalnız az önce açılan geçici veritabanı silinir.
    try {
      await withFile(archive, 'r', (file) => runTool(server, 'pg_restore', ['--exit-on-error', `--dbname=${temporary}`], [file, 'ignore']));

      const loaded = server.open(temporary);
      const content = await loaded.$transaction(measure, { timeout: HOUR }).finally(() => loaded.$disconnect());
      const found = differences(record.content, content);
      if (found.length) throw new Refused(`yüklenen veritabanı kayıtla aynı değil:${found.join('')}`);

      await admin.$transaction([
        ...(before.has(target) ? [admin.$executeRawUnsafe(`ALTER DATABASE "${target}" RENAME TO "${previous}"`)] : []),
        admin.$executeRawUnsafe(`ALTER DATABASE "${temporary}" RENAME TO "${target}"`),
      ]);
    } catch (error) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${temporary}" WITH (FORCE)`);
      const reason = error.meta?.code === '55006' ? 'hedefe bağlı açık oturum var. Hedefi kullanan uygulamayı durdurup yeniden çalıştırın.' : describe(error);
      const unchanged = (await identities()).get(target) === before.get(target);
      throw new Refused(`${reason}\n${unchanged ? `Hedef değişmedi: ${target}. Geçici veritabanı silindi.` : `DİKKAT: ${target} adı değişmiş; elle denetleyin.`}`);
    }
    return `${target} doğrulanmış yedekten açıldı.${before.has(target) ? ` Önceki veritabanı silinmedi: ${previous}.` : ''}`;
  } finally {
    await admin.$disconnect();
  }
}

/** Prisma iletisinin son satırı nedeni taşır; bağlantı dizesi ve parola içermez. */
function describe(error) {
  return error instanceof Refused ? error.message : String(error.message).trim().split('\n').pop().slice(0, 300);
}

async function main() {
  let options;
  try {
    options = parseArgs({ allowPositionals: true, options: { database: { type: 'string' }, archive: { type: 'string' }, container: { type: 'string' } } });
  } catch {
    throw new Refused(`kullanım: ${USAGE}`);
  }
  const { positionals: [command, ...rest], values: { database, archive, container } } = options;
  const action = { backup, restore }[command];
  if (!action || rest.length || !database || !archive) throw new Refused(`kullanım: ${USAGE}`);
  return action(disposableServer(database, container), database, archive);
}

if (require.main === module) {
  main().then(
    (result) => console.log(`GEÇTİ: ${result}`),
    (error) => {
      console.error(`GEÇMEDİ: ${describe(error)}`);
      process.exitCode = 1;
    },
  );
}

module.exports = { assertNoWorkDatabase };
