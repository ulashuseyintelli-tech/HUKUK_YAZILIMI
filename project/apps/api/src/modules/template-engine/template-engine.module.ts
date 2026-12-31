import { Module } from '@nestjs/common';
import { TemplateEngineService } from './template-engine.service';
import { TemplateEngineController } from './template-engine.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { TakipUyapDisputeController } from './takip-uyap-dispute.controller';
import { TakipUyapDisputeService } from './takip-uyap-dispute.service';
import { DocumentTextApprovalService } from './document-text-approval.service';
import { DocumentTextController } from './document-text.controller';
import { DraftClientIdentityService } from './draft-client-identity.service';
import { InterestEngineModule } from '../interest-engine/interest-engine.module';
// F02 P3-D2: dosya görünüm kapsamı kapısı + artefakt → dosya eşleşmesi (CaseViewScopeService).
import { CaseViewScopeModule } from '../case/case-view-scope.module';

@Module({
  imports: [PrismaModule, InterestEngineModule, CaseViewScopeModule, AuditModule],
  controllers: [TemplateEngineController, TakipUyapDisputeController, DocumentTextController],
  providers: [TemplateEngineService, DraftClientIdentityService, TakipUyapDisputeService, DocumentTextApprovalService],
  exports: [TemplateEngineService, TakipUyapDisputeService],
})
export class TemplateEngineModule {}
