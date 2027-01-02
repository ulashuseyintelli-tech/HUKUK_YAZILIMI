import {
  BadRequestException,
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  Res,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from '@/modules/auth/guards/jwt-auth.guard';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { CaseViewScoped, CaseViewScopedBy } from '../case/case-view-scope.guard';
import { ILAMSIZ_WITH_ILAM_RECORD, ILAMSIZ_WITH_ILAM_RECORD_MESSAGE } from '../template-engine/case-output-boundary';
import { PATH_WARNING_HEADER, PathWarningInterceptor } from '../template-engine/path-warning.interceptor';
import { UyapExportService } from './uyap-export.service';
import { ExportSingleCaseDto, ExportBatchCasesDto } from './dto/uyap-export.dto';

interface AuthUser {
  id: string;
  tenantId: string;
  email: string;
}

/**
 * K-EK-09 (owner 23.12.2026): dışa aktarım kimliği belirlenebilir dosya verisi (müvekkil / borçlu kimliği, alacak) üretir; her uç
 * dosya görünüm kapsamına bağlıdır. Kapsam dışı dosya var olmayanla aynı 404'ü alır; bayrak kapalıyken davranış değişmez.
 */
@Controller('uyap-export')
@UseGuards(JwtAuthGuard)
export class UyapExportController {
  constructor(private readonly uyapExportService: UyapExportService) {}

  /**
   * Tek dosya XML export
   * POST /uyap-export/single
   */
  @Post('single')
  @CaseViewScopedBy('body')
  async exportSingle(
    @Body() dto: ExportSingleCaseDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.uyapExportService.exportSingleCase(
      dto.caseId,
      user.tenantId,
      dto.includeDocuments,
      user.id,
    );
  }

  /**
   * Tek dosya XML download
   * GET /uyap-export/download/:caseId
   */
  @UseInterceptors(PathWarningInterceptor)
  @Get('download/:caseId')
  @CaseViewScoped()
  async downloadSingle(
    @Param('caseId') caseId: string,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    const result = await this.uyapExportService.exportSingleCase(
      caseId,
      user.tenantId,
      false,
      user.id,
    );

    if (!result.success || !result.xml) {
      // K-3: hata metni `message` alanında (web istemcisi bu alanı kullanıcıya gösterir).
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        code: result.code,
        reason: result.reason,
        errors: result.errors,
        message: `UYAP dosyası oluşturulamadı: ${(result.errors ?? []).join(' · ') || 'bilinmeyen hata'}`,
      });
    }

    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
    res.send(result.xml);
  }

  /**
   * Toplu dosya XML export
   * POST /uyap-export/batch
   */
  @Post('batch')
  async exportBatch(
    @Body() dto: ExportBatchCasesDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.uyapExportService.exportBatchCases(
      dto.caseIds,
      user.tenantId,
      dto.batchName,
      dto.includeDocuments,
      user.id,
    );
  }

  /**
   * Toplu dosya XML download
   * POST /uyap-export/batch/download
   */
  @Post('batch/download')
  async downloadBatch(
    @Body() dto: ExportBatchCasesDto,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    const result = await this.uyapExportService.exportBatchCases(
      dto.caseIds,
      user.tenantId,
      dto.batchName,
      dto.includeDocuments,
      user.id,
      true,
    );

    // Hangi dosya olduğunu JSON uç (POST /uyap-export/batch) `warnings` ile söyler
    if (result.warnings?.some((warning) => warning.endsWith(ILAMSIZ_WITH_ILAM_RECORD_MESSAGE))) res.setHeader(PATH_WARNING_HEADER, ILAMSIZ_WITH_ILAM_RECORD);

    // K-3 (owner 22.11.2026): indirme yolunda seçilen dosyalardan biri bile doğrulamadan geçmezse HİÇBİR dosya
    // indirilmez; eski davranış hatalı dosyayı sessizce atlayıp kalanları indiriyordu (hata kullanıcıya ulaşmıyordu).
    if (!result.success || !result.xml || (result.errors?.length ?? 0) > 0) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        code: result.code,
        reason: result.reason,
        errors: result.errors,
        message: `UYAP dosyası oluşturulamadı, hiçbir dosya indirilmedi: ${(result.errors ?? []).join(' · ') || 'bilinmeyen hata'}`,
      });
    }

    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
    res.send(result.xml);
  }

  /**
   * Dosya export validasyonu
   * GET /uyap-export/validate/:caseId
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.validateCase() → GET /uyap-export/validate/:caseId (UYAP export ön doğrulama)
  /// </remarks>
  @Get('validate/:caseId')
  @CaseViewScoped()
  async validateCase(
    @Param('caseId') caseId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.uyapExportService.validateCaseForExport(caseId, user.tenantId, user.id);
  }

  /**
   * Export edilebilir dosyaları listele
   * GET /uyap-export/exportable
   */
  @Get('exportable')
  async getExportableCases(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
  ) {
    // `1e3` ya da `10x` gibi değer sessizce başka sayı sayılmaz
    if (limit && !(/^\d{1,4}$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 1000)) throw new BadRequestException('limit 1 ile 1000 arasında tam sayı olmalıdır');
    return this.uyapExportService.getExportableCases(
      user.tenantId,
      limit ? Number(limit) : 100,
      user.id,
    );
  }
}
