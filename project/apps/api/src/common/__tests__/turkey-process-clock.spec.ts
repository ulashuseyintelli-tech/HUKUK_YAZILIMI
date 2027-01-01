/**
 * TARIFE-2027 Y6 — sunucu süreci TZ=UTC çalışır; kullanıcıya görünen gün ve saat ile günlük eşikler Türkiye takvimindendir.
 * Beklenen değerler anın Türkiye karşılığıdır: TSİ makinede de, TZ=UTC süreçte de aynı sonuç çıkmalıdır.
 */
import * as fs from 'fs';
import * as path from 'path';
import { adjustForQuietHours, isQuietHours } from '@/modules/address-task/utils/sla-calculator';
import { formatTrDateTime } from '@/modules/escalation/operational-escalation.service';
import { formatDateTR } from '@/modules/export-import/export-import.service';
import { shouldRunGreetingNow } from '@/modules/greeting/greeting.service';
import { createInstallmentSchedule } from '@/modules/icrabot/config/installment-tracking.config';

const at = (iso: string) => new Date(iso);

describe('Türkiye takvimi — süreç saat diliminden bağımsız çıktılar', () => {
  it.each([
    ['08.59, saat gelmedi', '2027-01-15T05:59:00Z', null, '09:00', false],
    ['09.00, saat geldi', '2027-01-15T06:00:00Z', null, '09:00', true],
    ['aynı gün 01.00\'de çalışmış', '2027-01-15T07:00:00Z', '2027-01-14T22:00:00Z', '09:00', false],
    ['önceki gün 23.30\'da çalışmış, yeni gün 00.30', '2027-01-14T21:30:00Z', '2027-01-14T20:30:00Z', '00:15', true],
  ])('otomatik tebrik: %s', (_title, now, lastRun, time, expected) => {
    expect(shouldRunGreetingNow(at(now), time, lastRun ? at(lastRun) : null, true)).toBe(expected);
  });

  it('yükseltme yazısı ve dışa aktarım: yılbaşı gecesi 00.05, yeni yılın günüdür', () => {
    expect(formatTrDateTime(at('2026-12-31T21:05:00Z'))).toBe('01.01.2027 00:05');
    expect(formatTrDateTime('2026-12-31T20:59:00.000Z')).toBe('31.12.2026 23:59');
    expect(formatDateTR(at('2026-12-31T21:05:00Z'))).toBe('01.01.2027');
    // Günüyle kayıtlı tarih (UTC gece yarısı) kaymaz
    expect(formatDateTR('2027-01-01T00:00:00.000Z')).toBe('01.01.2027');
  });

  it.each([
    ['07.00', '2027-01-15T04:00:00Z', '2027-01-15T05:00:00.000Z'],
    ['22.30', '2026-12-31T19:30:00Z', '2027-01-01T05:00:00.000Z'],
    ['00.30', '2027-01-14T21:30:00Z', '2027-01-15T05:00:00.000Z'],
  ])('sessiz saat %s → ilk sabah 08.00', (_title, now, expected) => {
    expect(isQuietHours(at(now))).toBe(true);
    expect(adjustForQuietHours(at(now)).toISOString()).toBe(expected);
  });

  it('08.30 sessiz saat değildir', () => {
    expect(isQuietHours(at('2027-01-15T05:30:00Z'))).toBe(false);
  });

  it('taksit planı: 1 Ocak 01.00\'de başlayan planın ilk vadesi 5 Şubat', () => {
    const days = createInstallmentSchedule(777, 2, at('2026-12-31T22:00:00Z'), 5).map((entry) => formatDateTR(entry.dueDate));
    expect(days).toEqual(['05.02.2027', '05.03.2027']);
  });
});

describe('Türkiye takvimi — saat dilimi verilmeyen yol kalmaz', () => {
  const ROOT = path.resolve(__dirname, '../..');
  /** Süre eklemek için yerel saat kullanan yer: sonuç saat diliminden etkilenmez. Yük testi raporu ürün ekranı değildir. */
  const DURATION_ONLY = ['modules/calc-preview/break-glass/services/grant/grant.service.ts', 'modules/calc-preview/load-test/load-test-reporter.ts'];

  const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|test|d)\.ts$/.test(entry.name) ? [full] : [];
  });

  const callAt = (text: string, open: number): string => {
    let depth = 0;
    for (let index = open; index < text.length; index += 1) {
      if (text[index] === '(') depth += 1;
      if (text[index] === ')' && (depth -= 1) === 0) return text.slice(open, index + 1);
    }
    return text.slice(open);
  };

  it('tarih yazan her çağrı saat dilimini verir; yerel saat ve hafta günü okunmaz', () => {
    const missing = sources(path.join(ROOT, 'modules')).flatMap((file) => {
      const name = path.relative(ROOT, file).replace(/\\/g, '/');
      if (DURATION_ONLY.includes(name)) return [];
      const text = fs.readFileSync(file, 'utf8');
      const line = (index: number) => `${name}:${text.slice(0, index).split('\n').length}`;
      const unzoned = [...text.matchAll(/\.toLocale(?:Date|Time)String(\()/g)].filter((match) => !callAt(text, match.index! + match[0].length - 1).includes('timeZone'));
      const local = [...text.matchAll(/\.(?:setHours|getHours|getMinutes|getDay)\(/g)];
      return [...unzoned, ...local].map((match) => line(match.index!));
    });
    expect(missing).toEqual([]);
  });

  it('dışa aktarılan dosyanın adı UTC gününü taşımaz', () => {
    const utcNamed = ['modules/export-import/export-import.controller.ts', 'modules/ai/ai-document.service.ts']
      .filter((name) => /new Date\(\)\.toISOString\(\)\.split/.test(fs.readFileSync(path.join(ROOT, name), 'utf8')));
    expect(utcNamed).toEqual([]);
  });
});
