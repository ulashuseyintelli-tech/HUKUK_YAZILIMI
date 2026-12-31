import { Module, forwardRef } from "@nestjs/common";
import { CaseService } from "./case.service";
import { CaseController } from "./case.controller";
import { CasePaymentPreviewController } from "./case-payment-preview.controller";
import { OcrModule } from "../ocr/ocr.module";
import { AddressDiscoveryModule } from "../address-discovery/address-discovery.module";
import { InterestEngineModule } from "../interest-engine/interest-engine.module";
import { ExpenseRequestModule } from "../expense-request/expense-request.module";
import { DomainEventIngestModule } from "../icrabot/domain-event-ingest";
import { CollectionModule } from "../collection/collection.module";
// RFA-016: inline taraf oluşturmayı guard'lı servislere devretmek için (duplicate bypass kapatma).
import { ClientModule } from "../client/client.module";
import { LawyerModule } from "../lawyer/lawyer.module";
import { DebtorModule } from "../debtor/debtor.module";
import { ResponsibleCandidatesService } from "./responsible-candidates.service";
import { TemporalResponsibilityService } from "./temporal-responsibility.service";
import { ResponsibilityHistoryService } from "./responsibility-history.service";
import { LegalResponsibleLawyerService } from "./legal-responsible-lawyer.service";
import { CasePaymentPreviewService } from "./case-payment-preview.service";
// WP-4d-1: warn-only diagnostic audit (PERMISSION_WOULD_DENY) için.
import { PermissionDiagnosticsModule } from "../permission-diagnostics/permission-diagnostics.module";
import { ClaimItemModule } from "../claim-item/claim-item.module";
import { FeeEngineModule } from "../fee-engine/fee-engine.module";
// Ödeme önizlemesi: kayıt yolundaki dağıtım planı (SummaryEngineService.planPaymentAllocation; salt okuma).
import { SummaryEngineModule } from "../summary-engine/summary-engine.module";
import { OfficeApprovalModule } from "../office-approval/office-approval.module";
// F02 P3-D1 / P3-D2: dosya görünüm kapsamı — tek uygulama noktası CaseViewScopeService (`office.cases.view_all`).
import { WorkScopePermissionModule } from "../work-scope-permission/work-scope-permission.module";
import { CaseViewScopeModule } from "./case-view-scope.module";
// Açılış kalem beyanları: sorumluluk seçimi talebi mevcut seçim servisiyle açılır (ClaimLiabilityModule CaseModule'ü
// içe aktarmaz → döngü yok).
import { ClaimLiabilityModule } from "../claim-liability/claim-liability.module";
import { CaseOpeningClaimRequestsService } from "./case-opening-claim-requests.service";
// Due ekleme onayı (owner kararı 19.11.2026): onay yürütme işleyicisinin onay altyapısına tek kaydı.
import { CaseDueApprovalHandlerService } from "./case-due-approval-handler.service";

@Module({
  imports: [
    OcrModule,
    PermissionDiagnosticsModule,
    forwardRef(() => AddressDiscoveryModule),
    forwardRef(() => InterestEngineModule),
    forwardRef(() => ExpenseRequestModule),
    DomainEventIngestModule,
    // G3d: tahsilat create/cancel tek otorite (CollectionService).
    CollectionModule,
    // RFA-016: case.create artık inline tx.client/lawyer/debtor.create YAPMAZ; bu servislerin
    // guard'lı create'ini çağırır (modüller CaseModule'ü import etmez → circular yok).
    ClientModule,
    LawyerModule,
    DebtorModule,
    ClaimItemModule,
    FeeEngineModule,
    SummaryEngineModule,
    // K2: dosya avukatı/personel yetki verme kapısı (F01 yazma kuralı) — OfficeApprovalService.
    OfficeApprovalModule,
    CaseViewScopeModule,
    WorkScopePermissionModule,
    ClaimLiabilityModule,
  ],
  controllers: [CaseController, CasePaymentPreviewController],
  providers: [CaseService, CasePaymentPreviewService, ResponsibleCandidatesService, TemporalResponsibilityService, ResponsibilityHistoryService, LegalResponsibleLawyerService, CaseOpeningClaimRequestsService, CaseDueApprovalHandlerService],
  exports: [CaseService, ResponsibleCandidatesService, TemporalResponsibilityService, ResponsibilityHistoryService],
})
export class CaseModule {}
