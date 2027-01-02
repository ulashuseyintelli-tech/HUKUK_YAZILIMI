import { Module } from "@nestjs/common";
import { CollectionController } from "./collection.controller";
import { CollectionService } from "./collection.service";
import { PrismaModule } from "../../prisma/prisma.module";
import { DomainEventIngestModule } from "../icrabot/domain-event-ingest";
import { SummaryEngineModule } from "../summary-engine/summary-engine.module";
import { CaseDebtorLifecycleGuardModule } from "../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.module";
import { AccountingJournalWriterService } from "../accounting-journal";
import { OfficeApprovalModule } from "../office-approval/office-approval.module";
import { PermissionDiagnosticsModule } from "../permission-diagnostics/permission-diagnostics.module";
import { ReceiptObjectScopeAuthorizationService } from "./receipt-object-scope-authorization.service";
import { CaseViewScopeModule } from "../case/case-view-scope.module";
import { InterestEngineModule } from "../interest-engine/interest-engine.module";

@Module({
  // G3a: SummaryEngineModule → CollectionService kanonik ledger forward write için.
  imports: [
    CaseViewScopeModule, // F02 P3 tarama S1: dosya kapısı
    PrismaModule,
    DomainEventIngestModule,
    SummaryEngineModule,
    CaseDebtorLifecycleGuardModule,
    OfficeApprovalModule,
    PermissionDiagnosticsModule,
    InterestEngineModule, // kapak hesabı: kalan borç motordan
  ],
  controllers: [CollectionController],
  providers: [CollectionService, AccountingJournalWriterService, ReceiptObjectScopeAuthorizationService],
  exports: [CollectionService, ReceiptObjectScopeAuthorizationService],
})
export class CollectionModule {}
