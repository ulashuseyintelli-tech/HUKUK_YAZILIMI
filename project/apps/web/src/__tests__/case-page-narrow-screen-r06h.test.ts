import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** R06h B-7. jsdom yerleşim hesaplamaz; burada yalnız kuralın durduğu denetlenir, örtüşme gerçek tarayıcıda 1440, 768, 375 ve 320 px'te ölçüldü. */
const source = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf8');

describe('dosya sayfası dar ekranda', () => {
  const page = source('app/(dashboard)/cases/[id]/page.tsx');

  it('üst kartlar geniş ekrana kadar alt alta durur: Açılış, Kalan ve Statü yandaki kartın altında kalmaz', () => {
    expect(page).toContain('data-testid="case-top-cards" className="grid grid-cols-1 lg:grid-cols-12 gap-2"');
    for (const n of [5, 3, 4]) expect(page).toMatch(new RegExp(`["\`]lg:col-span-${n} `));
    expect(page).not.toMatch(/["`]col-span-[345] /);
  });

  it('başlık düğmeleri ekrana sığmayınca alt satıra iner', () => {
    expect(page).toContain('data-testid="case-header-row" className="flex flex-wrap items-center justify-between gap-2"');
    expect(page).toContain('data-testid="case-header-actions" className="flex flex-wrap items-center gap-2"');
  });

  it('sayfa sonu kayan "Hızlı İşlemler" düğmesinin üstüne kadar kaydırılır', () => {
    expect(page).toContain('<div className="min-h-screen flex flex-col bg-[#F1F3F6] pb-20">');
  });
});

it('kapak raporunun son değerleri kayan düğmenin üstüne kadar kaydırılır', () => {
  expect(source('components/reports/CaseDebtReport.tsx')).toContain('<div className="space-y-6 pb-20">');
});
