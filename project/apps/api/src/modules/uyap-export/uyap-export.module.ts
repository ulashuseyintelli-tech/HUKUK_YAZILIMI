import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';
import { TemplateEngineModule } from '../template-engine/template-engine.module'; // S19: takip talebi ile faiz karşılaştırması
import { InterestEngineModule } from '../interest-engine/interest-engine.module';
import { UyapExportController } from './uyap-export.controller';
import { UyapExportService } from './uyap-export.service';
import { UyapXmlBuilderService } from './uyap-xml-builder.service';
import { UyapCaseMapperService } from './uyap-case-mapper.service';
import { UyapDocumentService } from './uyap-document.service';

@Module({
  imports: [PrismaModule, TemplateEngineModule, CaseViewScopeModule, InterestEngineModule], // K-EK-09: dosya görünüm kapsamı kapısı; faiz oranı kapısı
  controllers: [UyapExportController],
  providers: [
    UyapExportService,
    UyapXmlBuilderService,
    UyapCaseMapperService,
    UyapDocumentService,
  ],
  exports: [UyapExportService],
})
export class UyapExportModule {}
