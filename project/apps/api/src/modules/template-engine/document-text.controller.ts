import { Body, Controller, Get, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScopeGuard } from '../case/case-view-scope.guard';
import type { TextDecision } from './document-text-approval';
import { DocumentTextApprovalService } from './document-text-approval.service';
import { TemplateEngineService } from './template-engine.service';

class TextDecisionDto {
  @IsString()
  @MaxLength(40)
  surum: string;

  /** Ekranda görülen metnin özeti; metin bu arada değiştiyse karar yazılmaz. */
  @IsString()
  @MaxLength(128)
  ozet: string;

  @IsIn(['ONAY', 'GERI_ALMA'])
  karar: TextDecision;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  not?: string;
}

class PreviewQueryDto {
  @IsOptional()
  @IsIn(['takip-talebi', 'odeme-emri', 'icra-emri'])
  type?: 'takip-talebi' | 'odeme-emri' | 'icra-emri';

  @IsOptional()
  @IsIn(['pdf', 'docx'])
  format?: 'pdf' | 'docx';
}

const MIME = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } as const;

/** Belge metinlerinin onayı ve onay bekleyen metnin dosyadaki ön izlemesi. */
@Controller()
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class DocumentTextController {
  constructor(
    private readonly approvals: DocumentTextApprovalService,
    private readonly templateEngine: TemplateEngineService,
  ) {}

  /// <remarks>Çağrıldığı yerler: web Ayarlar > Belge Metinleri.</remarks>
  @Get('document-texts')
  list(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string) {
    return this.approvals.list(tenantId, userId);
  }

  /// <remarks>Çağrıldığı yerler: web Ayarlar > Belge Metinleri.</remarks>
  @Post('document-texts/:anahtar/karar')
  decide(@Param('anahtar') key: string, @CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string, @Body() dto: TextDecisionDto) {
    return this.approvals.decide(tenantId, userId, key, dto);
  }

  /** Filigranlı taslak; yalnız PDF ve Word. Belge ya da hesap kaydı oluşmaz. */
  /// <remarks>Çağrıldığı yerler: web CaseOutputDisputeCard (dosya sayfası).</remarks>
  @UseGuards(CaseViewScopeGuard)
  @Get('template-engine/case/:caseId/onay-taslagi')
  async preview(
    @Param('caseId') caseId: string,
    @Query() { type = 'takip-talebi', format = 'pdf' }: PreviewQueryDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.templateEngine.generateApprovalPreview(caseId, type, format, tenantId, userId);
    res.setHeader('Content-Type', MIME[format]);
    res.setHeader('Content-Disposition', `attachment; filename="ONAY-BEKLEYEN-TASLAK-${type}-${caseId.replace(/[^\w-]/g, '')}.${format}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(file);
  }
}
