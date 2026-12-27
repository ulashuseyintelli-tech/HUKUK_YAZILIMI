/**
 * Owner kararı 27.12.2026, soru 17 (B) — müvekkil mali bilgisi ROTA ENVANTERİ verisi. Tüketen: client-finance-route-inventory.static.spec.ts.
 * Bu dosya KURAL TANIMLAMAZ (kural `client-finance-scope.ts`): her ucun müvekkil mali verisi (avans, masraf, dağıtım, ödeme, mahsup, ücret
 * sözleşmesi, cari, ekstre, mali bildirim, bunların onayı ve denetim izi) taşıyıp taşımadığını kaydeder. Yeni okuma ucu yazılmadan geçemez.
 *
 * MALİ ucun kapısı:
 *  DEKORATOR     `@ClientFinanceScoped(...)`
 *  YAZIM_KAPISI  sınıf düzeyindeki `ExpenseWriteScopeGuard` (masraf yazımları)
 *  ICERDE        kapı ucun kendi gövdesinde
 *  dosya::yöntem kapı bu yöntemde
 * MALİ OLMAYAN uç: denetleyici → [neden, ...uçlar]. Yazma uçları yalnız mali ucu da olan denetleyicide yazılır.
 */
export const CLIENT_FINANCE_ROUTES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "accounting-journal/accounting-journal-cutover-readiness.controller.ts": {
    "GET /accounting-journal/cutover-readiness": "ICERDE",
  },
  "accounting-journal/accounting-journal-financial-statement.controller.ts": {
    "GET /accounting-journal/financial-statements": "ICERDE",
  },
  "accounting-journal/accounting-journal-manual-adjustment.controller.ts": {
    "POST /accounting-journal/entries/manual-adjustments": "accounting-journal/accounting-journal-manual-adjustment.service.ts::createManualAdjustment",
  },
  "accounting-journal/accounting-journal-reversal.controller.ts": {
    "POST /accounting-journal/entries/:entryId/reverse": "DEKORATOR",
  },
  "accounting-journal/accounting-journal-trial-balance.controller.ts": {
    "GET /accounting-journal/trial-balance": "ICERDE",
  },
  "audit/audit.controller.ts": {
    "GET /audit/logs": "audit/audit.service.ts::readStandard",
    "GET /audit/entity-history": "audit/audit.service.ts::readStandard",
    "GET /audit/user-activity": "audit/audit.service.ts::readStandard",
  },
  "case-balance/case-balance.controller.ts": {
    "GET /cases/:caseId/balance": "ICERDE",
    "GET /cases/:caseId/balance/ledger": "ICERDE",
    "GET /cases/:caseId/balance/ownership": "ICERDE",
    "POST /cases/:caseId/balance/ledger/:ledgerId/owner": "ICERDE",
    "GET /cases/:caseId/balance/ledger/:ledgerId/owner/preview": "ICERDE",
    "GET /cases/:caseId/balance/difference/preview": "ICERDE",
    "POST /cases/:caseId/balance/difference": "ICERDE",
    "GET /cases/:caseId/balance/ledger/:ledgerId/offset-split/preview": "ICERDE",
    "POST /cases/:caseId/balance/ledger/:ledgerId/offset-split": "ICERDE",
    "GET /cases/:caseId/balance/expense-actual-summary": "ICERDE",
    "POST /cases/:caseId/balance/credit": "DEKORATOR",
    "POST /cases/:caseId/balance/debit": "DEKORATOR",
    "POST /cases/:caseId/balance/expense-actual": "DEKORATOR",
  },
  "case-balance/case-receipt.controller.ts": {
    "GET /cases/:caseId/receipts": "case-balance/case-receipt.service.ts::access",
    "POST /cases/:caseId/receipts": "case-balance/case-receipt.service.ts::access",
    "GET /cases/:caseId/receipts/:receiptId/content": "case-balance/case-receipt.service.ts::access",
  },
  "case-balance/unowned-expense.controller.ts": {
    "GET /cases/:caseId/unowned-expenses": "case-balance/unowned-expense.service.ts::list",
    "POST /cases/:caseId/unowned-expenses": "case-balance/unowned-expense.service.ts::prepare",
  },
  "case/case.controller.ts": {
    "GET /cases": "case/case.service.ts::findAll",
    "DELETE /cases/:id": "case/case.service.ts::assertNoCaseFootprint",
    "GET /cases/:id/collections": "case/case.service.ts::getCaseCollections",
  },
  "client-approval/client-approval.controller.ts": {
    "POST /client-approvals/case/:caseId": "DEKORATOR",
    "POST /client-approvals/:id/send": "DEKORATOR",
    "POST /client-approvals/:id/decision": "DEKORATOR",
    "POST /client-approvals/:id/cancel": "DEKORATOR",
    "POST /client-approvals/:id/expire": "DEKORATOR",
    "GET /client-approvals/case/:caseId": "DEKORATOR",
    "GET /client-approvals/:id": "DEKORATOR",
  },
  "client-financial-disclosure/client-financial-disclosure.controller.ts": {
    "GET /client-financial-disclosures/office/clients/:clientId": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "GET /client-financial-disclosures/office/clients/:clientId/preparation-sources": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "GET /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/recipients": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "GET /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "GET /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/preview": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "GET /client-financial-disclosures/office/clients/:clientId/disclosures/:disclosureId/history": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "GET /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/timeline": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/request-office-approval": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/complete-office-approval": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/reconcile-consumed-office-approval": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/request-content-approval": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/complete-content-approval": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/publish": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/retry-publication": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/cancel": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/close-send": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:disclosureVersionId/reverse": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/:supersededVersionId/supersede": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/corrections": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
    "POST /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/reissue": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
  },
  "client-notification/client-notification.controller.ts": {
    "GET /client-notifications/overview": "client-notification/client-notification.service.ts::getNotificationOverview",
    "GET /client-notifications/client/:clientId": "client-notification/client-notification-history-access.service.ts::read",
    "GET /client-notifications/case/:caseId": "client-notification/client-notification-history-access.service.ts::read",
  },
  "client-notification/expense-send-closure.controller.ts": {
    "GET /expense-requests/:id/send-closure": "client-notification/expense-send-closure.service.ts::assertInScope",
    "POST /expense-requests/:id/close-send": "client-notification/expense-send-closure.service.ts::assertInScope",
  },
  "client-notification/notification-dispatch.controller.ts": {
    "POST /client-notifications/resend": "client-notification/notification-dispatcher.service.ts::resendForActor",
  },
  "client-settlement/case-fee-agreement.controller.ts": {
    "GET /case-fee-agreements/case-client/:caseClientId/active": "DEKORATOR",
    "GET /case-fee-agreements/case-client/:caseClientId": "DEKORATOR",
    "GET /case-fee-agreements/:agreementId": "DEKORATOR",
    "POST /case-fee-agreements": "DEKORATOR",
    "POST /case-fee-agreements/:agreementId": "DEKORATOR",
    "POST /case-fee-agreements/:agreementId/terminate": "DEKORATOR",
  },
  "client-settlement/client-accounting.controller.ts": {
    "GET /clients/:clientId/accounting/cases": "client/client-cases-read.service.ts::listClientCases",
    "GET /clients/:clientId/accounting/summary/by-currency": "ICERDE",
    "GET /clients/:clientId/accounting/summary": "ICERDE",
    "GET /clients/:clientId/accounting/movements": "ICERDE",
  },
  "client-settlement/client-financial-disclosure-office-command.controller.ts": {
    "POST /client-financial-disclosures/office/clients/:clientId/preparation-sources/:preparationReference/financial-disclosure": "client-financial-disclosure/client-financial-disclosure.controller.ts::caseFilter",
  },
  "client-settlement/client-offset.controller.ts": {
    "GET /client-offsets/client/:clientId/eligibility": "DEKORATOR",
    "POST /client-offsets/preview": "DEKORATOR",
    "GET /client-offsets/client/:clientId": "DEKORATOR",
    "GET /client-offsets/:offsetId/detail": "DEKORATOR",
    "POST /client-offsets": "DEKORATOR",
    "POST /client-offsets/:offsetId/reverse": "DEKORATOR",
  },
  "client-settlement/client-payout-manual-reversal.controller.ts": {
    "GET /client-payout-manual-reversals": "ICERDE",
    "GET /client-payout-manual-reversals/:id": "DEKORATOR",
    "POST /client-payout-manual-reversals/:id/close": "DEKORATOR",
  },
  "client-settlement/client-payout.controller.ts": {
    "GET /client-payouts": "ICERDE",
    "POST /client-payouts": "DEKORATOR",
    "POST /client-payouts/request": "DEKORATOR",
    "POST /client-payouts/:approvalRequestId/finalize": "DEKORATOR",
  },
  "client-settlement/disposition.controller.ts": {
    "POST /collection-dispositions/:id/distribution-recommendation": "DEKORATOR",
    "POST /collection-dispositions/:id/financial-disclosure": "DEKORATOR",
    "GET /collection-dispositions/case/:caseId": "DEKORATOR",
    "GET /collection-dispositions/case/:caseId/outstanding": "DEKORATOR",
    "POST /collection-dispositions/:id/recommend": "DEKORATOR",
    "POST /collection-dispositions/:id/approve": "DEKORATOR",
    "POST /collection-dispositions/:id/post": "DEKORATOR",
  },
  "client-statement/client-statement-native.controller.ts": {
    "POST /client-statement-sets/client/:clientId": "ICERDE",
    "GET /client-statement-sets/client/:clientId": "ICERDE",
    "GET /client-statement-sets/:id": "DEKORATOR",
    "GET /client-statement-sets/:id/pdf/:currency": "DEKORATOR",
    "POST /client-statement-sets/:id/supersede": "DEKORATOR",
    "POST /client-statement-sets/:id/void": "DEKORATOR",
    "POST /client-statement-sets/:id/monthly-delivery/retry": "DEKORATOR",
    "POST /client-statement-sets/:id/monthly-delivery/reopen": "DEKORATOR",
  },
  "client-statement/client-statement.controller.ts": {
    "POST /client-statements/monthly-delivery/run-now": "ICERDE",
    "POST /client-statements/:id/monthly-delivery/retry": "DEKORATOR",
    "POST /client-statements/:id/monthly-delivery/reopen": "DEKORATOR",
    "POST /client-statements/case/:caseId": "ICERDE",
    "POST /client-statements/client/:clientId": "ICERDE",
    "POST /client-statements/:id/supersede": "DEKORATOR",
    "POST /client-statements/:id/void": "DEKORATOR",
    "GET /client-statements/case/:caseId": "DEKORATOR",
    "GET /client-statements/client/:clientId": "ICERDE",
    "GET /client-statements/review/affected": "ICERDE",
    "GET /client-statements/:id": "DEKORATOR",
  },
  "client/client.controller.ts": {
    "GET /clients/:clientId/timeline": "client/client.service.ts::disclosureTimelineEvents",
    "GET /clients/:clientId/operating-snapshot": "client/client.service.ts::getOperatingSnapshot",
    "GET /clients/:clientId/cases": "client/client-cases-read.service.ts::listClientCases",
  },
  "expense-block-reason/expense-block-reason.controller.ts": {
    "POST /expense-block-reasons/case/:caseId": "ICERDE",
    "POST /expense-block-reasons/:id/resolve": "DEKORATOR",
    "POST /expense-block-reasons/:id/cancel": "DEKORATOR",
    "GET /expense-block-reasons/case/:caseId": "ICERDE",
  },
  "expense-request/expense-request.controller.ts": {
    "GET /expense-requests": "expense-request/expense-request.service.ts::findAll",
    "GET /expense-requests/by-case/:caseId": "ICERDE",
    "GET /expense-requests/due-reminders": "ICERDE",
    "GET /expense-requests/pending-tasks": "ICERDE",
    "GET /expense-requests/pending-distribution-decisions": "expense-request/expense-request.service.ts::requestWriteScopeWhere",
    "GET /expense-requests/case-buckets": "ICERDE",
    "GET /expense-requests/:id": "expense-request/expense-request.service.ts::assertRequestVisible",
    "GET /expense-requests/:id/payments/reversal-options": "expense-request/expense-request.service.ts::getPaymentReversalOptions",
    "POST /expense-requests/:id/payments/:paymentId/reverse": "YAZIM_KAPISI",
    "POST /expense-requests": "YAZIM_KAPISI",
    "POST /expense-requests/from-package": "YAZIM_KAPISI",
    "PUT /expense-requests/:id": "YAZIM_KAPISI",
    "POST /expense-requests/:id/receive": "YAZIM_KAPISI",
    "POST /expense-requests/:id/cancel": "YAZIM_KAPISI",
    "POST /expense-requests/case/:caseId/opening": "YAZIM_KAPISI",
    "GET /expense-requests/case/:caseId/opening-status": "ICERDE",
    "GET /expense-requests/case/:caseId/automatic-sets": "ICERDE",
    "GET /expense-requests/case/:caseId/reimbursable": "ICERDE",
    "POST /expense-requests/case/:caseId/stage/:stageCode": "YAZIM_KAPISI",
    "POST /expense-requests/:id/approve": "YAZIM_KAPISI",
    "POST /expense-requests/:id/reject": "YAZIM_KAPISI",
    "POST /expense-requests/:id/payment": "YAZIM_KAPISI",
    "GET /expense-requests/case/:caseId/summary": "ICERDE",
    "GET /expense-requests/case/:caseId/details": "ICERDE",
    "GET /expense-requests/case/:caseId/gate-status": "ICERDE",
    "GET /expense-requests/case/:caseId/can-perform/:actionType": "ICERDE",
    "GET /expense-requests/case/:caseId/gate-summary": "ICERDE",
    "POST /expense-requests/:id/send-email": "YAZIM_KAPISI",
    "POST /expense-requests/:id/send-reminder": "YAZIM_KAPISI",
    "POST /expense-requests/:id/create-overdue-task": "YAZIM_KAPISI",
    "GET /expense-requests/:id/three-view": "expense-request/expense-request.service.ts::assertRequestVisible",
    "GET /expense-requests/case/:caseId/three-view": "ICERDE",
    "GET /expense-requests/case/:caseId/finance-items": "ICERDE",
    "GET /expense-requests/client/:clientId/requests": "ICERDE",
  },
  "office-approval/office-approval-controlled-execution.controller.ts": {
    "POST /office-approvals/:id/execute": "office-approval/office-approval-controlled-execution.service.ts::execute",
    "POST /office-approvals/:id/reconcile": "office-approval/office-approval-controlled-execution.service.ts::reconcile",
  },
  "office-approval/office-approval.controller.ts": {
    "GET /office-approvals/inbox": "office-approval/office-approval.service.ts::listForTenant",
    "GET /office-approvals/:id": "ICERDE",
    "POST /office-approvals/:id/approve": "ICERDE",
    "POST /office-approvals/:id/reject": "ICERDE",
    "POST /office-approvals/:id/request-revision": "ICERDE",
    "POST /office-approvals/:id/approve-with-changes": "ICERDE",
    "POST /office-approvals/:id/cancel": "ICERDE",
  },
  "report/work-management.controller.ts": {
    "GET /reports/work-management": "report/work-management.service.ts::missingApprovers",
  },
  "task/task.controller.ts": {
    "GET /tasks": "task/task.service.ts::findAll",
    "GET /tasks/review-alerts": "task/task.service.ts::reviewAlerts",
    "GET /tasks/:id": "task/task.service.ts::findOneForActor",
    "GET /tasks/:id/cancellations": "task/task.service.ts::findCancellations",
    "GET /tasks/:id/history": "task/task.service.ts::findHistory",
  },
};

