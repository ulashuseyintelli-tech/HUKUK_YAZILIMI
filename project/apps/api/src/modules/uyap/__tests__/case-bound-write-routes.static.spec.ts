import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import * as ts from "typescript";

/**
 * K-EK-09 (owner 23.12.2026, seçenek 3): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı" — YAZMA rotalarının kapalı envanteri.
 *
 * Bütün-controller rota envanteri (`case/__tests__/case-view-scope-global-route-inventory.static.spec.ts`) bütün uygulamada
 * her rotayı tek sınıfla izler. Bu spec aşağıdaki modüllerde yazma tarafını daha derin okur; BÜTÜN yazma fiillerini kaynaktan (TypeScript AST) okur:
 *  1. Her yazma rotası burada tam bir kez sınıflıdır; yeni rota ya da yeni controller sınıflanmadan geçemez.
 *  2. KAPILI rotanın dekoratöründe kapı vardır. KAPILI_ICERDE rotanın handler'ında ya da andığı servis yönteminde kapsam çağrısı vardır.
 *  3. DOSYA_DISI denen rota dosya kimliği okumaz (yolunda ve handler metninde dosya kimliği geçmez) ve nedeni yazılıdır.
 *  4. KARANTINA yalnız çalışan uygulamada kayıtlı OLMAYAN icrabot controller'larındadır (IcrabotModule AppModule'e bağlı değil);
 *     bu dosyalarda da dosya kimliği taşıyan yazma kapılıdır. Kalanlar modül bağlanmadan önce nesne → dosya çözümü ister.
 *
 * Davranışı HTTP + PostgreSQL spec'leri ölçer; bu spec yalnız kümenin kapalı ve kaynakla uyumlu olduğunu ölçer.
 * Yeni bir modül kapsama alınırken MODULES listesine adı, WRITES tablosuna rotaları eklenir.
 */
const MODULES_DIR = resolve(__dirname, "../..");
const MODULES = [
  "uyap", "uyap-export", "icrabot", "document", "ocr", "payment-instruction", "tebligat", "bank", "accounting-journal",
  "case-collateral", "case-instrument", "case-judgment", "case-lease", "claim-item", "claim-liability",
  "case-balance", "cost-package", "expense-block-reason", "group", "precautionary-order", "related-lawsuits",
  "balance-display-shadow-diff", "balance-shadow-compare", "interest-engine", "legal-time-shadow", "limitation-engine",
  "policy-engine", "stage-trigger", "validation-gate",
  "address-task", "asset-query", "debtor",
];

type WriteClass = "KAPILI" | "KAPILI_ICERDE" | "DOSYA_DISI" | "KARANTINA";
type Entry = readonly [route: string, cls: WriteClass, note: string];

const OCR_NOTE = "yüklenen belge / metin üzerinde çalışır; dosya kimliği almaz, dosyaya yazmaz";
const RULES_NOTE = "platform kural paketi yönetimi (AdminGuard); dosya verisi yok";
const BUNDLE_NOTE = "büro düzeyi otomasyon paketi / parametre / reçete yönetimi; dosya verisi yok (modül kayıtlı da değil)";
const RECORDER_NOTE = "UI harita kaydı; dosya verisi yok (modül kayıtlı da değil)";
const QUARANTINE_NOTE = "modül kayıtlı değil; bağlanmadan önce nesnenin dosyası çözülüp kapsam uygulanmalı";
const QUARANTINE_QUEUE_NOTE = "modül kayıtlı değil; bağlanmadan önce işlenen kuyruk görünen dosyalarla sınırlanmalı";
const GROUP_NOTE = "büro grup tanımı (ad / renk / müvekkil bağı); dosya bağı kurmaz ve kaldırmaz, dosyaya atama ayrı uçtur";
const V28_VISIBILITY = "caseVisibility(";

