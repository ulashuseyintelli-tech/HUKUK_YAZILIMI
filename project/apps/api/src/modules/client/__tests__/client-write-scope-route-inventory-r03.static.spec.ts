import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import * as ts from "typescript";

/**
 * FINAL-R03 K-EK-09 (seçenek 3): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı" — müvekkil modüllerinin YAZMA rotaları için kapalı envanter.
 *
 * Bütün-controller rota envanteri (`case/__tests__/case-view-scope-global-route-inventory.static.spec.ts`) yalnız GET ve POST'u izler;
 * PUT / PATCH / DELETE orada görünmez. Bu spec aşağıdaki modüllerde BÜTÜN yazma fiillerini kaynaktan (TypeScript AST) okur:
 *  KAPILI            dekoratöründe dosya görünüm kapısı var
 *  KAPILI_ICERDE     dosya görünüm kapsamı handler'da (ya da çağırdığı controller yönteminde) uygulanır
 *  MUVEKKIL_KAPSAMI  müvekkil nesne kapsamı (K16; bayraksız, her zaman açık); not = `servis-dosyası::yöntem`, kapsam çağrısına oradan ulaşılır
 *  BASKA_KAPI        büro kullanıcısının dosya kapsamı yerine yazılı başka bir yetki kuralı (not = hangisi)
 *  DOSYA_DISI        dosyaya / müvekkile bağlı var olan bir kayda yazmaz (not = neden)
 *
 * Davranışı (404, yazım 0, büro ayrımı) HTTP + PostgreSQL spec'leri ölçer; bu spec yalnız kümenin kapalı ve kaynakla uyumlu olduğunu ölçer.
 */
const MODULES_DIR = resolve(__dirname, "../..");
const MODULES = [
  "address-discovery", "client", "client-approval", "client-intake-link", "client-intake-promotion", "client-intake-public",
  "client-intake-review", "client-intel-statement", "export-import", "poa", "template-engine",
];

type WriteClass = "KAPILI" | "KAPILI_ICERDE" | "MUVEKKIL_KAPSAMI" | "BASKA_KAPI" | "DOSYA_DISI";
type Entry = readonly [route: string, cls: WriteClass, note: string];

const K73 = "K7.3 izin yönetimi: personel bağı olmayan güncel ADMIN; hedef kişinin müvekkil kapsamı ayrıca aranır";
const REVIEW_PERMISSION = "büro düzeyi inceleme izni yönetimi (ADMIN); kişiye izin verir, dosyaya / müvekkile yazmaz";
const DRAFT = "gövdedeki taslaktan belge üretir; veritabanını okumaz, yazmaz";
const DRAFT_IDENTITY = "taslaktan belge üretir, yazmaz; tam numara yalnız seçilen dosyanın görevlisine (soru 33-A, draft-client-identity.service.ts)";
const ADDRESS = "client/client-address.service.ts";
const APPROVAL = "client-approval/client-approval.service.ts";
const BANK = "client/client-bank-account.service.ts";
const CLIENT = "client/client.service.ts";
const CONSENT = "client/client-consent.service.ts";
const DSAR = "client/client-data-subject-request.service.ts";
const HOLD = "client/client-legal-hold.service.ts";
const INFO = "address-discovery/client-info-request.service.ts";
const LINK = "client-intake-link/client-intake-link.service.ts";
const POA = "poa/poa.service.ts";

