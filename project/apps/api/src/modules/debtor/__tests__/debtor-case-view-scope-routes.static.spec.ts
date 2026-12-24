// DebtorModule grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { RequestMethod } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { CASE_OBJECT_NOT_FOUND, CASE_VIEW_SCOPE_OBJECT, CASE_VIEW_SCOPE_PARAM, CASE_VIEW_SCOPE_SOURCE, CaseObjectViewScopeGuard, CaseViewScopeGuard } from "../../case/case-view-scope.guard";
import { DEBTOR_CASE_VIEW_SCOPE, DebtorCaseViewScopeGuard } from "../debtor-case-view-scope.guard";
import { DebtorController } from "../debtor.controller";

/**
 * F02 P3 Bulgu 3 (09.11.2026) — FAIL-CLOSED rota envanteri. DebtorController'daki her GET tam olarak bir sınıfa düşer:
 *  - dosya kimliği yolda → CaseViewScopeGuard (`caseId`);
 *  - kendi kimliğiyle okunan dosya borçlusu → CaseObjectViewScopeGuard (`caseDebtor`, parametre yolda);
 *  - borçlu kimliğiyle okunan kart ve çapraz dosya uyarısı → DebtorCaseViewScopeGuard (FINAL R04 8-A, owner 24.12.2026; önceki beklenti kapısızdı);
 *  - liste, istatistik ve aktörün kendi bildirim listesi → dekoratörsüz; satırları servis içinde görünür dosyalarla süzülür (8-A / K-EK-09).
 *    Süzgecin davranışı debtor-office-list-case-view-scope HTTP testindedir.
 * Yeni bir uç eklenirse envanter kırılır. K-EK-09 (owner 23.12.2026): YAZIM uçları da dosya kapsamı ister; kapısız iki uç büro ana kaydıdır
 * (`POST /debtors`, `check-duplicate`). İşlem yetkileri ayrıca sürer.
 * Web bağı: web istemcisinin GERÇEKTEN çağırdığı dosyaya bağlı borçlu okuma yolları kaynaktan okunur ve kapılı uçlara eşlenir.
 */
type Route = { key: string; method: string; scopeParam?: string; object?: { kind: string; param: string }; debtor?: { record: string; param: string }; body?: string; guards: unknown[] };

function routes(): Route[] {
  const proto = DebtorController.prototype as unknown as Record<string, object>;
  return Object.getOwnPropertyNames(proto)
    .filter((n) => n !== "constructor" && typeof proto[n] === "function")
    .map((name) => {
      const h = proto[name];
      const path = Reflect.getMetadata(PATH_METADATA, h);
      if (path === undefined) return null;
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, h) as number];
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, h) ?? [];
      const p = String(path).replace(/^\/|\/$/g, "");
      const r: Route = { key: `${method} debtors${p ? "/" + p : ""}`, method, guards };
      const source = Reflect.getMetadata(CASE_VIEW_SCOPE_SOURCE, h) as { from: string; optional: boolean } | undefined;
      const param = Reflect.getMetadata(CASE_VIEW_SCOPE_PARAM, h) ?? "caseId";
      if (guards.includes(CaseViewScopeGuard) && source) r.body = `${source.from}.${param}${source.optional ? "?" : ""}`;
      else if (guards.includes(CaseViewScopeGuard)) r.scopeParam = param;
      if (guards.includes(DebtorCaseViewScopeGuard)) r.debtor = Reflect.getMetadata(DEBTOR_CASE_VIEW_SCOPE, h);
      if (guards.includes(CaseObjectViewScopeGuard)) r.object = Reflect.getMetadata(CASE_VIEW_SCOPE_OBJECT, h);
      return r;
    })
    .filter((r): r is Route => r !== null);
}

const ALL = routes();
const byKey = Object.fromEntries(ALL.map((r) => [r.key, r]));
const CASE_SCOPED = ["GET debtors/case/:caseId", "GET debtors/case/:caseId/:caseDebtorId", "GET debtors/case/:caseId/:caseDebtorId/service/history"];
const OBJECT_SCOPED = "GET debtors/case-debtors/:caseDebtorId/active-process-summary";
const DEBTOR_SCOPED = ["GET debtors/:id", "GET debtors/:id/cross-file-alerts"];
const ROW_FILTERED = ["GET debtors", "GET debtors/statistics", "GET debtors/cross-case-notifications"];
const WEB = resolve(__dirname, "../../../../../web/src");
const web = (rel: string) => readFileSync(resolve(WEB, rel), "utf8");

