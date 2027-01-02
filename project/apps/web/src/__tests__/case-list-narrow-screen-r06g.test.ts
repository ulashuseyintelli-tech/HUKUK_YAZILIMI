import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** R06g Ü-3. jsdom yerleşim hesaplamaz; burada yalnız kuralın durduğu denetlenir, örtüşme gerçek tarayıcıda 1440 ve 375 px'te ölçüldü. */
const source = (path: string) => readFileSync(resolve(__dirname, '../app/(dashboard)', path), 'utf8');

describe('dosya listesinin son satırı', () => {
  const page = source('cases/page.tsx');

  it('kayan "Hızlı İşlemler" düğmesi kadar alt boşluk vardır; alçak pencerede liste ezilmez, sayfa kayar', () => {
    expect(page).toMatch(/<div className="overflow-auto border rounded-lg pb-24 scroll-pb-24 lg:flex-1 lg:min-h-80">\s*<table /);
  });

  it('dar ekranda tablo sıfır yüksekliğe sıkışmaz: sabit yükseklik yalnız geniş ekrandadır', () => {
    expect(page).toContain('<div className="flex flex-col lg:h-full lg:overflow-x-clip">');
    expect(page).not.toContain('"h-full flex flex-col overflow-hidden"');
  });
});

it('sayfanın kendisi kayarken de klavyeyle gelinen denetim kayan düğmenin üstünde durur', () => {
  expect(source('layout.tsx')).toMatch(/<main className="[^"]*overflow-auto scroll-pb-24 /);
});

describe('müvekkil listelerinin sonu', () => {
  it('Müvekkiller (Ayarlar): liste telefonda ve alçak pencerede ezilmez, son satır ve toplam sayı kayan düğmenin altında kalmaz', () => {
    const page = source('settings/clients/page.tsx');
    expect(page).toContain('<div className="flex flex-col p-4 lg:h-full lg:overflow-x-clip">');
    expect(page).toContain('<div className="overflow-auto border rounded-lg pb-24 scroll-pb-24 lg:flex-1 lg:min-h-80">');
    expect(page).toMatch(/<div className="mt-2 pr-20 [^"]*text-right">\s*Toplam /);
  });

  it('Müvekkiller: sayfa sonundaki bağlantının altında kayan düğme kadar boşluk vardır', () => {
    expect(source('clients/page.tsx')).toContain('<div className="space-y-6 pb-20">');
  });
});
