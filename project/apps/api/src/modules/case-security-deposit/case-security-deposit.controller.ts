import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { CloseSecurityDepositDto, CreateSecurityDepositDto } from './case-security-deposit.dto';
import { CaseSecurityDepositService } from './case-security-deposit.service';

/** Soru 25-A: dosyadaki teminatlar. Teminat mali bilgidir: dosya kapsamı ve müvekkil mali izni birlikte aranır. */
@Controller('cases/:caseId/security-deposits')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class CaseSecurityDepositController {
  constructor(private readonly service: CaseSecurityDepositService) {}

  @ClientFinanceScoped('case', 'caseId')
  @CaseViewScoped()
  @Get()
  list(@CurrentUser('tenantId') tenantId: string, @Param('caseId') caseId: string) {
    return this.service.list(tenantId, caseId);
  }

  @ClientFinanceScoped('case', 'caseId')
  @CaseViewScoped()
  @Post()
  create(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string, @Param('caseId') caseId: string, @Body() dto: CreateSecurityDepositDto) {
    return this.service.create(tenantId, caseId, userId, dto);
  }

  @ClientFinanceScoped('case', 'caseId')
  @CaseViewScoped()
  @Post(':id/close')
  close(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string, @Param('caseId') caseId: string, @Param('id') id: string, @Body() dto: CloseSecurityDepositDto) {
    return this.service.close(tenantId, caseId, id, userId, dto);
  }
}
