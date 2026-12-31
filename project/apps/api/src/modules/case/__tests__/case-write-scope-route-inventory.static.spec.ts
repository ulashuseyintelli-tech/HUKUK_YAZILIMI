jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { RequestMethod } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { AiController } from "../../ai/ai.controller";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { AutomationController } from "../../automation/automation.controller";
import { CalendarController } from "../../calendar/calendar.controller";
import { CaseStatusController } from "../../case-status/case-status.controller";
import { CollectionController } from "../../collection/collection.controller";
import { ReportController } from "../../report/report.controller";
import { WorkManagementController } from "../../report/work-management.controller";
import { RiskController } from "../../risk/risk.controller";
import { SummaryEngineController } from "../../summary-engine/summary-engine.controller";
import { AssignmentPoolController } from "../../task/assignment-pool.controller";
import { TaskPoolAssignmentController } from "../../task/task-pool-assignment.controller";
import { TaskController } from "../../task/task.controller";
import { CasePaymentPreviewController } from "../case-payment-preview.controller";
import { CaseController } from "../case.controller";
import {
  CASE_OBJECT_NOT_FOUND, CASE_VIEW_SCOPE_OBJECT, CASE_VIEW_SCOPE_PARAM, CASE_VIEW_SCOPE_SOURCE, CaseObjectViewScopeGuard, CaseViewScopeGuard,
  CaseViewScopeObjectMeta, CaseViewScopeSource,
} from "../case-view-scope.guard";

/**
 * K-EK-09 (owner kararı FINAL R03 §3, 23.12.2026: "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı") — çekirdek dosya
 * modüllerinin YAZMA rotaları için kapalı-hata envanteri (meta veri taraması).
 *
 * Bütün-controller okuma envanteri (case-view-scope-global-route-inventory) PUT / PATCH / DELETE rotalarını listelemez. Bu spec
 * aşağıdaki modüllerde her POST / PUT / PATCH / DELETE rotası için şunu ister: rota dosya kapısı taşır ya da `UNGATED` içinde
 * gerekçesiyle (ve kapı servisteyse kaynağıyla) yazılıdır. Kapısız yeni yazma rotası ya da kaldırılan kapı → kırmızı.
 * Davranışı HTTP + PostgreSQL spec'leri ölçer: case-write-view-scope ve task-write-view-scope.
 */
const MODULES_DIR = resolve(__dirname, "../..");
const MODULES = ["ai", "automation", "calendar", "case", "case-status", "collection", "legal-deadline", "report", "risk", "summary-engine", "task"];
const CONTROLLERS: Readonly<Record<string, { prototype: object }>> = {
  "ai/ai.controller.ts": AiController,
  "automation/automation.controller.ts": AutomationController,
  "calendar/calendar.controller.ts": CalendarController,
  "case-status/case-status.controller.ts": CaseStatusController,
  "case/case-payment-preview.controller.ts": CasePaymentPreviewController,
  "case/case.controller.ts": CaseController,
  "collection/collection.controller.ts": CollectionController,
  "report/report.controller.ts": ReportController,
  "report/work-management.controller.ts": WorkManagementController,
  "risk/risk.controller.ts": RiskController,
  "summary-engine/summary-engine.controller.ts": SummaryEngineController,
  "task/assignment-pool.controller.ts": AssignmentPoolController,
  "task/task-pool-assignment.controller.ts": TaskPoolAssignmentController,
  "task/task.controller.ts": TaskController,
};