const WRITES: Record<string, readonly Entry[]> = {
  "uyap/uyap.controller.ts": [
    ["POST /uyap/test/payment-order", "KAPILI", ""],
    ["POST /uyap/retry-failed", "DOSYA_DISI", "503 kapalı uç; servis çağrılmaz, satır okunmaz / yazılmaz"],
    ["POST /uyap/document/submit", "KAPILI", ""],
    ["POST /uyap/debtor/assets", "KAPILI", ""],
    ["POST /uyap/haciz", "KAPILI", ""],
    ["POST /uyap/lawsuit/criminal", "KAPILI", ""],
    ["POST /uyap/lawsuit/civil", "KAPILI", ""],
    ["POST /uyap/xml/validate", "DOSYA_DISI", "gövdedeki XML'in saf doğrulaması; DB okumaz / yazmaz"],
    ["POST /uyap/xml/submit/:caseId", "KAPILI", ""],
    ["POST /uyap/xml/import", "DOSYA_DISI", "sabit taslak yanıt; DB okumaz / yazmaz"],
  ],
  "uyap-export/uyap-export.controller.ts": [
    ["POST /uyap-export/single", "KAPILI", ""],
    ["POST /uyap-export/batch", "KAPILI_ICERDE", "uyap-export/uyap-export.service.ts::exportBatchCases"],
    ["POST /uyap-export/batch/download", "KAPILI_ICERDE", "uyap-export/uyap-export.service.ts::exportBatchCases"],
  ],
  "icrabot/v28-engine/v28-engine.controller.ts": [
    ["POST /icrabot/v28/events", "KAPILI", ""],
    ["POST /icrabot/v28/events/batch", "KAPILI_ICERDE", V28_VISIBILITY],
    ["POST /icrabot/v28/facts/:caseId/batch", "KAPILI", ""],
    ["POST /icrabot/v28/facts/:caseId/fact/:key", "KAPILI", ""],
    ["POST /icrabot/v28/facts/:caseId/flag/:key", "KAPILI", ""],
    ["POST /icrabot/v28/facts/:caseId/increment/:key", "KAPILI", ""],
    ["POST /icrabot/v28/facts/:caseId/append/:key", "KAPILI", ""],
    ["DELETE /icrabot/v28/facts/:caseId", "KAPILI", ""],
    ["POST /icrabot/v28/facts/:caseId/clear", "KAPILI", ""],
    ["POST /icrabot/v28/facts/bulk-snapshot", "KAPILI_ICERDE", V28_VISIBILITY],
    ["POST /icrabot/v28/outbox/process", "KAPILI_ICERDE", V28_VISIBILITY],
    ["POST /icrabot/v28/outbox/:actionId/retry", "KAPILI_ICERDE", V28_VISIBILITY],
    ["POST /icrabot/v28/outbox/process-retryable", "KAPILI_ICERDE", V28_VISIBILITY],
    ["POST /icrabot/v28/outbox/execute-direct", "KAPILI", ""],
    ["POST /icrabot/v28/outbox/dispatch-batch", "KAPILI_ICERDE", V28_VISIBILITY],
    ["POST /icrabot/v28/rules/reload", "DOSYA_DISI", RULES_NOTE],
    ["POST /icrabot/v28/rules", "DOSYA_DISI", RULES_NOTE],
    ["POST /icrabot/v28/rules/disable-revision", "DOSYA_DISI", RULES_NOTE],
    ["POST /icrabot/v28/rules/disable-rule", "DOSYA_DISI", RULES_NOTE],
    ["POST /icrabot/v28/rules/enable-rule", "DOSYA_DISI", RULES_NOTE],
    ["POST /icrabot/v28/rules/pin-version", "DOSYA_DISI", RULES_NOTE],
    ["POST /icrabot/v28/compute/:engineName", "DOSYA_DISI", "saf parametrik hesap; DB okumaz / yazmaz"],
    ["POST /icrabot/v28/seed/:caseId", "KAPILI", ""],
    ["POST /icrabot/v28/seed/:caseId/uyap-events", "KAPILI", ""],
    ["POST /icrabot/v28/scenarios/run/:scenarioKey", "DOSYA_DISI", "yalnız üretilen test- kimliği; gerçek dosya kimliği almaz"],
    ["POST /icrabot/v28/scenarios/run-all", "DOSYA_DISI", "yalnız üretilen test- kimliği; gerçek dosya kimliği almaz"],
    ["POST /icrabot/v28/scenarios/run-custom", "KAPILI", ""],
    ["POST /icrabot/v28/feedback/callback", "KAPILI", ""],
  ],
  "icrabot/icrabot.controller.ts": [
    ["POST /icrabot/cases/:caseId/start", "KAPILI", ""],
    ["POST /icrabot/cases/:caseId/stop", "KAPILI", ""],
    ["POST /icrabot/cases/:caseId/run/:recipeId", "KAPILI", ""],
    ["POST /icrabot/tasks/:taskId/approve", "KARANTINA", QUARANTINE_NOTE],
    ["POST /icrabot/tasks/:taskId/cancel", "KARANTINA", QUARANTINE_NOTE],
    ["POST /icrabot/cases/:caseId/check-etebligat", "KAPILI", ""],
    ["POST /icrabot/cases/:caseId/check-finalization", "KAPILI", ""],
    ["POST /icrabot/cases/:caseId/run-asset-queries", "KAPILI", ""],
    ["POST /icrabot/cases/:caseId/sync-safahat", "KAPILI", ""],
    ["POST /icrabot/cases/:caseId/transition", "KAPILI", ""],
    ["POST /icrabot/determine-channel", "DOSYA_DISI", "saf tebligat kanalı hesabı; DB okumaz / yazmaz"],
  ],
  "icrabot/admin/admin.controller.ts": [
    ["POST /icrabot/admin/recipes/:id/enable", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/admin/recipes/:id/disable", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/admin/recipes/:id/rollback", "DOSYA_DISI", BUNDLE_NOTE],
    ["PUT /icrabot/admin/params/:bundle", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/admin/params/:bundle/approve", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/admin/params/:bundle/activate", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/admin/locks/:lockType/request-override", "KAPILI", ""],
    ["POST /icrabot/admin/locks/requests/:requestId/approve", "KARANTINA", QUARANTINE_NOTE],
    ["POST /icrabot/admin/jobs/:id/retry", "KARANTINA", QUARANTINE_NOTE],
    ["POST /icrabot/admin/cases/:id/quarantine", "KAPILI", ""],
    ["POST /icrabot/admin/cases/:id/unquarantine", "KAPILI", ""],
    ["POST /icrabot/admin/audit/:caseId/export", "KAPILI", ""],
  ],
  "icrabot/bundle/bundle.controller.ts": [
    ["POST /icrabot/bundles", "DOSYA_DISI", BUNDLE_NOTE],
    ["PUT /icrabot/bundles/:id", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/bundles/:id/approve", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/bundles/:id/promote", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/bundles/:id/archive", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/bundles/:id/clone", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/bundles/:id/validate", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/bundles/audit-export/:caseId/export", "KAPILI", ""],
    ["POST /icrabot/bundles/scheduler/tick", "KARANTINA", QUARANTINE_QUEUE_NOTE],
    ["POST /icrabot/bundles/scheduler/process-queue", "KARANTINA", QUARANTINE_QUEUE_NOTE],
    ["POST /icrabot/bundles/runner/run-job/:jobId", "KARANTINA", QUARANTINE_NOTE],
  ],
  "icrabot/enterprise/enterprise.controller.ts": [
    ["POST /icrabot/enterprise/approval/request", "KAPILI", ""],
    ["POST /icrabot/enterprise/approval/decide", "KARANTINA", QUARANTINE_NOTE],
  ],
  "icrabot/ops/ops.controller.ts": [
    ["POST /icrabot/ops/pause-recipe", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/ops/unpause-recipe", "DOSYA_DISI", BUNDLE_NOTE],
    ["POST /icrabot/ops/cancel-job", "KARANTINA", QUARANTINE_NOTE],
    ["POST /icrabot/ops/apply-sla-boost", "KARANTINA", QUARANTINE_QUEUE_NOTE],
  ],
  "icrabot/recorder/recorder.controller.ts": [
    ["POST /icrabot/recorder/suggest-by-text", "DOSYA_DISI", RECORDER_NOTE],
    ["POST /icrabot/recorder/suggest-table-column", "DOSYA_DISI", RECORDER_NOTE],
    ["POST /icrabot/recorder/approve", "DOSYA_DISI", RECORDER_NOTE],
    ["DELETE /icrabot/recorder/recordings/:id", "DOSYA_DISI", RECORDER_NOTE],
    ["POST /icrabot/health/clear-old-logs", "DOSYA_DISI", RECORDER_NOTE],
    ["POST /icrabot/recorder-test/click-test", "DOSYA_DISI", RECORDER_NOTE],
  ],
  "document/document.controller.ts": [
    ["POST /documents/case/:caseId/seizure-notice", "KAPILI", ""],
    ["POST /documents/case/:caseId/sale-request", "KAPILI", ""],
    ["POST /documents/templates/:code/preview", "DOSYA_DISI", "gövdedeki örnek veriyle şablon önizleme; DB okumaz / yazmaz"],
    ["POST /documents/case/:caseId/ihbarname-89-1", "KAPILI", ""],
    ["POST /documents/case/:caseId/ihbarname-89-2", "KAPILI", ""],
    ["POST /documents/case/:caseId/ihbarname-89-3", "KAPILI", ""],
    ["POST /documents/case/:caseId/alacak-haczi-talebi", "KAPILI", ""],
    ["POST /documents/case/:caseId/:belge/word", "KAPILI", ""],
    ["POST /documents/case/:caseId/:belge/taslak", "KAPILI", ""],
  ],
  "ocr/ocr.controller.ts": [
    ["POST /ocr/extraction-feedback", "DOSYA_DISI", "alan düzeltme oranı (değer ve dosya kimliği taşımaz; beyaz listeli gövde)"],
    ["POST /ocr/classify-text", "DOSYA_DISI", OCR_NOTE],
    ["POST /ocr/classify-file", "DOSYA_DISI", OCR_NOTE],
    ["POST /ocr/supported-formats", "DOSYA_DISI", "sabit biçim listesi"],
    ["POST /ocr/scan-debt-document", "DOSYA_DISI", OCR_NOTE],
    ["POST /ocr/scan-external-case", "DOSYA_DISI", OCR_NOTE],
    ["POST /ocr/scan-poa", "DOSYA_DISI", OCR_NOTE],
  ],
  "payment-instruction/payment-instruction.controller.ts": [
    ["POST /payment-instructions", "KAPILI", ""],
    ["POST /payment-instructions/debtor", "KAPILI", ""],
    ["POST /payment-instructions/fee", "KAPILI", ""],
  ],
  "tebligat/tebligat.controller.ts": [
    ["POST /tebligat", "KAPILI", ""],
    ["PUT /tebligat/:id", "KAPILI", ""],
    ["POST /tebligat/:id/send", "KAPILI", ""],
    ["POST /tebligat/:id/ptt-result", "KAPILI", ""],
    ["POST /tebligat/:id/service-date", "KAPILI", ""],
    ["POST /tebligat/:id/recipient-review", "KAPILI", ""],
    ["POST /tebligat/:id/electronic-result", "KAPILI", ""],
    ["POST /tebligat/:id/create-mernis", "KAPILI", ""],
    ["POST /tebligat/ptt-track-bulk", "DOSYA_DISI", "dış sistem barkod sorgusu; DB okumaz / yazmaz"],
    ["POST /tebligat/:id/send-uets", "KAPILI", ""],
    ["POST /tebligat/:id/send-kep", "KAPILI", ""],
  ],
  "bank/bank.controller.ts": [
    ["POST /bank/accounts", "DOSYA_DISI", "büro banka hesabı tanımı (müvekkil hesabı bu uçta reddedilir)"],
    ["POST /bank/accounts/:id/sync", "KAPILI_ICERDE", "bank/bank.controller.ts::accountScope"],
    ["POST /bank/transactions/:id/match", "KAPILI", ""],
    ["POST /bank/transfer", "KAPILI_ICERDE", "bank/bank.controller.ts::accountScope"],
  ],
  "bank/bank-lifecycle.controller.ts": [
    ["POST /bank/settlement-evidence", "DOSYA_DISI", "değişmez doğrulama kanıtı; harekete / dosyaya bağ taşımaz, `bank.settlement.verify` yetkisi ister"],
    ["POST /bank/transactions/:id/finality", "KAPILI_ICERDE", "bank/bank-candidate-settlement-transition.service.ts::transition"],
  ],
  "accounting-journal/accounting-journal-manual-adjustment.controller.ts": [
    ["POST /accounting-journal/entries/manual-adjustments", "KAPILI_ICERDE", "accounting-journal/accounting-journal-manual-adjustment.service.ts::createManualAdjustment"],
  ],
  "accounting-journal/accounting-journal-reversal.controller.ts": [
    ["POST /accounting-journal/entries/:entryId/reverse", "KAPILI_ICERDE", "accounting-journal/accounting-journal-reversal.service.ts::reverseEntry"],
  ],
  "case-collateral/case-collateral.controller.ts": [
    ["POST /case-collaterals", "KAPILI", ""],
    ["PUT /case-collaterals/:id", "KAPILI", ""],
    ["DELETE /case-collaterals/:id", "KAPILI", ""],
  ],
  "case-instrument/case-instrument.controller.ts": [
    ["POST /case-instruments", "KAPILI", ""],
    ["POST /case-instruments/chain/analyze", "DOSYA_DISI", "gövdeden saf kambiyo zinciri analizi; DB okumaz / yazmaz"],
    ["PUT /case-instruments/:id", "KAPILI", ""],
    ["PUT /case-instruments/:id/presentment-day", "KAPILI", ""],
    ["DELETE /case-instruments/:id", "KAPILI", ""],
  ],
  "case-judgment/case-judgment.controller.ts": [
    ["POST /case-judgments", "KAPILI", ""],
    ["PUT /case-judgments/:id", "KAPILI", ""],
    ["DELETE /case-judgments/:id", "KAPILI", ""],
  ],
  "case-lease/case-lease.controller.ts": [
    ["POST /case-leases", "KAPILI", ""],
    ["PUT /case-leases/:id", "KAPILI", ""],
    ["DELETE /case-leases/:id", "KAPILI", ""],
  ],
  "claim-item/claim-item.controller.ts": [
    ["POST /claim-items", "KAPILI", ""],
    ["PUT /claim-items/:id", "KAPILI", ""],
    ["DELETE /claim-items/:id", "KAPILI", ""],
    ["POST /claim-items/auto-generate", "KAPILI", ""],
    ["POST /claim-items/calculate-interest", "DOSYA_DISI", "kaldırılmış hesap: her çağrıda hata verir; DB okumaz / yazmaz"],
    ["POST /claim-items/cek-formation/preview", "DOSYA_DISI", "gövdeden taslak çek tazminatı önizlemesi (saf işlev); DB okumaz / yazmaz"],
    ["POST /claim-items/case/:caseId/add-interest", "KAPILI", ""],
    ["POST /claim-items/case/:caseId/add-expense", "KAPILI", ""],
    ["POST /claim-items/case/:caseId/add-fee", "KAPILI", ""],
    ["POST /claim-items/case/:caseId/add-attorney-fee", "KAPILI", ""],
    ["POST /claim-items/case/:caseId/recalculate-interest", "KAPILI", ""],
    ["POST /claim-items/case/:caseId/generate-from-rules", "KAPILI", ""],
    ["POST /claim-items/case/:caseId/validate", "KAPILI", ""],
    ["POST /claim-items/calculate-check-penalty", "DOSYA_DISI", "gövdeden çek tazminatı hesabı; DB okumaz / yazmaz"],
  ],
  "claim-liability/claim-liability.controller.ts": [
    ["POST /cases/:caseId/claim-liability/preview", "KAPILI", ""],
    ["POST /cases/:caseId/claim-liability/request", "KAPILI", ""],
  ],
  "case-balance/case-receipt.controller.ts": [["POST /cases/:caseId/receipts", "KAPILI", ""], ["POST /cases/:caseId/receipts/:receiptId/invalidate", "KAPILI", ""]],
  "case-balance/case-balance.controller.ts": [
    ["POST /cases/:caseId/balance/credit", "KAPILI", ""],
    ["POST /cases/:caseId/balance/debit", "KAPILI", ""],
    ["POST /cases/:caseId/balance/expense-actual", "KAPILI", ""],
    ["POST /cases/:caseId/balance/ledger/:ledgerId/owner", "KAPILI", ""],
    ["POST /cases/:caseId/balance/ledger/:ledgerId/offset-split", "KAPILI", ""],
    ["POST /cases/:caseId/balance/difference", "KAPILI", ""],
    ["POST /cases/:caseId/balance/office-loss", "KAPILI", ""],
  ],
  "case-balance/unowned-expense.controller.ts": [["POST /cases/:caseId/unowned-expenses", "KAPILI", ""]],
  "cost-package/cost-package.controller.ts": [
    ["POST /cost-packages/compute", "KAPILI", ""],
    ["POST /cost-packages", "DOSYA_DISI", "büroya özel masraf paketi tanımı; dosya kimliği almaz, dosyaya yazmaz"],
  ],
  "expense-block-reason/expense-block-reason.controller.ts": [
    ["POST /expense-block-reasons/case/:caseId", "KAPILI", ""],
    ["POST /expense-block-reasons/:id/resolve", "KAPILI", ""],
    ["POST /expense-block-reasons/:id/cancel", "KAPILI", ""],
  ],
  "group/group.controller.ts": [
    ["POST /groups", "DOSYA_DISI", GROUP_NOTE],
    ["PUT /groups/:id", "DOSYA_DISI", GROUP_NOTE],
    ["DELETE /groups/:id", "DOSYA_DISI", GROUP_NOTE],
    ["POST /cases/:caseId/groups/:groupId", "KAPILI", ""],
    ["DELETE /cases/:caseId/groups/:groupId", "KAPILI", ""],
  ],
  "precautionary-order/precautionary-order.controller.ts": [
    ["POST /precautionary-orders", "KAPILI", ""],
    ["PUT /precautionary-orders/:id", "KAPILI", ""],
    ["POST /precautionary-orders/:id/apply", "KAPILI", ""],
    ["POST /precautionary-orders/:id/lift", "KAPILI", ""],
    ["DELETE /precautionary-orders/:id", "KAPILI", ""],
    ["POST /precautionary-orders/:id/costs", "KAPILI", ""],
    ["PUT /precautionary-orders/costs/:costId", "KAPILI", ""],
    ["DELETE /precautionary-orders/costs/:costId", "KAPILI", ""],
  ],
  "related-lawsuits/related-lawsuits.controller.ts": [
    ["POST /related-lawsuits/check-available", "DOSYA_DISI", "gövdedeki takip türü / tarihlerden saf kural hesabı; DB okumaz / yazmaz"],
    ["POST /related-lawsuits/recommendations", "DOSYA_DISI", "gövdedeki takip türü / tarihlerden saf kural hesabı; DB okumaz / yazmaz"],
    ["POST /related-lawsuits/prepare/karsiliksiz-cek", "DOSYA_DISI", "gövdedeki taraf ve çek bilgisinden saf metin; DB okumaz / yazmaz"],
  ],
  "interest-engine/interest-engine.controller.ts": [
    ["POST /interest-engine/preview", "DOSYA_DISI", "gövdedeki tutar / tarih / türden saf önizleme; hesap kaydı yazmaz"],
  ],
  "interest-engine/rates/rate-proposal.controller.ts": [
    ["POST /interest-rates/documents", "DOSYA_DISI", "oranın kaynak belgesi; dosya kaydı okumaz / yazmaz, yalnız mali yetki sahibi"],
    ["POST /interest-rates/proposals", "DOSYA_DISI", "büronun resmî oran adayı; dosya kaydı okumaz / yazmaz, yalnız mali yetki sahibi"],
    ["POST /interest-rates/proposals/approve", "DOSYA_DISI", "büronun resmî oran adayı; dosya kaydı okumaz / yazmaz, yalnız mali yetki sahibi"],
    ["POST /interest-rates/proposals/attach-document", "DOSYA_DISI", "büronun resmî oran adayı; dosya kaydı okumaz / yazmaz, yalnız mali yetki sahibi"],
    ["POST /interest-rates/proposals/catalog", "DOSYA_DISI", "büronun resmî oran adayı; dosya kaydı okumaz / yazmaz, yalnız mali yetki sahibi"],
    ["POST /interest-rates/proposals/reject", "DOSYA_DISI", "büronun resmî oran adayı; dosya kaydı okumaz / yazmaz, yalnız mali yetki sahibi"],
  ],
  "legal-time-shadow/legal-time-shadow.controller.ts": [["POST /legal-time-shadow/tebligat/:tebligatId/compute", "KAPILI", ""]],
  "limitation-engine/limitation-engine.controller.ts": [
    ["POST /limitation-engine/check", "DOSYA_DISI", "gövdedeki tür / tarihlerden saf zamanaşımı hesabı; kayıt yazmaz"],
    ["POST /limitation-engine/recommend", "DOSYA_DISI", "gövdedeki tür / tarihlerden saf takip yolu önerisi; kayıt yazmaz"],
    ["POST /limitation-engine/log-risk", "KAPILI", ""],
    ["POST /limitation-engine/warnings", "DOSYA_DISI", "kullanıcının taslak zamanaşımı uyarısı; dosya kimliği almaz"],
    ["POST /limitation-engine/warnings/:warningId/events", "KAPILI", ""],
    ["POST /limitation-engine/cases/:caseId/warnings", "KAPILI", ""],
    ["POST /limitation-engine/cases/:caseId/warnings/:warningId/resolution", "KAPILI", ""],
  ],
  "policy-engine/policy-engine.controller.ts": [
    ["POST /policy-engine/cases/:caseId/can-perform-action", "KAPILI", ""],
    ["POST /policy-engine/cases/:caseId/action-executed", "KAPILI", ""],
  ],
  "stage-trigger/stage-trigger.controller.ts": [
    ["POST /cases/:caseId/stage-trigger", "KAPILI", ""],
    ["POST /cases/:caseId/uyap/prepare", "KAPILI", ""],
    ["POST /cases/:caseId/operations", "KAPILI", ""],
  ],
  "validation-gate/validation-gate.controller.ts": [
    ["POST /validation-gate/:caseId/validate/:gateId", "KAPILI", ""],
    ["POST /validation-gate/:caseId/validate-all", "KAPILI", ""],
    ["POST /validation-gate/:caseId/case-creation", "KAPILI", ""],
    ["POST /validation-gate/:caseId/ornek1-generation", "KAPILI", ""],
    ["POST /validation-gate/:caseId/service-of-process", "KAPILI", ""],
    ["POST /validation-gate/:caseId/uyap-integration", "KAPILI", ""],
    ["POST /validation-gate/bank-claim-validation", "DOSYA_DISI", "gövdeden saf banka alacağı doğrulaması; DB okumaz / yazmaz"],
  ],
  "address-task/address-task.controller.ts": [
    ["POST /address-tasks/create", "KAPILI", ""],
    ["POST /address-tasks/case/:caseId/trigger-address-workflow", "KAPILI", ""],
    ["POST /address-tasks/:taskId/status", "KAPILI", ""],
    ["POST /address-tasks/:taskId/complete", "KAPILI", ""],
    ["POST /address-tasks/:taskId/cancel", "KAPILI", ""],
    ["POST /address-tasks/:taskId/fail", "KAPILI", ""],
    ["POST /address-tasks/:taskId/confirm-received", "KAPILI", ""],
    ["POST /address-tasks/case/:caseId/debtor/:debtorId/address-received", "KAPILI", ""],
  ],
  "asset-query/asset-query.controller.ts": [
    ["POST /asset-queries/debtor/:caseDebtorId/run", "KAPILI", ""],
    ["PUT /asset-queries/:queryId/result", "KAPILI", ""],
    ["PUT /asset-queries/:queryId/processing", "KAPILI", ""],
    ["DELETE /asset-queries/:queryId", "KAPILI", ""],
  ],
  "debtor/debtor.controller.ts": [
    ["PUT /debtors/case/:caseId/:caseDebtorId/note", "KAPILI", ""],
    ["PUT /debtors/case/:caseId/:caseDebtorId/service", "KAPILI", ""],
    ["POST /debtors/case/:caseId/:caseDebtorId/service/retry", "KAPILI", ""],
    ["POST /debtors/cross-case-notifications/:id/acknowledge", "KAPILI", ""],
    ["POST /debtors/cross-case-notifications/:id/create-task", "KAPILI", ""],
    ["PUT /debtors/:id", "KAPILI", ""],
    ["DELETE /debtors/:id", "KAPILI", ""],
    ["POST /debtors/:id/intelligence", "KAPILI", ""],
    ["POST /debtors/:id/addresses", "KAPILI", ""],
    ["PUT /debtors/:id/addresses/:addressId", "KAPILI", ""],
    ["DELETE /debtors/:id/addresses/:addressId", "KAPILI", ""],
    ["POST /debtors/:id/addresses/:addressId/set-primary", "KAPILI", ""],
    ["POST /debtors", "DOSYA_DISI", "yeni borçlu büro ana kaydıdır; dosya açma sihirbazı onu dosyadan önce oluşturur"],
    ["POST /debtors/check-duplicate", "DOSYA_DISI", "mükerrer borçlu araması; yalnız okur, dosyaya yazmaz (görünmeyen kaydın ayrıntısı verilmez, 8-A)"],
  ],
  "debtor/case-debtor.controller.ts": [
    ["POST /cases/:caseId/debtors", "KAPILI", ""],
    ["POST /cases/:caseId/debtors/bulk", "KAPILI", ""],
    ["PUT /case-debtors/:id", "KAPILI", ""],
    ["DELETE /case-debtors/:id", "KAPILI", ""],
  ],
  "debtor/third-party.controller.ts": [
    ["POST /case-debtors/:caseDebtorId/third-parties", "KAPILI", ""],
    ["PUT /third-parties/:id", "KAPILI", ""],
    ["DELETE /third-parties/:id", "KAPILI", ""],
    ["POST /third-parties/:id/ihbarname", "KAPILI", ""],
    ["POST /third-parties/:id/response", "KAPILI", ""],
    ["POST /third-parties/:id/send-next", "KAPILI", ""],
    ["POST /case-debtors/:caseDebtorId/external-cases", "KAPILI", ""],
    ["PUT /external-cases/:id", "KAPILI", ""],
    ["POST /external-cases/:id/transition-status", "KAPILI", ""],
    ["POST /external-cases/:id/close", "KAPILI", ""],
    ["POST /external-cases/:id/collection", "KAPILI", ""],
    ["DELETE /external-cases/:id", "KAPILI", ""],
  ],
  "debtor/communication.controller.ts": [
    ["POST /debtors/:debtorId/communications/sms", "KAPILI", ""],
    ["POST /debtors/:debtorId/communications/email", "KAPILI", ""],
    ["POST /debtors/:debtorId/communications/call", "KAPILI", ""],
  ],
  "debtor/address.controller.ts": [
    ["PUT /addresses/:addressId", "KAPILI", ""],
    ["DELETE /addresses/:addressId", "KAPILI", ""],
    ["POST /addresses/:addressId/risk-flags", "KAPILI", ""],
    ["DELETE /addresses/:addressId/risk-flags/:flag", "KAPILI", ""],
    ["PUT /addresses/:addressId/eligibility", "KAPILI", ""],
    ["POST /addresses/:addressId/tk21-2", "KAPILI", ""],
    ["POST /addresses/:addressId/verify/mernis", "KAPILI", ""],
    ["POST /addresses/:addressId/verify/mersis", "KAPILI", ""],
    ["POST /debtors/:debtorId/addresses/verify-all", "KAPILI", ""],
    ["POST /addresses/:addressId/suggest-next", "KAPILI", ""],
    ["POST /case-debtors/:caseDebtorId/active-address", "KAPILI", ""],
  ],
};

const WRITE_VERBS = /^(Post|Put|Patch|Delete|All)$/;
const GATE = /^(CaseViewScoped|CaseViewScopedBy|CaseViewScopedByObject|ClientTotalViewScoped|DebtorCaseViewScoped)\(|^UseGuards\([^)]*\b(CaseViewScopeGuard|CaseObjectViewScopeGuard)\b/;
/** Handler ya da servis yönteminde kapsam uygulandığını gösteren çağrılar (keyfî metin kapı sayılmaz). */
const SCOPE_CALL = /requireCaseViewScope\(|caseRowFilter\(|visibleCaseIds\(|assertCaseVisible\(|isCaseVisible\(|isCaseObjectVisible\(|caseVisibility\(/;
const SERVICE_NOTE = /^([\w./-]+\.ts)::(\w+)$/;
const CASE_ID = /\bcase_?ids?\b/i;

type WriteRoute = { key: string; decorators: string[]; text: string };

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
const firstLiteral = (call: ts.Expression) => (ts.isCallExpression(call) && call.arguments[0] && ts.isStringLiteralLike(call.arguments[0]) ? call.arguments[0].text : "");
const callName = (call: ts.Expression) => (ts.isCallExpression(call) ? call.expression.getText() : call.getText());

function classes(source: ts.SourceFile): ts.ClassDeclaration[] {
  return source.statements.filter(ts.isClassDeclaration);
}

function writeRoutes(file: string): WriteRoute[] {
  const routes: WriteRoute[] = [];
  for (const cls of classes(parse(file))) {
    const controller = decoratorsOf(cls).find((d) => callName(d) === "Controller");
    if (!controller) continue;
    for (const member of cls.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      const decorators = decoratorsOf(member);
      for (const verb of decorators.filter((d) => WRITE_VERBS.test(callName(d)))) {
        const path = [firstLiteral(controller), firstLiteral(verb)].map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);
        routes.push({ key: `${callName(verb).toUpperCase()} /${path.join("/")}`, decorators: decorators.map((d) => d.getText().replace(/\s+/g, " ")), text: member.getText() });
      }
    }
  }
  return routes;
}

/** Servis dosyasındaki yöntemin metni; yoksa boş dize. */
function serviceMethod(file: string, name: string): string {
  for (const cls of classes(parse(join(MODULES_DIR, file)))) {
    const method = cls.members.find((m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && m.name.getText() === name && !!m.body);
    if (method) return method.getText();
  }
  return "";
}

const parsed: Record<string, WriteRoute[]> = {};
for (const module of MODULES) {
  for (const file of walk(join(MODULES_DIR, module))) {
    if (!/@Controller\(/.test(readFileSync(file, "utf8"))) continue;
    const routes = writeRoutes(file);
    if (routes.length > 0) parsed[relative(MODULES_DIR, file).replace(/\\/g, "/")] = routes;
  }
}
const isGated = (route: WriteRoute) => route.decorators.some((d) => GATE.test(d));
const entries = Object.entries(WRITES).flatMap(([file, list]) => list.map(([key, cls, note]) => ({ file, key, cls, note, route: parsed[file]?.find((r) => r.key === key) })));

describe("K-EK-09 — dosyaya bağlı yazma rotaları (POST / PUT / PATCH / DELETE) kapalı envanteri", () => {
  it("her yazma rotası tam bir kez sınıflı; fazla / eksik rota ya da controller yok", () => {
    const source = Object.entries(parsed).flatMap(([file, routes]) => routes.map((r) => `${file} ${r.key}`)).sort();
    const listed = entries.map((e) => `${e.file} ${e.key}`).sort();
    expect(new Set(source).size).toBe(source.length);
    expect(new Set(listed).size).toBe(listed.length);
    expect({ sınıflanmamış: source.filter((k) => !listed.includes(k)), kaynaktaYok: listed.filter((k) => !source.includes(k)) }).toEqual({ sınıflanmamış: [], kaynaktaYok: [] });
    expect(source.length).toBeGreaterThan(90);
  });

  it("KAPILI rotanın dekoratöründe kapı var; başka sınıftaki rota kapı dekoratörü taşımıyor", () => {
    const problems = entries.filter((e) => e.route && isGated(e.route) !== (e.cls === "KAPILI")).map((e) => `${e.file} ${e.key}: sınıf ${e.cls}, kapı ${isGated(e.route!) ? "var" : "yok"}`);
    expect(problems).toEqual([]);
  });

  it("KAPILI_ICERDE rotada kapsam çağrısı handler'da ya da andığı servis yönteminde gerçekten var", () => {
    const problems: string[] = [];
    for (const { file, key, cls, note, route } of entries) {
      if (cls !== "KAPILI_ICERDE" || !route) continue;
      const service = SERVICE_NOTE.exec(note);
      if (service) {
        if (!route.text.includes(`${service[2]}(`)) problems.push(`${file} ${key}: handler ${service[2]}() çağırmıyor`);
        if (!SCOPE_CALL.test(serviceMethod(service[1], service[2]))) problems.push(`${file} ${key}: ${note} gövdesinde kapsam çağrısı yok`);
      } else if (!SCOPE_CALL.test(note) || !route.text.includes(note)) problems.push(`${file} ${key}: handler'da "${note}" yok`);
    }
    expect(problems).toEqual([]);
  });

  it("kapısız rota dosya kimliği taşımaz (yol + handler metni) ve gerekçesi yazılıdır", () => {
    const problems: string[] = [];
    for (const { file, key, cls, note, route } of entries) {
      if (cls === "KAPILI" || cls === "KAPILI_ICERDE") continue;
      if (note.trim().length < 15) problems.push(`${file} ${key}: gerekçesiz`);
      if (/:caseId\b|\/cases?\/:/.test(key) || (route && CASE_ID.test(route.text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")))) problems.push(`${file} ${key}: ${cls} ama dosya kimliği geçiyor`);
    }
    expect(problems).toEqual([]);
  });

  it("KARANTINA yalnız kayıtlı olmayan icrabot controller'larında; IcrabotModule AppModule'e bağlı değil, kapı modülü içe aktarılmış", () => {
    const outside = entries.filter((e) => e.cls === "KARANTINA" && (!e.file.startsWith("icrabot/") || e.file.startsWith("icrabot/v28-engine/"))).map((e) => `${e.file} ${e.key}`);
    expect(outside).toEqual([]);
    const identifiers = (file: string) => {
      const names = new Set<string>();
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) names.add(node.text);
        ts.forEachChild(node, visit);
      };
      visit(parse(file));
      return names;
    };
    const app = identifiers(join(MODULES_DIR, "../app.module.ts"));
    expect([app.has("IcrabotModule"), app.has("V28EngineModule")]).toEqual([false, true]);
    expect(identifiers(join(MODULES_DIR, "icrabot/icrabot.module.ts")).has("CaseViewScopeModule")).toBe(true);
  });

  it("ayrıştırıcı pozitif kontrol: bilinen kapılı ve kapısız rotalar doğru okunur; olmayan servis yöntemi boş döner", () => {
    const route = (file: string, key: string) => parsed[file].find((r) => r.key === key)!;
    expect(isGated(route("tebligat/tebligat.controller.ts", "PUT /tebligat/:id"))).toBe(true);
    expect(isGated(route("document/document.controller.ts", "POST /documents/case/:caseId/seizure-notice"))).toBe(true);
    expect(isGated(route("tebligat/tebligat.controller.ts", "POST /tebligat/ptt-track-bulk"))).toBe(false);
    expect(SCOPE_CALL.test(serviceMethod("uyap-export/uyap-export.service.ts", "exportBatchCases"))).toBe(true);
    expect(serviceMethod("uyap-export/uyap-export.service.ts", "yokBoyleBirYontem")).toBe("");
  });
});
