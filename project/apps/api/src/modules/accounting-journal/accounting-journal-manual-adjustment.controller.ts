import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { CpeRequired } from '../policy-engine/decorators/cpe-required.decorator';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { AccountingJournalManualAdjustmentService } from './accounting-journal-manual-adjustment.service';
import type { JournalApprovalRequestedResult } from './accounting-journal-reversal.service';
import { CreateManualAdjustmentJournalEntryDto } from './dto/create-manual-adjustment-journal-entry.dto';

// F02-D-2 dilim 1 (owner devam talimatı 30.10.2026): rol kapısı RÜTBEDEN ÖNCE gelir (AK-1a). Servis kapısı (assertOfficeAdmin:
// PARTNER / MANAGER kapasitesi) yalnız kartı sorar — bağlı avukatı PARTNER olan VIEWER manuel düzeltme yazabiliyordu (ölçüldü).
// `ViewerWriteDenyGuard` JwtAuthGuard'dan SONRA; servis kapısı AYNEN korunur (daha dar). Yeni rol / izin YOK.
@Controller('accounting-journal')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, F03ReadGuard)
export class AccountingJournalManualAdjustmentController {
  constructor(private readonly manualAdjustmentService: AccountingJournalManualAdjustmentService) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - Dosya ekrani "Elle muhasebe fişi" bolumu -> GET /accounting-journal/cases/:caseId/manual-adjustments
  /// </remarks>
  @ClientFinanceScoped('case', 'caseId')
  @CaseViewScoped()
  @Get('cases/:caseId/manual-adjustments')
  async listForCase(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string, @Param('caseId') caseId: string) {
    return this.manualAdjustmentService.listForCase(tenantId, caseId, userId);
  }

  /// <remarks>
  /// Cagrildigi yerler:
  /// - AccountingJournalManualAdjustmentController.createManualAdjustment() -> POST /accounting-journal/entries/manual-adjustments (JWT-only HTTP boundary; service enforces PARTNER/MANAGER office-admin gate).
  /// - AccountingJournalManualAdjustmentService.createManualAdjustment() -> S16-A: belgeye dayanan fis TALEBI; fisi ikinci kisinin onayi yazar.
  /// </remarks>
  @Post('entries/manual-adjustments')
  @CpeRequired(ActionCode.ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT)
  async createManualAdjustment(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Body() dto: CreateManualAdjustmentJournalEntryDto,
  ): Promise<JournalApprovalRequestedResult> {
    return this.manualAdjustmentService.createManualAdjustment(tenantId, actorUserId, {
      idempotencyKey: dto.idempotencyKey,
      sourceName: dto.sourceName,
      reason: dto.reason,
      caseId: dto.caseId,
      evidenceRef: dto.evidenceRef,
      amount: dto.amount,
      currency: dto.currency,
      lines: dto.lines,
    });
  }
}