/** Kapı dekoratörü taşımayan yazma rotaları: gerekçe + kapı servisteyse `[dosya, yöntem, gövdede aranan çağrı]`. */
type Inner = readonly [file: string, method: string, call: string];
const UNGATED: Readonly<Record<string, { reason: string; inner?: Inner }>> = {
  "POST cases": { reason: "yeni dosya oluşturur; bağlı dosya yok, oluşturan dosyayı görür" },
  "POST cases/historical-import": { reason: "yeni dosya oluşturur; bağlı dosya yok" },
  "POST cases/opening-claim-preview": { reason: "gövdeden saf hesap; kayıt okumaz, yazmaz" },
  "POST cases/suggest-type": { reason: "gövdeden saf sınıflandırma" },
  "POST cases/batch-update": { reason: "dosya listesi gövdede: görünmeyen tek dosya bütün isteği 404 yapar", inner: ["case/case.service.ts", "batchUpdate", "visibleCaseIds("] },
  "POST cases/fix-uyap-codes": { reason: "büro taraması: yalnız görünen dosyalar düzeltilir", inner: ["case/case.service.ts", "fixMissingUyapCodes", "caseRowFilter("] },
  "PUT calendar/events/:id": { reason: "dosyalı takvim kaydı servis içinde doğrulanır; dosyasız kayıt mevcut yetkisinde", inner: ["calendar/calendar.service.ts", "updateEvent", "assertWritableEvent("] },
  "DELETE calendar/events/:id": { reason: "dosyalı takvim kaydı servis içinde doğrulanır; dosyasız kayıt mevcut yetkisinde", inner: ["calendar/calendar.service.ts", "deleteEvent", "assertWritableEvent("] },
  "POST tasks": { reason: "görev yalnız aktörün gördüğü dosyaya bağlanır (F03-B2; kapsam dışı 400)", inner: ["task/task.service.ts", "create", "assertCaseBindable("] },
  "PUT tasks/:id": { reason: "görev yazma kapsamı, kilit altında yeniden sınanır", inner: ["task/task.service.ts", "update", "writeScopes("] },
  "POST tasks/:id/cancel": { reason: "görev yazma kapsamı", inner: ["task/task.service.ts", "cancel", "cancellationContext(tx, tenantId, id, userId, true)"] },
  "POST tasks/:id/review-requirement": { reason: "görev yazma kapsamı", inner: ["task/task.service.ts", "setReviewRequirement", "cancellationContext(tx, tenantId, id, userId, true)"] },
  "POST tasks/:id/review": { reason: "görev yazma kapsamı", inner: ["task/task.service.ts", "review", "cancellationContext(tx, tenantId, id, userId, true)"] },
  "POST tasks/:id/service-date-warnings/seen": { reason: "görev yazma kapsamı", inner: ["task/task.service.ts", "markServiceDateWarningsSeen", "cancellationContext(tx, tenantId, id, userId, true)"] },
  "POST tasks/:id/assign-from-pool": { reason: "görev yazma kapsamı", inner: ["task/assignment-pool.service.ts", "assign", "writableTask("] },
  "DELETE tasks/:id": { reason: "fiziksel silme herkese kapalı (405)", inner: ["task/task.service.ts", "delete", "TASK_PHYSICAL_DELETE_DISABLED"] },
  "POST assignment-pools": { reason: "havuz yönetimi (yalnız ADMIN); dosyaya bağlı değil" },
  "PUT assignment-pools/:id": { reason: "havuz yönetimi (yalnız ADMIN); dosyaya bağlı değil" },
  "POST ai/batch-suggest": { reason: "kayıt yazmaz; görünmeyen dosya var olmayanla aynı satırı alır", inner: ["ai/ai.controller.ts", "batchSuggest", "visibleCaseIds("] },
  "POST ai/document/generate": { reason: "gövdeden üretim; dosya okumaz" },
  "POST ai/document/download": { reason: "gövdeden üretim; dosya okumaz" },
  "POST ai/document/template/:templateCode": { reason: "gövdeden üretim; dosya okumaz" },
};

type Route = { key: string; full: string; guards: unknown[]; classGuards: unknown[]; gate: "case" | "object" | null; param: string; source?: CaseViewScopeSource; object?: CaseViewScopeObjectMeta };

function writeRoutes(ctrl: { prototype: object }): Route[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? "").replace(/^\/|\/$/g, "");
  const classGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? [];
  const proto = ctrl.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto).flatMap((name): Route[] => {
    const h = proto[name];
    if (name === "constructor" || typeof h !== "function") return [];
    const path = Reflect.getMetadata(PATH_METADATA, h);
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, h) as number];
    if (path === undefined || method === "GET") return [];
    const full = [base, String(path).replace(/^\/|\/$/g, "")].filter(Boolean).join("/");
    const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, h) ?? [];
    return [{
      key: `${method} ${full}`, full, guards, classGuards,
      gate: guards.includes(CaseViewScopeGuard) ? "case" : guards.includes(CaseObjectViewScopeGuard) ? "object" : null,
      param: Reflect.getMetadata(CASE_VIEW_SCOPE_PARAM, h) ?? "caseId",
      source: Reflect.getMetadata(CASE_VIEW_SCOPE_SOURCE, h),
      object: Reflect.getMetadata(CASE_VIEW_SCOPE_OBJECT, h),
    }];
  });
}

function controllerFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "__tests__" ? [] : controllerFiles(full);
    return name.endsWith(".ts") && /^\s*@Controller\(/m.test(readFileSync(full, "utf8")) ? [relative(MODULES_DIR, full).replace(/\\/g, "/")] : [];
  });
}

/** Sınıf üyesinin gövdesi: bildirimden aynı girintideki kapanışa kadar; bulunamazsa boş dize. */
function methodBody([file, method]: Inner): string {
  const lines = readFileSync(join(MODULES_DIR, file), "utf8").split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^  (?:private )?(?:async )?${method}\\(`).test(l));
  const end = lines.findIndex((l, i) => i > start && /^  \}\s*$/.test(l));
  return start < 0 ? "" : lines.slice(start, end + 1).join("\n");
}

const ROUTES = Object.values(CONTROLLERS).flatMap(writeRoutes);

describe("K-EK-09 — çekirdek dosya modülleri yazma rotası envanteri (fail-closed)", () => {
  it("denetleyici kümesi kapalı: modül dizinlerindeki her @Controller dosyası taranıyor", () => {
    expect(MODULES.flatMap((m) => controllerFiles(join(MODULES_DIR, m))).sort()).toEqual(Object.keys(CONTROLLERS).sort());
    expect(ROUTES.length).toBeGreaterThanOrEqual(50);
    expect(new Set(ROUTES.map((r) => r.key)).size).toBe(ROUTES.length);
  });

  it("her yazma rotası dosya kapısı taşır ya da gerekçesiyle kapısız listesindedir; listede bayat ya da kapılı rota yok", () => {
    expect(ROUTES.filter((r) => !r.gate).map((r) => r.key).sort()).toEqual(Object.keys(UNGATED).sort());
    for (const [key, { reason }] of Object.entries(UNGATED)) expect([key, reason.length > 10]).toEqual([key, true]);
  });

  it("yolunda dosya kimliği taşıyan yazma rotası her zaman YOLDAKİ kimlikle kapılıdır", () => {
    const keyed = ROUTES.filter((r) => /(^|\/)(cases|case|case-status)\/:(id|caseId)(\/|$)|^automation\/cases\/:id/.test(r.full));
    expect(keyed.length).toBeGreaterThanOrEqual(28);
    for (const r of keyed) expect([r.key, r.gate, r.source, r.full.includes(`:${r.param}`)]).toEqual([r.key, "case", undefined, true]);
  });

  it("kapının okuduğu kimlik gerçekten istekte var: yol parametresi, gövde alanı ya da tanımlı nesne türü", () => {
    for (const r of ROUTES.filter((x) => x.gate)) {
      if (r.gate === "object") expect([r.key, !!CASE_OBJECT_NOT_FOUND[r.object!.kind], r.full.includes(`:${r.object!.param}`)]).toEqual([r.key, true, true]);
      else if (r.source) expect([r.key, r.source.from, r.param]).toEqual([r.key, "body", "caseId"]);
      else expect([r.key, r.full.includes(`:${r.param}`)]).toEqual([r.key, true]);
    }
    // Dosya kimliği gövdeden gelen uçlar: tahsilat zorunlu, takvim kaydı dosyasız da olabilir.
    expect(ROUTES.filter((r) => r.source).map((r) => [r.key, r.source!.optional]).sort()).toEqual([["POST calendar/events", true], ["POST collections", false]]);
  });

  it("kimlik kapısı dosya kapısından önce çalışır (sınıf düzeyinde ya da aynı metotta daha önce)", () => {
    for (const r of ROUTES.filter((x) => x.gate)) {
      const gateIndex = r.guards.findIndex((g) => g === CaseViewScopeGuard || g === CaseObjectViewScopeGuard);
      const jwtIndex = r.guards.indexOf(JwtAuthGuard);
      expect([r.key, r.classGuards.includes(JwtAuthGuard) || (jwtIndex >= 0 && jwtIndex < gateIndex)]).toEqual([r.key, true]);
    }
  });

  it("kapısı serviste olan rotanın yöntemi belirtilen kapsam çağrısını yapıyor", () => {
    for (const [key, { inner }] of Object.entries(UNGATED)) if (inner) expect([key, methodBody(inner).includes(inner[2])]).toEqual([key, true]);
    expect(methodBody(["task/task.service.ts", "yokBoyleBirYontem", ""])).toBe("");
  });
});
