import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Owner kararı 27.12.2026, soru 32: arife yalnız büro içi iş planlamasında yarım gündür; yasal süre hesabı ayrıca korunur.
 * Bu kilit, büro takvimini (SpecialDay satırları ve iş günü sayacı) çağıran üretim dosyalarını tek listeye bağlar. Listeye
 * yasal süre üreten bir dosya eklenemez: tebligat, itiraz, zamanaşımı, faiz ve dosya süreleri bu takvimi okumaz.
 */
const SRC = join(__dirname, '..', '..', '..');
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : files(path);
  return /\.ts$/.test(name) && !/\.(spec|test|d)\.ts$/.test(name) ? [path] : [];
});
const production = files(SRC).map((path) => ({ path: relative(SRC, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }));
const CALENDAR = /turkey-business-days|business-calendar|fullBusinessDaysBetween|businessHolidayQuery|businessCalendarNotice|businessDayWeight/;

/** Büro içi planlama: görev kontrolü uyarısı ve görev yükseltme. Yeni bir dosya ancak aynı amaçla, bilerek eklenir. */
const PLANNING_CONSUMERS = [
  'modules/escalation/case-task-escalation.service.ts',
  'modules/task/task.service.ts',
];
const LEGAL = /(^|\/)(legal-|limitation|tebligat|debtor|interest|calculation|case|objection|enforcement|collection)[^/]*\//;

describe('büro takvimi sınırı', () => {
  it('iş günü sayacını yalnız büro içi planlama dosyaları kullanır', () => {
    expect(production.length).toBeGreaterThan(500);
    expect(production.filter(({ path, text }) => !path.startsWith('modules/greeting/') && CALENDAR.test(text)).map(({ path }) => path).sort()).toEqual(PLANNING_CONSUMERS);
    expect(PLANNING_CONSUMERS.filter((path) => LEGAL.test(path))).toEqual([]);
  });

  it('özel gün kayıtlarını tebrik modülü ile planlama dosyalarından başkası okumaz', () => {
    const readers = production.filter(({ text }) => /\.specialDay\b/.test(text)).map(({ path }) => path);
    expect(readers.filter((path) => !path.startsWith('modules/greeting/') && !PLANNING_CONSUMERS.includes(path))).toEqual([]);
  });

  it('yasal süre üreten modüller greeting modülünden hiçbir şey almaz', () => {
    const importers = production.filter(({ path, text }) => !path.startsWith('modules/greeting/') && /from ['"][^'"]*\/greeting\//.test(text)).map(({ path }) => path);
    expect(importers.filter((path) => LEGAL.test(path))).toEqual([]);
  });
});
