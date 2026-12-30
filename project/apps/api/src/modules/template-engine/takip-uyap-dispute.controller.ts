import { BadRequestException, Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { IsIn, IsString, MaxLength } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScopeGuard } from '../case/case-view-scope.guard';
import { interestCodeUnverifiedMessage } from './interest-code-gate';
import { INTEREST_RATE_UNVERIFIED_MESSAGE } from './interest-rate-gate';
import { hasItemDemands } from './takip-talebi-interest-parity';
import { DISPUTE_CHOICES, TakipUyapDisputeService, type DisputeChoice } from './takip-uyap-dispute.service';
import { TemplateEngineService } from './template-engine.service';

class DisputeDecisionDto {
  @IsIn(DISPUTE_CHOICES)
  karar: DisputeChoice;

  @IsString()
  @MaxLength(1000)
  gerekce: string;

  /** Ekranda görülen farkların imzası; fark bu arada değiştiyse karar yazılmaz. */
  @IsString()
  @MaxLength(20000)
  imza: string;
}

/** Takip talebi ile UYAP dosyası farkının görünümü ve avukat kararı (owner kararı 27.12.2026, soru 23-A). */
@Controller('template-engine/cases/:caseId/uyap-farki')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class TakipUyapDisputeController {
  constructor(
    private readonly templateEngine: TemplateEngineService,
    private readonly dispute: TakipUyapDisputeService,
  ) {}

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - web CaseOutputDisputeCard (dosya sayfası)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard)
  @Get()
  async view(@Param('caseId') caseId: string, @CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string) {
    let claim;
    try {
      claim = await this.templateEngine.getTakipTalebiInterestClaim(caseId, tenantId, userId);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      return { durum: 'KARSILASTIRILAMADI' as const, neden: error.message, farklar: [], imza: '', karar: null, cozulemezNeden: null, kararVerebilir: false, engeller: [] };
    }
    const engeller = [
      ...(claim.demanded && claim.rate === null && !hasItemDemands(claim) ? [claim.rateStop ?? INTEREST_RATE_UNVERIFIED_MESSAGE] : []),
      ...(claim.unverifiedCodes?.length ? [interestCodeUnverifiedMessage(claim.unverifiedCodes)] : []),
    ];
    return { ...(await this.dispute.view(caseId, tenantId, claim, userId)), engeller };
  }

  @UseGuards(CaseViewScopeGuard)
  @Post('karar')
  async decide(@Param('caseId') caseId: string, @CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string, @Body() dto: DisputeDecisionDto) {
    await this.dispute.decide(caseId, tenantId, await this.templateEngine.getTakipTalebiInterestClaim(caseId, tenantId, userId), userId, dto);
    return this.view(caseId, tenantId, userId);
  }
}
