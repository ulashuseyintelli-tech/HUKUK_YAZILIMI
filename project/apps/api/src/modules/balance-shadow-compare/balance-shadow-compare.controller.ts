/**
 * G4c-3: BalanceShadowCompareController — read-only diagnostic endpoint.
 * GET /balance-compare/case/:caseId → summary-engine vs computeBalance farkı (gözlem; cutover YOK).
 */

import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { BalanceShadowCompareService, BalanceShadowCompareResult } from './balance-shadow-compare.service';
import { turkeyToday } from '../../common/turkey-calendar';
import { calendarDayInput } from '../../common/calendar-day-input';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';

@Controller('balance-compare')
export class BalanceShadowCompareController {
  constructor(private readonly compareService: BalanceShadowCompareService) {}

  /**
   * GET /balance-compare/case/:caseId
   *
   * READ-ONLY gözlem: iki bakiye motorunu karşılaştırır. tenantId YALNIZ auth context'ten.
   * asOfDate yoksa bugün (YYYY-MM-DD). Canlı bakiye/route'lar DEĞİŞMEZ.
   *
   * <remarks>Çağrıldığı yerler: HTTP GET /balance-compare/case/:caseId (Av./ürün cutover analizi).</remarks>
   */
  @Get('case/:caseId')
  @ClientFinanceScoped('case', 'caseId') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @UseGuards(JwtAuthGuard)
  async getShadowCompare(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('asOfDate') asOfDate?: string,
  ): Promise<BalanceShadowCompareResult> {
    // K3-L KP-11: varsayılan hesap tarihi Türkiye takvimine göre bugün
    const date = calendarDayInput(asOfDate) ?? turkeyToday();
    return this.compareService.compare(tenantId, caseId, date);
  }
}
