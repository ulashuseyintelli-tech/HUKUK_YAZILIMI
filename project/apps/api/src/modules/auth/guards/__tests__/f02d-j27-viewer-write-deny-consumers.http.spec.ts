/**
 * F02-D / J-27 — VIEWER (salt okuyucu) YAZMA REDDİ: ilgili consumer'larda uygulama (owner F02 talimatı 29.10.2026).
 *
 * Kapalı kural (yeniden sorulmaz): VIEWER yazamaz — OWN-13 §51 D01/D02 (CLIENT), AK-1a `isOfficeWriteDeniedForRole`
 * (OFFICE), B4/B6 `ViewerWriteDenyGuard` (owner GO 2026-09-27). Bu spec aynı yüklemi, bugüne kadar yalnız JWT ile
 * korunan Claude şeridi consumer'larına taşıyan uygulamayı KANITLAR.
 *
 * Yöntem: yazma rotaları controller META VERİSİNDEN keşfedilir (yeni rota eklenince otomatik kapsanır). Gerçek Nest
 * HTTP hattı: gerçek JWT + JwtStrategy + AuthService.validateUser (rol DB satırından; sahte PrismaService), gerçek
 * guard zinciri; servisler stub (yalnız "çağrıldı mı" kaydeder). DB YOK; dış sisteme çağrı YOK.
 *
 * Kanıtlanan sözleşme:
 *  1. VIEWER → her yazma rotasında 403; ret kodu rotanın TAŞIDIĞI kapıdan türetilir: `VIEWER_WRITE_DENIED`
 *     (ViewerWriteDenyGuard), `OFFICE_WRITE_DENIED_VIEWER` (şablon yazma uçlarındaki F01 kapısı — ölçülmüş kod korunur)
 *     ya da AdminGuard reddi. Servis / adaptör HİÇ çağrılmaz (yazma 0, dış gönderim 0).
 *  2. Kapısız yazma rotası YOKTUR: keşif fail-closed'dur — yeni bir yazma rotası VIEWER'ı reddeden kapı taşımazsa test KIRMIZI.
 *  3. USER → guard geçer (403 değil). GET rotaları VIEWER için 403 değil (okuma değişmez).
 *  4. `@AllowViewerReadOnlyPost` ile işaretli SAF POST'lar (şablon önizleme, kambiyo zinciri analizi, vekalet geçerlilik
 *     kontrolü) VIEWER'a açık.
 *  5. Portal yönetici belge kararı (approve/reject) metot düzeyinde JwtAuthGuard + ViewerWriteDenyGuard taşır (statik).
 *
 * R02 (owner devam talimatı 29.10.2026): poa, client-notification (3 denetleyici) ve greeting (tebrik) Codex şeridinden
 * Claude şeridine alındı ve kapsandı. client-notification'da kapı METOT düzeyindedir (şablon uçları ölçülmüş kodlu F01
 * kapısını taşır; NotificationDispatchController sınıf guard sayısı karakterizasyon sözleşmesinde sabittir).
 *
 * R03 (F02-D-2 dilim 1, owner devam talimatı 30.10.2026 — "önce dış gönderim ve mali yazma yolları; servis koruması ve principal
 * modeli doğrula; yalnız gerçekten ihlal edilen yüzeyleri düzelt"): tebligat (SMS/e-posta/ödeme emri), borçlu iletişimi
 * (SMS/e-posta/çağrı kaydı), e-imza (istek/toplu/doğrulama), ödeme talimatı, muhasebe manuel düzeltme + ters kayıt (servis
 * yalnız RÜTBE soruyordu — PARTNER kartlı VIEWER geçiyordu), banka (hesap ekleme, senkron, eşleştirme, EFT/havale) ve banka
 * yaşam döngüsü (servis yalnız GRANT soruyordu). Ölçüm: değişiklik öncesi bu rotalarda VIEWER servise iniyordu.
 * BİLİNÇLİ DIŞARIDA: uyap-export (yazmasız XML dışa aktarım = okuma; saf hesaplama/okuma yollarına körlemesine guard yok).
 *
 * R04 (F02-D-2 dilim 2, owner "Burada başla" 30.10.2026; sıra önerisi karar listesi R03 §B-3): tarife (yıl oluştur / güncelle / sil /
 * içe aktar = dosya yazma; Resmî Gazete bildirim durumu + manuel kontrol = durum yazma + dış RSS çekimi; TariffService rol sormuyor) ve
 * template-engine (tek gerçek yazma `cases/:caseId/documents/:format`: belge artifact kaydı + denetim izi). template-engine'in JSON
 * gövdesinden üreten 10 POST'u (takip talebi / ödeme emri / icra emri / haciz tutanağı metin, önizleme, indirme, PDF, Word, UDF, XML)
 * DB okumaz / yazmaz, denetim izi yazmaz, dış çağrı yapmaz — kaynaktan doğrulandı: servis dosyasının tek yazma zinciri
 * `generateDocumentFromCase` → `recordDocumentArtifact` → `auditService.log` (statik bekçi `template-engine-viewer-read-only-posts.static.spec.ts`)
 * → `@AllowViewerReadOnlyPost`. BİLİNÇLİ DIŞARIDA: pdf (iki POST saf PDF üretimi; yazma rotası yok = ihlal yok).
 *
 * R05 (F02-D-2 dilim 3, owner ek talimatı 30.10.2026 — kalan belge/para etkili yollar; controller + servis + principal birlikte incelendi,
 * servis yan etki haritası kanıt): tebligat (oluştur / güncelle / gönderildi / PTT + elektronik sonuç / MERNİS / toplu PTT sorgusu /
 * UETS ve KEP gönderimi), export-import (müvekkil içe aktarım), exchange-rate (TCMB kur yenileme), cost-package (paket oluşturma;
 * `compute` saf), claim-engine (`reload` kural durumu; 5 hesap saf), precautionary-order (8 yazma), ocr (geri bildirim denetim izi +
 * OpenAI/dosya taramaları; `classify-text` ve `supported-formats` saf), limitation-engine (`log-risk` → LimitationRiskLog; `check` /
 * `recommend` saf), interest-engine METOT düzeyi (`calculate` denetim kaydı yazar; `preview` saf; `health` açık). KANITLA KAPATILAN
 * (kod değişmez, yazma rotası yok): fee-engine (5 hesap POST'u; servis yan etki 0), case-payment-preview (servis yan etki 0), pdf (dilim 2).
 *
 * R06 (F02-D-2 dilim 4, owner ek talimatı 30.10.2026 — UYAP / icrabot yolları; servis yan etki haritası + principal incelemesi):
 * bundle (paket CRUD / onay / terfi / arşiv / klon / denetim dışa aktarım / zamanlayıcı tetiği / kuyruk / iş koşturma; `validate` saf),
 * icrabot (otomasyon başlat / durdur / reçete koştur / bot görevi onay-iptal / e-tebligat / kesinleşme / mal varlığı / safahat /
 * durum geçişi; `determine-channel` saf), ops (reçete duraklat / sürdür, iş iptal, SLA boost), recorder + health + recorder-test
 * (UI harita kaydı, eski günlük silme, tıklama testi), enterprise/approval (talep / karar; servis yalnız rütbe sorar). UYAP gönderim
 * yetkisi GENİŞLETİLMEZ (yalnız VIEWER reddi). KANITLA KAPATILAN (kod değişmez): icrabot/admin (12/12 yazma handler'ı girişte
 * `checkPermission` → VIEWER'a izin yok; statik bekçi `admin-write-permission-closed.static.spec.ts`), uyap-export (4 servis yan etki
 * 0 = yazmasız dışa aktarım), v28-engine (yüzeyler ICRABOT_V28_* containment bayraklarıyla kapalı; `v28-surface-containment.spec`).
 * OWNER KALEMİ (F02-C): enterprise audit / backpressure / plan sınıfları guard'sız ve tenantId'yi gövde/yoldan okur (I01A bilinçli).
 *
 * R07 (F02-D-2 dilim 5, owner ek talimatı 30.10.2026 — kalan operasyonel yollar; servis yan etki haritası + principal incelemesi):
 * address-discovery (17) · address-task (8) · ai (OpenAI dış çağrısı, 4) · asset-query (4) · automation (2) · calendar (3) · debtor adres (11)
 * · debtor (13; `check-duplicate` saf) · üçüncü şahıs (12) · execution-office (3) · expense-block-reason (3) · group + case-group (5)
 * · legal-time-shadow (compute YAZAR) · lookup (3) · risk (RiskReport yazar) · summary-engine (2)
 * · policy-engine (`action-executed`; `can-perform-action` saf) · client-intake-promotion (rütbe eligibility, rol sormaz) ·
 * client-intake-review (PermissionGrant capability, rol sormaz) → sınıf düzeyi guard. METOT düzeyi: seed (14 yazma; D03/B02R1
 * kilitleri korunur, ViewerWriteDenyGuard AdminGuard'dan ÖNCE), validation-gate (6 rota validateGate → ValidationResult yazar;
 * `bank-claim-validation` saf hesap — işaretli; R08'de JwtAuthGuard, owner B-5). KANITLA KAPATILAN (kod değişmez): client / client-address
 * (OWN-13 D01 servis düzeyi VIEWER DENY — client-*-authorization spec'leri), client-intake-link (`runAuthorizedClientWorkspaceCommand`
 * B03), office-approval (karar sınırı spec'leri), scheduler (5 POST'un hepsi J-26 `runManual` → `decideManualSchedulerRun` kapısından;
 * VIEWER 403 VIEWER_DENIED — `scheduler-manual-run-boundary` KABUL-1c; sınıf guard'ı o sözleşmeyi gölgeleyeceği için EKLENMEDİ),
 * related-lawsuits ve stage-trigger (servis yan etki 0), error-log (AdminGuard),
 * calc-preview/* (kendi guard modeli), user me/password (öz-servis), auth / portal (kendi kapıları).
 *
 * R08 (F02-C owner kararları 31.10.2026 — B-4 v28, B-5 bank-claim): v28-engine yazma yüzeyleri (events ingest 2 · facts 8 · outbox 5 ·
 * rules 6 · compute 1 (saf; compute-registry yan etki 0) · seed 2 · scenarios 3 · feedback callback 1) sınıf düzeyi ViewerWriteDenyGuard —
 * JwtAuthGuard'dan SONRA, ICRABOT_V28_* containment guard'larından ÖNCE (VIEWER ret kodu VIEWER_WRITE_DENIED; containment bayrakları
 * KAPALI kalır, bu PR açmaz; `v28-surface-containment.spec` değişmez). GET-only timeline / runs / actions DOKUNULMAZ. validation-gate
 * `bank-claim-validation` metot düzeyi JwtAuthGuard (kimliksiz 401; saf işareti korunur — web `lib/api/validation.ts` JWT'li apiClient).
 *
 * R09 (F02 K-A1 B-1, owner kararı 31.10.2026): `auth/account-card-links` (kartsız hesabı kişi kartına bağlama; ADMIN) sınıf düzeyi
 * JwtAuthGuard + ViewerWriteDenyGuard + AdminGuard — VIEWER ret kodu VIEWER_WRITE_DENIED (guard AdminGuard'dan ÖNCE); USER AdminGuard 403.
 *
 * Kapsam dışı (DEĞİŞMEZ): user `me/password` (öz-servis), auth ve portal KULLANICI rotaları, office/lawyer/staff (zaten
 * OfficeF01AuthorizationGuard), client.controller ve client-address (zaten servis düzeyi VIEWER DENY). Envanterdeki öteki
 * yalnız-JWT yazıcılar F02-D KALAN yüzeydir; dilimler hâlinde ele alınır, raporda listelenir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); } }));

import 'reflect-metadata';
import { INestApplication, RequestMethod, Type, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';

import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthService } from '../../auth.service';
import { JwtStrategy } from '../../strategies/jwt.strategy';
import { JwtAuthGuard } from '../jwt-auth.guard';
import { VIEWER_WRITE_DENIED, ViewerWriteDenyGuard } from '../viewer-write-deny.guard';

import { ClientApprovalController } from '../../../client-approval/client-approval.controller';
import { ClientApprovalService } from '../../../client-approval/client-approval.service';
import { ClientStatementController } from '../../../client-statement/client-statement.controller';
import { ClientStatementMonthlyDeliveryService } from '../../../client-statement/client-statement-monthly-delivery.service';
import { ClientStatementService } from '../../../client-statement/client-statement.service';
import { ClientIntelStatementController } from '../../../client-intel-statement/client-intel-statement.controller';
import { ClientIntelStatementService } from '../../../client-intel-statement/client-intel-statement.service';
import { DocumentController } from '../../../document/document.controller';
import { DocumentService } from '../../../document/document.service';
import { DocumentTemplateService } from '../../../document/document-template.service';
import { TaskController } from '../../../task/task.controller';
import { TaskService } from '../../../task/task.service';
import { CaseInstrumentController } from '../../../case-instrument/case-instrument.controller';
import { CaseInstrumentService } from '../../../case-instrument/case-instrument.service';
import { CaseLeaseController } from '../../../case-lease/case-lease.controller';
import { CaseLeaseService } from '../../../case-lease/case-lease.service';
import { CaseJudgmentController } from '../../../case-judgment/case-judgment.controller';
import { CaseJudgmentService } from '../../../case-judgment/case-judgment.service';
import { CaseCollateralController } from '../../../case-collateral/case-collateral.controller';
import { CaseCollateralService } from '../../../case-collateral/case-collateral.service';
import { CaseSecurityDepositController } from '../../../case-security-deposit/case-security-deposit.controller';
import { CaseSecurityDepositService } from '../../../case-security-deposit/case-security-deposit.service';
import { CaseStatusController } from '../../../case-status/case-status.controller';
import { CaseStatusService } from '../../../case-status/case-status.service';
import { FinancialCaseCloseApprovalService } from '../../../case-status/financial-case-close-approval.service';
import { GuidedOpenObserveService } from '../../../permission-diagnostics/guided-open-observe.service';
import { GuidedEdgeGateService } from '../../../permission-diagnostics/guided-edge/guided-edge-gate.service';
import { OfficeApprovalShadowService } from '../../../office-approval/office-approval-shadow.service';
import { OfficeApprovalService } from '../../../office-approval/office-approval.service';
import { ClientLegalHoldController } from '../../../client/client-legal-hold.controller';
import { ClientLegalHoldService } from '../../../client/client-legal-hold.service';
import { ClientConsentController } from '../../../client/client-consent.controller';
import { ClientConsentService } from '../../../client/client-consent.service';
import { ClientSpecialCategoryController } from '../../../client/client-special-category.controller';
import { ClientSpecialCategoryService } from '../../../client/client-special-category.service';
import { ClientKvkkRightsController } from '../../../client/client-kvkk-rights.controller';
import { ClientDisclosureService } from '../../../client/client-disclosure.service';
import { ClientDataSubjectRequestService } from '../../../client/client-data-subject-request.service';
import { PortalController } from '../../../portal/portal.controller';
// R02: Codex şeridinden alınan consumer'lar
import { PoaController } from '../../../poa/poa.controller';
import { PoaService } from '../../../poa/poa.service';
import { ClientNotificationController } from '../../../client-notification/client-notification.controller';
import { ClientNotificationService } from '../../../client-notification/client-notification.service';
import { ClientNotificationAuthorityAdapter } from '../../../client-notification/client-notification-authority.adapter';
import { ClientNotificationHistoryAccessService } from '../../../client-notification/client-notification-history-access.service';
import { NotificationDispatchController } from '../../../client-notification/notification-dispatch.controller';
import { NotificationDispatcherService } from '../../../client-notification/notification-dispatcher.service';
import { NotificationHistoryPermissionController } from '../../../client-notification/notification-history-permission.controller';
import { NotificationHistoryPermissionService } from '../../../client-notification/notification-history-permission.service';
import { GreetingController } from '../../../greeting/greeting.controller';
import { GreetingService } from '../../../greeting/greeting.service';
import { AdminGuard } from '../admin.guard';
import { OfficeF01AuthorizationGuard } from '../../../office-approval/office-f01-authorization.guard';
// R03 (F02-D-2 dilim 1, owner devam talimatı 30.10.2026): dış gönderim + mali yazma yolları
import { NotificationController } from '../../../notification/notification.controller';
import { NotificationService } from '../../../notification/notification.service';
import { CommunicationController } from '../../../debtor/communication.controller';
import { DebtorCommunicationService } from '../../../debtor/communication.service';
import { ESignController } from '../../../esign/esign.controller';
import { ESignService } from '../../../esign/esign.service';
import { PaymentInstructionController } from '../../../payment-instruction/payment-instruction.controller';
import { PaymentInstructionService } from '../../../payment-instruction/payment-instruction.service';
import { AccountingJournalManualAdjustmentController } from '../../../accounting-journal/accounting-journal-manual-adjustment.controller';
import { AccountingJournalManualAdjustmentService } from '../../../accounting-journal/accounting-journal-manual-adjustment.service';
import { AccountingJournalReversalController } from '../../../accounting-journal/accounting-journal-reversal.controller';
import { AccountingJournalReversalService } from '../../../accounting-journal/accounting-journal-reversal.service';
import { BankController } from '../../../bank/bank.controller';
import { BankService } from '../../../bank/bank.service';
import { ReceiptObjectScopeAuthorizationService } from '../../../collection/receipt-object-scope-authorization.service';
import { BankLifecycleController } from '../../../bank/bank-lifecycle.controller';
import { BankSettlementEvidenceWriterService } from '../../../bank/bank-settlement-evidence-writer.service';
import { BankCandidateSettlementTransitionService } from '../../../bank/bank-candidate-settlement-transition.service';
// R04 (F02-D-2 dilim 2): tarife yazma + belge artifact üretimi
import { TariffController } from '../../../tariff/tariff.controller';
import { TariffChangeService } from '../../../tariff/tariff-change.service';
import { TariffService } from '../../../tariff/tariff.service';
import { GazetteWatcherService } from '../../../tariff/gazette-watcher.service';
import { TemplateEngineController } from '../../../template-engine/template-engine.controller';
import { TemplateEngineService } from '../../../template-engine/template-engine.service';
import { DraftClientIdentityService } from '../../../template-engine/draft-client-identity.service';
// R05 (F02-D-2 dilim 3): kalan belge/para etkili yollar
import { TebligatController } from '../../../tebligat/tebligat.controller';
import { TebligatService } from '../../../tebligat/tebligat.service';
import { PttTrackingService } from '../../../tebligat/ptt-tracking.service';
import { UetsService } from '../../../tebligat/uets.service';
import { ExportImportController } from '../../../export-import/export-import.controller';
import { ExportImportService } from '../../../export-import/export-import.service';
import { ExchangeRateController } from '../../../exchange-rate/exchange-rate.controller';
import { ExchangeRateService } from '../../../exchange-rate/exchange-rate.service';
import { CostPackageController } from '../../../cost-package/cost-package.controller';
import { CostPackageService } from '../../../cost-package/cost-package.service';
import { ClaimEngineController } from '../../../claim-engine/claim-engine.controller';
import { ClaimEngineService } from '../../../claim-engine/claim-engine.service';
import { PrecautionaryOrderController } from '../../../precautionary-order/precautionary-order.controller';
import { PrecautionaryOrderService } from '../../../precautionary-order/precautionary-order.service';
import { OcrController } from '../../../ocr/ocr.controller';
import { OcrService } from '../../../ocr/ocr.service';
import { OcrFeedbackService } from '../../../ocr/ocr-feedback.service';
import { LimitationEngineController } from '../../../limitation-engine/limitation-engine.controller';
import { LimitationEngineService } from '../../../limitation-engine/limitation-engine.service';
import { LimitationWarningService } from '../../../limitation-engine/limitation-warning.service';
import { InterestEngineController } from '../../../interest-engine/interest-engine.controller';
import { InterestEngineService } from '../../../interest-engine/interest-engine.service';
import { CalculationRecordService } from '../../../interest-engine/calculation-record/calculation-record.service';
import { InterestEngineMetricsService } from '../../../interest-engine/metrics/interest-engine-metrics.service';
import { CaseBalanceService } from '../../../interest-engine/orchestration/case-balance.service';
// R06 (F02-D-2 dilim 4): UYAP / icrabot yolları
import { BundleController } from '../../../icrabot/bundle/bundle.controller';
import { BundleService } from '../../../icrabot/bundle/bundle.service';
import { AuditExportService } from '../../../icrabot/export/audit-export.service';
import { SchedulerService } from '../../../icrabot/scheduler/scheduler.service';
import { RecipeRunnerService } from '../../../icrabot/runner/recipe-runner.service';
import { IcrabotController } from '../../../icrabot/icrabot.controller';
import { IcrabotService } from '../../../icrabot/icrabot.service';
import { OpsController } from '../../../icrabot/ops/ops.controller';
import { RecipePauseService } from '../../../icrabot/ops/recipe-pause.service';
import { SlaBoostService } from '../../../icrabot/ops/sla-boost.service';
import { QueuePolicyLoaderService } from '../../../icrabot/scheduler/queue-policy-loader.service';
import { HealthController, RecorderController, RecorderTestController } from '../../../icrabot/recorder/recorder.controller';
import { UiMapRecorderService } from '../../../icrabot/recorder/uimap-recorder.service';
import { SelectorHealthService } from '../../../icrabot/recorder/selector-health.service';
import { ApprovalWorkflowController } from '../../../icrabot/enterprise/enterprise.controller';
import { ApprovalWorkflowService } from '../../../icrabot/enterprise/approval-workflow.service';
// R08 (F02-C B-4): v28-engine yazma yüzeyleri (containment bayrakları kapalı; guard'lar gerçek — USER için kodsuz 403, VIEWER için VIEWER_WRITE_DENIED)
import { ActionFeedbackController, ComputeController, FactStoreController, OutboxController, RulesController, ScenarioHarnessController, SeedController as V28SeedController, UyapEventController } from '../../../icrabot/v28-engine/v28-engine.controller';
import { ActionFeedbackService } from '../../../icrabot/v28-engine/action-feedback.service';
import { ActionHandlerService } from '../../../icrabot/v28-engine/action-handler.service';
import { ComputeRegistryService } from '../../../icrabot/v28-engine/compute-registry.service';
import { EngineRunService } from '../../../icrabot/v28-engine/engine-run.service';
import { FactStoreService } from '../../../icrabot/v28-engine/factstore.service';
import { OutboxService } from '../../../icrabot/v28-engine/outbox.service';
import { RuleLoaderService } from '../../../icrabot/v28-engine/rule-loader.service';
import { ScenarioHarnessService } from '../../../icrabot/v28-engine/scenario-harness.service';
import { SeedService as V28SeedService } from '../../../icrabot/v28-engine/seed.service';
import { TimelineService } from '../../../icrabot/v28-engine/timeline.service';
import { UyapEventIngestService } from '../../../icrabot/v28-engine/uyap-event-ingest.service';
import { IcrabotV28DevSurfaceGuard, IcrabotV28ExternalIngestGuard, IcrabotV28UnsafeMutationGuard } from '../../../icrabot/v28-engine/guards/v28-surface.guard';
// R09 (F02 K-A1 B-1): hesabı karta bağlama (ADMIN)
import { AccountCardLinkController } from '../../account-card-link/account-card-link.controller';
import { AccountCardLinkService } from '../../account-card-link/account-card-link.service';
// R07 (F02-D-2 dilim 5): kalan operasyonel yollar
import { AddressDiscoveryController } from '../../../address-discovery/address-discovery.controller';
import { AddressDiscoveryService } from '../../../address-discovery/address-discovery.service';
import { ClientInfoRequestService } from '../../../address-discovery/client-info-request.service';
import { ConfidenceScoreService } from '../../../address-discovery/confidence-score.service';
import { CrossFileService } from '../../../address-discovery/cross-file.service';
import { InstitutionLetterService } from '../../../address-discovery/institution-letter.service';
import { UyapQueryService } from '../../../address-discovery/uyap-query.service';
import { AddressTaskController } from '../../../address-task/address-task.controller';
import { AddressTaskService } from '../../../address-task/address-task.service';
import { AiDocumentService } from '../../../ai/ai-document.service';
import { AiController } from '../../../ai/ai.controller';
import { AiService } from '../../../ai/ai.service';
import { AssetQueryController } from '../../../asset-query/asset-query.controller';
import { AssetQueryService } from '../../../asset-query/asset-query.service';
import { AutomationController } from '../../../automation/automation.controller';
import { AutomationService } from '../../../automation/automation.service';
import { WorkflowEngine } from '../../../automation/workflow-engine.service';
import { CalendarController } from '../../../calendar/calendar.controller';
import { CalendarService } from '../../../calendar/calendar.service';
import { ClientIntakePromotionController } from '../../../client-intake-promotion/client-intake-promotion.controller';
import { ClientIntakePromotionService } from '../../../client-intake-promotion/client-intake-promotion.service';
import { ClientIntakeReviewAuthorizationService } from '../../../client-intake-review/client-intake-review-authorization.service';
import { ClientIntakeReviewController } from '../../../client-intake-review/client-intake-review.controller';
import { ClientIntakeReviewService } from '../../../client-intake-review/client-intake-review.service';
import { AddressController } from '../../../debtor/address.controller';
import { AddressService } from '../../../debtor/address.service';
import { CaseDebtorService } from '../../../debtor/case-debtor.service';
import { DebtorCrossCaseNotificationTaskLinkService } from '../../../debtor/debtor-cross-case-notification-task-link.service';
import { DebtorCrossCaseNotificationService } from '../../../debtor/debtor-cross-case-notification.service';
import { DebtorController } from '../../../debtor/debtor.controller';
import { DebtorService } from '../../../debtor/debtor.service';
import { ExternalCaseStatusTransitionService } from '../../../debtor/external-case-status-transition.service';
import { ThirdPartyController } from '../../../debtor/third-party.controller';
import { ThirdPartyService } from '../../../debtor/third-party.service';
import { ExecutionOfficeController } from '../../../execution-office/execution-office.controller';
import { ExecutionOfficeService } from '../../../execution-office/execution-office.service';
import { ExpenseBlockReasonController } from '../../../expense-block-reason/expense-block-reason.controller';
import { ExpenseBlockReasonService } from '../../../expense-block-reason/expense-block-reason.service';
import { CaseGroupController, GroupController } from '../../../group/group.controller';
import { GroupService } from '../../../group/group.service';
import { LegalTimeShadowController } from '../../../legal-time-shadow/legal-time-shadow.controller';
import { LegalTimeShadowService } from '../../../legal-time-shadow/legal-time-shadow.service';
import { LookupController } from '../../../lookup/lookup.controller';
import { LookupService } from '../../../lookup/lookup.service';
import { CasePolicyEngine } from '../../../policy-engine/case-policy-engine.service';
import { DecisionLoggerService } from '../../../policy-engine/decision-logger';
import { PolicyEngineController } from '../../../policy-engine/policy-engine.controller';
import { RiskController } from '../../../risk/risk.controller';
import { RiskService } from '../../../risk/risk.service';
import { SeedController } from '../../../seed/seed.controller';
import { SeedService } from '../../../seed/seed.service';
import { SummaryEngineController } from '../../../summary-engine/summary-engine.controller';
import { SummaryEngineService } from '../../../summary-engine/summary-engine.service';
import { ValidationGateController } from '../../../validation-gate/validation-gate.controller';
import { ValidationGateService } from '../../../validation-gate/validation-gate.service';
import { AuditService } from '../../../audit/audit.service'; // R07: ClientIntakeReviewController bağımlılığı

const SECRET = 'f02d-j27-viewer-write-deny-local-test-secret-at-least-32-bytes';
const TENANT = 'tenant-j27';
const ALLOW_VIEWER_READ_ONLY_POST = 'allowViewerReadOnlyPost'; // viewer-write-deny.guard.ts ile aynı anahtar

/** TEST-ONLY aktörler — rol, JwtStrategy → AuthService.validateUser üzerinden "DB" satırından okunur. */
const ACTORS = {
  // VIEWER'ın bağlı avukatı PARTNER olsa bile yazamaz: rol kapısı rütbeden ÖNCE gelir.
  viewer: { id: 'u-j27-viewer', email: 'viewer@example.test', role: 'VIEWER', lawyer: { lawyerRank: 'PARTNER', canApproveOfficeActions: false } },
  user: { id: 'u-j27-user', email: 'user@example.test', role: 'USER', lawyer: null },
} as const;
type ActorKey = keyof typeof ACTORS;

