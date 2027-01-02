import { Module } from '@nestjs/common';
import { CostPackageService } from './cost-package.service';
import { CostPackageController } from './cost-package.controller';
import { PrismaModule } from '@/prisma/prisma.module';
import { ExpenseCalculatorService } from '../expense-request/expense-calculator.service';
import { TariffModule } from '../tariff/tariff.module';
import { AuditModule } from '../audit/audit.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';

@Module({
  imports: [AuditModule, CaseViewScopeModule, PrismaModule, TariffModule],
  controllers: [CostPackageController],
  providers: [CostPackageService, ExpenseCalculatorService],
  exports: [CostPackageService],
})
export class CostPackageModule {}
