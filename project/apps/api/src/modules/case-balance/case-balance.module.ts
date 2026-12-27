import { Module } from '@nestjs/common';
import { AdvanceCorrectionService } from './advance-correction.service';
import { BalanceLedgerOwnerService } from './balance-ledger-owner.service';
import { CaseBalanceService } from './case-balance.service';
import { CaseBalanceController } from './case-balance.controller';
import { CaseReceiptController } from './case-receipt.controller';
import { CaseReceiptService } from './case-receipt.service';
import { UnownedExpenseController } from './unowned-expense.controller';
import { UnownedExpenseService } from './unowned-expense.service';
import { PrismaModule } from '@/prisma/prisma.module';
// F02 P3-D3: dosya alt kaynağı okuma kapısı (CaseViewScopeGuard → CaseViewScopeService).
import { CaseViewScopeModule } from '@/modules/case/case-view-scope.module';
import { OfficeApprovalModule } from '../office-approval/office-approval.module';
import { WorkScopePermissionModule } from '../work-scope-permission/work-scope-permission.module';
import { AccountingJournalWriterService } from '../accounting-journal';
// C1-B05-B: typed EXPENSE_ACTUAL posting → QUEUED delivery-intent + commit-sonrası dispatch.
// ClientNotificationModule bu modülü import ETMEZ (döngü yok; doğrulandı).
import { ClientNotificationModule } from '@/modules/client-notification/client-notification.module';

@Module({
  imports: [PrismaModule, ClientNotificationModule, CaseViewScopeModule, OfficeApprovalModule, WorkScopePermissionModule],
  controllers: [CaseBalanceController, CaseReceiptController, UnownedExpenseController],
  providers: [CaseBalanceService, BalanceLedgerOwnerService, AdvanceCorrectionService, CaseReceiptService, UnownedExpenseService, AccountingJournalWriterService],
  exports: [CaseBalanceService],
})
export class CaseBalanceModule {}