const WRITES: Record<string, readonly Entry[]> = {
  "address-discovery/address-discovery.controller.ts": [
    ["POST /address-discovery/client-info-request", "MUVEKKIL_KAPSAMI", `${INFO}::createRequest`],
    ["PUT /address-discovery/client-info-request/:id/respond", "MUVEKKIL_KAPSAMI", `${INFO}::markAsResponded`],
    ["POST /address-discovery/client-info-request/:id/reminder", "MUVEKKIL_KAPSAMI", `${INFO}::sendReminder`],
    ["PUT /address-discovery/client-info-request/:id/no-response", "MUVEKKIL_KAPSAMI", `${INFO}::markAsNoResponse`],
    ["POST /address-discovery/cross-file/copy-address", "KAPILI_ICERDE", ""],
    ["POST /address-discovery/confidence/debtor/:debtorId/update-all", "KAPILI_ICERDE", ""],
    ["POST /address-discovery/research/:caseDebtorId/start", "KAPILI", ""],
    ["PUT /address-discovery/research/:caseDebtorId/complete", "KAPILI", ""],
    ["PUT /address-discovery/research/:caseDebtorId/exhausted", "KAPILI", ""],
    ["POST /address-discovery/uyap-query", "KAPILI_ICERDE", ""],
    ["PUT /address-discovery/uyap-query/:id/response", "KAPILI", ""],
    ["POST /address-discovery/uyap-query/:id/process-addresses", "KAPILI", ""],
    ["POST /address-discovery/institution-letter", "KAPILI_ICERDE", ""],
    ["PUT /address-discovery/institution-letter/:id/sent", "KAPILI", ""],
    ["PUT /address-discovery/institution-letter/:id/responded", "KAPILI", ""],
    ["PUT /address-discovery/institution-letter/:id/no-response", "KAPILI", ""],
    ["DELETE /address-discovery/institution-letter/:id", "KAPILI", ""],
  ],
  "client/client-address.controller.ts": [
    ["POST /clients/:clientId/addresses", "MUVEKKIL_KAPSAMI", `${ADDRESS}::create`],
    ["PUT /clients/:clientId/addresses/:addressId", "MUVEKKIL_KAPSAMI", `${ADDRESS}::update`],
    ["DELETE /clients/:clientId/addresses/:addressId", "MUVEKKIL_KAPSAMI", `${ADDRESS}::remove`],
    ["POST /clients/:clientId/addresses/:addressId/archive", "MUVEKKIL_KAPSAMI", `${ADDRESS}::archive`],
    ["POST /clients/:clientId/addresses/:addressId/restore", "MUVEKKIL_KAPSAMI", `${ADDRESS}::restore`],
  ],
  "client/client-bank-account.controller.ts": [
    ["POST /clients/:clientId/bank-accounts", "MUVEKKIL_KAPSAMI", `${BANK}::create`],
    ["PUT /clients/:clientId/bank-accounts/:accountId", "MUVEKKIL_KAPSAMI", `${BANK}::update`],
  ],
  "client/client-consent.controller.ts": [
    ["POST /clients/:id/consents", "MUVEKKIL_KAPSAMI", `${CONSENT}::grantConsent`],
    ["POST /clients/:id/consents/revoke", "MUVEKKIL_KAPSAMI", `${CONSENT}::revokeConsent`],
  ],
  "client/client-kvkk-rights.controller.ts": [
    ["POST /clients/disclosure-texts", "DOSYA_DISI", "büronun aydınlatma metni sürümü; müvekkile bağlı değil"],
    ["POST /clients/:id/disclosure-deliveries", "MUVEKKIL_KAPSAMI", "client/client-disclosure.service.ts::recordDelivery"],
    ["POST /clients/:id/data-subject-requests", "MUVEKKIL_KAPSAMI", `${DSAR}::createRequest`],
    ["POST /clients/data-subject-requests/:requestId/start-review", "MUVEKKIL_KAPSAMI", `${DSAR}::startReview`],
    ["POST /clients/data-subject-requests/:requestId/assign", "MUVEKKIL_KAPSAMI", `${DSAR}::assign`],
    ["POST /clients/data-subject-requests/:requestId/respond", "MUVEKKIL_KAPSAMI", `${DSAR}::respond`],
  ],
  "client/client-legal-hold.controller.ts": [
    ["POST /clients/:id/legal-holds", "MUVEKKIL_KAPSAMI", `${HOLD}::placeHold`],
    ["POST /clients/legal-holds/:holdId/request-release", "MUVEKKIL_KAPSAMI", `${HOLD}::requestRelease`],
    ["POST /clients/legal-holds/:holdId/approve-release", "MUVEKKIL_KAPSAMI", `${HOLD}::approveRelease`],
    ["POST /clients/:id/deletion-evaluation", "MUVEKKIL_KAPSAMI", `${HOLD}::evaluateDeletionRequest`],
  ],
  "client/client-special-category-access.controller.ts": [
    ["POST /client-special-category-access/grants", "BASKA_KAPI", K73],
    ["POST /client-special-category-access/grants/:id/revoke", "BASKA_KAPI", K73],
    ["POST /client-special-category-access/subjects/:id/duty-change", "BASKA_KAPI", K73],
  ],
  "client/client-special-category.controller.ts": [
    ["POST /clients/:id/special-category-records", "MUVEKKIL_KAPSAMI", "client/client-special-category.service.ts::createRecord"],
  ],
  "client/client.controller.ts": [
    ["POST /clients/:clientId/poa-reminders/send", "MUVEKKIL_KAPSAMI", `${CLIENT}::sendPoaReminder`],
    ["POST /clients/:clientId/template-notifications/send", "MUVEKKIL_KAPSAMI", `${CLIENT}::sendTemplateNotification`],
    ["POST /clients/:clientId/document-requests/send", "MUVEKKIL_KAPSAMI", `${CLIENT}::sendDocumentRequest`],
    ["POST /clients/:clientId/cases/:caseId/intake-links", "MUVEKKIL_KAPSAMI", `${LINK}::createForClientWorkspace`],
    ["POST /clients/:clientId/cases/:caseId/intake-links/create-and-deliver", "MUVEKKIL_KAPSAMI", `${LINK}::createAndDeliverForClientWorkspace`],
    ["POST /clients/:clientId/poas/:poaId/file", "MUVEKKIL_KAPSAMI", `${POA}::uploadFileForClientWorkspace`],
    ["POST /clients", "DOSYA_DISI", "yeni müvekkil kaydı açar; var olan dosyaya / müvekkile yazmaz"],
    ["POST /clients/backfill-contact-followup", "MUVEKKIL_KAPSAMI", `${CLIENT}::backfillContactFollowUp`],
    ["PUT /clients/:id", "MUVEKKIL_KAPSAMI", `${CLIENT}::update`],
    ["DELETE /clients/:id", "MUVEKKIL_KAPSAMI", `${CLIENT}::remove`],
  ],
  "client-approval/client-approval.controller.ts": [
    ["POST /client-approvals/case/:caseId", "MUVEKKIL_KAPSAMI", `${APPROVAL}::create`],
    ["POST /client-approvals/:id/send", "MUVEKKIL_KAPSAMI", `${APPROVAL}::send`],
    ["POST /client-approvals/:id/decision", "MUVEKKIL_KAPSAMI", `${APPROVAL}::decision`],
    ["POST /client-approvals/:id/cancel", "MUVEKKIL_KAPSAMI", `${APPROVAL}::cancel`],
    ["POST /client-approvals/:id/expire", "MUVEKKIL_KAPSAMI", `${APPROVAL}::expire`],
  ],
  "client-intake-link/client-intake-link.controller.ts": [
    ["POST /client-intake-links/case/:caseId", "MUVEKKIL_KAPSAMI", `${LINK}::create`],
    ["POST /client-intake-links/:id/revoke", "MUVEKKIL_KAPSAMI", `${LINK}::revoke`],
  ],
  "client-intake-promotion/client-intake-promotion.controller.ts": [
    ["POST /client-intake-submissions/:id/promote", "KAPILI", ""],
    ["POST /client-intake-fields/:fieldId/promote-address", "KAPILI", ""],
    ["POST /client-intake-fields/:fieldId/promote-soft", "KAPILI", ""],
  ],
  "client-intake-public/client-intake-public.controller.ts": [
    ["POST /public/intake/:token", "BASKA_KAPI", "form bağlantısının belirteci + güncel müvekkil–dosya bağı; büro kullanıcısı oturumu yok"],
  ],
  "client-intake-review/client-intake-review-permission.controller.ts": [
    ["POST /client-intake-review-permissions/:subjectUserId", "DOSYA_DISI", REVIEW_PERMISSION],
    ["POST /client-intake-review-permissions/:subjectUserId/revoke", "DOSYA_DISI", REVIEW_PERMISSION],
  ],
  "client-intake-review/client-intake-review.controller.ts": [
    ["POST /client-intake-submissions/:id/claim", "KAPILI", ""],
    ["POST /client-intake-submissions/:id/reject", "KAPILI", ""],
    ["POST /client-intake-submissions/:id/fields/bulk-review", "KAPILI", ""],
    ["POST /client-intake-fields/:fieldId/review", "KAPILI", ""],
  ],
  "client-intel-statement/client-intel-statement.controller.ts": [
    ["POST /client-intel-statements/case/:caseId", "KAPILI", ""],
    ["POST /client-intel-statements/:id/retract", "KAPILI", ""],
    ["POST /client-intel-statements/:id/false-positive", "KAPILI", ""],
    ["POST /client-intel-statements/:id/supersede", "KAPILI", ""],
  ],
  "export-import/export-import.controller.ts": [
    ["POST /export-import/clients/import", "DOSYA_DISI", "yeni müvekkil kayıtları açar; var olan kayda yazmaz (mükerrer satır atlanır)"],
  ],
  "poa/poa.controller.ts": [
    ["POST /poa/check/valid-for-lawyers", "MUVEKKIL_KAPSAMI", `${POA}::checkValidPoaForLawyersForActor`],
    ["PUT /poa/:id/cases/:caseId", "MUVEKKIL_KAPSAMI", `${POA}::linkCase`],
    ["DELETE /poa/:id/cases/:caseId", "MUVEKKIL_KAPSAMI", `${POA}::unlinkCase`],
    ["POST /poa", "MUVEKKIL_KAPSAMI", `${POA}::create`],
    ["PUT /poa/:id", "MUVEKKIL_KAPSAMI", `${POA}::update`],
    ["DELETE /poa/:id", "MUVEKKIL_KAPSAMI", `${POA}::delete`],
    ["POST /poa/:id/lawyers", "MUVEKKIL_KAPSAMI", `${POA}::addLawyers`],
    ["DELETE /poa/:id/lawyers/:lawyerId", "MUVEKKIL_KAPSAMI", `${POA}::removeLawyer`],
    ["POST /poa/:id/upload", "MUVEKKIL_KAPSAMI", `${POA}::uploadFile`],
    ["POST /poa/:id/dismissal-documents", "MUVEKKIL_KAPSAMI", `${POA}::receiveDismissal`],
    ["POST /poa/:id/dismissal-documents/:recordId/decision", "MUVEKKIL_KAPSAMI", `${POA}::decideDismissal`],
    ["DELETE /poa/:id/file", "MUVEKKIL_KAPSAMI", `${POA}::deleteFile`],
  ],
  "template-engine/document-text.controller.ts": [
    ["POST /document-texts/:anahtar/karar", "DOSYA_DISI", "belge metni onayı; müvekkil ya da dosya kimliği almaz"],
  ],
  "template-engine/takip-uyap-dispute.controller.ts": [
    ["POST /template-engine/cases/:caseId/uyap-farki/karar", "KAPILI", ""],
  ],
  "template-engine/template-engine.controller.ts": [
    ["POST /template-engine/takip-talebi", "BASKA_KAPI", DRAFT_IDENTITY],
    ["POST /template-engine/takip-talebi/preview", "DOSYA_DISI", DRAFT],
    ["POST /template-engine/takip-talebi/download", "DOSYA_DISI", DRAFT],
    ["POST /template-engine/odeme-emri", "DOSYA_DISI", DRAFT],
    ["POST /template-engine/icra-emri", "DOSYA_DISI", DRAFT],
    ["POST /template-engine/haciz-tutanagi", "DOSYA_DISI", DRAFT],
    ["POST /template-engine/takip-talebi/pdf", "BASKA_KAPI", DRAFT_IDENTITY],
    ["POST /template-engine/takip-talebi/word", "BASKA_KAPI", DRAFT_IDENTITY],
    ["POST /template-engine/takip-talebi/udf", "BASKA_KAPI", DRAFT_IDENTITY],
    ["POST /template-engine/takip-talebi/xml", "BASKA_KAPI", DRAFT_IDENTITY],
    ["POST /template-engine/cases/:caseId/documents/:format", "KAPILI", ""],
  ],
};

