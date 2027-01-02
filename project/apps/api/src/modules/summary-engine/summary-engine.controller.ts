import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { SummaryEngineService, SummaryResult } from './summary-engine.service';
import { calendarDayInput } from '../../common/calendar-day-input';
import { requireIsoCalendarDay } from '../../common/calendar-day.validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CaseViewScoped, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER ödeme kaydı / talep tutarı YAZAMAZ (2 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('summary-engine')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class SummaryEngineController {
  constructor(private readonly service: SummaryEngineService) {}

  /**
   * Dosya için hesap özeti hesapla
   * GET /api/summary-engine/case/:caseId
   */
  @Get('case/:caseId')
  @ClientFinanceScoped('case', 'caseId') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getCaseSummary(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('asOfDate') asOfDate?: string,
  ): Promise<SummaryResult> {
    const day = calendarDayInput(asOfDate);
    const date = day ? new Date(day) : undefined;
    return this.service.calculateSummary(tenantId, caseId, date);
  }

  /**
   * Tahsilat kaydet (TBK 100 ile otomatik dağıtım)
   * POST /api/summary-engine/case/:caseId/payment
   */
  @Post('case/:caseId/payment')
  @ClientFinanceScoped('case', 'caseId') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok 404)
  async recordPayment(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Body() body: {
      amount: number;
      entryDate?: string;
      description?: string;
      referenceNo?: string;
      sourceType?: string;
    },
  ) {
    return this.service.recordPayment(tenantId, caseId, body.amount, {
      entryDate: body.entryDate ? new Date(requireIsoCalendarDay(body.entryDate, 'Ödeme tarihi')) : undefined,
      description: body.description,
      referenceNo: body.referenceNo,
      sourceType: body.sourceType,
    });
  }

  /**
   * Kısmi talep güncelle (demandedAmount)
   * PUT /api/summary-engine/claim-item/:id/demanded-amount
   */
  @Put('claim-item/:id/demanded-amount')
  @ClientFinanceScoped('claimItem', 'id') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject('claimItem', 'id') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok 404)
  async updateDemandedAmount(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('id') claimItemId: string,
    @Body() body: { demandedAmount: number },
  ) {
    return this.service.updateDemandedAmount(tenantId, actorUserId, claimItemId, body.demandedAmount);
  }

  /**
   * Hesap motoru kurallarını getir
   * GET /api/summary-engine/rules
   */
  @Get('rules')
  getRules(): { rules: any; buckets: any; allocationOrder: string[] } {
    return {
      rules: this.service.getRules(),
      buckets: this.service.getBuckets(),
      allocationOrder: this.service.getAllocationOrder(),
    };
  }

  /**
   * Bucket listesini getir
   * GET /api/summary-engine/buckets
   */
  @Get('buckets')
  getBuckets() {
    return this.service.getBuckets();
  }

  /**
   * TBK 100 mahsup sırasını getir
   * GET /api/summary-engine/allocation-order
   */
  @Get('allocation-order')
  getAllocationOrder() {
    return {
      order: this.service.getAllocationOrder(),
      description: 'TBK 100 / BK 84 mahsup sırası',
    };
  }
}
