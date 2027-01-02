import { Module, Logger, Type, MiddlewareConsumer, NestModule } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { StorageModule } from "./common/storage/storage.module";
import { ScheduleModule } from "@nestjs/schedule";
import { SCHEDULE_OPTIONS } from "./common/interactive-only";
import { PrismaModule } from "./prisma/prisma.module";
import { AuthModule } from "./modules/auth/auth.module";
import { SmokeModule } from "./modules/auth/smoke/smoke.module";
import { UserModule } from "./modules/user/user.module";
import { TenantModule } from "./modules/tenant/tenant.module";
import { CaseModule } from "./modules/case/case.module";
import { DebtorModule } from "./modules/debtor/debtor.module";
import { TaskModule } from "./modules/task/task.module";
import { ReportingLineModule } from "./modules/reporting-line/reporting-line.module";
import { ClientModule } from "./modules/client/client.module";
import { LawyerModule } from "./modules/lawyer/lawyer.module";
import { FormTypeModule } from "./modules/form-type/form-type.module";
import { AutomationModule } from "./modules/automation/automation.module";
import { NotificationModule } from "./modules/notification/notification.module";
import { DocumentModule } from "./modules/document/document.module";
import { RiskModule } from "./modules/risk/risk.module";
import { DebtorScoringModule } from "./modules/debtor-scoring/debtor-scoring.module";
import { AiModule } from "./modules/ai/ai.module";
import { CaseStatusModule } from "./modules/case-status/case-status.module";
import { ExecutionOfficeModule } from "./modules/execution-office/execution-office.module";
import { UyapModule } from "./modules/uyap/uyap.module";
import { SchedulerModule } from "./modules/scheduler/scheduler.module";
// @deprecated RuleEngineModule removed - use PolicyEngineModule instead
// import { RuleEngineModule } from "./modules/rule-engine/rule-engine.module";
import { OcrModule } from "./modules/ocr/ocr.module";
import { LookupModule } from "./modules/lookup/lookup.module";
import { GroupModule } from "./modules/group/group.module";
import { ReportModule } from "./modules/report/report.module";
import { OfficeModule } from "./modules/office/office.module";
import { OfficeLifecycleModule } from "./modules/office-lifecycle/office-lifecycle.module";
import { PermissionDiagnosticsModule } from "./modules/permission-diagnostics/permission-diagnostics.module";
import { OfficeApprovalModule } from "./modules/office-approval/office-approval.module";
import { OfficeApprovalExecutorModule } from "./modules/office-approval/office-approval-executor.module";
import { StaffModule } from "./modules/staff/staff.module";
import { ClientNotificationModule } from "./modules/client-notification/client-notification.module";
import { WorkScopePermissionModule } from "./modules/work-scope-permission/work-scope-permission.module"; // F02-B-1: görev/masraf büro geneli görünüm izinleri (PermissionGrant)
import { OwnerConfirmationModule } from "./modules/owner-confirmation/owner-confirmation.module";
import { GreetingModule } from "./modules/greeting/greeting.module";
import { EscalationModule } from "./modules/escalation/escalation.module";
import { ExportImportModule } from "./modules/export-import/export-import.module";
import { PoaModule } from "./modules/poa/poa.module";
import { PortalModule } from "./modules/portal/portal.module";
// CLIENT-FD-ACT-R01-I02: Track B domain servislerinin production composition binding'i.
// Controller/route/cron TANIMLAMAZ; dispatcher fail-closed varsayilana baglidir.
import { ClientFinancialDisclosureModule } from "./modules/client-financial-disclosure/client-financial-disclosure.module";
import { CalendarModule } from "./modules/calendar/calendar.module";
import { AuditModule } from "./modules/audit/audit.module";
import { SeedModule } from "./modules/seed/seed.module";
import { isSeedModuleEnabled } from "./modules/seed/seed-runtime-gate";
import { ErrorLogModule } from "./modules/error-log/error-log.module";
import { PublicInstitutionModule } from "./modules/public-institution/public-institution.module";
import { TebligatModule } from "./modules/tebligat/tebligat.module";
import { CollectionModule } from "./modules/collection/collection.module";
import { ClaimItemModule } from "./modules/claim-item/claim-item.module";
import { ClaimLiabilityModule } from "./modules/claim-liability/claim-liability.module";
import { ClaimEngineModule } from "./modules/claim-engine/claim-engine.module";
import { FeeEngineModule } from "./modules/fee-engine/fee-engine.module";
import { TemplateEngineModule } from "./modules/template-engine/template-engine.module";
import { ExchangeRateModule } from "./modules/exchange-rate/exchange-rate.module";
import { TariffModule } from "./modules/tariff/tariff.module";
import { PdfModule } from "./modules/pdf/pdf.module";
// @deprecated ValidationGateModule - use PolicyEngineModule/gate-checker instead
// Keeping import for backward compatibility, will be removed in Phase 4
import { ValidationGateModule } from "./modules/validation-gate/validation-gate.module";
import { CaseInstrumentModule } from "./modules/case-instrument/case-instrument.module";
import { CaseLeaseModule } from "./modules/case-lease/case-lease.module";
import { CaseJudgmentModule } from "./modules/case-judgment/case-judgment.module";
import { CaseCollateralModule } from "./modules/case-collateral/case-collateral.module";
import { CaseSecurityDepositModule } from "./modules/case-security-deposit/case-security-deposit.module";
import { ESignModule } from "./modules/esign/esign.module";
import { BankModule } from "./modules/bank/bank.module";
import { SummaryEngineModule } from "./modules/summary-engine/summary-engine.module";
// G4c-3: read-only bakiye gözlem (summary-engine vs computeBalance)
import { BalanceShadowCompareModule } from "./modules/balance-shadow-compare/balance-shadow-compare.module";
import { BalanceDisplayShadowDiffModule } from "./modules/balance-display-shadow-diff/balance-display-shadow-diff.module";
// MPB-028(a) PR-3 Evidence Activation: shadow-diff altyapısını runtime DI'a kaydet.
// LegalDeadlineModule (PR-2) hiçbir consumer'a bağlı değildir; LegalTimeShadowModule (PR-3)
// yalnız LEGAL_TIME_SHADOW_ENABLED açıkken ve yeni/bağımsız controller üzerinden tetiklenir.
import { LegalDeadlineModule } from "./modules/legal-deadline/legal-deadline.module";
import { LegalTimeShadowModule } from "./modules/legal-time-shadow/legal-time-shadow.module";
import { AccountingJournalTrialBalanceModule } from "./modules/accounting-journal/accounting-journal-trial-balance.module";
import { PrecautionaryOrderModule } from "./modules/precautionary-order/precautionary-order.module";
import { LimitationEngineModule } from "./modules/limitation-engine/limitation-engine.module";
import { RelatedLawsuitsModule } from "./modules/related-lawsuits/related-lawsuits.module";
import { PaymentInstructionModule } from "./modules/payment-instruction/payment-instruction.module";
import { ExpenseRequestModule } from "./modules/expense-request/expense-request.module";
import { ExpenseBlockReasonModule } from "./modules/expense-block-reason/expense-block-reason.module";
import { ClientApprovalModule } from "./modules/client-approval/client-approval.module";
import { ClientStatementModule } from "./modules/client-statement/client-statement.module";
import { ClientIntelStatementModule } from "./modules/client-intel-statement/client-intel-statement.module";
import { ClientIntakeLinkModule } from "./modules/client-intake-link/client-intake-link.module";
import { ClientIntakePublicModule } from "./modules/client-intake-public/client-intake-public.module";
import { ClientIntakeReviewModule } from "./modules/client-intake-review/client-intake-review.module";
import { ClientIntakePromotionModule } from "./modules/client-intake-promotion/client-intake-promotion.module";
import { MessageTemplateModule } from "./modules/message-template/message-template.module";
import { CostPackageModule } from "./modules/cost-package/cost-package.module";
import { CaseBalanceModule } from "./modules/case-balance/case-balance.module";
import { StageTriggerModule } from "./modules/stage-trigger/stage-trigger.module";
import { AddressDiscoveryModule } from "./modules/address-discovery/address-discovery.module";
import { AssetQueryModule } from "./modules/asset-query/asset-query.module";
import { UyapExportModule } from "./modules/uyap-export/uyap-export.module";
import { V28EngineModule } from "./modules/icrabot/v28-engine/v28-engine.module";
import { ClientSettlementModule } from "./modules/client-settlement/client-settlement.module";
import { InterestEngineModule } from "./modules/interest-engine/interest-engine.module";
import { AddressTaskModule } from "./modules/address-task/address-task.module";
import { PolicyEngineModule } from "./modules/policy-engine/policy-engine.module";
import { CalcPreviewModule } from "./modules/calc-preview/calc-preview.module";
import { MetricsAggregatorModule } from "./modules/metrics-aggregator/metrics-aggregator.module";
import { MetricsRegistryModule } from "./modules/metrics-registry/metrics-registry.module";
import { HttpMetricsMiddleware } from "./modules/metrics-registry/http-metrics.middleware";
import { RequestIdMiddleware } from "./common/request-id.middleware";
import { StorableTextMiddleware } from "./common/storable-text.middleware";
import { F03ProfileModule } from "./common/f03-profile.module";
import { SchemaStartupCheck } from "./common/schema-startup-check";
// TODO: IcrabotModule geçici olarak devre dışı - Prisma client regenerate gerekli
// import { IcrabotModule } from "./modules/icrabot/icrabot.module";

