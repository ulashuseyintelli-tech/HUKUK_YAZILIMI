import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** D09-3. jsdom yerleşim hesaplamaz; burada kuralın durduğu denetlenir, örtüşme gerçek tarayıcıda 1440, 375 ve 320 px'te ölçüldü. */
it("müvekkil muhasebesinin bölümleri dar ekranda ezilmez; sayfa kayar", () => {
  const page = readFileSync("src/app/(dashboard)/clients/[clientId]/accounting/page.tsx", "utf8");
  expect(page).toContain("'overflow-auto xl:overflow-hidden [&>*]:shrink-0 xl:[&>*]:shrink'");
  expect(page).toContain("'overflow-auto pb-24 [&>*]:shrink-0'");
});

it("ortak muhasebe paneli başlığı dar ekranda satır atlar; düğme başlığın üstüne binmez", () => {
  const panel = readFileSync("src/components/client-accounting/AccountingPanel.tsx", "utf8");
  // D09-Y9: başlık düğmeleri dar sütunda alta geçer; "Büyüt" kırpılmaz
  expect(panel).toContain('<div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">');
  expect(panel).toMatch(/<div className="flex shrink-0 flex-wrap items-center justify-between[^"]*border-b/);
});
