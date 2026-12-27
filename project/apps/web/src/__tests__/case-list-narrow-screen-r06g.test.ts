import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** R06g Ü-3. jsdom yerleşim hesaplamaz; burada yalnız kuralın durduğu denetlenir, örtüşme gerçek tarayıcıda 1440 ve 375 px'te ölçüldü. */
describe('dosya listesinin son satırı', () => {
  const page = readFileSync(resolve(__dirname, '../app/(dashboard)/cases/page.tsx'), 'utf8');

  it('kayan "Hızlı İşlemler" düğmesi kadar alt boşluk vardır', () => {
    expect(page).toMatch(/<div className="overflow-auto border rounded-lg pb-24 scroll-pb-24 lg:flex-1">\s*<table /);
  });

  it('dar ekranda tablo sıfır yüksekliğe sıkışmaz: sabit yükseklik yalnız geniş ekrandadır', () => {
    expect(page).toContain('<div className="flex flex-col lg:h-full lg:overflow-hidden">');
    expect(page).not.toContain('"h-full flex flex-col overflow-hidden"');
  });
});