const dbRow = (a: (typeof ACTORS)[ActorKey]) => ({
  id: a.id, tenantId: TENANT, email: a.email, role: a.role, isActive: true, tokenVersion: 0,
  passwordHash: 'x'.repeat(20), name: 'Test', surname: a.role, lawyer: a.lawyer, staffMember: null,
  tenant: { id: TENANT, lifecycle: 'ACTIVE' },
});
const fakePrisma = {
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const a = Object.values(ACTORS).find((x) => x.id === args.where.id);
      return a ? dbRow(a) : null;
    },
  },
};

/** Stub servis: her metod çağrısını kaydeder, hiçbir şey yapmaz. */
const serviceCalls: string[] = [];
const NEST_LIFECYCLE = new Set(['onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown']);
function stubService(name: string, results: Record<string, unknown> = {}): object {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (NEST_LIFECYCLE.has(String(prop))) return undefined;
      return (..._args: unknown[]) => {
        serviceCalls.push(`${name}.${String(prop)}`);
        return Promise.resolve(String(prop) in results ? results[String(prop)] : { stubbed: true });
      };
    },
  });
}

/** J-27 kapsamındaki consumer controller'lar (sınıf düzeyi guard beklenir; CaseStatus ve METHOD_GUARDED: metot düzeyi). */
const CLASS_GUARDED = [
  ClientApprovalController, ClientStatementController, ClientIntelStatementController,
  DocumentController, TaskController,
  CaseInstrumentController, CaseLeaseController, CaseJudgmentController, CaseCollateralController, CaseSecurityDepositController,
  ClientLegalHoldController, ClientConsentController, ClientSpecialCategoryController, ClientKvkkRightsController,
  // R02: Codex şeridinden alınan consumer'lar
  PoaController, NotificationHistoryPermissionController, GreetingController,
  // R03 (F02-D-2 dilim 1): dış gönderim + mali yazma yolları — servis katmanı rol sormuyordu ya da yalnız rütbe/grant soruyordu
  // (rol kapısı rütbeden ÖNCE gelir: AK-1a). uyap-export BİLİNÇLİ DIŞARIDA (yazmasız dışa aktarım = okuma).
  NotificationController, CommunicationController, ESignController, PaymentInstructionController,
  AccountingJournalManualAdjustmentController, AccountingJournalReversalController, BankController, BankLifecycleController,
  // R04 (F02-D-2 dilim 2): tarife yazma (dosya + gazete durumu + dış çekim) ve dosyadan belge artifact üretimi; 10 saf üretim POST'u işaretli.
  TariffController, TemplateEngineController,
  // R05 (F02-D-2 dilim 3): kalan belge/para etkili yollar (servis katmanı rol sormuyor); saf hesap POST'ları işaretli.
  TebligatController, ExportImportController, ExchangeRateController, CostPackageController, ClaimEngineController,
  PrecautionaryOrderController, OcrController, LimitationEngineController,
  // R06 (F02-D-2 dilim 4): UYAP / icrabot yolları (servis katmanı rol sormuyor; UYAP gönderim yetkisi genişletilmez)
  BundleController, IcrabotController, OpsController, RecorderController, HealthController, RecorderTestController, ApprovalWorkflowController,
  // R07 (F02-D-2 dilim 5): kalan operasyonel yollar (servis katmanı rol sormuyor ya da yalnız rütbe / capability soruyor)
  AddressDiscoveryController, AddressTaskController, AiController, AssetQueryController, AutomationController, CalendarController,
  AddressController, DebtorController, ThirdPartyController, ExecutionOfficeController, ExpenseBlockReasonController, GroupController, CaseGroupController,
  LegalTimeShadowController, LookupController, RiskController, SummaryEngineController, PolicyEngineController,
  ClientIntakePromotionController, ClientIntakeReviewController,
  // R08 (F02-C B-4, owner kararı 31.10.2026): v28-engine yazma yüzeyleri (containment bayrakları KAPALI kalır; GET-only timeline / runs / actions dışarıda)
  UyapEventController, FactStoreController, OutboxController, RulesController, ComputeController, V28SeedController, ScenarioHarnessController, ActionFeedbackController,
  // R09 (F02 K-A1 B-1): kartsız hesabı kişi kartına bağlama (ADMIN; ViewerWriteDenyGuard AdminGuard'dan ÖNCE)
  AccountCardLinkController,
];
/** R02: METOT düzeyi ViewerWriteDenyGuard beklenen handler'lar (sınıf düzeyi kapı ölçülmüş sözleşmeleri değiştirirdi). */
const METHOD_GUARDED: ReadonlyArray<readonly [Type<unknown>, string]> = [
  [ClientNotificationController, 'sendEmail'], [ClientNotificationController, 'sendSms'],
  [ClientNotificationController, 'testSmtpConnection'], [ClientNotificationController, 'testSmsConnection'],
  [ClientNotificationController, 'testSend'], [ClientNotificationController, 'sendBulkEmail'],
  [NotificationDispatchController, 'resend'],
  // R07: seed (sınıf guard yok; D03 metot düzeyi JwtAuthGuard korunur) ve validation-gate (metot düzeyi; validateGate ValidationResult yazar)
  ...(['seedAll', 'seedLookups', 'seedLawyers', 'seedClients', 'seedDebtors', 'seedCases', 'seedExecutionOffices', 'seedStaff', 'fixClients', 'fixLawyers',
    'seedOffice', 'seedBankAccounts', 'seedPublicInstitutions', 'seedPublicInstitutionDebtors'] as const).map((h) => [SeedController, h] as const),
  ...(['validateGate', 'validateAllGates', 'validateCaseCreation', 'validateOrnek1Generation', 'validateServiceOfProcess', 'validateUyapIntegration'] as const)
    .map((h) => [ValidationGateController, h] as const),
];
/** Şablon YAZMA uçları: ölçülmüş F01 kapısı (OFFICE_WRITE_DENIED_VIEWER) korunur; ikinci VIEWER kapısı TAKILMAZ. */
const F01_TEMPLATE_WRITE = ['createEmailTemplate', 'updateEmailTemplate'];
const MOUNTED = [...CLASS_GUARDED, CaseStatusController, ClientNotificationController, NotificationDispatchController, InterestEngineController, SeedController, ValidationGateController];

