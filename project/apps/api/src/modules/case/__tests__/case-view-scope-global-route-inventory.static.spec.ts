import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import * as ts from "typescript";
import { CASE_RELATED_CONTROLLERS, RouteClass, RouteEntry, UNREGISTERED_ICRABOT_CONTROLLERS, UNRELATED_CONTROLLERS } from "./case-view-scope-route-inventory.data";

/**
 * F02 P3 (owner kararları 09.11.2026) — dosya görünüm kapsamı BÜTÜN-CONTROLLER rota envanteri (fail-closed, kaynak taraması).
 *
 * Önceki altı envanter testi yalnız kendi controller sınıflarını okur; bayrak açılmadan önceki tarama, dosyaya bağlı okumaların
 * çoğunun hiçbir envanterde olmadığını gösterdi. Bu spec bütün `@Controller` dosyalarını kaynaktan okur ve şunları korur:
 *  1. Controller dosya kümesi kapalıdır: her dosya ya "dosyaya bağlı" (rotaları tek tek sınıflı) ya "dosyaya bağlı değil"
 *     (gerekçeli) ya da "çalışan uygulamada kayıtlı değil" listesindedir. Yeni controller dosyası sınıflanmadan geçemez.
 *  2. Dosyaya bağlı controller'larda her rota (GET / POST / PUT / PATCH / DELETE) veri dosyasında tek bir sınıfla yer alır. Yeni rota → kırmızı.
 *  3. KAPILI denen rotanın dekoratöründe kapı gerçekten vardır; KAPILI_ICERDE denen rotanın handler gövdesinde belirtilen
 *     kapsam çağrısı gerçekten geçer. Kapı taşıdığı hâlde başka sınıfta yazılmış rota da kırmızıdır (veri dürüst kalır).
 *  4. Kapısı henüz olmayan (ACIK) okumaların sayısı karar satırı başına burada sabitlenir; yalnız azalabilir.
 *  5. Dosyaya bağlı değil denen controller'da dosya kimliği taşıyan rota belirirse kırmızı: yolda, handler metninde ya da gövde tipinde
 *     (iç içe tipler dâhil). Gövdesinin alanları tipten okunamayan yazım uçları (`any` / `unknown` …) burada tek tek sabittir.
 *
 * Bu spec davranışı ölçmez (onu HTTP + PostgreSQL spec'leri ölçer); yalnız sınıflamanın eksiksiz ve kaynakla uyumlu olduğunu ölçer.
 *  6. Yazım uçları (K-EK-09, owner 23.12.2026: yazma her zaman dosya kapsamı + işlem yetkisi ister) aynı sınıfları alır; ayrı "yazım" sınıfı
 *     yoktur. DOSYA_DISI denen yazım ucu dosya kimliği okumaz; yolunda dosya kimliği taşıyan yazım ucu ya kapılıdır ya da başka kapısını adıyla yazar.
 */
const MODULES_DIR = resolve(__dirname, "../..");
const SRC_DIR = resolve(MODULES_DIR, "..");

/** Karar satırı başına kapısı henüz olmayan okuma sayısı (bu dilimden sonra). Envanter kapanışında boş nesne olur. */
const EXPECTED_OPEN: Record<string, number> = {};

