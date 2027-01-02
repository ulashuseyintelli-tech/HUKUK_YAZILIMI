import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** R06g Ü-2. jsdom yerleşim hesaplamaz; burada yalnız kuralın durduğu denetlenir, kesilme gerçek tarayıcıda 320 – 1440 px arasında ölçüldü. */
const source = (path: string) => readFileSync(resolve(__dirname, '../../..', path), 'utf8');

describe('Alacak Kalemleri formu telefonda kesilmez', () => {
  const form = source('components/claim-item/ProfessionalClaimItemForm.tsx');

  it('sihirbaz adımı yatay kaydırmadığı için form ile Hesap Özeti dar ekranda alt altadır', () => {
    expect(source('app/(dashboard)/cases/new/page.tsx')).toMatch(/data-testid="wizard-claims-step-scroll" className="[^"]*overflow-x-hidden/);
    expect(form).toContain('<div className="min-h-[550px] flex flex-col lg:flex-row gap-2">');
    expect(form).toMatch(/SAĞ PANEL - Hesap Özeti \*\/\}\s*<div className="w-72 max-lg:w-full /);
  });

  it('alçak ekranda (yatay telefon) form alanı sıfır yüksekliğe inmez: sihirbazın en az yüksekliği vardır', () => {
    expect(source('app/(dashboard)/cases/new/page.tsx')).toMatch(/<div className="flex min-h-\[540px\] flex-col" style=\{\{ height: 'calc\(100vh - 120px\)' \}\}>/);
  });

  it('dört sütunlu alanlar dar ekranda iki sütundur; sabit genişlikli panel yoktur', () => {
    const grids = [...form.matchAll(/className="(grid [^"]*grid-cols-4[^"]*gap-1\.5[^"]*)"/g)].map((match) => match[1]);
    expect(grids).toHaveLength(3);
    expect(new Set(grids)).toEqual(new Set(['grid grid-cols-2 lg:grid-cols-4 gap-1.5']));
    // İki sütunlu ızgarada dört sütun kaplayan alan, tarayıcıya iki görünmez sütun daha açtırır ve alanlar üst üste biner.
    expect(form).not.toMatch(/(?<!lg:)col-span-[34]/);
    expect(form).not.toMatch(/(?<![-\w])w-(?:64|72|80|96)\b(?! max-lg:w-full)/);
  });
});
