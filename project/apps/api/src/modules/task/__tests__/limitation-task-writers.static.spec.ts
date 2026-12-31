import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Owner kararı 27.12.2026, soru 30: zamanaşımı görevini kapatabilen her yol aynı şartı arar. Görev satırına yazan üretim
 * dosyaları burada sayılıdır; yeni bir yazan eklenirse bu test kırmızıya döner ve yolun şartı arayıp aramadığına bakılır.
 */
const SRC = join(__dirname, '..', '..', '..');
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
  return /\.ts$/.test(name) && !/\.(spec|test|d)\.ts$/.test(name) ? [path] : [];
});
const read = (path: string) => readFileSync(path, 'utf8');
const name = (path: string) => relative(SRC, path).split(sep).join('/');
const WRITES = /\.task\s*\.(update|updateMany|upsert|delete|deleteMany)\(|(UPDATE|DELETE FROM)\s+"Task"/;

/** Kendi `dedupeKey`'iyle bulduğu görevi yazar ya da durum alanına dokunmaz; zamanaşımı görevine erişemez. */
const OWN_KEY = [
  'modules/client-statement/client-statement-monthly-skip-trace.ts', 'modules/client-statement/client-statement-native.service.ts',
  'modules/client/client.service.ts', 'modules/debtor/debtor.service.ts', 'modules/expense-request/expense-task-assignee.ts',
  'modules/task/operational-task-reopen.ts', 'modules/tebligat/tk212-review-task.ts',
];
/** Yalnız yükseltme düzeyi / son bildirim alanlarını yazar. */
const NO_STATUS = ['modules/escalation/case-task-escalation.service.ts', 'modules/escalation/operational-escalation.service.ts'];
/** Yalnız kaynağı boş eski hatırlatmanın `dedupeKey`'ini yazar; zamanaşımı görevinin anahtarı dolu olduğundan ona erişemez. */
const KEY_ONLY = ['modules/scheduler/scheduler.service.ts'];
/** Herhangi bir görevi yazabilir; şartı kendisi arar (atama servisi TaskService.update'in yazım adımıdır). */
const GENERIC = ['modules/expense-request/expense-task-link.ts', 'modules/task/task-assignment.service.ts', 'modules/task/task.service.ts'];

describe('zamanaşımı görevini kapatabilen yollar', () => {
  const writers = files(SRC).filter((path) => WRITES.test(read(path)));

  it('görev satırına yazan dosyaların listesi değişmedi', () => {
    expect(writers.map(name).filter((path) => !path.startsWith('scripts/')).sort()).toEqual([...OWN_KEY, ...NO_STATUS, ...KEY_ONLY, ...GENERIC].sort());
  });

  it('yükseltme motorları görev durumu yazmaz', () => {
    for (const path of NO_STATUS) expect(read(join(SRC, path))).not.toMatch(/\.task\.update\(\{[^}]*data: \{[^}]*status:/);
  });

  it('hatırlatma zamanlayıcısı yalnız kaynağı boş görevin kaynağını yazar', () => {
    for (const path of KEY_ONLY) {
      const source = read(join(SRC, path));
      expect(source.match(new RegExp(WRITES.source, 'g'))).toHaveLength(1);
      expect(source).toMatch(/const legacy = await this\.db\.task\.findFirst\(\{\s*where: \{ \.\.\.open, dedupeKey: null, /);
      expect(source).toContain('this.db.task.update({ where: { id: legacy.id }, data: { dedupeKey: newTaskKey(source) } })');
    }
  });

  it('kullanıcının üç kapatma yolu (tamamlama, kontrol onayı, iptal) ve masraf otomatiği şartı arar', () => {
    const service = read(join(SRC, 'modules/task/task.service.ts'));
    expect(service.match(/await assertLimitationTaskClosable\(tx, tenantId, /g)).toHaveLength(3);
    expect(read(join(SRC, 'modules/expense-request/expense-task-link.ts'))).toMatch(/if \(limitationWarningIdOf\(task\)\) continue;/);
  });
});
