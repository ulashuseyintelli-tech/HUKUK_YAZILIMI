import { Module, forwardRef } from '@nestjs/common';
import { ExpenseRequestController } from './expense-request.controller';
import { ExpenseRequestService } from './expense-request.service';
import { ExpenseCalculatorService } from './expense-calculator.service';
import { ExpenseGateService } from './expense-gate.service';
import { ExpenseNotificationService } from './expense-notification.service';
import { ExpenseViewService } from './expense-view.service';
import { ExpensePaymentReversalContractService } from './expense-payment-reversal-contract.service';
import { ExpensePaymentCorrectionApprovalHandler } from './expense-payment-correction-approval-handler.service';
import { UnownedExpenseTransferController } from './unowned-expense-transfer.controller';
import { UnownedExpenseTransferService } from './unowned-expense-transfer.service';
import { PrismaModule } from '@/prisma/prisma.module';
import { CaseBalanceModule } from '@/modules/case-balance/case-balance.module';
import { TariffModule } from '@/modules/tariff/tariff.module';
import { NotificationModule } from '@/modules/notification/notification.module';
import { ClientNotificationModule } from '@/modules/client-notification/client-notification.module';
import { OfficeModule } from '@/modules/office/office.module';
import { ClientSettlementModule } from '@/modules/client-settlement/client-settlement.module';
import { PolicyEngineModule } from '@/modules/policy-engine/policy-engine.module';
import { WorkScopePermissionModule } from '@/modules/work-scope-permission/work-scope-permission.module';
import { OfficeApprovalModule } from '@/modules/office-approval/office-approval.module';
import { CaseViewScopeModule } from '@/modules/case/case-view-scope.module';
import { InterestEngineModule } from '@/modules/interest-engine/interest-engine.module';
import { TaskModule } from '@/modules/task/task.module';

@Module({
  imports: [PrismaModule, forwardRef(() => CaseBalanceModule), TariffModule, NotificationModule, ClientNotificationModule, OfficeModule, ClientSettlementModule, PolicyEngineModule, WorkScopePermissionModule, OfficeApprovalModule, CaseViewScopeModule, TaskModule, InterestEngineModule],
  controllers: [ExpenseRequestController, UnownedExpenseTransferController],
  providers: [ExpenseRequestService, ExpenseCalculatorService, ExpenseGateService, ExpenseNotificationService, ExpenseViewService, ExpensePaymentReversalContractService, ExpensePaymentCorrectionApprovalHandler, UnownedExpenseTransferService],
  exports: [ExpenseRequestService, ExpenseCalculatorService, ExpenseGateService, ExpenseNotificationService, ExpenseViewService, ExpensePaymentReversalContractService],
})
export class ExpenseRequestModule {}
