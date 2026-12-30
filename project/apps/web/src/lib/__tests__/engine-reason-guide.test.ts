/** Motorun her durma nedeni kullanıcıyı bir alana ya da işe götürür. Nedenler sunucu kaynağından okunur; yeni neden eklenirse test düşer. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CASE_SECTIONS, reasonGuide } from "@/lib/engine-reason-guide";

const oku = (yol: string) => readFileSync(resolve(__dirname, "../../../../api/src/modules/interest-engine", yol), "utf8");
function metinler(kaynak: string, ad: string): string[] {
  const govde = new RegExp(`const ${ad}[^=]*= \\{([\\s\\S]*?)\\n\\};`).exec(kaynak)?.[1] ?? "";
  return [...govde.matchAll(/^\s+[A-Z_]+: '((?:[^'\\]|\\.)*)'/gm)].map((e) => e[1]);
}
const kodlar = (kaynak: string, ad: string): string[] =>
  [...(new RegExp(`const ${ad}[^=]*= \\{([\\s\\S]*?)\\n\\};`).exec(kaynak)?.[1] ?? "").matchAll(/^\s+([A-Z_]+): '/gm)].map((e) => e[1]);
const motor = oku("engine-account/engine-account.ts");
const kova = oku("orchestration/fee-buckets.ts");
const listeler: Array<[string, string[]]> = [
  ...["ITEM_REASONS", "SKIP_REASONS", "FATAL_REASONS"].map((ad): [string, string[]] => [ad, metinler(motor, ad)]),
  ["REASONS", metinler(kova, "REASONS")],
];

describe("durma nedeni → alan", () => {
  it.each(listeler)("%s: her nedenin karşılığı var", (_ad, nedenler) => {
    expect(nedenler.length).toBeGreaterThan(3);
    expect(nedenler.filter((n) => !reasonGuide(n))).toEqual([]);
  });
  it("sunucunun her durma kodunun yönü vardır; cümle değişse de yön kalır", () => {
    const hepsi = ["ITEM_REASONS", "SKIP_REASONS", "FATAL_REASONS"].flatMap((ad) => kodlar(motor, ad));
    expect(hepsi.length).toBeGreaterThan(45);
    expect(hepsi.filter((kod) => !reasonGuide("Sentetik değişmiş cümle", kod))).toEqual([]);
    expect(reasonGuide("Sentetik değişmiş cümle", "FEE_DAY_MISSING")?.metin).toMatch(/Kalemin günü/);
    expect(reasonGuide("Sentetik değişmiş cümle", "INTEREST_STARTS_AFTER_AS_OF")?.metin).toMatch(/hesap tarihi/);
  });
  it("kodun yönü ile cümlenin yönü ayrışmaz", () => {
    const farkli = ["ITEM_REASONS", "SKIP_REASONS", "FATAL_REASONS"].flatMap((ad) => {
      const metin = metinler(motor, ad);
      return kodlar(motor, ad).map((kod, i) => [kod, metin[i]] as const);
    }).filter(([kod, metin]) => reasonGuide(metin, kod) !== reasonGuide(metin));
    expect(farkli).toEqual([]);
  });
  it("üç yeni girişin nedeni kendi alanına, döviz ve ilam nedeni kendi bölümüne gider", () => {
    const git = (parca: string) => reasonGuide(listeler.flatMap(([, n]) => n).find((n) => n.includes(parca))!);
    expect(git("yazılı kaynağı kayıtlı değil")?.metin).toMatch(/Oran çizelgesi/);
    expect(git("ödeme günü kuru")?.metin).toMatch(/Ödeme kuru/);
    expect(git("yan alacağın günü")?.metin).toMatch(/Kalemin günü/);
    expect(git("döviz talep biçimi")?.hedef).toBe(`#${CASE_SECTIONS.DOVIZ}`);
    expect(git("kesinleşme tarihi ilam")?.hedef).toBe(`#${CASE_SECTIONS.BELGE}`);
    expect(git("takip günü kayıtlı değil")?.hedef).toBe(`#${CASE_SECTIONS.TAKIP_GUNU}`);
  });
  it("tanınmayan metne uydurma yön yazılmaz; bölümlerin hepsi dosya sayfasında vardır", () => {
    expect(reasonGuide("Sentetik bilinmeyen metin")).toBeNull();
    const sayfa = readFileSync(resolve(__dirname, "../../app/(dashboard)/cases/[id]/page.tsx"), "utf8");
    for (const ad of Object.keys(CASE_SECTIONS)) expect(sayfa).toContain(`id={CASE_SECTIONS.${ad}}`);
  });
});