/** Web istemci yöntemi gövdesindeki yolu (template literal) Nest rota anahtarına çevirir; yöntem `method:` içermemeli (GET). */
function webGet(src: string, fn: string): string {
  const m = new RegExp(`async ${fn}\\([^)]*\\)[^{]*\\{([\\s\\S]*?)\\n  \\}`).exec(src);
  if (!m) throw new Error(`web istemci yöntemi bulunamadı: ${fn}`);
  if (/method\s*:/.test(m[1])) throw new Error(`${fn} GET değil`);
  const lit = /`(\/debtors\/[^`]+)`/.exec(m[1]);
  if (!lit) throw new Error(`${fn}: /debtors yolu yok`);
  return "GET " + lit[1].slice(1).replace(/\$\{query\}$/, "").replace(/\$\{(\w+)\}/g, ":$1");
}

describe("F02 P3 Bulgu 3 — dosyaya bağlı borçlu okuma rota envanteri (fail-closed)", () => {
  it("envanter dolu: denetleyicinin tüm uçları okundu (9 GET + 14 yazım)", () => {
    expect(ALL.filter((r) => r.method === "GET")).toHaveLength(9);
    expect(ALL.filter((r) => r.method !== "GET")).toHaveLength(14);
  });

  it("dosya kimliği yolda olan okumalar CaseViewScopeGuard taşır (parametre caseId)", () => {
    for (const k of CASE_SCOPED) expect([k, byKey[k]?.scopeParam, byKey[k]?.object]).toEqual([k, "caseId", undefined]);
  });

  it("kendi kimliğiyle okunan dosya borçlusu nesne kapısı taşır; dosya CaseDebtor satırından çözülür, 404 gövdesi dosya ile aynı", () => {
    expect([byKey[OBJECT_SCOPED]?.object, byKey[OBJECT_SCOPED]?.scopeParam]).toEqual([{ kind: "caseDebtor", param: "caseDebtorId" }, undefined]);
    expect(OBJECT_SCOPED).toContain(":caseDebtorId");
    expect(CASE_OBJECT_NOT_FOUND.caseDebtor).toBe("Dosya bulunamadı");
  });

  it("her GET sınıflandırılmış: dosya kapılı 4 + borçlu kapılı 2 + servis süzgeçli 3", () => {
    const gets = ALL.filter((r) => r.method === "GET").map((r) => r.key).sort();
    expect(gets).toEqual([...CASE_SCOPED, OBJECT_SCOPED, ...DEBTOR_SCOPED, ...ROW_FILTERED].sort());
    for (const k of DEBTOR_SCOPED) expect([k, byKey[k]?.debtor, byKey[k]?.guards]).toEqual([k, { record: "debtor", param: "id" }, [DebtorCaseViewScopeGuard]]);
    for (const k of ROW_FILTERED) expect([k, byKey[k]?.guards]).toEqual([k, []]);
  });

  it("K-EK-09: her yazım ucu dosya kapsamı ister (yoldaki dosya / bildirimin dosyası / borçlunun görünen bir dosyası + verilmişse gövdedeki dosya); kapısız iki uç büro ana kaydı", () => {
    const notice = { kind: "debtorCrossCaseNotification", param: "id" };
    const debtor = { record: "debtor", param: "id" };
    const writes = ALL.filter((r) => r.method !== "GET").map(({ key, scopeParam, object, debtor: record, body }) => [key, scopeParam ?? object ?? record ?? null, body ?? null]);
    expect(Object.fromEntries(writes.map(([key, ...gate]) => [key, gate]))).toEqual({
      "PUT debtors/case/:caseId/:caseDebtorId/note": ["caseId", null],
      "PUT debtors/case/:caseId/:caseDebtorId/service": ["caseId", null],
      "POST debtors/case/:caseId/:caseDebtorId/service/retry": ["caseId", null],
      "POST debtors/cross-case-notifications/:id/acknowledge": [notice, null],
      "POST debtors/cross-case-notifications/:id/create-task": [notice, null],
      "POST debtors": [null, null],
      "POST debtors/check-duplicate": [null, null],
      "PUT debtors/:id": [debtor, "body.sourceCaseId?"],
      "DELETE debtors/:id": [debtor, null],
      "POST debtors/:id/intelligence": [debtor, "body.caseId?"],
      "POST debtors/:id/addresses": [debtor, "body.sourceCaseId?"],
      "PUT debtors/:id/addresses/:addressId": [debtor, "body.sourceCaseId?"],
      "DELETE debtors/:id/addresses/:addressId": [debtor, null],
      "POST debtors/:id/addresses/:addressId/set-primary": [debtor, null],
    });
    expect(CASE_OBJECT_NOT_FOUND.debtorCrossCaseNotification).toBe("Bildirim bulunamadı");
    // Önce borçlu, sonra gövdedeki dosya: görünmeyen borçluda yanıt gövdeye göre değişmez.
    for (const r of ALL.filter((x) => x.debtor && x.body)) expect([r.key, r.guards]).toEqual([r.key, [DebtorCaseViewScopeGuard, CaseViewScopeGuard]]);
  });

  it("K-EK-09 borçlu kapısı: bayrak kapalıyken sorgu yapmadan geçer; bayrak açıkken servis, veritabanı ya da kayıt türü eksikse 403 (fail-closed)", async () => {
    const saved = process.env[CASE_VIEW_SCOPE_FLAG];
    const never = jest.fn(async () => { throw new Error("çağrılmamalı"); });
    const parts = { scope: { caseRowFilter: never }, prisma: { debtor: { count: never }, debtorAddress: { count: never } }, reflector: { get: () => ({ record: "debtor", param: "id" }) } };
    const guard = (over: Partial<Record<keyof typeof parts, unknown>> = {}) => {
      const all = { ...parts, ...over } as Record<keyof typeof parts, never>;
      return new DebtorCaseViewScopeGuard(all.scope, all.prisma, all.reflector);
    };
    const context = { getHandler: () => routes, switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: "t", id: "u" }, params: { id: "d" } }) }) } as never;
    try {
      delete process.env[CASE_VIEW_SCOPE_FLAG];
      expect(await guard().canActivate(context)).toBe(true);
      process.env[CASE_VIEW_SCOPE_FLAG] = "true";
      for (const over of [{ scope: undefined }, { prisma: undefined }, { reflector: undefined }, { reflector: { get: () => undefined } }, { reflector: { get: () => ({ record: "yok", param: "id" }) } }]) {
        await expect(guard(over).canActivate(context)).rejects.toMatchObject({ status: 403, response: { code: "CASE_VIEW_SCOPE_UNRESOLVED" } });
      }
      expect(never).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
      else process.env[CASE_VIEW_SCOPE_FLAG] = saved;
    }
  });

  it("sınıf kapıları değişmedi: JwtAuthGuard + ViewerWriteDenyGuard", () => {
    const g = (Reflect.getMetadata(GUARDS_METADATA, DebtorController) ?? []).map((x: { name: string }) => x.name);
    expect(g).toEqual(["JwtAuthGuard", "ViewerWriteDenyGuard"]);
  });

  it("web bağı: web istemcisinin dosyaya bağlı borçlu okuma yolları kapılı uçlara düşer", () => {
    const api = web("lib/api.ts");
    const dapi = web("lib/api/debtors.ts");
    const yollar = [webGet(api, "getCaseDebtors"), webGet(api, "getCaseDebtorDetail"), webGet(api, "getServiceHistory"), webGet(dapi, "getCaseDebtors")];
    expect(yollar).toEqual(["GET debtors/case/:caseId", "GET debtors/case/:caseId/:caseDebtorId", "GET debtors/case/:caseId/:caseDebtorId/service/history", "GET debtors/case/:caseId"]);
    for (const k of yollar) expect([k, byKey[k]?.scopeParam]).toEqual([k, "caseId"]);
  });

  it("web bağı: gerçek ekranlar bu istemci yöntemlerini çağırır (Borçlular kartı, borçlu detay çekmecesi)", () => {
    expect(web("app/(dashboard)/cases/[id]/page.tsx")).toMatch(/\bapi\.getCaseDebtors\(/);
    const drawer = web("components/debtor/DebtorDetailDrawer.tsx");
    expect(drawer).toMatch(/\bgetCaseDebtorDetail\(/);
    expect(drawer).toMatch(/\bgetServiceHistory\(/);
  });
});
