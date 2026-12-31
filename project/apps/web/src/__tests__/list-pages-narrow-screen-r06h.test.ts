import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

/** R06h T-1. Yerleşim gerçek tarayıcıda 1440, 375 ve 320 px'te ölçülür; burada yalnız başlık satırının sarılması korunur. */
it.each([
  ['debtors', 'Borçlular'],
  ['tasks', 'Görevler'],
  ['clients', 'Müvekkiller'],
  ['settings/clients', 'Müvekkiller \\(Alacaklılar\\)'],
])('%s sayfasının başlık satırı dar ekranda sarılır, düğmeler ekran dışında kalmaz', (page, title) => {
  const source = readFileSync(resolve(__dirname, '../app/(dashboard)', page, 'page.tsx'), 'utf8').replace(/\r\n/g, '\n');
  expect(source).toMatch(new RegExp(`<div className="flex flex-wrap items-center justify-between gap-\\d[^"]*">\\s*(<div>\\s*)?<h1 [^>]*>(\\s*<Users [^>]*/>)?\\s*${title}`));
});

it('borçlu listesinin sayfalama satırı dar ekranda sarılır, "Sonraki" ve "Son" düğmeleri ekran dışında kalmaz', () => {
  const source = readFileSync(resolve(__dirname, '../app/(dashboard)/debtors/page.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const footer = source.slice(source.indexOf('Sayfalama Footer'));
  expect(footer).toMatch(/^[^<]*<div className="[^"]*flex flex-wrap[^"]*">/);
  expect(footer).toMatch(/<div className="flex flex-wrap items-center gap-1">\s*<button\s+onClick={\(\) => setCurrentPage\(1\)}/);
});
