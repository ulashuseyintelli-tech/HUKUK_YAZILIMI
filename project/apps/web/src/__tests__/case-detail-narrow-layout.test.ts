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
    expect(classAfter("ALT İÇERİK - 2 Panel")).toEqual(expect.arrayContaining(["flex", "flex-col", "md:flex-row"]));
  });

  it("Hesap Özeti dar ekranda tam endir ve üsttedir; 320 px sabit en ve yapışkanlık yalnız geniş ekrandadır", () => {
    const summary = classAfter("SAĞ - Hesap Özeti");
    expect(summary).toEqual(expect.arrayContaining(["w-full", "order-first", "md:order-none", "md:w-80", "md:flex-shrink-0", "md:sticky"]));
    for (const fixed of ["w-80", "sticky", "flex-shrink-0"]) expect(summary).not.toContain(fixed);
  });

  it("Zamanaşımı, Tebligat ve Finans'ı taşıyan sütun dar ekranda tam endir", () => {
    const main = classAfter("SOL - Finans + Notlar");
    expect(main).toEqual(expect.arrayContaining(["w-full", "min-w-0", "md:w-auto", "md:flex-1"]));
    const column = source.slice(source.indexOf("SOL - Finans + Notlar"), source.indexOf("SAĞ - Hesap Özeti"));
    for (const part of ["<CaseLimitationWarnings", "<TebligatCard", "<OperationDeck"]) expect(column).toContain(part);
  });

  it("Dosya Tarafları dar ekranda tek sütuna iner", () => {
    const at = source.indexOf("DOSYA TARAFLARI - Yatay 3 Sütun");
    expect(classAfter('<div className="grid', at)).toEqual(expect.arrayContaining(["grid-cols-1", "md:grid-cols-3"]));
  });
});
