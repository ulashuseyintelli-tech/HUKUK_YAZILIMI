import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Dosya sayfası telefon genişliğinde: sütunlar alt alta dizilir, orta sütun 0 px'e inmez (kaynak kilidi). */
const source = readFileSync("src/app/(dashboard)/cases/[id]/page.tsx", "utf8");
const classAfter = (marker: string, from = 0) => {
  const at = source.indexOf(marker, from);
  expect(at, marker).toBeGreaterThan(-1);
  return /className="([^"]*)"/.exec(source.slice(at))![1].split(/\s+/);
};

describe("dosya sayfası dar ekran düzeni", () => {
  it("alt içerik dar ekranda tek sütundur; geniş ekranda iki sütun kalır", () => {
    expect(classAfter("ALT İÇERİK - 2 Panel")).toEqual(expect.arrayContaining(["flex", "flex-col", "xl:flex-row"]));
  });

  it("Hesap Özeti dar ekranda tam endir ve üsttedir; 320 px sabit en ve yapışkanlık yalnız geniş ekrandadır", () => {
    const summary = classAfter("SAĞ - Hesap Özeti");
    expect(summary).toEqual(expect.arrayContaining(["w-full", "order-first", "xl:order-none", "xl:w-80", "xl:flex-shrink-0", "xl:sticky"]));
    for (const fixed of ["w-80", "sticky", "flex-shrink-0"]) expect(summary).not.toContain(fixed);
  });

  it("Zamanaşımı, Tebligat ve Finans'ı taşıyan sütun dar ekranda tam endir", () => {
    const main = classAfter("SOL - Finans + Notlar");
    expect(main).toEqual(expect.arrayContaining(["w-full", "min-w-0", "xl:w-auto", "xl:flex-1"]));
    const column = source.slice(source.indexOf("SOL - Finans + Notlar"), source.indexOf("SAĞ - Hesap Özeti"));
    for (const part of ["<CaseLimitationWarnings", "<TebligatCard", "<OperationDeck"]) expect(column).toContain(part);
  });

  it("768 px tablette sütunlar yan yana dizilmez: orta sütun kalem düğmelerini gösterecek kadar geniş kalır (D09-2)", () => {
    for (const marker of ["ALT İÇERİK - 2 Panel", "SOL - Finans + Notlar", "SAĞ - Hesap Özeti"]) {
      expect(classAfter(marker).filter((name) => /^(sm|md|lg):/.test(name))).toEqual([]);
    }
    expect(classAfter('<div className="flex', source.indexOf("Finans Paneli - 2 Sütun"))).toEqual(expect.arrayContaining(["flex-col", "sm:flex-row"]));
  });

  it("alacak kalemi satırı dar ekranda alta geçer; düğmeler satırın dışına taşmaz (D09-2)", () => {
    const panel = readFileSync("src/components/claim-item/ClaimItemPanel.tsx", "utf8");
    expect(panel).toContain('className="p-4 hover:bg-gray-50 flex flex-wrap items-center justify-between gap-3"');
    expect(panel).toContain('className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2"');
  });

  it("alacak özeti kartları sığdığı kadar yan yana dizilir: dar sütunda tutar kesilmez; 89 adımları alta geçer (D09-2)", () => {
    const panel = readFileSync("src/components/claim-item/ClaimItemPanel.tsx", "utf8");
    expect(panel).not.toContain("md:grid-cols-4");
    expect(panel.match(/grid-cols-\[repeat\(auto-fit,minmax\(min\(100%,12rem\),1fr\)\)\]/g)).toHaveLength(2);
    const steps = readFileSync("src/components/debtor/ThirdPartyPanel.tsx", "utf8");
    expect(steps).toMatch(/89 İhbarname Timeline[^\n]*\n\s*<div className="[^"]*flex-wrap/);
  });

  it("taraf sütunları ve kişi türü düğmeleri dar ekranda yazıyı kırpmaz (D09-Y9)", () => {
    expect(readFileSync("src/components/debtor/DebtorsSummaryBar.tsx", "utf8")).toContain('className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px]"');
    const history = readFileSync("src/components/case/responsibility-history-panel.tsx", "utf8");
    const select = history.slice(history.indexOf('id="rhist-type"'));
    expect(/className="([^"]*)"/.exec(select)![1].split(" ")).toEqual(expect.arrayContaining(["w-full", "min-w-0"]));
    const panel = readFileSync("src/components/debtor/ThirdPartyPanel.tsx", "utf8");
    expect(panel).not.toContain('"grid grid-cols-5');
    expect(panel.match(/"grid grid-cols-2 sm:grid-cols-5 gap-2"/g)).toHaveLength(2);
    expect(source).toContain("<ClaimItemPanel\n                    caseId={caseData.id}\n                    fxClaimForm={caseData.fxClaimForm}");
  });

  it("Dosya Tarafları dar ekranda tek sütuna iner", () => {
    const at = source.indexOf("DOSYA TARAFLARI - Yatay 3 Sütun");
    expect(classAfter('<div className="grid', at)).toEqual(expect.arrayContaining(["grid-cols-1", "md:grid-cols-3"]));
  });
});