type DenyGuard = 'viewer' | 'f01' | 'admin' | 'none';
interface Route { ctrl: string; handler: string; method: RequestMethod; url: string; readOnlyPost: boolean; denyGuard: DenyGuard }
const WRITE_METHODS = new Set([RequestMethod.POST, RequestMethod.PUT, RequestMethod.PATCH, RequestMethod.DELETE]);
const VERB: Record<number, 'get' | 'post' | 'put' | 'delete' | 'patch'> = {
  [RequestMethod.GET]: 'get', [RequestMethod.POST]: 'post', [RequestMethod.PUT]: 'put', [RequestMethod.DELETE]: 'delete', [RequestMethod.PATCH]: 'patch',
};

/** Rotanın VIEWER'ı reddeden kapısı: sınıf + metot guard meta verisinden (fail-closed: hiçbiri yoksa 'none'). */
function denyGuardOf(ctrl: Type<unknown>, handler: (...args: never[]) => unknown): DenyGuard {
  const guards: unknown[] = [
    ...((Reflect.getMetadata(GUARDS_METADATA, ctrl) as unknown[] | undefined) ?? []),
    ...((Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[] | undefined) ?? []),
  ];
  if (guards.includes(ViewerWriteDenyGuard)) return 'viewer';
  if (guards.includes(OfficeF01AuthorizationGuard)) return 'f01';
  if (guards.includes(AdminGuard)) return 'admin';
  return 'none';
}

