import { Module } from '@nestjs/common';
import { CaseInstrumentController } from './case-instrument.controller';
import { CaseInstrumentService } from './case-instrument.service';
import { CheckPresentmentApprovalHandlerService } from './check-presentment-approval-handler.service';
import { OfficeApprovalModule } from '../office-approval/office-approval.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';

@Module({
  imports: [PrismaModule, CaseViewScopeModule, OfficeApprovalModule], // F02 P3-D3b-1: CaseViewScopeGuard servisi (yoksa kapı 403 ile kapanır)
  controllers: [CaseInstrumentController],
  providers: [CaseInstrumentService, CheckPresentmentApprovalHandlerService],
  exports: [CaseInstrumentService],
})
export class CaseInstrumentModule {}
