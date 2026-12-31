import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** R06i. jsdom yerleşim hesaplamaz; burada yalnız kuralın durduğu denetlenir, örtüşme gerçek tarayıcıda 375 px'te ölçülür. */
const source = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf8');
const STEP = 'className="h-full flex flex-col overflow-y-auto md:overflow-hidden"';
const GRID = 'grid grid-cols-1 md:grid-cols-2 gap-2 min-h-0 md:overflow-hidden';

describe('telefonda takip açılış sihirbazı', () => {
  const wizard = source('app/(dashboard)/cases/new/page.tsx');
  const debtor = source('components/debtor/DebtorStep.tsx');

  it('avukat ve müvekkil adımı alt alta dizilir ve kendisi kayar', () => {
    for (const step of [2, 3]) expect(wizard).toContain(`data-testid="wizard-step-${step}" ${STEP}`);
    expect(wizard.split(GRID)).toHaveLength(3);
    expect(wizard).not.toContain('grid grid-cols-2 gap-2 min-h-0 overflow-hidden');
  });

  it('borçlu adımı alt alta dizilir; seçili borçlu kartında alanlar yarım sütuna sıkışmaz, düğmeler alt satıra geçer', () => {
    expect(debtor).toContain(`data-testid="debtor-step" ${STEP}`);
    expect(debtor).toContain(GRID);
    const card = source('components/debtor/SelectedDebtorCard.tsx');
    expect(card).toContain('<div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">');
    expect(card).toMatch(/<div className="flex flex-wrap items-center gap-1">\s*<button\s*type="button"\s*onClick=\{\(\) => onUpdate\(\{ tebligatLegalMethod: TebligatLegalMethod.ELECTRONIC/);
    expect(card).toContain('flex-1 min-w-0 text-xs border');
  });
});

it('Büro Ayarları özet kartları telefonda yan yana sıkışmaz', () => {
  const office = source('app/(dashboard)/settings/office/page.tsx');
  expect(office).not.toMatch(/className="flex gap-4( items-start)?"/);
  expect(office.match(/flex flex-col (sm|lg):flex-row gap-4/g)).toHaveLength(4);
});

it('telefonda sayfanın son satırı kayan "Hızlı İşlemler" düğmesinin üstünde kalır; Dashboard başlığı alt satıra geçer', () => {
  expect(source('app/(dashboard)/layout.tsx')).toMatch(/<main className="flex-1 p-3 pb-24 sm:p-4 /);
  expect(source('app/(dashboard)/dashboard/page.tsx')).toContain('<div className="flex flex-wrap items-center justify-between gap-2 mb-2">');
});