export const NON_CLIENT_FINANCE_ROUTES: Readonly<Record<string, readonly [why: string, ...routes: string[]]>> = {
  "address-discovery/address-discovery.controller.ts": [
    "borçlu adresi",
    "GET /address-discovery/client-info-request/case/:caseId", "GET /address-discovery/client-info-request/case/:caseId/default-recipient",
    "GET /address-discovery/client-info-request/:id", "GET /address-discovery/cross-file/:debtorId",
    "GET /address-discovery/cross-file/:debtorId/addresses", "GET /address-discovery/cross-file/:debtorId/count",
    "GET /address-discovery/confidence/:addressId", "GET /address-discovery/confidence/:addressId/breakdown",
    "GET /address-discovery/research/:caseDebtorId", "GET /address-discovery/research/:caseDebtorId/suggestions",
    "GET /address-discovery/research/:caseDebtorId/timeline", "GET /address-discovery/uyap-query/debtor/:caseDebtorId",
    "GET /address-discovery/uyap-query/:id", "GET /address-discovery/uyap-query/debtor/:caseDebtorId/suggestions",
    "GET /address-discovery/uyap-query-types", "GET /address-discovery/institution-letter/debtor/:caseDebtorId",
    "GET /address-discovery/institution-letter/:id", "GET /address-discovery/institution-templates",
  ],
  "address-task/address-task.controller.ts": [
    "borçlu adres görevi",
    "GET /address-tasks/case/:caseId", "GET /address-tasks/case/:caseId/all", "GET /address-tasks/case/:caseId/notes",
    "GET /address-tasks/debtor/:debtorId", "GET /address-tasks/overdue", "GET /address-tasks/debtor/:debtorId/has-useful-addresses",
  ],
  "ai/ai.controller.ts": [
    "dosya öneri / belge üretimi",
    "GET /ai/case/:caseId/suggest", "GET /ai/case/:caseId/predict", "GET /ai/stats", "GET /ai/document/templates",
  ],
  "asset-query/asset-query.controller.ts": [
    "borçlu malvarlığı sorgusu",
    "GET /asset-queries/debtor/:caseDebtorId", "GET /asset-queries/:queryId", "GET /asset-queries/debtor/:caseDebtorId/summary",
  ],
  "auth/account-card-link/account-card-link.controller.ts": [
    "hesap ve oturum",
    "GET /auth/account-card-links/unlinked-users",
  ],
  "auth/account-reopen/lawyer-account-reopen.controller.ts": [
    "hesap ve oturum",
    "GET /lawyers/:id/account-reopen-review",
  ],
  "auth/auth.controller.ts": [
    "hesap ve oturum",
    "GET /auth/capabilities", "GET /auth/me",
  ],
  "auth/invite/user-invite.controller.ts": [
    "hesap ve oturum",
    "GET /auth/invites",
  ],
  "automation/automation.controller.ts": [
    "dosya otomasyon durumu",
    "GET /automation/stats", "GET /automation/cases/:id/context", "GET /automation/cases/:id/next-action",
  ],
  "balance-display-shadow-diff/balance-display-shadow-diff.controller.ts": [
    "alacak bakiyesi (borçlunun borcu)",
    "GET /interest-engine/case/:caseId/balance/display/shadow-diff",
  ],
  "balance-shadow-compare/balance-shadow-compare.controller.ts": [
    "alacak bakiyesi (borçlunun borcu)",
    "GET /balance-compare/case/:caseId",
  ],
  "bank/bank.controller.ts": [
    "büro banka hesabı ve hareketi (karar listesinde açık soru)",
    "GET /bank/accounts", "GET /bank/accounts/:id/balance", "GET /bank/accounts/:id/transactions", "GET /bank/transactions/unmatched",
    "GET /bank/stats",
  ],
  "calc-preview/break-glass/controllers/break-glass.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /api/v1/internal-ops/break-glass/status/:requestId",
  ],
  "calc-preview/break-glass/controllers/cross-tenant-access.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /api/v1/internal-ops/cross-tenant/:tenantId/snapshots", "GET /api/v1/internal-ops/cross-tenant/:tenantId/snapshots/:snapshotId",
    "GET /api/v1/internal-ops/cross-tenant/:tenantId/legal-holds", "GET /api/v1/internal-ops/cross-tenant/:tenantId/legal-holds/:holdId",
  ],
  "calc-preview/calc-preview.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /calc/metrics", "GET /calc/metrics/errors", "GET /calc/metrics/latency", "GET /calc/health", "GET /calc/rate-limit/status",
    "GET /calc/rate-limit/global", "GET /calc/circuit-breaker/status", "GET /calc/circuit-breaker/all", "GET /calc/cache/stats",
    "GET /calc/deprecation/traffic", "GET /calc/deprecation/shadow", "GET /calc/deprecation/kill-switches", "GET /calc/trace/:traceId",
    "GET /calc/trace/:traceId/download", "GET /calc/trace/recent", "GET /calc/trace/stats",
  ],
  "calc-preview/chaos/chaos.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /calc/chaos/status",
  ],
  "calc-preview/diagnostics/diagnostics.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /calc/diagnostics/health", "GET /calc/diagnostics/metrics", "GET /calc/diagnostics/traces", "GET /calc/diagnostics/traces/:traceId",
    "GET /calc/diagnostics/incidents/recent",
  ],
  "calc-preview/diagnostics/object-store/manifest-retry/manifest-admin.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /admin/manifest/retry-queue", "GET /admin/manifest/dlq", "GET /admin/manifest/retry/dlq", "GET /admin/manifest/retry/jobs",
  ],
  "calc-preview/diagnostics/playbook/playbook.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /calc/diagnostics/playbooks", "GET /calc/diagnostics/playbooks/_health", "GET /calc/diagnostics/playbooks/:id",
    "GET /calc/diagnostics/playbooks/:id/audit", "GET /calc/diagnostics/playbooks/:id/audit/export", "GET /calc/diagnostics/leases/active",
    "GET /calc/diagnostics/incidents/:id/playbook-history",
  ],
  "calc-preview/diagnostics/simulation-api/evidence-bundle.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /evidence-bundles/:bundleId", "GET /evidence-bundles/:bundleId/verify",
  ],
  "calc-preview/diagnostics/simulation-api/legal-hold.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /legal-holds", "GET /legal-holds/stats",
  ],
  "calc-preview/diagnostics/simulation-api/simulation-v1-alias.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /v1/incidents/:id/simulations/:runId",
  ],
  "calc-preview/diagnostics/simulation-api/simulation.controller.ts": [
    "hesap altyapısı / teşhis",
    "GET /incidents/:id/runs", "GET /incidents/:id/runs/latest", "GET /incidents/:id/runs/:runId",
  ],
  "calendar/calendar.controller.ts": [
    "takvim",
    "GET /calendar/events", "GET /calendar/upcoming",
  ],
  "case-collateral/case-collateral.controller.ts": [
    "teminat",
    "GET /case-collaterals/case/:caseId", "GET /case-collaterals/:id", "GET /case-collaterals/case/:caseId/total",
  ],
  "case-instrument/case-instrument.controller.ts": [
    "kambiyo senedi (alacak)",
    "GET /case-instruments/case/:caseId", "GET /case-instruments/:id", "GET /case-instruments/case/:caseId/total",
  ],
  "case-judgment/case-judgment.controller.ts": [
    "ilam (alacak)",
    "GET /case-judgments/case/:caseId", "GET /case-judgments/:id", "GET /case-judgments/case/:caseId/total",
  ],
  "case-lease/case-lease.controller.ts": [
    "kira (alacak)",
    "GET /case-leases/case/:caseId", "GET /case-leases/:id", "GET /case-leases/case/:caseId/debt",
  ],
  "case-status/case-status.controller.ts": [
    "dosya durumu",
    "GET /case-status/list", "GET /case-status/:caseId/history",
  ],
  "case/case.controller.ts": [
    "dosya kartı, ekip, alacak kalemi, borçludan tahsilat ve alacak hesabı; GET /cases/:id ve taksit uçları müvekkil avansı / masrafı döndürmez",
    "GET /cases/stats", "GET /cases/responsible-candidates", "GET /cases/lawyer-candidates", "GET /cases/:id/responsible-person",
    "GET /cases/:id/responsibility-at", "GET /cases/:id/responsibility-history", "PATCH /cases/:id/responsible-person",
    "PATCH /cases/:id/legal-responsible-lawyer", "GET /cases/next-file-number", "GET /cases/:id", "POST /cases", "POST /cases/opening-claim-preview",
    "POST /cases/historical-import", "PUT /cases/:id", "PATCH /cases/:id", "POST /cases/suggest-type", "POST /cases/batch-update",
    "POST /cases/fix-uyap-codes", "GET /cases/:id/notes", "POST /cases/:id/notes", "DELETE /cases/:id/notes/:noteId", "GET /cases/:id/timeline",
    "GET /cases/:id/debtors/notifications", "PATCH /cases/:id/debtors/:caseDebtorId/notification", "GET /cases/:id/lawyers", "POST /cases/:id/lawyers",
    "DELETE /cases/:id/lawyers/:caseLawyerId", "PATCH /cases/:id/lawyers/:caseLawyerId", "GET /cases/:id/staff", "POST /cases/:id/staff",
    "DELETE /cases/:id/staff/:caseStaffId", "PATCH /cases/:id/staff/:caseStaffId", "GET /cases/:id/dues", "POST /cases/:id/dues",
    "PATCH /cases/:id/dues/:dueId", "DELETE /cases/:id/dues/:dueId", "POST /cases/:id/collections", "PATCH /cases/:id/collections/:collectionId",
    "POST /cases/:id/collections/:collectionId/cancel", "POST /cases/:id/collections/:collectionId/allocation/complete",
    "DELETE /cases/:id/collections/:collectionId", "GET /cases/:id/finance-summary", "GET /cases/:id/calculation-summary",
    "GET /cases/:id/debtor-balances", "GET /cases/:id/claim-liability",
  ],
  "claim-engine/claim-engine.controller.ts": [
    "alacak hesabı",
    "GET /claim-engine/document-types", "GET /claim-engine/sub-categories", "GET /claim-engine/templates/:subCategory",
    "GET /claim-engine/interest-rate", "GET /claim-engine/template/:subCategory", "GET /claim-engine/communication-suggestions/:caseType",
    "GET /claim-engine/defaults",
  ],
  "claim-item/claim-item.controller.ts": [
    "alacak kalemi",
    "GET /claim-items/case/:caseId", "GET /claim-items/:id", "GET /claim-items/case/:caseId/summary",
  ],
  "claim-liability/claim-liability.controller.ts": [
    "alacak sorumluluğu",
    "GET /cases/:caseId/claim-liability/history",
  ],
  "client-intake-link/client-intake-link.controller.ts": [
    "müvekkil bilgi formu",
    "GET /client-intake-links/case/:caseId", "GET /client-intake-links/:id",
  ],
  "client-intake-promotion/client-intake-promotion.controller.ts": [
    "müvekkil bilgi formu",
    "GET /client-intake-submissions/:id/promotion-capability",
  ],
  "client-intake-public/client-intake-public.controller.ts": [
    "müvekkil bilgi formu",
    "GET /public/intake/:token",
  ],
  "client-intake-review/client-intake-review-permission.controller.ts": [
    "müvekkil bilgi formu",
    "GET /client-intake-review-permissions/subjects", "GET /client-intake-review-permissions/:subjectUserId",
  ],
  "client-intake-review/client-intake-review.controller.ts": [
    "müvekkil bilgi formu",
    "GET /client-intake-review-capability", "GET /client-intake-submissions", "GET /client-intake-submissions/:id",
  ],
  "client-intel-statement/client-intel-statement.controller.ts": [
    "müvekkilin borçlu hakkındaki beyanı; mali kayıt değil",
    "GET /client-intel-statements/case/:caseId", "GET /client-intel-statements/debtor/:debtorId", "GET /client-intel-statements/:id",
  ],
  "client-notification/client-notification.controller.ts": [
    "şablon tanımı ve gönderim komutu; yanıt kayıtlı mali veri taşımaz",
    "POST /client-notifications/send-email", "POST /client-notifications/send-sms", "GET /client-notifications/templates",
    "POST /client-notifications/templates", "PUT /client-notifications/templates/:id", "POST /client-notifications/test-smtp",
    "POST /client-notifications/test-sms", "POST /client-notifications/test-send", "POST /client-notifications/bulk-email",
  ],
  "client-notification/notification-dispatch.controller.ts": [
    "bildirim yetkisi ve kuyruk komutu; içerik dönmez",
    "POST /client-notifications/process-queued",
  ],
  "client-notification/notification-history-permission.controller.ts": [
    "bildirim yetkisi ve kuyruk komutu; içerik dönmez",
    "GET /client-notifications/history-audit-permissions",
  ],
  "client-statement/client-statement.controller.ts": [
    "yalnız kişinin inceleme yetkisi var / yok",
    "GET /client-statements/review/access",
  ],
  "client/client-address.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /clients/:clientId/addresses",
  ],
  "client/client-bank-account.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /clients/:clientId/bank-accounts",
  ],
  "client/client-consent.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /clients/:id/consents",
  ],
  "client/client-kvkk-rights.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /clients/disclosure-texts", "GET /clients/:id/disclosure-deliveries", "GET /clients/data-subject-requests",
  ],
  "client/client-legal-hold.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /clients/legal-holds",
  ],
  "client/client-poa-capability.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /clients/:id/effective-capabilities",
  ],
  "client/client-special-category-access.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /client-special-category-access/capabilities", "GET /client-special-category-access/candidates", "GET /client-special-category-access/grants",
  ],
  "client/client-special-category.controller.ts": [
    "müvekkilin kimlik, adres, rıza ve vekâlet bilgisi",
    "GET /clients/:id/special-category-records", "GET /clients/special-category-records/:recordId",
  ],
  "client/client.controller.ts": [
    "kimlik, iletişim ve vekâlet bilgisi; komut yanıtları tutar taşımaz",
    "GET /clients", "GET /clients/:clientId/action-catalog", "POST /clients/:clientId/poa-reminders/send",
    "POST /clients/:clientId/template-notifications/send", "POST /clients/:clientId/document-requests/send",
    "POST /clients/:clientId/cases/:caseId/intake-links", "POST /clients/:clientId/cases/:caseId/intake-links/create-and-deliver",
    "POST /clients/:clientId/poas/:poaId/file", "GET /clients/lifecycle-eligibility", "GET /clients/:id", "POST /clients",
    "POST /clients/backfill-contact-followup", "PUT /clients/:id", "DELETE /clients/:id",
  ],
  "collection/collection.controller.ts": [
    "borçludan tahsilat (alacak); dağıtım durumu dönmez",
    "GET /collections/:id", "GET /collections/case/:caseId", "GET /collections/cover/:caseId", "GET /collections/summary",
    "GET /collections/check-completion/:caseId",
  ],
  "cost-package/cost-package.controller.ts": [
    "büronun masraf paketi tanımı; müvekkile bağlı değil",
    "GET /cost-packages", "GET /cost-packages/:code",
  ],
  "debtor/address.controller.ts": [
    "borçlu",
    "GET /debtors/:debtorId/addresses", "GET /addresses/:addressId/history", "GET /addresses/:addressId/changes",
    "GET /debtors/:debtorId/deleted-addresses", "GET /addresses/:addressId/eligibility", "GET /addresses/:addressId/stats",
    "GET /debtors/:debtorId/addresses/sorted", "GET /debtors/:debtorId/notification-chain",
  ],
  "debtor/case-debtor.controller.ts": [
    "borçlu",
    "GET /cases/:caseId/debtors", "GET /cases/:caseId/debtors/statistics",
  ],
  "debtor/communication.controller.ts": [
    "borçlu",
    "GET /debtors/:debtorId/communications", "GET /communication-templates",
  ],
  "debtor/debtor.controller.ts": [
    "borçlu",
    "GET /debtors/case/:caseId", "GET /debtors/case/:caseId/:caseDebtorId", "GET /debtors/case/:caseId/:caseDebtorId/service/history", "GET /debtors",
    "GET /debtors/statistics", "GET /debtors/cross-case-notifications", "GET /debtors/case-debtors/:caseDebtorId/active-process-summary",
    "GET /debtors/:id", "GET /debtors/:id/cross-file-alerts",
  ],
  "debtor/third-party.controller.ts": [
    "borçlu",
    "GET /case-debtors/:caseDebtorId/third-parties", "GET /third-parties/overdue", "GET /case-debtors/:caseDebtorId/third-parties/with-status",
    "GET /cases/:caseId/ihbarname-summary", "GET /case-debtors/:caseDebtorId/external-cases",
  ],
  "document/document.controller.ts": [
    "dosya belgesi",
    "GET /documents/types", "GET /documents/case/:caseId/payment-order", "GET /documents/case/:caseId/uyap-xml",
    "GET /documents/case/:caseId/preview-data", "GET /documents/templates", "GET /documents/templates/:code",
    "GET /documents/case/:caseId/available-templates", "GET /documents/case/:caseId/generate/:templateCode",
  ],
  "error-log/error-log.controller.ts": [
    "teknik hata kaydı",
    "GET /error-logs", "GET /error-logs/stats",
  ],
  "esign/esign.controller.ts": [
    "e-imza",
    "GET /esign/status", "GET /esign/status/:transactionId", "GET /esign/history", "GET /esign/stats",
  ],
  "exchange-rate/exchange-rate.controller.ts": [
    "kur",
    "GET /exchange-rate", "GET /exchange-rate/currency", "GET /exchange-rate/convert", "GET /exchange-rate/historical",
  ],
  "execution-office/execution-office.controller.ts": [
    "icra dairesi",
    "GET /execution-offices", "GET /execution-offices/cities", "GET /execution-offices/:id",
  ],
  "expense-request/expense-request.controller.ts": [
    "sabit masraf kataloğu ve gövdeden saf hesap; kayıt okumaz",
    "GET /expense-requests/catalog", "POST /expense-requests/calculate-preview",
  ],
  "export-import/export-import.controller.ts": [
    "dosya, müvekkil ve borçlu kartı aktarımı; mali alan yok",
    "GET /export-import/clients/excel", "GET /export-import/clients/pdf", "GET /export-import/debtors/excel", "GET /export-import/debtors/pdf",
    "GET /export-import/cases/excel", "GET /export-import/cases/pdf", "GET /export-import/clients/template",
  ],
  "fee-engine/fee-engine.controller.ts": [
    "tarife hesabı",
    "GET /fee-engine/interest-rate", "GET /fee-engine/postage-types", "GET /fee-engine/current-tariff-year",
  ],
  "form-type/form-type.controller.ts": [
    "sabit liste",
    "GET /form-types", "GET /form-types/categories", "GET /form-types/frequent", "GET /form-types/:code",
  ],
  "greeting/greeting.controller.ts": [
    "tebrik",
    "GET /greetings/special-days", "GET /greetings/today",
  ],
  "group/group.controller.ts": [
    "dosya grubu",
    "GET /groups", "GET /groups/:id", "GET /cases/:caseId/groups",
  ],
  "icrabot/admin/admin.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/admin/recipes", "GET /icrabot/admin/recipes/:id", "GET /icrabot/admin/params", "GET /icrabot/admin/jobs",
    "GET /icrabot/admin/jobs/:id", "GET /icrabot/admin/jobs/metrics", "GET /icrabot/admin/jobs/alerts", "GET /icrabot/admin/audit/:caseId",
    "GET /icrabot/admin/audit/:caseId/timeline", "GET /icrabot/admin/audit/:caseId/evidence", "GET /icrabot/admin/changelog",
  ],
  "icrabot/bundle/bundle.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/bundles", "GET /icrabot/bundles/:id", "GET /icrabot/bundles/validate/active", "GET /icrabot/bundles/audit-export/:caseId/history",
  ],
  "icrabot/enterprise/enterprise.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/enterprise/approval/check-required", "GET /icrabot/enterprise/approval/pending/:tenantId",
  ],
  "icrabot/health/health.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/case-health/:caseId", "GET /icrabot/uimap-validate/validate-active",
  ],
  "icrabot/icrabot.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/dashboard", "GET /icrabot/queue/stats", "GET /icrabot/recipes", "GET /icrabot/cases/:caseId/twin",
    "GET /icrabot/cases/:caseId/next-actions", "GET /icrabot/cases/:caseId/tasks", "GET /icrabot/cases/:caseId/evidence",
    "GET /icrabot/cases/:caseId/transitions", "GET /icrabot/stages", "GET /icrabot/stage-flows/:icraType",
    "GET /icrabot/requires-finalization/:icraType", "GET /icrabot/objection-deadline/:icraType", "GET /icrabot/params", "GET /icrabot/ui-map/screens",
    "GET /icrabot/ui-map/screens/:screenId",
  ],
  "icrabot/mvp/mvp.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/actions/:caseId/list", "GET /icrabot/risk-report/:caseId/report", "GET /icrabot/weekly-export/weekly",
  ],
  "icrabot/ops/ops.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/ops/queue-dashboard", "GET /icrabot/ops/paused-recipes",
  ],
  "icrabot/recorder/recorder.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/recorder/recordings", "GET /icrabot/health/selector-health", "GET /icrabot/health/selector/:key",
    "GET /icrabot/health/high-fail-selectors",
  ],
  "icrabot/v28-engine/v28-engine.controller.ts": [
    "icra takip adımları",
    "GET /icrabot/v28/facts/:caseId", "GET /icrabot/v28/facts/:caseId/fact/:key", "GET /icrabot/v28/facts/:caseId/flag/:key",
    "GET /icrabot/v28/facts/:caseId/audit", "GET /icrabot/v28/facts/:caseId/pattern/:pattern", "GET /icrabot/v28/facts/:caseId/audit/:key",
    "GET /icrabot/v28/facts/by-flag/:key", "GET /icrabot/v28/timeline/:caseId", "GET /icrabot/v28/timeline/:caseId/stats",
    "GET /icrabot/v28/timeline/:caseId/summary", "GET /icrabot/v28/timeline/run/:runId", "GET /icrabot/v28/timeline/entry/:entryId",
    "GET /icrabot/v28/runs/:runId", "GET /icrabot/v28/runs/case/:caseId", "GET /icrabot/v28/runs/stats", "GET /icrabot/v28/outbox/stats",
    "GET /icrabot/v28/outbox/pending", "GET /icrabot/v28/outbox/dead-letter", "GET /icrabot/v28/outbox/case/:caseId",
    "GET /icrabot/v28/outbox/handlers", "GET /icrabot/v28/outbox/handler-stats", "GET /icrabot/v28/outbox/locks", "GET /icrabot/v28/actions/:actionId",
    "GET /icrabot/v28/rules/active", "GET /icrabot/v28/rules/packs", "GET /icrabot/v28/rules/versions/:packName/:ruleKey",
    "GET /icrabot/v28/compute/engines", "GET /icrabot/v28/scenarios", "GET /icrabot/v28/feedback/:caseId/:actionType",
    "GET /icrabot/v28/feedback/:caseId", "GET /icrabot/v28/feedback/:caseId/callbacks", "GET /icrabot/v28/feedback/:caseId/last",
  ],
  "interest-engine/interest-engine.controller.ts": [
    "faiz (alacak)",
    "GET /interest-engine/case/:caseId/balance", "GET /interest-engine/case/:caseId/balance/display", "GET /interest-engine/records/:id",
    "GET /interest-engine/records", "GET /interest-engine/trace/:recordId", "GET /interest-engine/metrics", "GET /interest-engine/health",
  ],
  "lawyer/lawyer.controller.ts": [
    "büro kişisi",
    "GET /lawyers", "GET /lawyers/defaults", "GET /lawyers/default-permissions/status", "GET /lawyers/:id",
  ],
  "legal-time-shadow/legal-time-shadow.controller.ts": [
    "süre hesabı",
    "GET /legal-time-shadow/evidence-report",
  ],
  "limitation-engine/limitation-engine.controller.ts": [
    "zamanaşımı",
    "GET /limitation-engine/rules", "GET /limitation-engine/rules/by-case-type", "GET /limitation-engine/cases/:caseId/warnings",
    "GET /limitation-engine/warning-levels", "GET /limitation-engine/modal-texts",
  ],
  "lookup/lookup.controller.ts": [
    "sabit liste",
    "GET /lookups", "GET /lookups/:type", "GET /lookups/:type/:id",
  ],
  "message-template/message-template.controller.ts": [
    "ileti şablonu tanımı",
    "GET /message-templates", "GET /message-templates/by-code/:code", "GET /message-templates/:id",
  ],
  "metrics-aggregator/metrics-aggregator.controller.ts": [
    "teknik ölçüm",
    "GET /metrics",
  ],
  "metrics-registry/test-routes.controller.ts": [
    "teknik ölçüm",
    "GET /__test__/force-503",
  ],
  "notification/notification.controller.ts": [
    "kişinin uygulama içi bildirimi",
    "GET /notifications/case/:caseId", "GET /notifications/case/:caseId/payment-deadline", "GET /notifications/pending", "GET /notifications/expired",
    "GET /notifications/stats",
  ],
  "office-approval/approval-delegation.controller.ts": [
    "onay devri tanımı",
    "GET /approval-delegations", "GET /approval-delegations/candidates",
  ],
  "office-approval/office-approval.controller.ts": [
    "kişinin kendi taleplerinin özeti: tutar ve niyet taşımaz (ayrıntı süzülür)",
    "GET /office-approvals/mine",
  ],
  "office-lifecycle/office-lifecycle.controller.ts": [
    "kişi kapatma işleri; yalnız kimlik listeler",
    "GET /office-lifecycle/people/:type/:id/open-work", "GET /office-lifecycle/people/:type/:id/transfer-history",
  ],
  "office/office-contact.controller.ts": [
    "büro ayarı",
    "GET /office-contact/capabilities", "GET /office-contact/office", "GET /office-contact/staff", "GET /office-contact/permissions/subjects",
    "GET /office-contact/permissions/staff/:id",
  ],
  "office/office.controller.ts": [
    "büro ayarı",
    "GET /office", "GET /office/smtp-settings", "GET /office/sms-settings", "GET /office/greeting-settings", "GET /office/iik78-settings",
    "GET /office/poa-expiry-settings", "GET /office/escalation-settings",
  ],
  "payment-instruction/payment-instruction.controller.ts": [
    "borçlunun ödeme talimatı (alacak); müvekkil hesabı değil",
    "GET /payment-instructions/purposes", "GET /payment-instructions/purposes-by-payer",
  ],
  "pdf/pdf.controller.ts": [
    "takip belgesi (alacak)",
    "GET /pdf/takip-talebi/:caseId",
  ],
  "permission-diagnostics/permission-diagnostics.controller.ts": [
    "yetki teşhisi",
    "GET /permission-diagnostics",
  ],
  "person-absence/person-absence.controller.ts": [
    "izin / yokluk",
    "GET /office-lifecycle/people/on-leave", "GET /office-lifecycle/people/me/absences", "GET /office-lifecycle/people/:type/:id/absences",
    "GET /office-lifecycle/people/:type/:id/absences/:absenceId/open-work",
  ],
  "poa/poa.controller.ts": [
    "vekâletname",
    "GET /poa/check/valid", "GET /poa/expiring/list", "GET /poa/client/:clientId", "GET /poa/:id", "GET /poa/:id/cases", "GET /poa/:id/case-candidates",
    "GET /poa/:id/dismissal-documents", "GET /poa/:id/dismissal-documents/:recordId/download", "GET /poa/:id/download",
  ],
  "policy-engine/policy-engine.controller.ts": [
    "dosya politikası kararı",
    "GET /policy-engine/cases/:caseId/next-actions", "GET /policy-engine/cases/:caseId/decision-history", "GET /policy-engine/decisions/:decisionId",
    "GET /policy-engine/health",
  ],
  "portal/portal.controller.ts": [
    "müvekkil portalı: müvekkil yalnız kendi verisini görür, büro izni aranmaz",
    "GET /portal/cases", "GET /portal/cases/:id", "GET /portal/financial-disclosures", "GET /portal/financial-disclosures/history",
    "GET /portal/financial-disclosures/:id", "GET /portal/poas", "GET /portal/notifications", "GET /portal/notifications/unread-count",
    "GET /portal/documents", "GET /portal/documents/:id/download", "GET /portal/admin/documents/pending", "GET /portal/admin/documents/:id/content",
    "GET /portal/messages", "GET /portal/messages/unread-count", "GET /portal/admin/messages/clients", "GET /portal/admin/messages/:clientId",
  ],
  "precautionary-order/precautionary-order.controller.ts": [
    "ihtiyati haciz",
    "GET /precautionary-orders/:id", "GET /precautionary-orders/case/:caseId", "GET /precautionary-orders/:id/costs/total",
  ],
  "public-institution/public-institution.controller.ts": [
    "kurum listesi",
    "GET /public-institutions/search", "GET /public-institutions/categories", "GET /public-institutions/stats",
    "GET /public-institutions/by-category/:category", "GET /public-institutions/by-city/:city", "GET /public-institutions/detsis/:detsisNo",
    "GET /public-institutions/:id",
  ],
  "related-lawsuits/related-lawsuits.controller.ts": [
    "ilişkili dava",
    "GET /related-lawsuits/types", "GET /related-lawsuits/types/:code", "GET /related-lawsuits/types/by-case-type",
    "GET /related-lawsuits/types/by-stage", "GET /related-lawsuits/uyap-code/:lawsuitCode", "GET /related-lawsuits/template/:templateCode",
    "GET /related-lawsuits/generate/karsiliksiz-cek/:caseId", "GET /related-lawsuits/generate/karsiliksiz-cek/:caseId/preview",
    "GET /related-lawsuits/generate/karsiliksiz-cek/:caseId/word",
  ],
  "report/report.controller.ts": [
    "dosya, alacak ve borçludan tahsilat raporları; müvekkil avansı, masrafı, payı içermez",
    "GET /reports/dashboard", "GET /reports/client", "GET /reports/personel", "GET /reports/lawyer-workload", "GET /reports/task-performance",
    "GET /reports/pre-haciz-risk-distribution", "GET /reports/risk", "GET /reports/group/:groupId", "GET /reports/durum-etiketi",
    "GET /reports/cases-with-summary", "GET /reports/risk-summary", "GET /reports/export/cases", "GET /reports/case-debt/:caseId",
    "GET /reports/interest/:caseId", "GET /reports/collection-history", "GET /reports/collection-summary",
  ],
  "reporting-line/reporting-line.controller.ts": [
    "büro hiyerarşisi",
    "GET /reporting-lines", "GET /reporting-lines/eligible", "GET /reporting-lines/reconciliation",
  ],
  "risk/risk.controller.ts": [
    "borçlu riski",
    "GET /risk/case/:caseId/latest", "GET /risk/case/:caseId/history", "GET /risk/high-risk", "GET /risk/stats",
  ],
  "scheduler/scheduler.controller.ts": [
    "zamanlanmış iş durumu",
    "GET /scheduler/status",
  ],
  "seed/seed.controller.ts": [
    "örnek veri",
    "GET /seed/status",
  ],
  "staff/staff.controller.ts": [
    "büro kişisi",
    "GET /staff", "GET /staff/:id", "GET /staff/:id/account-reopen-review",
  ],
  "summary-engine/summary-engine.controller.ts": [
    "alacak özeti",
    "GET /summary-engine/case/:caseId", "GET /summary-engine/rules", "GET /summary-engine/buckets", "GET /summary-engine/allocation-order",
  ],
  "tariff/tariff.controller.ts": [
    "tarife",
    "GET /tariffs", "GET /tariffs/active", "GET /tariffs/:year", "GET /tariffs/:year/export", "GET /tariffs/gazette/notifications",
    "GET /tariffs/gazette/notifications/unread", "GET /tariffs/gazette/status",
  ],
  "task/assignment-pool.controller.ts": [
    "görev havuzu tanımı",
    "GET /assignment-pools", "GET /assignment-pools/candidates", "GET /assignment-pools/operations/:key",
  ],
  "task/task.controller.ts": [
    "görev yazımı; yanıt aynı karttan (projectTaskCards) süzülür",
    "POST /tasks", "POST /tasks/:id/cancel", "POST /tasks/:id/review-requirement", "POST /tasks/:id/review", "PUT /tasks/:id", "DELETE /tasks/:id",
  ],
  "tebligat/tebligat.controller.ts": [
    "tebligat",
    "GET /tebligat/summary", "GET /tebligat/:id", "GET /tebligat/case/:caseId", "GET /tebligat/case-debtor/:caseDebtorId",
    "GET /tebligat/check-priority/:caseId", "GET /tebligat/pending-actions", "GET /tebligat/ptt-track/:barcodeNo", "GET /tebligat/uets-check/:tcVkn",
    "GET /tebligat/uets-status/:uetsNo", "GET /tebligat/electronic-channel/:tcVkn",
  ],
  "template-engine/template-engine.controller.ts": [
    "takip belgesi (alacak)",
    "GET /template-engine/takip-talebi/case/:caseId", "GET /template-engine/templates", "GET /template-engine/odeme-emri/case/:caseId",
    "GET /template-engine/icra-emri/case/:caseId", "GET /template-engine/case/:caseId/pdf", "GET /template-engine/case/:caseId/word",
    "GET /template-engine/case/:caseId/udf", "GET /template-engine/case/:caseId/udf/download", "GET /template-engine/case/:caseId/xml",
    "GET /template-engine/karsiliksiz-cek/case/:caseId", "GET /template-engine/karsiliksiz-cek/case/:caseId/preview",
    "GET /template-engine/karsiliksiz-cek/case/:caseId/word", "GET /template-engine/karsiliksiz-cek/case/:caseId/download",
    "GET /template-engine/itirazin-iptali/case/:caseId", "GET /template-engine/itirazin-iptali/case/:caseId/preview",
    "GET /template-engine/itirazin-iptali/case/:caseId/word", "GET /template-engine/tasarrufun-iptali/case/:caseId",
    "GET /template-engine/tasarrufun-iptali/case/:caseId/preview", "GET /template-engine/tasarrufun-iptali/case/:caseId/word",
    "GET /template-engine/dolandiricilik/case/:caseId", "GET /template-engine/dolandiricilik/case/:caseId/preview",
    "GET /template-engine/dolandiricilik/case/:caseId/word", "GET /template-engine/cases/:caseId/documents",
    "GET /template-engine/documents/:artifactId/download",
  ],
  "user/user.controller.ts": [
    "hesap",
    "GET /users",
  ],
  "uyap-export/uyap-export.controller.ts": [
    "UYAP aktarımı",
    "GET /uyap-export/download/:caseId", "GET /uyap-export/validate/:caseId", "GET /uyap-export/exportable",
  ],
  "uyap/uyap.controller.ts": [
    "UYAP",
    "GET /uyap/poa/validate", "GET /uyap/poa/validate/case/:caseId", "GET /uyap/status", "GET /uyap/stats", "GET /uyap/tebligat/:id",
    "GET /uyap/mts/:referenceNo", "GET /uyap/case/:caseId/status", "GET /uyap/history", "GET /uyap/lawsuit/status/:evkNo", "GET /uyap/xml/case/:caseId",
    "GET /uyap/xml/case/:caseId/download",
  ],
  "validation-gate/validation-gate.controller.ts": [
    "dosya denetimi",
    "GET /validation-gate/:caseId/pre-haciz-intelligence", "GET /validation-gate/rules", "GET /validation-gate/policy",
    "GET /validation-gate/check-compensation-info", "GET /validation-gate/address-suggestions", "GET /validation-gate/is-bank-claim",
    "GET /validation-gate/bank-claim-interest-rules",
  ],
  "work-scope-permission/work-scope-permission.controller.ts": [
    "izin kaydı; tutar yok",
    "GET /office/view-all-permissions", "GET /office/view-all-permissions/clients",
  ],
  "work-scope-permission/work-scope-view.controller.ts": [
    "izin kaydı; tutar yok",
    "GET /office/view-scope",
  ],
};
