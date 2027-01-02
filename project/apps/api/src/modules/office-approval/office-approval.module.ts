// P4-1/P4-4 — OfficeApprovalModule (kurumsal Approval Engine).
// AuditService global modülden (AuditModule @Global) gelir → ek import gerekmez. PrismaModule import edilir.
// P4-4: OfficeApprovalController eklendi → Inbox/Approve API route'ları (decision-only; execution P4-5).
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { OfficeApprovalService } from './office-approval.service';
import { OfficeApprovalDomainSyncService } from './office-approval-domain-sync.service';
import { OfficeApprovalShadowService } from './office-approval-shadow.service';
import { ApprovalDelegationController } from './approval-delegation.controller';
import { ApprovalDelegationManagementService } from './approval-delegation-management.service';
import { OfficeApprovalController } from './office-approval.controller';
import { PayoutApprovalPolicy } from './client-payout-approval.policy';
import { ClientFinancialDisclosureApprovalPolicy } from './client-financial-disclosure-approval.policy';
import { PrismaModule } from '../../prisma/prisma.module';
import { DomainEventIngestModule } from '../icrabot/domain-event-ingest';
import { AccountingJournalWriterService } from '../accounting-journal/accounting-journal.writer';
import { AuditModule } from '../audit/audit.module';
import { OfficeF01AuthorizationGuard } from './office-f01-authorization.guard';
import { OfficeApprovalDisplayContextService } from './office-approval-display-context.service';
import { ErrorLogModule } from '../error-log/error-log.module';
import { InterestEngineModule } from '../interest-engine/interest-engine.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';

@Module({
  // P4-2: OfficeApprovalShadowService (CHANGE_STATUS shadow; ConfigService global, PrismaModule import, AuditService @Global).
  // Onay Kutusu görünüm bağlamı: dosya görme kapsamı (F02 P3) yalnız okuma için içe aktarılır (CaseModule DEĞİL; döngü yok).
  imports: [PrismaModule, DomainEventIngestModule, AuditModule, ConfigModule, CaseViewScopeModule, InterestEngineModule, ErrorLogModule],
  controllers: [OfficeApprovalController, ApprovalDelegationController],
  providers: [
    ApprovalDelegationManagementService,
    OfficeApprovalService,
    OfficeApprovalShadowService,
    OfficeApprovalDomainSyncService,
    PayoutApprovalPolicy,
    // CLIENT-P2-U03-TRACK-B-I03 — CLIENT_FINANCIAL_DISCLOSURE_APPROVE izole yeterlilik politikası.
    ClientFinancialDisclosureApprovalPolicy,
    AccountingJournalWriterService,
    OfficeF01AuthorizationGuard,
    OfficeApprovalDisplayContextService,
  ],
  // PAYOUT-APPROVAL-2: PayoutApprovalPolicy export → ClientSettlementModule (zaten bu modülü import ediyor)
  // ClientPayoutService.finalize()'da izole re-check için kullanır.
  exports: [OfficeApprovalService, OfficeApprovalShadowService, OfficeApprovalDomainSyncService, PayoutApprovalPolicy, ClientFinancialDisclosureApprovalPolicy, OfficeF01AuthorizationGuard],
})
export class OfficeApprovalModule {}
