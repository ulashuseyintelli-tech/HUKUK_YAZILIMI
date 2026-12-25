import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Owner kararları 17 ve R8-3'ün web sınırları (kaynak taraması; test dosyaları hariç). */
const SRC = resolve(__dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}
const files = sources(SRC).map((path) => ({ name: relative(SRC, path).replace(/\\/g, "/"), text: readFileSync(path, "utf8") }));
const using = (pattern: RegExp) => files.filter((file) => pattern.test(file.text)).map((file) => file.name).sort();

describe("17 — faiz hesaplayıcı kapalı kalır, silinmez", () => {
  it("bileşen depodadır", () => {
    expect(files.length).toBeGreaterThan(300);
    expect(using(/export (default )?function InterestCalculator\b/)).toEqual(["components/case/interest-calculator.tsx"]);
  });

  it("hiçbir sayfa onu açmaz: tek kullanıcısı, kendisi de hiçbir yerde açılmayan eski sekme bileşenidir", () => {
    expect(using(/<InterestCalculator\b/)).toEqual(["components/case/CaseDetailTabs.tsx"]);
    expect(using(/<CaseDetailTabs\b/)).toEqual([]);
    expect(using(/import\(\s*["'][^"']*(interest-calculator|CaseDetailTabs)["']/)).toEqual([]);
  });
});

describe("R8-3 — API adresi web derlemesine gömülmez", () => {
  it("ortam değişkenini yalnız iki adres çözümleyici okur; ekranlar kendi localhost yedeğini yazmaz", () => {
    expect(using(/process\.env\.NEXT_PUBLIC_API_URL/)).toEqual(["lib/api-base-url.ts", "lib/config/portal-api-url.ts"]);
  });

  it("hiçbir istek sabit localhost adresine yazılmaz", () => {
    expect(using(/^(?!\s*(?:\*|\/\/)).*fetch\(\s*["'`]https?:\/\/(localhost|127\.0\.0\.1)/m)).toEqual([]);
  });

  it("yerel API adresi kodda yalnız geliştirme varsayılanı olarak, tek yerde durur", () => {
    expect(using(/^(?!\s*(?:\*|\/\/|\/\*)).*https?:\/\/(localhost|127\.0\.0\.1):\d/m)).toEqual(["lib/api-base-url.ts"]);
  });

  it("derleme ayarı API adresini paket ortamına koymaz", () => {
    expect(readFileSync(resolve(SRC, "../next.config.js"), "utf8")).not.toMatch(/NEXT_PUBLIC_API_URL/);
  });
});
