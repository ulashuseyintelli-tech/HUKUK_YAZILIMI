import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CpeRequired } from '../policy-engine/decorators/cpe-required.decorator';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { AccountingJournalReversalService, type JournalApprovalRequestedResult } from './accounting-journal-reversal.service';
import { ReverseAccountingJournalEntryDto } from './dto/reverse-accounting-journal-entry.dto';

// F02-D-2 dilim 1 (owner devam talimatı 30.10.2026): rol kapısı RÜTBEDEN ÖNCE gelir (AK-1a). Servis kapısı (assertOfficeAdmin)
// yalnız kartı sorar — bağlı avukatı PARTNER olan VIEWER ters kayıt yazabiliyordu (ölçüldü). `ViewerWriteDenyGuard`
// JwtAuthGuard'dan SONRA; servis kapısı AYNEN korunur. Yeni rol / izin YOK.
@Controller('accounting-journal')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, F03ReadGuard)
export class AccountingJournalReversalController {
  constructor(private readonly reversalService: AccountingJournalReversalService) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - AccountingJournalReversalController.reverseEntry() -> POST /accounting-journal/entries/:entryId/reverse (JWT-only HTTP boundary; service enforces PARTNER/MANAGER office-admin gate).
  /// - AccountingJournalReversalService.reverseEntry() -> S16-A: yalniz elle yazilmis fis icin ters kayit TALEBI; fisi ikinci kisinin onayi yazar.
  /// </remarks>
  @Post('entries/:entryId/reverse')
  @ClientFinanceScoped('accountingJournalEntry', 'entryId')
  @CpeRequired(ActionCode.ACCOUNTING_JOURNAL_REVERSE)
  async reverseEntry(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('entryId') entryId: string,
    @Body() dto: ReverseAccountingJournalEntryDto,
  ): Promise<JournalApprovalRequestedResult> {
    return this.reversalService.reverseEntry(tenantId, actorUserId, entryId, {
      reason: dto.reason,
      caseId: dto.caseId,
      evidenceRef: dto.evidenceRef,
    });
  }
}