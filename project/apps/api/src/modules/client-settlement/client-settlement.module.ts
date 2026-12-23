import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { V28EngineModule } from '../icrabot/v28-engine/v28-engine.module';
import { OfficeApprovalModule } from '../office-approval/office-approval.module';
import { AuditModule } from '../audit/audit.module';
import { AccountingJournalWriterService } from '../accounting-journal';
import { AccountingJournalTrialBalanceModule } from '../accounting-journal/accounting-journal-trial-balance.module';
import { CollectionDispositionService } from './collection-disposition.service';
import { PaymentReceivedRegistrar } from './payment-received.registrar';
import { CollectionReversalService } from './collection-reversal.service';
import { PaymentReversedRegistrar } from './payment-reversed.registrar';
import { DispositionPostingService } from './disposition-posting.service';
import { ClientFinancialDisclosureCommandService } from './client-financial-disclosure-command.service';
import { ClientFinancialDisclosureOfficeCommandController } from './client-financial-disclosure-office-command.controller';
import { ClientFinancialDisclosureModule } from '../client-financial-disclosure/client-financial-disclosure.module';
import { DistributionRecommendationService } from './distribution-recommendation.service';
import { DispositionController } from './disposition.controller';
import { ClientPayoutService } from './client-payout.service';
import { ClientPayoutController } from './client-payout.controller';
import { ClientAccountingJournalMovementsReaderService } from './client-accounting-journal-movements-reader.service';
import { ClientAccountingJournalSummaryReaderService } from './client-accounting-journal-summary-reader.service';
import { ClientAccountingMovementsReadService } from './client-accounting-movements-read.service';
import { ClientAccountingSummaryReadService } from './client-accounting-summary-read.service';
import { ClientAccountingSummaryShadowReportService } from './client-accounting-summary-shadow-report.service';
import { ClientSettlementReadService } from './client-settlement-read.service';
import { ClientAccountingController } from './client-accounting.controller';
import { ClientOffsetService } from './client-offset.service';
import { ClientOffsetController } from './client-offset.controller';
import { ClientPayoutManualReversalController } from './client-payout-manual-reversal.controller';
import { ClientPayoutManualReversalReadService } from './client-payout-manual-reversal-read.service';
import { ClientPayoutManualReversalService } from './client-payout-manual-reversal.service';
import { FinanceApprovalIntentBuilder } from './finance-approval-intent.builder';
import { FinanceRiskEngine } from './finance-risk.engine';
import { CaseFeeAgreementService } from './case-fee-agreement.service';
import { CaseFeeAgreementController } from './case-fee-agreement.controller';
import { CaseViewScopeModule } from '../case/case-view-scope.module';
import { WorkScopePermissionModule } from '../work-scope-permission/work-scope-permission.module';
import { ClientNotificationModule } from '../client-notification/client-notification.module';

/**
 * TM3 M1/M2/M3/M1R - Muvekkil Settlement Bridge (Claude domaini).
 * M1:  PAYMENT_RECEIVED outbox event'i -> CollectionDisposition draft (handler registration; D2).
 * M2:  disposition posting (kullanici onayi -> POSTED). ClientStatementLine yazimi M2'de DEGIL -
 *      ClientStatement.collect() POSTED disposition line'larini okur (model A).
 * M3:  ClientPayout (CLIENT_PAYABLE settlement -> CLIENT_PAYOUT_SENT). LEDGER DEGIL; BalanceLedger'a yazmaz (D1).
 * M1R: PAYMENT_REVERSED outbox event'i -> aktif (HELD) disposition'i REVERSED yapar / POSTED'i
 *      manuel-reversal-required olarak consume eder (ayri exact key; M1 handler'ina dokunmaz).
 */
@Module({
  imports: [PrismaModule, V28EngineModule, OfficeApprovalModule, AuditModule, AccountingJournalTrialBalanceModule, ClientFinancialDisclosureModule, CaseViewScopeModule, WorkScopePermissionModule, ClientNotificationModule], // F02 P3-D3b-2: CaseObjectViewScopeGuard servisi (yoksa kapı 403 ile kapanır); K-EK-22: mahsupta masraf görünüm kapsamı
  controllers: [
    DispositionController,
    ClientPayoutController,
    ClientAccountingController,
    ClientOffsetController,
    ClientPayoutManualReversalController,
    CaseFeeAgreementController,
    // PR-1.2: X1 ofis yuzeyinin komut ucu (okuma controller'i FD modulunde; dairesel bagimlilik olmasin diye burada).
    ClientFinancialDisclosureOfficeCommandController,
  ],
  providers: [
    CollectionDispositionService,
    PaymentReceivedRegistrar,
    CollectionReversalService,
    PaymentReversedRegistrar,
    DispositionPostingService,
    ClientFinancialDisclosureCommandService,
    DistributionRecommendationService,
    FinanceRiskEngine,
    FinanceApprovalIntentBuilder,
    AccountingJournalWriterService,
    ClientPayoutService,
    ClientSettlementReadService,
    ClientAccountingJournalMovementsReaderService,
    ClientAccountingJournalSummaryReaderService,
    ClientAccountingMovementsReadService,
    ClientAccountingSummaryReadService,
    ClientAccountingSummaryShadowReportService,
    ClientOffsetService,
    ClientPayoutManualReversalService,
    ClientPayoutManualReversalReadService,
    CaseFeeAgreementService,
  ],
  // FAZ-1b: ClientSettlementReadService export â†’ expense-request modÃ¼lÃ¼ (UYAP gate) computeExpenseRemaining'i kullanÄ±r.
  // FAZ-2: CaseFeeAgreementService export â†’ PR-3 distribution-recommendation entegrasyonu tÃ¼ketecek (ÅŸimdilik dormant).
  exports: [
    CollectionDispositionService,
    CollectionReversalService,
    ClientSettlementReadService,
    ClientAccountingSummaryShadowReportService,
    CaseFeeAgreementService,
  ],
})
export class ClientSettlementModule {}