function discoverRoutes(ctrl: Type<unknown>): Route[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
  const proto = ctrl.prototype;
  return Object.getOwnPropertyNames(proto)
    .filter((n) => n !== 'constructor' && typeof proto[n] === 'function')
    .flatMap((handler) => {
      const method = Reflect.getMetadata(METHOD_METADATA, proto[handler]) as RequestMethod | undefined;
      const path = Reflect.getMetadata(PATH_METADATA, proto[handler]) as string | undefined;
      if (method === undefined || path === undefined || !(method in VERB)) return [];
      const url = ('/api/' + [base, path].join('/')).replace(/\/+/g, '/').replace(/\/$/, '').replace(/:[A-Za-z_]+/g, 'x');
      const readOnlyPost = Reflect.getMetadata(ALLOW_VIEWER_READ_ONLY_POST, proto[handler]) === true;
      return [{ ctrl: ctrl.name, handler, method, url, readOnlyPost, denyGuard: denyGuardOf(ctrl, proto[handler]) }];
    });
}

const ROUTES = MOUNTED.flatMap(discoverRoutes);
const WRITE_ROUTES = ROUTES.filter((r) => WRITE_METHODS.has(r.method) && !r.readOnlyPost);
const READ_ONLY_POSTS = ROUTES.filter((r) => r.readOnlyPost);
const GET_ROUTES = ROUTES.filter((r) => r.method === RequestMethod.GET);