// ============================================================================
// Simulation API - Conditional Import (Sprint 2F)
// ============================================================================
// Two-level feature control:
// - SIMULATION_API_ENABLED: Deployment level - module not loaded if false (no routes)
// - SIMULATION_ENABLED: Runtime level - 503 for mutations when false (reads work)
//
// Known Limitations (MVP):
// - SimulationRunStoreService: In-memory storage, data lost on restart
// - BundleStore: In-memory storage, not suitable for multi-instance deployment
// - RateLimitStore: In-memory, should migrate to Redis for production
// ============================================================================
import { SimulationApiModule } from "./modules/calc-preview/diagnostics/simulation-api";

const logger = new Logger("AppModule");

/**
 * Check if Simulation API should be enabled at deployment level
 */
function isSimulationApiEnabled(): boolean {
  return process.env.SIMULATION_API_ENABLED !== "false";
}

/**
 * Build conditional imports based on environment
 */
function getConditionalImports(): Type<unknown>[] {
  const conditionalImports: Type<unknown>[] = [];

  if (isSimulationApiEnabled()) {
    conditionalImports.push(SimulationApiModule);
    logger.log("Simulation API enabled (deployment level)");
  } else {
    logger.log("Simulation API disabled (deployment level) - no routes exposed");
  }

  if (isSeedModuleEnabled()) {
    conditionalImports.push(SeedModule);
    logger.log("Seed module enabled (deployment level)");
  } else {
    logger.log("Seed module disabled (deployment level) - no routes exposed");
  }

  return conditionalImports;
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    // C37: runtime yazma yuzeyleri release DISI koklere baglanir. Production'da
    // HUKUK_DATA_ROOT / HUKUK_OCR_MODELS_ROOT eksik veya guvensizse boot HARD FAIL.
    StorageModule,
    ScheduleModule.forRoot(SCHEDULE_OPTIONS),
    PrismaModule,
    AuthModule,
    // C36: global deny-by-default (APP_GUARD) + smoke auth yuzeyi.
    SmokeModule,
    UserModule,
    TenantModule,
    F03ProfileModule, // K-EK-12 / K-EK-13: kısıtlı profilde varsayılan ret ve açılış denetimi
    CaseModule,
    DebtorModule,
    TaskModule,
    ReportingLineModule,
    ClientModule,
    LawyerModule,
    FormTypeModule,
    AutomationModule,
    NotificationModule,
    DocumentModule,
    RiskModule,
    DebtorScoringModule,
    AiModule,
    CaseStatusModule,
    ExecutionOfficeModule,
    UyapModule,
    SchedulerModule,
    // RuleEngineModule, // @deprecated - removed, use PolicyEngineModule
    OcrModule,
    LookupModule,
    GroupModule,
    ReportModule,
    OfficeModule,
    OfficeLifecycleModule,
    PermissionDiagnosticsModule,
    OfficeApprovalModule,
    OfficeApprovalExecutorModule, // P4-5A: CHANGE_STATUS deferred executor (internal callable; route YOK; config-gated @Cron sweep VAR — default-OFF no-op; bkz. office-approval-executor-cron.service.ts)
    StaffModule,
    ClientNotificationModule,
    WorkScopePermissionModule, // F02-B-1 (owner 29–30.10.2026): grant/revoke ürün yolu; liste kapsamını genişletmez (ayrı dilim)
    GreetingModule,
    OwnerConfirmationModule, // S35-A / S36: takvim onayı ve hukukçu incelemesi
    EscalationModule,
    ExportImportModule,
    PoaModule,
    PortalModule,
    ClientFinancialDisclosureModule,
    CalendarModule,
    AuditModule,
    // CLIENT-OWN-13-I02-R3: SeedModule artık getConditionalImports() üzerinden koşullu
    // yüklenir (production'da koşulsuz kapalı) — aşağıya bkz.
    ErrorLogModule,
    PublicInstitutionModule,
    TebligatModule,
    CollectionModule,
    ClaimItemModule,
    ClaimLiabilityModule,
    ClaimEngineModule,
    FeeEngineModule,
    TemplateEngineModule,
    ExchangeRateModule,
    TariffModule,
    PdfModule,
    ValidationGateModule, // @deprecated - use PolicyEngineModule/gate-checker
    CaseInstrumentModule,
    CaseLeaseModule,
    CaseJudgmentModule,
    CaseCollateralModule,
    CaseSecurityDepositModule,
    ESignModule,
    BankModule,
    SummaryEngineModule,
    BalanceShadowCompareModule,
    BalanceDisplayShadowDiffModule,
    LegalDeadlineModule,
    LegalTimeShadowModule,
    AccountingJournalTrialBalanceModule,
    PrecautionaryOrderModule,
    LimitationEngineModule,
    RelatedLawsuitsModule,
    PaymentInstructionModule,
    ExpenseRequestModule,
    ExpenseBlockReasonModule,
    ClientApprovalModule,
    ClientStatementModule,
    ClientIntelStatementModule,
    ClientIntakeLinkModule,
    ClientIntakePublicModule,
    ClientIntakeReviewModule,
    ClientIntakePromotionModule,
    MessageTemplateModule,
    CostPackageModule,
    CaseBalanceModule,
    StageTriggerModule,
    AddressDiscoveryModule,
    AssetQueryModule,
    UyapExportModule,
    V28EngineModule,
    ClientSettlementModule,
    InterestEngineModule,
    AddressTaskModule,
    PolicyEngineModule,
    CalcPreviewModule,
    MetricsRegistryModule,
    MetricsAggregatorModule,
    // IcrabotModule, // TODO: Prisma client regenerate sonrası aktif et
    // Conditional imports (Sprint 2F)
    ...getConditionalImports(),
  ],
  providers: [SchemaStartupCheck], // migration'ı eksik veritabanıyla açılmaz
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // PR-2a: RequestIdMiddleware ÖNCE çalışır → x-request-id tüm downstream (metrics + ExceptionFilter)
    // tarafından görülür.
    consumer.apply(RequestIdMiddleware, HttpMetricsMiddleware, StorableTextMiddleware).forRoutes('*');
  }
}
