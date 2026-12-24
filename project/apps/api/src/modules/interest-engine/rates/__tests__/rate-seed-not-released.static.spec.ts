import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';

/**
 * Owner kararı R8-4: oran yükleme betiği (`scripts/seed-interest-rates.ts`) sürümün dışındadır.
 * Betik depoda kalır; derleme çıktısına girmez, uygulama kodu ya da kurulum komutu onu çalıştırmaz.
 */
const API = resolve(__dirname, '../../../../..');
const read = (path: string) => readFileSync(join(API, path), 'utf8');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return /\.ts$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe('R8-4 — oran yükleme betiği sürüm dışında', () => {
  it('üretim derlemesi scripts/ dizinini kapsamaz', () => {
    expect(read('tsconfig.json')).toMatch(/"include": \["src\/\*\*\/\*"\]/);
    for (const file of ['tsconfig.prod.json', 'nest-cli.json']) expect(read(file)).not.toMatch(/(^|[^/\w])scripts\//m);
  });

  it('uygulama kodu betiği içe aktarmaz ya da çalıştırmaz (yorum dışında adı geçmez)', () => {
    const files = sources(join(API, 'src'));
    expect(files.length).toBeGreaterThan(500);
    const users = files.filter((file) => readFileSync(file, 'utf8').split('\n')
      .some((line) => line.includes('seed-interest-rates') && !/^\s*(\*|\/\/|\/\*)/.test(line)));
    expect(users).toEqual([]);
  });

  it('betik yalnız kendi elle çalıştırılan komutunda geçer', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const named = Object.entries(scripts).filter(([, command]) => /seed-interest-rates|seed:rates/.test(command));
    expect(named.map(([name]) => name)).toEqual(['seed:rates']);
  });
});