describe('F02-D / J-27: VIEWER yazma reddi — consumer uygulaması (gerçek JWT + Nest HTTP, stub servisler)', () => {
  let app: INestApplication;
  let jwt: JwtService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: SECRET, signOptions: { expiresIn: '5m' } }),
      ],
      controllers: MOUNTED,
      providers: [
        AuthService, JwtStrategy, JwtAuthGuard, ViewerWriteDenyGuard,
        { provide: PrismaService, useValue: fakePrisma },
        { provide: ConfigService, useValue: { get: (key: string, fallback?: unknown) => (key === 'JWT_SECRET' ? SECRET : fallback) } },
        { provide: ClientApprovalService, useValue: stubService('ClientApprovalService') },
        { provide: ClientStatementService, useValue: stubService('ClientStatementService') },
        { provide: ClientStatementMonthlyDeliveryService, useValue: stubService('ClientStatementMonthlyDeliveryService') },
        { provide: OfficeApprovalService, useValue: stubService('OfficeApprovalService') },
        { provide: ClientIntelStatementService, useValue: stubService('ClientIntelStatementService') },
        { provide: DocumentService, useValue: stubService('DocumentService') },
        { provide: DocumentTemplateService, useValue: stubService('DocumentTemplateService') },
        { provide: TaskService, useValue: stubService('TaskService') },
        { provide: CaseInstrumentService, useValue: stubService('CaseInstrumentService') },
        { provide: CaseLeaseService, useValue: stubService('CaseLeaseService') },
        { provide: CaseJudgmentService, useValue: stubService('CaseJudgmentService') },
        { provide: CaseCollateralService, useValue: stubService('CaseCollateralService') },
        { provide: CaseSecurityDepositService, useValue: stubService('CaseSecurityDepositService') },
        { provide: CaseStatusService, useValue: stubService('CaseStatusService') },
        { provide: FinancialCaseCloseApprovalService, useValue: stubService('FinancialCaseCloseApprovalService') },
        { provide: GuidedOpenObserveService, useValue: stubService('GuidedOpenObserveService') },
        { provide: GuidedEdgeGateService, useValue: stubService('GuidedEdgeGateService') },
        { provide: OfficeApprovalShadowService, useValue: stubService('OfficeApprovalShadowService') },
        { provide: ClientLegalHoldService, useValue: stubService('ClientLegalHoldService') },
        { provide: ClientConsentService, useValue: stubService('ClientConsentService') },
        { provide: ClientSpecialCategoryService, useValue: stubService('ClientSpecialCategoryService') },
        { provide: ClientDisclosureService, useValue: stubService('ClientDisclosureService') },
        { provide: ClientDataSubjectRequestService, useValue: stubService('ClientDataSubjectRequestService') },
        // R02: Codex şeridinden alınan consumer'ların servisleri (stub; dış sisteme çağrı YOK)
        { provide: PoaService, useValue: stubService('PoaService', { getFile: { mimeType: 'application/octet-stream', filename: 'stub.bin', buffer: Buffer.from('') } }) },
        { provide: ClientNotificationService, useValue: stubService('ClientNotificationService') },
        { provide: ClientNotificationAuthorityAdapter, useValue: stubService('ClientNotificationAuthorityAdapter') },
        { provide: ClientNotificationHistoryAccessService, useValue: stubService('ClientNotificationHistoryAccessService') },
        { provide: NotificationDispatcherService, useValue: stubService('NotificationDispatcherService') },
        { provide: NotificationHistoryPermissionService, useValue: stubService('NotificationHistoryPermissionService') },
        { provide: GreetingService, useValue: stubService('GreetingService') },
        // R03 (F02-D-2 dilim 1) servisleri (stub; dış sisteme çağrı YOK, para hareketi YOK)
        { provide: NotificationService, useValue: stubService('NotificationService') },
        { provide: DebtorCommunicationService, useValue: stubService('DebtorCommunicationService') },
        { provide: ESignService, useValue: stubService('ESignService') },
        { provide: PaymentInstructionService, useValue: stubService('PaymentInstructionService') },
        { provide: AccountingJournalManualAdjustmentService, useValue: stubService('AccountingJournalManualAdjustmentService') },
        { provide: AccountingJournalReversalService, useValue: stubService('AccountingJournalReversalService') },
        { provide: BankService, useValue: stubService('BankService') },
        { provide: ReceiptObjectScopeAuthorizationService, useValue: stubService('ReceiptObjectScopeAuthorizationService') },
        { provide: BankSettlementEvidenceWriterService, useValue: stubService('BankSettlementEvidenceWriterService') },
        { provide: BankCandidateSettlementTransitionService, useValue: stubService('BankCandidateSettlementTransitionService') },
        // R04 (F02-D-2 dilim 2) servisleri (stub; dosya yazma YOK, dış RSS çekimi YOK, artifact kaydı YOK)
        { provide: TariffService, useValue: stubService('TariffService') },
        { provide: TariffChangeService, useValue: stubService('TariffChangeService') },
        { provide: GazetteWatcherService, useValue: stubService('GazetteWatcherService') },
        { provide: TemplateEngineService, useValue: stubService('TemplateEngineService') },
        { provide: DraftClientIdentityService, useValue: stubService('DraftClientIdentityService') },
        // R05 (F02-D-2 dilim 3) servisleri (stub; dış gönderim YOK, OpenAI/TCMB/PTT çağrısı YOK, DB yazma YOK)
        { provide: TebligatService, useValue: stubService('TebligatService') },
        { provide: PttTrackingService, useValue: stubService('PttTrackingService', { trackMultipleBarcodes: new Map() }) },
        { provide: UetsService, useValue: stubService('UetsService') },
        { provide: ExportImportService, useValue: stubService('ExportImportService') },
        { provide: ExchangeRateService, useValue: stubService('ExchangeRateService') },
        { provide: CostPackageService, useValue: stubService('CostPackageService') },
        { provide: ClaimEngineService, useValue: stubService('ClaimEngineService') },
        { provide: PrecautionaryOrderService, useValue: stubService('PrecautionaryOrderService') },
        { provide: OcrService, useValue: stubService('OcrService') },
        { provide: OcrFeedbackService, useValue: stubService('OcrFeedbackService') },
        { provide: LimitationEngineService, useValue: stubService('LimitationEngineService') },
        { provide: LimitationWarningService, useValue: stubService('LimitationWarningService') },
        { provide: InterestEngineService, useValue: stubService('InterestEngineService') },
        { provide: CalculationRecordService, useValue: stubService('CalculationRecordService') },
        { provide: InterestEngineMetricsService, useValue: stubService('InterestEngineMetricsService') },
        { provide: CaseBalanceService, useValue: stubService('CaseBalanceService') },
        // R06 (F02-D-2 dilim 4) servisleri (stub; UYAP'a / tarayıcıya / zamanlayıcıya çağrı YOK, DB yazma YOK)
        { provide: BundleService, useValue: stubService('BundleService') },
        { provide: AuditExportService, useValue: stubService('AuditExportService') },
        { provide: SchedulerService, useValue: stubService('SchedulerService') },
        { provide: RecipeRunnerService, useValue: stubService('RecipeRunnerService') },
        { provide: IcrabotService, useValue: stubService('IcrabotService') },
        { provide: RecipePauseService, useValue: stubService('RecipePauseService') },
        { provide: SlaBoostService, useValue: stubService('SlaBoostService') },
        { provide: QueuePolicyLoaderService, useValue: stubService('QueuePolicyLoaderService') },
        { provide: UiMapRecorderService, useValue: stubService('UiMapRecorderService') },
        { provide: SelectorHealthService, useValue: stubService('SelectorHealthService') },
        { provide: ApprovalWorkflowService, useValue: stubService('ApprovalWorkflowService') },
        // R07 (F02-D-2 dilim 5) servisleri (stub; DB yazma / dış çağrı / cron tetiği YOK)
        { provide: AddressDiscoveryService, useValue: stubService('AddressDiscoveryService') },
        { provide: ClientInfoRequestService, useValue: stubService('ClientInfoRequestService') },
        { provide: ConfidenceScoreService, useValue: stubService('ConfidenceScoreService') },
        { provide: CrossFileService, useValue: stubService('CrossFileService') },
        { provide: UyapQueryService, useValue: stubService('UyapQueryService') },
        { provide: InstitutionLetterService, useValue: stubService('InstitutionLetterService') },
        { provide: AddressTaskService, useValue: stubService('AddressTaskService') },
        { provide: AiService, useValue: stubService('AiService') },
        { provide: AiDocumentService, useValue: stubService('AiDocumentService') },
        { provide: AssetQueryService, useValue: stubService('AssetQueryService') },
        { provide: AutomationService, useValue: stubService('AutomationService') },
        { provide: WorkflowEngine, useValue: stubService('WorkflowEngine') },
        { provide: CalendarService, useValue: stubService('CalendarService') },
        { provide: AddressService, useValue: stubService('AddressService') },
        { provide: DebtorService, useValue: stubService('DebtorService') },
        { provide: DebtorCrossCaseNotificationService, useValue: stubService('DebtorCrossCaseNotificationService') },
        { provide: CaseDebtorService, useValue: stubService('CaseDebtorService') },
        { provide: DebtorCrossCaseNotificationTaskLinkService, useValue: stubService('DebtorCrossCaseNotificationTaskLinkService') },
        { provide: ThirdPartyService, useValue: stubService('ThirdPartyService') },
        { provide: ExternalCaseStatusTransitionService, useValue: stubService('ExternalCaseStatusTransitionService') },
        { provide: ExecutionOfficeService, useValue: stubService('ExecutionOfficeService') },
        { provide: ExpenseBlockReasonService, useValue: stubService('ExpenseBlockReasonService') },
        { provide: GroupService, useValue: stubService('GroupService') },
        { provide: LegalTimeShadowService, useValue: stubService('LegalTimeShadowService') },
        { provide: LookupService, useValue: stubService('LookupService') },
        { provide: RiskService, useValue: stubService('RiskService') },
        { provide: SummaryEngineService, useValue: stubService('SummaryEngineService') },
        { provide: CasePolicyEngine, useValue: stubService('CasePolicyEngine') },
        { provide: DecisionLoggerService, useValue: stubService('DecisionLoggerService') },
        { provide: ClientIntakePromotionService, useValue: stubService('ClientIntakePromotionService') },
        { provide: ClientIntakeReviewService, useValue: stubService('ClientIntakeReviewService') },
        { provide: ClientIntakeReviewAuthorizationService, useValue: stubService('ClientIntakeReviewAuthorizationService') },
        { provide: SeedService, useValue: stubService('SeedService') },
        { provide: ValidationGateService, useValue: stubService('ValidationGateService') },
        { provide: AuditService, useValue: stubService('AuditService') },
        // R08 (F02-C B-4) v28 servisleri (stub; UYAP olayı / outbox / kural / tohum yazımı YOK) + containment guard'ları (GERÇEK; bayraklar kapalı)
        { provide: UyapEventIngestService, useValue: stubService('UyapEventIngestService') },
        { provide: FactStoreService, useValue: stubService('FactStoreService') },
        { provide: TimelineService, useValue: stubService('TimelineService') },
        { provide: EngineRunService, useValue: stubService('EngineRunService') },
        { provide: OutboxService, useValue: stubService('OutboxService') },
        { provide: ActionHandlerService, useValue: stubService('ActionHandlerService') },
        { provide: RuleLoaderService, useValue: stubService('RuleLoaderService') },
        { provide: ComputeRegistryService, useValue: stubService('ComputeRegistryService') },
        { provide: V28SeedService, useValue: stubService('V28SeedService') },
        { provide: ScenarioHarnessService, useValue: stubService('ScenarioHarnessService') },
        { provide: ActionFeedbackService, useValue: stubService('ActionFeedbackService') },
        IcrabotV28DevSurfaceGuard, IcrabotV28ExternalIngestGuard, IcrabotV28UnsafeMutationGuard,
        // R09 (F02 K-A1 B-1) servisi (stub; kart bağlama yazımı YOK)
        { provide: AccountCardLinkService, useValue: stubService('AccountCardLinkService') },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.init();
    jwt = module.get(JwtService);
  });

  afterAll(async () => { await app?.close(); });
  beforeEach(() => { serviceCalls.length = 0; });

  const bearer = (key: ActorKey) => {
    const a = ACTORS[key];
    return `Bearer ${jwt.sign({ sub: a.id, tenantId: TENANT, email: a.email, role: a.role, tokenVersion: 0 })}`;
  };
  const call = (r: Route, key: ActorKey) =>
    request(app.getHttpServer())[VERB[r.method]](r.url).set('Authorization', bearer(key)).send({});

  it('keşif kör değil: yazma rotası ≥ 300, GET ≥ 250, saf POST = 31 (R01 4 + template-engine 10 + R05 11 + R06 2 + R07 3 + R08 1)', () => {
    expect(WRITE_ROUTES.length).toBeGreaterThanOrEqual(300);
    expect(GET_ROUTES.length).toBeGreaterThanOrEqual(250);
    expect(READ_ONLY_POSTS.map((r) => `${r.ctrl}.${r.handler}`).sort()).toEqual([
      'BundleController.validateBundle', // R06: paket içerik doğrulaması (saf)
      'CaseInstrumentController.analyzeChain',
      // R05: saf hesap / önizleme POST'ları (servis yan etki haritası: ilgili metotlarda yazma / denetim / dış çağrı yok)
      'ClaimEngineController.calculatePenalty', 'ClaimEngineController.classifyDocument', 'ClaimEngineController.generateClaimItems',
      'ClaimEngineController.routeCase', 'ClaimEngineController.validateCase',
      'ComputeController.runEngine', // R08: v28 parametrik hesap motoru (saf; compute-registry yan etki 0 — DB yazma / denetim / dış çağrı yok)
      'CostPackageController.computeExpenseRequest',
      'DebtorController.checkDuplicate', // R07: mükerrer borçlu araması (saf)
      'DocumentController.previewTemplate', 'IcrabotController.determineChannel', 'InterestEngineController.preview',
      'LimitationEngineController.checkLimitation', 'LimitationEngineController.recommendEnforcement',
      'NotificationController.getCollectionTemplates', 'OcrController.classifyText', 'OcrController.getSupportedFormats', 'PoaController.checkValidPoaForLawyers',
      'PolicyEngineController.canPerformAction', // R07: politika değerlendirmesi (saf)
      // R04: JSON gövdesinden üretim — iş verisi yazmaz; taslak PDF / Word / XML yalnız müvekkil numarasına erişim izi yazar (Y-60) (kaynaktan doğrulandı; statik bekçi template-engine-viewer-read-only-posts)
      'TemplateEngineController.downloadTakipTalebi', 'TemplateEngineController.downloadTakipTalebiPdf', 'TemplateEngineController.downloadTakipTalebiWord',
      'TemplateEngineController.downloadTakipTalebiXml', 'TemplateEngineController.generateHacizTutanagi', 'TemplateEngineController.generateIcraEmri',
      'TemplateEngineController.generateOdemeEmri', 'TemplateEngineController.generateTakipTalebi', 'TemplateEngineController.generateTakipTalebiUdf',
      'TemplateEngineController.previewTakipTalebi',
      'ValidationGateController.validateBankClaimEndpoint', // R07: saf hesap; R08: metot düzeyi JwtAuthGuard (owner B-5)
    ]);
  });

  it("kapısız yazma rotası YOK (fail-closed keşif): her yazma rotası VIEWER'ı reddeden bir kapı taşır", () => {
    expect(WRITE_ROUTES.filter((r) => r.denyGuard === 'none').map((r) => `${r.ctrl}.${r.handler}`)).toEqual([]);
  });

  describe('statik: guard zinciri', () => {
    it.each(CLASS_GUARDED.map((c) => [c.name, c] as const))('%s sınıf düzeyinde ViewerWriteDenyGuard taşır', (_n, ctrl) => {
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? [];
      expect(guards).toContain(ViewerWriteDenyGuard);
    });
    it('CaseStatusController.changeStatus metot düzeyinde JwtAuthGuard + ViewerWriteDenyGuard taşır', () => {
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, CaseStatusController.prototype.changeStatus) ?? [];
      expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, ViewerWriteDenyGuard]));
    });
    it.each(METHOD_GUARDED.map(([c, h]) => [`${c.name}.${h}`, c, h] as const))('%s metot düzeyinde ViewerWriteDenyGuard taşır (R02)', (_n, ctrl, h) => {
      const handler = (ctrl.prototype as Record<string, unknown>)[h];
      expect(typeof handler).toBe('function');
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, handler as object) ?? [];
      expect(guards).toContain(ViewerWriteDenyGuard);
    });
    it.each(F01_TEMPLATE_WRITE)('ClientNotificationController.%s ölçülmüş F01 kapısını taşır; ikinci VIEWER kapısı TAKILMAZ (kod sözleşmesi korunur)', (h) => {
      const handler = (ClientNotificationController.prototype as unknown as Record<string, unknown>)[h];
      expect(typeof handler).toBe('function');
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, handler as object) ?? [];
      expect(guards).toContain(OfficeF01AuthorizationGuard);
      expect(guards).not.toContain(ViewerWriteDenyGuard);
    });
    it('NotificationDispatchController sınıf düzeyinde TEK guard taşır (karakterizasyon sözleşmesi DEĞİŞMEZ)', () => {
      expect(((Reflect.getMetadata(GUARDS_METADATA, NotificationDispatchController) as unknown[] | undefined) ?? [])).toHaveLength(1);
    });
    it.each(['approveDocument', 'rejectDocument'])('PortalController.%s (yönetici belge kararı) JwtAuthGuard + ViewerWriteDenyGuard taşır', (h) => {
      const handler = (PortalController.prototype as unknown as Record<string, unknown>)[h];
      expect(typeof handler).toBe('function');
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, handler as object) ?? [];
      expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, ViewerWriteDenyGuard]));
    });
  });

  describe('VIEWER → 403 (ret kodu taşıdığı kapıdan), servis / adaptör çağrısı 0', () => {
    const EXPECTED_CODE: Record<'viewer' | 'f01', string> = { viewer: VIEWER_WRITE_DENIED, f01: 'OFFICE_WRITE_DENIED_VIEWER' };
    it.each(WRITE_ROUTES.map((r) => [`${RequestMethod[r.method]} ${r.url} (${r.ctrl}.${r.handler}) [${r.denyGuard}]`, r] as const))('%s', async (_n, r) => {
      const res = await call(r, 'viewer');
      expect(res.status).toBe(403);
      if (r.denyGuard === 'admin') expect(String(res.body?.message ?? '')).toContain('ADMIN');
      else expect(res.body?.code).toBe(EXPECTED_CODE[r.denyGuard as 'viewer' | 'f01']);
      expect(serviceCalls).toEqual([]);
    });
  });

  describe('USER → guard geçer (403 değil); okuma ve saf POST VIEWER için açık', () => {
    // "VIEWER guard'ı tarafından engellenmedi" sözleşmesi: 401 değil ve VIEWER_WRITE_DENIED değil. Rotanın kendi
    // mevcut kapıları (ör. run-now'da elevated eşiği → USER için 403 ELEVATED_DENIED) bu spec'in konusu değildir.
    const notBlockedByViewerGuard = (res: request.Response) => {
      expect(res.status).not.toBe(401);
      expect(res.body?.code).not.toBe(VIEWER_WRITE_DENIED);
    };
    it.each(WRITE_ROUTES.map((r) => [`${RequestMethod[r.method]} ${r.url}`, r] as const))('USER %s', async (_n, r) => {
      notBlockedByViewerGuard(await call(r, 'user'));
    });
    it.each(GET_ROUTES.map((r) => [`GET ${r.url}`, r] as const))('VIEWER okuma %s → engellenmez', async (_n, r) => {
      notBlockedByViewerGuard(await call(r, 'viewer'));
    });
    it.each(READ_ONLY_POSTS.map((r) => [`POST ${r.url}`, r] as const))('VIEWER saf POST %s → engellenmez (AllowViewerReadOnlyPost)', async (_n, r) => {
      notBlockedByViewerGuard(await call(r, 'viewer'));
    });
    it('JWT yoksa 401 (guard zinciri gerçek)', async () => {
      const r = WRITE_ROUTES[0];
      const res = await request(app.getHttpServer())[VERB[r.method]](r.url).send({});
      expect(res.status).toBe(401);
    });
  });
});
