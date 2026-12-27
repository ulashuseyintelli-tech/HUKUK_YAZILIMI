import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { ViewerWriteDenyGuard } from '@/modules/auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '@/modules/case/case-view-scope.guard';
import { RecordUnownedExpenseDto } from './unowned-expense.dto';
import { UnownedExpenseService } from './unowned-expense.service';

type AuthRequest = Request & { user: { id: string; tenantId: string } };

/**
 * Müvekkili kalmamış dosyanın sahibi bekleyen giderleri (owner kararı 27.12.2026, soru 14-A). Büronun bütün müvekkillerine mali izin
 * serviste aranır. Bilinçli olarak PUT / PATCH / DELETE yoktur.
 */
@Controller('cases/:caseId/unowned-expenses')
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard, F03ReadGuard)
export class UnownedExpenseController {
  constructor(private readonly expenses: UnownedExpenseService) {}

  /** GET /cases/:caseId/unowned-expenses */
  @CaseViewScoped()
  @Get()
  list(@Param('caseId') caseId: string, @Req() req: AuthRequest) {
    return this.expenses.list(req.user.tenantId, caseId, req.user.id);
  }

  /** POST /cases/:caseId/unowned-expenses — kayıt TALEBİ; ikinci kişi onaylayınca yazılır. */
  @CaseViewScoped()
  @Post()
  request(@Param('caseId') caseId: string, @Body() dto: RecordUnownedExpenseDto, @Req() req: AuthRequest) {
    return this.expenses.request(req.user.tenantId, caseId, dto, req.user.id);
  }
}
