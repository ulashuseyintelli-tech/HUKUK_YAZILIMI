import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * Bütün `@Controller` dosyalarını kaynaktan okuyan ortak ayrıştırıcı. Tüketenler: dosya görünüm kapsamı rota envanteri
 * (case-view-scope-global-route-inventory.static.spec.ts) ve müvekkil mali izni rota envanteri (client-finance-route-inventory.static.spec.ts).
 */
export const MODULES_DIR = resolve(__dirname, "../..");
export const SRC_DIR = resolve(MODULES_DIR, "..");

/** Servis dosyasındaki bir yöntemin gövdesi (aynı girintideki bir sonraki üye bildirimine kadar); bulunamazsa boş dize. */
export function serviceMethodBody(file: string, method: string): string {
  const lines = readFileSync(join(MODULES_DIR, file), "utf8").split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^  (?:public |private |protected )?(?:async )?${method}\\s*(?:<[^>]*>)?\\(`).test(l));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  \}\s*$/.test(lines[i])) {
      end = i + 1;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}
export type ParsedRoute = { key: string; verb: string; path: string; decorators: string; segment: string };


export function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(full, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".spec.ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function literal(arg: string): string {
  const s = arg.trim();
  const quoted = /^['"`](.*?)['"`]$/.exec(s);
  if (quoted) return quoted[1];
  const path = /path\s*:\s*['"`](.*?)['"`]/.exec(s);
  if (path) return path[1];
  return s === "" ? "" : `<${s.replace(/\s+/g, " ").slice(0, 60)}>`;
}

const joinPath = (...parts: string[]) => "/" + parts.map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");

/** Rota dekoratörlerini kaynaktan çıkarır: fiil + tam yol + rota dekoratör bloğu + handler gövdesi (bir sonraki rotaya kadar). */
export function parseController(source: string): ParsedRoute[] {
  const lines = source.split(/\r?\n/);
  const controllers: Array<{ line: number; prefix: string }> = [];
  const marks: Array<{ line: number; verb: string; sub: string }> = [];
  lines.forEach((ln, i) => {
    if (/^\s*@Controller\(/.test(ln)) {
      const m = /@Controller\(\s*([\s\S]*?)\s*\)/.exec(lines.slice(i, i + 6).join("\n"));
      controllers.push({ line: i, prefix: literal(m ? m[1] : "") });
    }
    let m = /^\s*@(Get|Post|Put|Patch|Delete|All|Sse)\(\s*(.*?)\s*\)\s*$/.exec(ln);
    if (!m && /^\s*@(Get|Post|Put|Patch|Delete|All|Sse)\(/.test(ln)) {
      m = /^@(Get|Post|Put|Patch|Delete|All|Sse)\(\s*(.*?)\s*\)/.exec(lines.slice(i, i + 4).map((l) => l.trim()).join(" "));
    }
    if (m) marks.push({ line: i, verb: m[1].toUpperCase(), sub: literal(m[2]) });
  });
  const blockStart = (i: number) => {
    let s = i;
    while (s > 0) {
      const prev = lines[s - 1].trim();
      if (prev === "}" || prev.endsWith("{") || prev.endsWith(";")) break;
      s--;
    }
    return s;
  };
  return marks.map((mark, idx) => {
    const start = blockStart(mark.line);
    // Aynı dosyadaki sonraki controller sınıfı, önceki sınıfın son rotasının gövdesi sayılmaz.
    const nextClass = controllers.find((c) => c.line > mark.line);
    const end = Math.min(idx + 1 < marks.length ? blockStart(marks[idx + 1].line) : lines.length, nextClass ? nextClass.line : lines.length);
    let signatureEnd = mark.line + 1;
    for (let q = mark.line + 1; q < Math.min(mark.line + 40, lines.length); q++) {
      signatureEnd = q;
      if (lines[q].trimEnd().endsWith("{")) break;
    }
    const owner = [...controllers].reverse().find((c) => c.line <= mark.line) ?? controllers[0];
    const path = joinPath(owner?.prefix ?? "", mark.sub);
    return {
      key: `${mark.verb} ${path}`,
      verb: mark.verb,
      path,
      decorators: lines.slice(start, signatureEnd + 1).filter((l) => l.trim().startsWith("@")).join("\n"),
      segment: lines.slice(start, end).join("\n"),
    };
  });
}

export const toKey = (file: string) => relative(MODULES_DIR, file).replace(/\\/g, "/");
export const controllerFiles = walk(SRC_DIR).filter((file) => /^\s*@Controller\(/m.test(readFileSync(file, "utf8")));
export const parsed: Record<string, ParsedRoute[]> = Object.fromEntries(controllerFiles.map((file) => [toKey(file), parseController(readFileSync(file, "utf8"))]));
