import { Body, Controller, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { ViewerWriteDenyGuard } from '@/modules/auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '@/modules/case/case-view-scope.guard';
import { TransferUnownedExpenseDto } from './unowned-expense-transfer.dto';
import { UnownedExpenseTransferService } from './unowned-expense-transfer.service';

/** Sahibi bekleyen giderin aktarımı (owner kararı 31.12.2026, S33-A). Büronun bütün müvekkillerine mali izin serviste aranır. */
@Controller('cases/:caseId/unowned-expenses')
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard, F03ReadGuard)
export class UnownedExpenseTransferController {
  constructor(private readonly transfers: UnownedExpenseTransferService) {}

  /** POST /cases/:caseId/unowned-expenses/:expenseId/transfer — aktarım TALEBİ; ikinci kişi onaylayınca yazılır. */
  @CaseViewScoped()
  @Post(':expenseId/transfer')
  request(@Param('caseId') caseId: string, @Param('expenseId') expenseId: string, @Body() dto: TransferUnownedExpenseDto, @Req() req: Request & { user: { id: string; tenantId: string } }) {
    return this.transfers.request(req.user.tenantId, caseId, expenseId, dto, req.user.id);
  }
}
