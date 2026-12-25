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

/**
 * Yerel / özel adres: localhost, noktasız makine ya da kapsayıcı adı, .local / .internal / .lan / .home.arpa, IPv6,
 * 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16. Kapı numarası aranmaz.
 */
const LOCAL_ADDRESS =
  /\b(?:https?|wss?):\/\/(?:[^\s/@"'`]*@)?(?:\[|(?:0|10|127)\.\d|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|(?:[\w-]+\.)*(?:localhost|local|internal|lan|home\.arpa)(?![\w.-])|[\w-]+(?![\w.-]))[^\s"'`]*/gi;
const COMMENT_LINE = /^\s*(?:\*|\/\/|\/\*)/;
const localAddresses = (text: string) =>
  text.split("\n").filter((line) => !COMMENT_LINE.test(line)).flatMap((line) => line.match(LOCAL_ADDRESS) ?? []);

describe("R8-3 — API adresi web derlemesine gömülmez", () => {
  it("tarama her tür yerel / özel adresi tanır, dış adresi ve göreli yolu saymaz", () => {
    const local = [
      "http://localhost:8080", "http://localhost", "https://127.0.0.1", "http://0.0.0.0:8080", "http://10.0.0.5:8080", "http://172.16.0.4", "http://172.31.9.9:80",
      "http://192.168.1.20:8080", "http://169.254.1.1", "http://100.64.0.1", "http://[::1]:8080", "http://[fd00::1]", "http://api:8080", "http://sunucu-1/api",
      "http://api.buro.local:8080", "http://host.docker.internal:8080", "ws://10.0.0.5:8080", "HTTP://LOCALHOST:8080", "http://a:b@10.0.0.5",
    ];
    expect(local.filter((url) => localAddresses(`const base = env || "${url}";`)[0] !== url)).toEqual([]);
    const external = [
      "https://www.tcmb.gov.tr", "https://api.example.com:8443/x", "http://172.32.0.1", "http://11.0.0.1", "https://localhost.example.com", "https://local.example.com", "/api/x",
    ];
    expect(external.filter((url) => localAddresses(`const base = "${url}";`).length > 0)).toEqual([]);
  });

  it("ortam değişkenini yalnız iki adres çözümleyici okur; ekranlar kendi localhost yedeğini yazmaz", () => {
    expect(using(/process\.env\.NEXT_PUBLIC_API_URL/)).toEqual(["lib/api-base-url.ts", "lib/config/portal-api-url.ts"]);
  });

  it("yerel ya da özel ağ adresi kodda yalnız geliştirme varsayılanı olarak, tek yerde durur", () => {
    expect(files.flatMap((file) => localAddresses(file.text).map((url) => `${file.name} ${url}`))).toEqual(["lib/api-base-url.ts http://localhost:8080"]);
  });

  it("derleme ayarı API adresini paket ortamına koymaz", () => {
    expect(readFileSync(resolve(SRC, "../next.config.js"), "utf8")).not.toMatch(/NEXT_PUBLIC_API_URL/);
  });
});
