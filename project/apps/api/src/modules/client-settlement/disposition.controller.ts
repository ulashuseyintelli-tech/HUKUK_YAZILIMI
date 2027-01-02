import { Controller, Get, Post, Param, Query, Body, Request, UseGuards, Header, Optional } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { DispositionPostingService } from './disposition-posting.service';
import { ClientFinancialDisclosureCommandService } from './client-financial-disclosure-command.service';
import { ClientPayoutService, PAYOUT_REQUEST_NOT_ALLOWED } from './client-payout.service';
import { ClientSettlementReadService } from './client-settlement-read.service';
import { DistributionRecommendationService } from './distribution-recommendation.service';
import { PostDispositionDto } from './dto/post-disposition.dto';
import { ApproveDispositionDto } from './dto/approve-disposition.dto';
import { GenerateDistributionRecommendationDto } from './dto/distribution-recommendation.dto';
import { CpeRequired } from '../policy-engine/decorators/cpe-required.decorator';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { CaseViewScoped, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';

/** actor compile-time shape — req.user.id auth context (body'den ASLA). */
interface AuthRequest {
  user: { id: string; tenantId: string };
}

@Controller('collection-dispositions')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class DispositionController {
  constructor(
    private readonly posting: DispositionPostingService,
    private readonly prisma: PrismaService,
    private readonly readService: ClientSettlementReadService,
    private readonly distribution: DistributionRecommendationService,
    // CLIENT-FD-ACT-R01-I03: yetkili disclosure yazma entrypoint'i (aktivasyon kapisi servis icinde).
    private readonly disclosureCommand: ClientFinancialDisclosureCommandService,
    @Optional() private readonly payouts?: ClientPayoutService,
  ) {}

  /**
   * S8-B FAZ-1a — Dağıtım önerisi üreteci (PREVIEW). recommend-ONLY: persist YOK · P4 YOK · finansal
   * etki YOK. Üretilen satırlar FE'de pre-fill edilir → kullanıcı düzenler → mevcut :id/recommend persist eder.
   * actor = req.user (canonical unpaid masraf adayları için).
   */
  @Post(':id/distribution-recommendation')
  @ClientFinanceScoped('collectionDisposition', 'id')
  @CaseViewScopedByObject('collectionDisposition', 'id') // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  @Header('Cache-Control', 'no-store') // preview · kullanıcı-girdisine bağlı · cache'lenmemeli
  async distributionRecommendation(
    @Request() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: GenerateDistributionRecommendationDto,
  ) {
    await this.posting.assertCanPrepareDisposition(req.user.id, req.user.tenantId);
    const data = await this.distribution.generate(req.user.tenantId, id, body ?? {}, { userId: req.user.id });
    return { data };
  }

  /**
   * CLIENT-FD-ACT-R01-I03 — POSTED dağıtım kararından müvekkil finansal bildirimi (DRAFT) üretir.
   * POST /collection-dispositions/:id/financial-disclosure
   *
   * Gövde ALINMAZ: `caseId`, `caseClientId` ve idempotency anahtarı dispozisyon kaydından
   * SERVER TARAFINDA türetilir — istemcinin uydurabileceği bir scope alanı YOKTUR.
   * Aktivasyon kapısı (varsayılan KAPALI) ve yetki kontrolü servis içindedir.
   */
  @Post(':id/financial-disclosure')
  @ClientFinanceScoped('collectionDisposition', 'id')
  @CaseViewScopedByObject('collectionDisposition', 'id') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  async createFinancialDisclosure(@Request() req: AuthRequest, @Param('id') id: string) {
    const data = await this.disclosureCommand.createFromDisposition(req.user.tenantId, id, {
      userId: req.user.id,
    });
    return { data };
  }

  /** Dosya bazlı dağıtım listesi (review UI; default tüm statüler). */
  @Get('case/:caseId')
  @ClientFinanceScoped('case', 'caseId')
  @CaseViewScoped() // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async listByCase(
    @Request() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Query('status') status?: string,
  ) {
    const tenantId = req.user.tenantId;
    const data = await this.prisma.collectionDisposition.findMany({
      where: { tenantId, caseId, ...(status ? { status: status as never } : {}) },
      include: { lines: true },
      orderBy: { createdAt: 'desc' },
    });
    return { data };
  }

  /** Müvekkile borç (outstanding) — read. UI HESAPLAMAZ; otorite backend (tek computeOutstanding). */
  @Get('case/:caseId/outstanding')
  @ClientFinanceScoped('case', 'caseId')
  @CaseViewScoped() // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async outstanding(
    @Request() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Query('caseClientId') caseClientId: string,
    @Query('currency') currency?: string,
  ) {
    const data = await this.readService.getOutstanding(req.user.tenantId, caseId, caseClientId, currency || 'TRY');
    // Soru 51 (B): tutarı görmek ödeme talebi açma hakkı vermez; ekran düğmeyi bu nedenle kapatır. Asıl denetim `requestPayout`tadır.
    if (this.payouts && !(await this.payouts.canRequestPayout(req.user.id))) return { data: { ...data, payoutRequestDenied: PAYOUT_REQUEST_NOT_ALLOWED } };
    return { data };
  }

  /** S8-B FAZ-0 — Dağıtım önerisi: line'lar yazılır (finansal etki YOK) + P4 onay talebi açılır. actor = requester. */
  @Post(':id/recommend')
  @ClientFinanceScoped('collectionDisposition', 'id')
  @CaseViewScopedByObject('collectionDisposition', 'id') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  async recommend(@Request() req: AuthRequest, @Param('id') id: string, @Body() body: PostDispositionDto) {
    const data = await this.posting.recommend(req.user.tenantId, id, body, { userId: req.user.id });
    return { data };
  }

  /** S8-B FAZ-0 — Dağıtım onayı: yalnız PARTNER/yetkilendirilmiş avukat + P4 4-göz (requester onaylayamaz). actor = approver. */
  @Post(':id/approve')
  @ClientFinanceScoped('collectionDisposition', 'id')
  @CaseViewScopedByObject('collectionDisposition', 'id') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  async approve(@Request() req: AuthRequest, @Param('id') id: string, @Body() body: ApproveDispositionDto) {
    const data = await this.posting.approve(req.user.tenantId, id, { userId: req.user.id }, body?.note);
    return { data };
  }

  /**
   * Dağıtım kararını POSTED yap — yalnız PARTNER/yetkilendirilmiş avukat + DISTRIBUTION_APPROVED. actor = req.user.id.
   * R4: @CpeRequired(POST_COLLECTION_DISPOSITION) YALNIZ future-compat metadata (CpeRequiredGuard dormant) —
   * güvenlik buna bağlı DEĞİL. Asıl gate servis içindeki capability + statü + P4 approval-record kontrolleridir.
   */
  @Post(':id/post')
  @ClientFinanceScoped('collectionDisposition', 'id')
  @CaseViewScopedByObject('collectionDisposition', 'id') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  @CpeRequired(ActionCode.POST_COLLECTION_DISPOSITION)
  async post(@Request() req: AuthRequest, @Param('id') id: string) {
    const data = await this.posting.post(req.user.tenantId, id, { userId: req.user.id });
    return { data };
  }
}
