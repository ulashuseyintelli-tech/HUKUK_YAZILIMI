import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** D09-3. jsdom yerleşim hesaplamaz; burada kuralın durduğu denetlenir, örtüşme gerçek tarayıcıda 1440, 375 ve 320 px'te ölçüldü. */
it("müvekkil muhasebesinin bölümleri dar ekranda ezilmez; sayfa kayar", () => {
  const page = readFileSync("src/app/(dashboard)/clients/[clientId]/accounting/page.tsx", "utf8");
  expect(page).toContain("'overflow-auto xl:overflow-hidden [&>*]:shrink-0 xl:[&>*]:shrink'");
  expect(page).toContain("'overflow-auto pb-24 [&>*]:shrink-0'");
});
