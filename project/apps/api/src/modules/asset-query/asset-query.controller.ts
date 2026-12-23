import { F03ReadGuard } from '../../common/f03-read.guard';
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Request,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { AssetQueryService } from './asset-query.service';
import { RunAssetQueriesDTO, UpdateAssetQueryResultDTO } from './dto/asset-query.dto';

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER mal varlığı sorgusu çalıştıramaz / sonuç yazamaz / iptal edemez (4 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('asset-queries')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, F03ReadGuard)
export class AssetQueryController {
  constructor(private readonly assetQueryService: AssetQueryService) {}

  // ==================== RUN QUERIES ====================

  /**
   * POST /asset-queries/debtor/:caseDebtorId/run
   * Start asset queries for a debtor
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post('debtor/:caseDebtorId/run')
  async runQueries(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
    @Body() dto: RunAssetQueriesDTO
  ) {
    return this.assetQueryService.runQueries(
      req.user.tenantId,
      caseDebtorId,
      req.user.id, // JwtStrategy kullanıcı satırını verir; `userId` alanı yoktur (Y-45)
      dto
    );
  }

  // ==================== GET QUERIES ====================

  /**
   * GET /asset-queries/debtor/:caseDebtorId
   * Get all asset queries for a debtor
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get('debtor/:caseDebtorId')
  async getQueriesForDebtor(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string
  ) {
    return this.assetQueryService.getQueriesForDebtor(
      req.user.tenantId,
      caseDebtorId
    );
  }

  /**
   * GET /asset-queries/:queryId
   * Get a single query by ID
   */
  @CaseViewScopedByObject('assetQuery', 'queryId') // F02 P3 tarama S4: dosya, sorgunun dosya borçlusundan çözülür
  @Get(':queryId')
  async getQueryById(
    @Request() req: any,
    @Param('queryId') queryId: string
  ) {
    return this.assetQueryService.getQueryById(req.user.tenantId, queryId);
  }

  // ==================== UPDATE QUERY ====================

  /**
   * PUT /asset-queries/:queryId/result
   * Update query result (typically called by background job)
   */
  @CaseViewScopedByObject('assetQuery', 'queryId') // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Put(':queryId/result')
  async updateQueryResult(
    @Request() req: any,
    @Param('queryId') queryId: string,
    @Body() dto: UpdateAssetQueryResultDTO
  ) {
    return this.assetQueryService.updateQueryResult(
      req.user.tenantId,
      queryId,
      dto
    );
  }

  /**
   * PUT /asset-queries/:queryId/processing
   * Mark query as processing
   */
  @CaseViewScopedByObject('assetQuery', 'queryId') // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Put(':queryId/processing')
  async markAsProcessing(
    @Request() req: any,
    @Param('queryId') queryId: string
  ) {
    await this.assetQueryService.markAsProcessing(req.user.tenantId, queryId);
    return { success: true };
  }

  /**
   * DELETE /asset-queries/:queryId
   * Cancel a queued query
   */
  @CaseViewScopedByObject('assetQuery', 'queryId') // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Delete(':queryId')
  async cancelQuery(
    @Request() req: any,
    @Param('queryId') queryId: string
  ) {
    await this.assetQueryService.cancelQuery(req.user.tenantId, queryId);
    return { success: true };
  }

  // ==================== ASSET SUMMARY ====================

  /**
   * GET /asset-queries/debtor/:caseDebtorId/summary
   * Get asset summary for a debtor
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4
  @Get('debtor/:caseDebtorId/summary')
  async getAssetSummary(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string
  ) {
    return this.assetQueryService.getAssetSummary(
      req.user.tenantId,
      caseDebtorId
    );
  }
}
