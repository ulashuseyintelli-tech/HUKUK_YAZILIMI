import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

/** R06h B-8. Yerleşim gerçek tarayıcıda 1440, 768, 375 ve 320 px'te ölçüldü; burada yalnız kural korunur. */
const source = (path: string) => readFileSync(resolve(__dirname, '../app/(dashboard)/cases', path), 'utf8');

it('dosya listesinin başlık satırı dar ekranda sarılır, sayfa yana kaymaz', () => {
  expect(source('page.tsx')).toMatch(/<div className="flex flex-wrap items-center justify-between gap-2 mb-3">\s*<div>\s*<h1 [^>]*>Takip Yönetimi/);
});

it('sihirbaz: telefonda yalnız etkin adımın adı yazar, ötekiler ekran okuyucuda durur; hiçbir ad kesilmez', () => {
  const page = source('new/page.tsx');
  expect(page).toContain("currentStep === step.id ? '' : 'max-md:sr-only'");
  expect(page).toContain('className="flex items-center flex-1 max-lg:last:flex-none"');
});
