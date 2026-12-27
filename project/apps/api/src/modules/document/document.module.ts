import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { DocumentService } from "./document.service";
import { DocumentController } from "./document.controller";
import { TemplateService } from "./template.service";
import { DocumentTemplateService } from "./document-template.service";
// F02 P3-D2: dosya görünüm kapsamı kapısı (CaseViewScopeGuard → CaseViewScopeService).
import { TemplateEngineModule } from "../template-engine/template-engine.module"; // soru 23-A: takip talebi / UYAP farkı kapısı
import { CaseViewScopeModule } from "../case/case-view-scope.module";
import { InterestEngineModule } from "../interest-engine/interest-engine.module";

@Module({
  imports: [PrismaModule, CaseViewScopeModule, TemplateEngineModule, InterestEngineModule],
  controllers: [DocumentController],
  providers: [DocumentService, TemplateService, DocumentTemplateService],
  exports: [DocumentService, DocumentTemplateService],
})
export class DocumentModule {}
