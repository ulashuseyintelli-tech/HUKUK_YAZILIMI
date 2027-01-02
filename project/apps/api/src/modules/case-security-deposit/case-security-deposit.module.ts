import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';
import { CaseSecurityDepositController } from './case-security-deposit.controller';
import { CaseSecurityDepositService } from './case-security-deposit.service';

@Module({
  imports: [PrismaModule, AuditModule, CaseViewScopeModule],
  controllers: [CaseSecurityDepositController],
  providers: [CaseSecurityDepositService],
})
export class CaseSecurityDepositModule {}
