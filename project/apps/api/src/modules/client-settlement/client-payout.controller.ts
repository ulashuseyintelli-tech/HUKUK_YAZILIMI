import { F03ReadGuard } from '../../common/f03-read.guard';
import { Controller, Get, Post, Body, Param, Query, Request, UseGuards, Optional } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { ClientPayoutService } from './client-payout.service';
import { ClientSettlementReadService } from './client-settlement-read.service';
import { CreateClientPayoutDto } from './dto/create-client-payout.dto';
import { CaseViewScopedBy } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { assertClientFinanceVisible, financeVisibleCaseIds, isClientFinanceScopeEnabled } from '../work-scope-permission/client-finance-scope';
import { PrismaService } from '../../prisma/prisma.service';

/** actor compile-time shape — req.user.id auth context (body'den ASLA). */
interface AuthRequest {
  user: { id: string; tenantId: string };
}

@Controller('client-payouts')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, F03ReadGuard)
export class ClientPayoutController {
  constructor(
    private readonly service: ClientPayoutService,
    private readonly readService: ClientSettlementReadService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /** ClientPayout listesi (paginated, read). tenant-scoped; cross-tenant/caseClient sızdırmaz. */
  @Get()
  @CaseViewScopedBy('query', 'caseId', { optional: true }) // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async list(
    @Request() req: AuthRequest,
    @Query('caseId') caseId?: string,
    @Query('caseClientId') caseClientId?: string,
    @Query('currency') currency?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    // S3: dosya kimliği verilmişse kapı (dekoratör) doğrular; verilmemişse liste aktörün görebildiği dosyalarla sınırlanır.
    const viewScope = requireCaseViewScope(this.caseViewScope);
    if (caseId) await assertClientFinanceVisible(this.prisma, req.user.tenantId, req.user.id, { cases: { id: caseId } }); // soru 17
    const filters = {
      caseId,
      caseClientId,
      currency,
      from,
      to,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    };
    // Soru 17: ödeme satırı ve toplamı yalnız bütün müvekkillerinin mali bilgisi görülebilen dosyalardan gelir.
    const visible = async (caseIds: readonly string[]) => {
      const inView = await viewScope?.visibleCaseIds(req.user.tenantId, req.user.id, caseIds);
      return (await financeVisibleCaseIds(this.prisma, req.user.tenantId, req.user.id, inView ? [...inView] : caseIds)) ?? inView ?? null;
    };
    const data = viewScope || isClientFinanceScopeEnabled()
      ? await this.readService.listPayouts(req.user.tenantId, filters, visible)
      : await this.readService.listPayouts(req.user.tenantId, filters); // bayrak kapalı: bugünkü çağrı aynen
    return { data };
  }

  /**
   * PAYOUT-APPROVAL-2 PR-2b: eski route KAPATILDI (bypass kapandı) — artık doğrudan ClientPayout
   * YARATMAZ, güvenli şekilde requestPayout()'a yönlendirir (aynı davranış: POST /client-payouts/request).
   * Geriye dönük URL uyumluluğu korunur (varsa bilinmeyen harici çağıran 4xx yerine onay-talebi akışına
   * düşer); response şekli artık RequestPayoutResult ({requested, approvalRequestId, status}) — tek
   * canlı FE tüketicisi (PayoutCreateModal) bu PR'da zaten /request'e taşındı.
   * ClientPayoutService.create() (doğrudan RECORDED yazan eski metot) BİLİNÇLİ OLARAK silinmedi —
   * paylaşılan runPayoutCreationTransaction'ın kendi başına test edilen regresyon güvencesi olarak kalır,
   * yalnızca artık hiçbir route'tan ULAŞILMAZ.
   */
  @Post()
  @ClientFinanceScoped('case', 'caseId', 'body')
  @CaseViewScopedBy('body', 'caseId') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  async create(@Request() req: AuthRequest, @Body() body: CreateClientPayoutDto) {
    const data = await this.service.requestPayout(req.user.tenantId, body, { userId: req.user.id });
    return { data };
  }

  /**
   * PAYOUT-APPROVAL-2 PR-2a (Tasarım B, adım 1/2): yalnız OfficeApprovalRequest oluşturur, ClientPayout
   * satırı henüz yaratılmaz. Onaylandıktan sonra POST /:approvalRequestId/finalize ile kesinleştirilir.
   */
  @Post('request')
  @ClientFinanceScoped('case', 'caseId', 'body')
  @CaseViewScopedBy('body', 'caseId') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  async request(@Request() req: AuthRequest, @Body() body: CreateClientPayoutDto) {
    const data = await this.service.requestPayout(req.user.tenantId, body, { userId: req.user.id });
    return { data };
  }

  /**
   * PAYOUT-APPROVAL-2 PR-2a (Tasarım B, adım 2/2): yalnız APPROVED + payload eşleşen talep için
   * mevcut payout create transaction mantığını çalıştırır (advisory lock + taze outstanding recheck).
   */
  @Post(':approvalRequestId/finalize')
  @ClientFinanceScoped('case', 'caseId', 'body')
  @CaseViewScopedBy('body', 'caseId') // K-EK-09: gövdedeki dosya; onay talebinin KENDİ dosyası serviste denetlenir
  async finalize(
    @Request() req: AuthRequest,
    @Param('approvalRequestId') approvalRequestId: string,
    @Body() body: CreateClientPayoutDto,
  ) {
    const data = await this.service.finalize(req.user.tenantId, approvalRequestId, body, { userId: req.user.id });
    return { data };
  }
}
