import * as fs from "fs";
import * as path from "path";

/**
 * S37: `xlsx` (SheetJS) paketinin npm'deki son sürümünde iki yüksek güvenlik uyarısı açık
 * (GHSA-4r6h-8v6p-xvw6, GHSA-5pgg-2g8v-p4x9). Paket kaldırıldı; Excel yalnız `exceljs` ile okunur ve yazılır.
 */
describe("xlsx paketi projeye geri gelmez", () => {
  const PACKAGE = "xlsx";
  const root = path.resolve(__dirname, "../../../../..");
  const SKIP = new Set(["node_modules", "dist", ".next", ".turbo", "coverage"]);

  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (SKIP.has(entry.name)) return [];
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.isFile() ? [full] : [];
    });
  const files = ["apps", "packages", "scripts"].flatMap((dir) => walk(path.join(root, dir)));
  const relative = (file: string) => path.relative(root, file).replace(/\\/g, "/");

  it("hiçbir package.json bağımlılığı değildir", () => {
    const manifests = [path.join(root, "package.json"), ...files.filter((f) => path.basename(f) === "package.json")];
    expect(manifests.length).toBeGreaterThanOrEqual(3);
    const users = manifests.filter((file) => {
      const json = JSON.parse(fs.readFileSync(file, "utf8"));
      return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some((group) =>
        Object.entries(json[group] ?? {}).some(
          ([name, version]) => name === PACKAGE || String(version).startsWith(`npm:${PACKAGE}@`),
        ),
      );
    });
    expect(users.map(relative)).toEqual([]);
  });

  it("kilit dosyasında yoktur", () => {
    const lock = fs.readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8");
    expect(lock).toContain("/exceljs@");
    expect(lock.split(/\r?\n/).filter((line) => new RegExp(`(^|[\\s/'"])${PACKAGE}(@|:)`).test(line))).toEqual([]);
  });

  it("hiçbir kod ya da betik paketi yüklemez", () => {
    const loads = new RegExp(`(?:from|import|require\\s*\\(|import\\s*\\()\\s*["'\`]${PACKAGE}(?:/[^"'\`]*)?["'\`]`);
    const sources = files.filter((file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file));
    expect(sources.length).toBeGreaterThan(1000);
    expect(sources.filter((file) => loads.test(fs.readFileSync(file, "utf8"))).map(relative)).toEqual([]);
  });
});