const WRITE_VERBS = /^(Post|Put|Patch|Delete|All)$/;
const GATE = /^(CaseViewScoped|CaseViewScopedBy|CaseViewScopedByObject)\(|^UseGuards\([^)]*\b(CaseViewScopeGuard|CaseObjectViewScopeGuard|ClientIntakeFieldCaseViewScopeGuard)\b/;
/** Dosya görünüm kapsamı (bayrak kapalıyken etkisiz) ve müvekkil nesne kapsamı (K16) çağrıları; keyfî metin kapsam sayılmaz. */
const CASE_SCOPE = /\bcaseRowFilter\(|\bisCaseObjectVisible\(|\bassertCaseVisible\(/;
const CLIENT_SCOPE = /\b(assertClientObjectScope|assertOwnedObjectClientScope|clientObjectScope|isClientObjectInScope|assertK73AccessInTx)\(/;

type WriteRoute = { key: string; decorators: string[]; handler: string; text: string };

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "__tests__") walk(full, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".spec.ts")) out.push(full);
  }
  return out;
}

const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
const decoratorsOf = (node: ts.Node) => (ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []).map((d) => d.expression);
const callName = (call: ts.Expression) => (ts.isCallExpression(call) ? call.expression.getText() : call.getText());
const firstLiteral = (call: ts.Expression) => (ts.isCallExpression(call) && call.arguments[0] && ts.isStringLiteralLike(call.arguments[0]) ? call.arguments[0].text : "");
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");

/** Dosyadaki sınıf yöntemlerinin yorumsuz metni (ad → metin). */
function methodsOf(file: string): Map<string, string> {
  const methods = new Map<string, string>();
  for (const cls of parse(join(MODULES_DIR, file)).statements.filter(ts.isClassDeclaration)) {
    for (const member of cls.members) if (ts.isMethodDeclaration(member) && member.body) methods.set(member.name.getText(), withoutComments(member.body.getText()));
  }
  return methods;
}

/** Yöntemden, aynı sınıfın `this.x(` çağrıları izlenerek kapsam çağrısına giden yol; yoksa boş dizi. */
function scopePath(file: string, method: string, scope: RegExp): string[] {
  const methods = methodsOf(file);
  const queue = [[method]];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const path = queue.shift()!;
    const last = path[path.length - 1];
    const body = methods.get(last);
    if (seen.has(last) || body === undefined) continue;
    seen.add(last);
    if (scope.test(body)) return path;
    for (const call of body.matchAll(/this\.(\w+)\(/g)) queue.push([...path, call[1]]);
  }
  return [];
}

function writeRoutes(file: string): WriteRoute[] {
  const routes: WriteRoute[] = [];
  for (const cls of parse(file).statements.filter(ts.isClassDeclaration)) {
    const controller = decoratorsOf(cls).find((d) => callName(d) === "Controller");
    if (!controller) continue;
    for (const member of cls.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      const decorators = decoratorsOf(member);
      for (const verb of decorators.filter((d) => WRITE_VERBS.test(callName(d)))) {
        const path = [firstLiteral(controller), firstLiteral(verb)].map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
        routes.push({ key: `${callName(verb).toUpperCase()} /${path}`, decorators: decorators.map((d) => d.getText().replace(/\s+/g, " ")), handler: member.name.getText(), text: withoutComments(member.getText()) });
      }
    }
  }
  return routes;
}

const parsed: Record<string, WriteRoute[]> = {};
for (const module of MODULES) {
  for (const file of walk(join(MODULES_DIR, module))) {
    if (!/@Controller\(/.test(readFileSync(file, "utf8"))) continue;
    const routes = writeRoutes(file);
    if (routes.length > 0) parsed[relative(MODULES_DIR, file).replace(/\\/g, "/")] = routes;
  }
}
const entries = Object.entries(WRITES).flatMap(([file, list]) => list.map(([key, cls, note]) => ({ file, key, cls, note, route: parsed[file]?.find((r) => r.key === key) })));
const isGated = (route: WriteRoute) => route.decorators.some((d) => GATE.test(d));

describe("K-EK-09 — müvekkil modüllerinin yazma rotaları (POST / PUT / PATCH / DELETE) kapalı envanteri", () => {
  it("her yazma rotası tam bir kez sınıflı; fazla / eksik rota ya da controller yok", () => {
    const source = Object.entries(parsed).flatMap(([file, routes]) => routes.map((r) => `${file} ${r.key}`));
    const listed = entries.map((e) => `${e.file} ${e.key}`);
    expect({ kaynak: source.length - new Set(source).size, liste: listed.length - new Set(listed).size }).toEqual({ kaynak: 0, liste: 0 });
    expect({ sınıflanmamış: source.filter((k) => !listed.includes(k)), kaynaktaYok: listed.filter((k) => !source.includes(k)) }).toEqual({ sınıflanmamış: [], kaynaktaYok: [] });
  });

  it("KAPILI rotanın dekoratöründe kapı var; başka sınıftaki rota kapı dekoratörü taşımıyor", () => {
    const problems = entries.filter((e) => isGated(e.route!) !== (e.cls === "KAPILI")).map((e) => `${e.file} ${e.key}: ${e.cls}, kapı ${isGated(e.route!) ? "var" : "yok"}`);
    expect(problems).toEqual([]);
  });

  it("KAPILI_ICERDE ve MUVEKKIL_KAPSAMI rotalarında kapsam çağrısına gerçekten ulaşılıyor", () => {
    const problems: string[] = [];
    for (const { file, key, cls, note, route } of entries) {
      if (cls === "KAPILI_ICERDE" && scopePath(file, route!.handler, CASE_SCOPE).length === 0) problems.push(`${file} ${key}: handler'da dosya kapsamı çağrısı yok`);
      if (cls !== "MUVEKKIL_KAPSAMI") continue;
      const [service, method] = note.split("::");
      if (!route!.text.includes(`.${method}(`)) problems.push(`${file} ${key}: handler ${method}() çağırmıyor`);
      if (scopePath(service, method, CLIENT_SCOPE).length === 0) problems.push(`${file} ${key}: ${note} içinden müvekkil kapsamına ulaşılmıyor`);
    }
    expect(problems).toEqual([]);
  });

  it("kapsamsız sınıfların nedeni yazılı; yollarında ve handler'larında dosya / müvekkil kimliği geçmiyor", () => {
    const problems: string[] = [];
    for (const { file, key, cls, note, route } of entries) {
      if (cls !== "BASKA_KAPI" && cls !== "DOSYA_DISI") continue;
      if (note.trim().length < 20) problems.push(`${file} ${key}: gerekçesiz`);
      if (/:(caseId|clientId)\b|\/cases?\//.test(key)) problems.push(`${file} ${key}: yolda dosya / müvekkil kimliği`);
      if (cls === "DOSYA_DISI" && (/\/:id\b/.test(key) || /\b(caseId|clientId)\b/.test(route!.text))) problems.push(`${file} ${key}: DOSYA_DISI ama kayıt kimliği alıyor`);
    }
    expect(problems).toEqual([]);
  });

  it("ölçüm aracı ayırt ediyor: kapsamsız yöntemde yol bulunmaz, dolaylı kapsam bulunur", () => {
    expect(scopePath(POA, "deleteFileUnchecked", CLIENT_SCOPE)).toEqual([]);
    expect(scopePath(POA, "yokBoyleBirYontem", CLIENT_SCOPE)).toEqual([]);
    expect(scopePath(POA, "linkCase", CLIENT_SCOPE)).toEqual(["linkCase", "changeCaseLink"]);
    expect(scopePath("address-discovery/address-discovery.controller.ts", "createUyapQuery", CASE_SCOPE)).toEqual(["createUyapQuery", "assertCaseDebtorVisible"]);
    // Özel nitelikli veride müvekkil kapsamı, K7.3 erişim kapısının içindedir.
    const k73 = parse(join(MODULES_DIR, "client/client-special-category-access.ts")).statements.filter(ts.isFunctionDeclaration);
    const bodyOf = (name: string) => k73.find((f) => f.name?.text === name)!.body!.getText();
    expect(bodyOf("assertK73AccessInTx")).toContain("await assertK73ExistingAuthority(");
    expect(bodyOf("assertK73ExistingAuthority")).toContain("await assertClientObjectScope(");
  });
});