/** KAPILI_ICERDE notunda kabul edilen handler içi kapsam çağrıları (keyfî metin kapı sayılmaz). */
const INNER_MARKERS = ["caseService.findAll", "findOneVisible", "assertCaseVisible", "isArtifactVisible", "findOneForActor", "caseRowFilter", "recordCaseVisible", "assertAllClientCasesVisible", "this.caseFilter(", "visibleCaseIds", "isCaseVisible", "caseVisibility("];
/** `servis-dosyası::yöntem` biçimindeki notta, yöntemin gövdesinde bulunması gereken kapsam çağrılarından en az biri. */
// `debtorViewScope` (DebtorService) ve `getDebtorsForExport` (ExportImportService) kendi içinde caseRowFilter kullanan ortak süzgeçlerdir (FINAL R04 8-A); davranışları HTTP testiyle ölçülür.
const SERVICE_SCOPE_CALLS = /requireCaseViewScope\(|caseRowFilter\(|visibleCaseIds\(|assertCaseVisible\(|isCaseVisible\(|viewScopeWhere\(|maskHiddenCases\(|debtorViewScope\(|getDebtorsForExport\(/;
const SERVICE_NOTE = /^([\w./-]+\.ts)::(\w+)$/;

/** Servis dosyasındaki bir yöntemin gövdesi (aynı girintideki bir sonraki üye bildirimine kadar); bulunamazsa boş dize. */
function serviceMethodBody(file: string, method: string): string {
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
const GATE_DECORATOR = /CaseViewScoped\(|ClientTotalViewScoped\(|CaseViewScopedBy\(|CaseViewScopedByObject\(|CaseViewScopeGuard|CaseObjectViewScopeGuard|DebtorCaseViewScoped\(/;
const CASE_KEYED_PATH = /:caseId\b|:caseDebtorId\b|\/cases?(\/|$)/;
const CLASSES: RouteClass[] = ["KAPILI", "KAPILI_ICERDE", "BASKA_KAPI", "ISTISNA", "DOSYA_DISI", "ACIK"];

type ParsedRoute = { key: string; verb: string; path: string; decorators: string; segment: string };

function walk(dir: string, out: string[] = []): string[] {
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
function parseController(source: string): ParsedRoute[] {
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

const toKey = (file: string) => relative(MODULES_DIR, file).replace(/\\/g, "/");
const controllerFiles = walk(SRC_DIR).filter((file) => /^\s*@Controller\(/m.test(readFileSync(file, "utf8")));
const parsed: Record<string, ParsedRoute[]> = Object.fromEntries(controllerFiles.map((file) => [toKey(file), parseController(readFileSync(file, "utf8"))]));
const routesOf = (file: string) => parsed[file] ?? [];
/** Dosya kimliği: yol değişkeni, handler metnindeki alan ya da gövde tipinin (iç içe tipler dâhil) alanı. Açıklama satırları sayılmaz. */
const CASE_ID_PARAM = /:(caseId|caseDebtorId)\b/;
const CASE_ID_FIELD = /\b(caseIds?|caseDebtorIds?)\b/;
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

/** Tip adı → o adı taşıyan üst düzey class / interface / type bildirimlerinin metni. Aynı adlıların hepsi sayılır (hangisinin bağlandığı aranmaz). */
type TypeLookup = (name: string) => string[];
const declaresType = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|type)\s+(\w+)/gm;
function typeLookup(sources: readonly string[]): TypeLookup {
  const files = new Map<string, string[]>();
  for (const source of sources) for (const [, name] of source.matchAll(declaresType)) files.set(name, [...(files.get(name) ?? []), source]);
  return (name) => (files.get(name) ?? []).flatMap((source) =>
    ts.createSourceFile("tip.ts", source, ts.ScriptTarget.Latest, true).statements
      .filter((n) => (ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) && n.name?.text === name)
      .map((n) => stripComments(n.getText())));
}
const sourceTypes = typeLookup(walk(SRC_DIR).map((file) => readFileSync(file, "utf8")));

/** Handler'ın gövde parametresi: `@Body(` işaretinden parametre listesinin sonuna kadar; gövde almıyorsa boş dize. */
function bodyParameter(r: ParsedRoute): string {
  const text = stripComments(r.segment);
  const start = text.indexOf("@Body(");
  if (start < 0) return "";
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth < 0) return text.slice(start, i);
  }
  return text.slice(start);
}
function readsCaseId(r: ParsedRoute, types: TypeLookup = sourceTypes): boolean {
  const queue = [bodyParameter(r)];
  if (CASE_ID_FIELD.test(`${r.path}\n${stripComments(r.segment)}`)) return true;
  const seen = new Set<string>();
  for (let text = queue.pop(); text !== undefined; text = queue.pop()) {
    if (CASE_ID_FIELD.test(text)) return true;
    for (const name of text.match(/\b[A-Z]\w*/g) ?? []) if (!seen.has(name)) queue.push(...(seen.add(name), types(name)));
  }
  return false;
}
/** Alanları tipten okunamayan gövde: `any`, `unknown`, `Record`, `object`, tipsiz parametre, kaynakta bildirimi bulunmayan tip ya da doğrudan `req.body`. */
function hasOpaqueBody(r: ParsedRoute, types: TypeLookup = sourceTypes): boolean {
  if (/\breq(?:uest)?\.body\b/.test(stripComments(r.segment))) return true;
  const body = bodyParameter(r);
  if (/^@Body\([^)]*\)\s*\w+\??\s*(?::\s*(?:any|unknown|object)\b|,|=|$)/.test(body)) return true;
  const named = /^@Body\([^)]*\)\s*\w+\??\s*:\s*([A-Z]\w*)/.exec(body);
  return named !== null && types(named[1]).length === 0;
}

type Entries = Readonly<Record<string, readonly RouteEntry[]>>;
/** Kaynaktaki rota kümesi ile veri dosyasının farkı (2. kural). Ayrı işlevdir: yeni kapısız yazım ucunu yakaladığı aşağıda sınanır. */
function classificationProblems(source: Record<string, ParsedRoute[]>, inventory: Entries): string[] {
  const problems: string[] = [];
  for (const [file, entries] of Object.entries(inventory)) {
    const keys = (source[file] ?? []).map((r) => r.key);
    const listed = entries.map((e) => e[0]);
    if (new Set(keys).size !== keys.length) problems.push(`${file}: kaynakta yinelenen rota`);
    if (new Set(listed).size !== listed.length) problems.push(`${file}: veri dosyasında yinelenen rota`);
    for (const key of keys) if (!listed.includes(key)) problems.push(`${file}: SINIFLANMAMIŞ ROTA ${key}`);
    for (const key of listed) if (!keys.includes(key)) problems.push(`${file}: kaynakta olmayan rota ${key}`);
  }
  return problems;
}

/** Yazım uçlarının ek kuralı (6. kural). */
function writeProblems(source: Record<string, ParsedRoute[]>, inventory: Entries): string[] {
  const problems: string[] = [];
  for (const [file, entries] of Object.entries(inventory)) {
    for (const [key, cls, note] of entries) {
      const route = (source[file] ?? []).find((r) => r.key === key);
      if (!route || route.verb === "GET" || route.verb === "SSE") continue;
      if (cls === "DOSYA_DISI" && readsCaseId(route)) problems.push(`${file} ${key}: DOSYA_DISI denen yazım ucu dosya kimliği okuyor`);
      if (CASE_ID_PARAM.test(route.path) && !cls.startsWith("KAPILI") && !(cls === "BASKA_KAPI" && /kapsam/i.test(note))) problems.push(`${file} ${key}: yolunda dosya kimliği var, kapsamı yazılı değil (${cls})`);
    }
  }
  return problems;
}

/** Dosyaya bağlı değil denen controller'ların kuralı (5. kural). `opaque`: gövdesi okunup dosya kimliği taşımadığı elle doğrulanmış uçlar. */
function unrelatedProblems(source: Record<string, ParsedRoute[]>, files: readonly string[], opaque: readonly string[], types: TypeLookup = sourceTypes): string[] {
  const problems: string[] = [];
  const seen: string[] = [];
  for (const file of files) {
    for (const r of source[file] ?? []) {
      if (CASE_KEYED_PATH.test(r.path) || readsCaseId(r, types)) problems.push(`${file}: ${r.key} dosya kimliği taşıyor; dosyaya bağlı controller'lara alınıp sınıflanmalı`);
      if (hasOpaqueBody(r, types)) seen.push(`${file}: ${r.key}`);
    }
  }
  for (const key of seen) if (!opaque.includes(key)) problems.push(`${key} gövdesinin alanları okunamıyor; tip yazılmalı`);
  for (const key of opaque) if (!seen.includes(key)) problems.push(`${key} artık tipsiz gövde almıyor; listeden çıkarılmalı`);
  return problems;
}
/** Servis kodu okunarak dosya kimliği taşımadığı doğrulanan tipsiz gövdeli uçlar (Z1 inceleme, 23.12.2026). Yalnız azalabilir. */
const OPAQUE_BODY_ROUTES: readonly string[] = [
  "client-intake-review/client-intake-review-permission.controller.ts: POST /client-intake-review-permissions/:subjectUserId",
  "client-intake-review/client-intake-review-permission.controller.ts: POST /client-intake-review-permissions/:subjectUserId/revoke",
  "error-log/error-log.controller.ts: POST /error-logs/log",
  "execution-office/execution-office.controller.ts: POST /execution-offices",
  "execution-office/execution-office.controller.ts: PUT /execution-offices/:id",
  "lawyer/lawyer.controller.ts: PUT /lawyers/:id",
  "lawyer/lawyer.controller.ts: PATCH /lawyers/:id",
  "lookup/lookup.controller.ts: POST /lookups/:type",
  "lookup/lookup.controller.ts: PUT /lookups/:type/:id",
  "tariff/tariff.controller.ts: POST /tariffs/:year/import",
  "work-scope-permission/work-scope-permission.controller.ts: POST /office/view-all-permissions",
  "work-scope-permission/work-scope-permission.controller.ts: POST /office/view-all-permissions/revoke",
];

describe("F02 P3 — bütün-controller dosya görünüm kapsamı rota envanteri (fail-closed)", () => {
  it("envanter dolu: controller dosyaları ve rotaları kaynaktan okundu", () => {
    expect(controllerFiles.length).toBeGreaterThan(120);
    expect(Object.values(parsed).flat().length).toBeGreaterThan(1000);
    expect(parsed["case/case.controller.ts"].some((r) => r.key === "GET /cases/:id/notes")).toBe(true);
    expect(parsed["group/group.controller.ts"].map((r) => r.key)).toEqual(expect.arrayContaining(["GET /groups/:id", "GET /cases/:caseId/groups"]));
  });

  it("controller dosya kümesi kapalı: her dosya tam olarak bir listede (dosyaya bağlı / bağlı değil / kayıtlı değil)", () => {
    const listed = [...Object.keys(CASE_RELATED_CONTROLLERS), ...Object.keys(UNRELATED_CONTROLLERS), ...UNREGISTERED_ICRABOT_CONTROLLERS];
    expect(new Set(listed).size).toBe(listed.length);
    expect({ sınıflanmamış: Object.keys(parsed).filter((f) => !listed.includes(f)).sort(), kaynaktaYok: listed.filter((f) => !(f in parsed)).sort() }).toEqual({
      sınıflanmamış: [],
      kaynaktaYok: [],
    });
  });

  it("kayıtlı değil listesi yalnız karantinadaki icrabot controller'larıdır ve IcrabotModule AppModule'e bağlı değildir", () => {
    for (const file of UNREGISTERED_ICRABOT_CONTROLLERS) expect([file, file.startsWith("icrabot/") && !file.startsWith("icrabot/v28-engine/")]).toEqual([file, true]);
    const appModule = readFileSync(join(SRC_DIR, "app.module.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    expect(appModule).not.toMatch(/\bIcrabotModule\b/);
    expect(appModule).toMatch(/\bV28EngineModule\b/);
  });

  it("karantinadaki icrabot controller'larında dosya kimliği taşıyan her GET kapı dekoratörü taşır (S11: modül bağlanırsa kapı hazır)", () => {
    // Bu rotalar çalışan uygulamada YOKTUR (gerçek HTTP ile ölçülemez); kaynak düzeyinde fail-closed tutulur.
    const missing: string[] = [];
    let count = 0;
    for (const file of UNREGISTERED_ICRABOT_CONTROLLERS) {
      for (const route of parsed[file] ?? []) {
        if (route.verb !== "GET" || !/:caseId\b/.test(route.path)) continue;
        count += 1;
        if (!GATE_DECORATOR.test(route.decorators)) missing.push(`${file} ${route.key}`);
      }
    }
    expect(missing).toEqual([]);
    expect(count).toBe(12);
    const icrabotModule = readFileSync(join(MODULES_DIR, "icrabot/icrabot.module.ts"), "utf8");
    expect(icrabotModule).toMatch(/imports: \[[^\]]*\bCaseViewScopeModule\b/);
  });

  it("dosyaya bağlı controller'larda her rota (PUT / PATCH / DELETE dâhil) veri dosyasında tam bir kez sınıflı; fazla / eksik rota yok", () => {
    expect(classificationProblems(parsed, CASE_RELATED_CONTROLLERS)).toEqual([]);
  });

  it("sınıf ve not geçerli: bilinen sınıf; kapı dışı her sınıf gerekçe taşır; ACIK notu karar satırıdır", () => {
    const problems: string[] = [];
    for (const [file, entries] of Object.entries(CASE_RELATED_CONTROLLERS)) {
      for (const [key, cls, note] of entries) {
        if (!CLASSES.includes(cls)) problems.push(`${file} ${key}: bilinmeyen sınıf ${cls}`);
        if ((cls === "BASKA_KAPI" || cls === "ISTISNA" || cls === "DOSYA_DISI") && note.trim().length < 5) problems.push(`${file} ${key}: ${cls} gerekçesiz`);
        if (cls === "ACIK" && !/^S(1|2|3|4|5|6|7|8|9|10|11)$/.test(note)) problems.push(`${file} ${key}: ACIK notu karar satırı değil`);
        if (cls === "KAPILI_ICERDE" && !INNER_MARKERS.includes(note) && !SERVICE_NOTE.test(note)) problems.push(`${file} ${key}: tanınmayan iç kapı işareti "${note}"`);
      }
    }
    for (const [file, reason] of Object.entries(UNRELATED_CONTROLLERS)) if (reason.trim().length < 5) problems.push(`${file}: gerekçesiz`);
    expect(problems).toEqual([]);
  });

  it("KAPILI rotanın dekoratöründe kapı var; KAPILI_ICERDE rotanın gövdesinde kapsam çağrısı var; başka sınıftaki rota kapı taşımıyor", () => {
    const problems: string[] = [];
    let gated = 0;
    for (const [file, entries] of Object.entries(CASE_RELATED_CONTROLLERS)) {
      const byKey = new Map(routesOf(file).map((r) => [r.key, r]));
      for (const [key, cls, note] of entries) {
        const route = byKey.get(key);
        if (!route) continue;
        const decorated = GATE_DECORATOR.test(route.decorators);
        if (cls === "KAPILI") {
          gated++;
          if (!decorated) problems.push(`${file} ${key}: KAPILI ama dekoratörde kapı yok`);
        } else if (cls === "KAPILI_ICERDE") {
          gated++;
          const service = SERVICE_NOTE.exec(note);
          if (service) {
            // Kapı serviste: handler o yöntemi çağırmalı VE yöntemin gövdesinde kapsam çağrısı bulunmalı.
            if (!route.segment.includes(`${service[2]}(`)) problems.push(`${file} ${key}: handler ${service[2]}() çağırmıyor`);
            if (!SERVICE_SCOPE_CALLS.test(serviceMethodBody(service[1], service[2]))) problems.push(`${file} ${key}: ${note} gövdesinde kapsam çağrısı yok`);
          } else if (!route.segment.includes(note)) problems.push(`${file} ${key}: KAPILI_ICERDE ama gövdede "${note}" yok`);
        } else if (decorated) problems.push(`${file} ${key}: kapı taşıyor ama sınıfı ${cls}`);
      }
    }
    expect(problems).toEqual([]);
    expect(gated).toBeGreaterThanOrEqual(524); // K-EK-09 kapanışı: yazım uçları (POST / PUT / PATCH / DELETE) dâhil. Önceki taban 209: P3 D1–D3b-2 + #3170 + #3172 (81) + S8 3 + S9 3 + S10 1 + S4 31 + S11 15 + S1 23 + S3 23 + S2 0 (15 uç masraf kapsamına bağlandı: BASKA_KAPI) + S5 6 + S6 15 + S7 8
  });

  it("yazım uçları: DOSYA_DISI olan dosya kimliği okumaz; yolunda dosya kimliği taşıyan kapılıdır ya da kapsamını adıyla yazar", () => {
    expect(writeProblems(parsed, CASE_RELATED_CONTROLLERS)).toEqual([]);
    const verbs: Record<string, number> = {};
    for (const [key] of Object.values(CASE_RELATED_CONTROLLERS).flat()) verbs[key.split(" ")[0]] = (verbs[key.split(" ")[0]] ?? 0) + 1;
    for (const verb of ["POST", "PUT", "PATCH", "DELETE"]) expect([verb, verbs[verb] > 0]).toEqual([verb, true]);
  });

  it("yeni kapısız yazım ucu yakalanır: sınıfsız bırakılsa da, dosya dışı / istisna / kapsamsız gerekçeyle yazılsa da kırmızı", () => {
    const file = "case/case.controller.ts";
    for (const verb of ["Post", "Put", "Patch", "Delete"]) {
      const source = { [file]: parseController(`@Controller("cases")\nexport class X {\n  @${verb}(":caseId/sentetik")\n  yaz(@Param("caseId") caseId: string) {\n    return this.service.yaz(caseId);\n  }\n}\n`) };
      const key = `${verb.toUpperCase()} /cases/:caseId/sentetik`;
      expect(source[file].map((r) => [r.key, GATE_DECORATOR.test(r.decorators)])).toEqual([[key, false]]);
      expect(classificationProblems(source, { [file]: [] })).toEqual([`${file}: SINIFLANMAMIŞ ROTA ${key}`]);
      expect(writeProblems(source, { [file]: [[key, "DOSYA_DISI", "dosyaya bağlı değil"]] })).toHaveLength(2);
      expect(writeProblems(source, { [file]: [[key, "ISTISNA", "sentetik gerekçe"]] })).toHaveLength(1);
      expect(writeProblems(source, { [file]: [[key, "BASKA_KAPI", "işlem yetkisi"]] })).toHaveLength(1);
    }
  });

  it("kapısı henüz olmayan okumalar karar satırı başına sabit (yalnız azalabilir); kapanışta boş olur", () => {
    const open: Record<string, number> = {};
    for (const entries of Object.values(CASE_RELATED_CONTROLLERS)) for (const [, cls, note] of entries) if (cls === "ACIK") open[note] = (open[note] ?? 0) + 1;
    expect(open).toEqual(EXPECTED_OPEN);
  });

  it("dosyaya bağlı değil denen controller'larda yolunda, handler'ında ya da gövde tipinde dosya kimliği taşıyan rota yok", () => {
    expect(unrelatedProblems(parsed, Object.keys(UNRELATED_CONTROLLERS), OPAQUE_BODY_ROUTES)).toEqual([]);
  });

  it("dosyaya bağlı değil denen controller'a eklenen, dosya kimliğini gövdeden alan kapısız yazım ucu yakalanır", () => {
    const file = "greeting/greeting.controller.ts";
    const problems = (body: string, declarations = "") => {
      const source = { [file]: parseController(`@Controller("greetings")\nexport class X {\n  @Post("sentetik")\n  yaz(${body}) {\n    return this.service.yaz(body);\n  }\n}\n`) };
      expect(source[file].map((r) => r.key)).toEqual(["POST /greetings/sentetik"]);
      return unrelatedProblems(source, [file], [], typeLookup([declarations]));
    };
    const carriesCase = [expect.stringContaining("POST /greetings/sentetik dosya kimliği taşıyor")];
    expect(problems("@Body() body: { caseId: string }")).toEqual(carriesCase);
    expect(problems('@Body("caseId") body: string')).toEqual(carriesCase);
    expect(problems("@Body() body: YazDto", "export class YazDto {\n  @IsString()\n  caseId: string;\n}\n")).toEqual(carriesCase);
    expect(problems("@Body() body: YazDto", "class Kalem {\n  caseIds: string[];\n}\nexport class YazDto {\n  kalemler: Kalem[];\n}\n")).toEqual(carriesCase);
    expect(problems("@Body() body: YazDto", "class Taban { caseDebtorId: string }\nexport class YazDto extends Taban {}\n")).toEqual(carriesCase);
    expect(problems("@Body() body: any")).toEqual([expect.stringContaining("alanları okunamıyor")]);
    expect(problems("@Req() req: any, @Body() body: unknown")).toEqual([expect.stringContaining("alanları okunamıyor")]);
    expect(problems("@Body() body: KaynaktaYok")).toEqual([expect.stringContaining("alanları okunamıyor")]);
    // Olumsuz kontrol: dosya kimliği taşımayan gövde ve açıklama satırındaki ad kırmızı vermez.
    expect(problems("@Body() body: YazDto", "export class YazDto {\n  // caseId burada yok\n  metin: string;\n}\n")).toEqual([]);
  });

  it("ayrıştırıcı pozitif kontrol: bilinen kapılı rotalar kapılı, bilinen kapısız rota kapısız okunuyor", () => {
    const find = (file: string, key: string) => parsed[file].find((r) => r.key === key)!;
    expect(GATE_DECORATOR.test(find("case/case.controller.ts", "GET /cases/:id/notes").decorators)).toBe(true);
    expect(GATE_DECORATOR.test(find("precautionary-order/precautionary-order.controller.ts", "GET /precautionary-orders/:id").decorators)).toBe(true);
    expect(GATE_DECORATOR.test(find("related-lawsuits/related-lawsuits.controller.ts", "GET /related-lawsuits/generate/karsiliksiz-cek/:caseId/word").decorators)).toBe(true);
    expect(GATE_DECORATOR.test(find("related-lawsuits/related-lawsuits.controller.ts", "POST /related-lawsuits/check-available").decorators)).toBe(false);
    expect(GATE_DECORATOR.test(find("case/case.controller.ts", "GET /cases/stats").decorators)).toBe(false);
    expect(find("task/task.controller.ts", "GET /tasks/:id").segment).toContain("findOneForActor");
    // Servis içi kapı okuyucusu: kapsam çağrısı olan yöntem bulunur; olmayan yöntemde bulunmaz.
    expect(SERVICE_SCOPE_CALLS.test(serviceMethodBody("debtor/debtor.service.ts", "findOneForActor"))).toBe(true);
    expect(SERVICE_SCOPE_CALLS.test(serviceMethodBody("debtor/communication.service.ts", "getCommunicationHistory"))).toBe(true);
    expect(SERVICE_SCOPE_CALLS.test(serviceMethodBody("debtor/debtor.service.ts", "findOne"))).toBe(false);
    expect(serviceMethodBody("debtor/debtor.service.ts", "yokBoyleBirYontem")).toBe("");
  });
});
