import { F03ReadGuard } from '../../common/f03-read.guard';
import { Controller, Get, Post, Body, Param, Query, Request, UseGuards, Optional } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CpeRequired } from '../policy-engine/decorators/cpe-required.decorator';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { ClientOffsetService } from './client-offset.service';
import { CreateClientOffsetDto, ReverseClientOffsetDto, PreviewClientOffsetDto } from './dto/client-offset.dto';
import { CaseViewScopedByObject, ClientTotalViewScoped } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';

interface AuthRequest {
  user: { id: string; tenantId: string };
}

/**
 * TM3 Faz C C-1 — Müvekkil Mahsubu (ClientOffset) controller.
 *
 * GÜVENLİK: @CpeRequired YALNIZ future-compat metadata (CpeRequiredGuard dormant) — yetki BUNA bağlı DEĞİL.
 * Asıl enforcement ClientOffsetService içinde explicit (PARTNER/MANAGER-only; aksi 403). JWT'den ayrı
 * service-level gate; tenantId/actorUserId daima req.user'dan (payload'dan ALINMAZ).
 */
@Controller('client-offsets')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, F03ReadGuard)
export class ClientOffsetController {
  constructor(
    private readonly service: ClientOffsetService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /** Mahsuba uygun payable bucket'lar + ödenmemiş ExpenseRequest'ler + canApply (read-only; otomatik eşleme YOK). */
  @Get('client/:clientId/eligibility')
  @ClientFinanceScoped('client', 'clientId')
  @ClientTotalViewScoped() // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async eligibility(@Request() req: AuthRequest, @Param('clientId') clientId: string, @Query('currency') currency?: string) {
    return this.service.getEligibility(req.user.tenantId, req.user.id, clientId, currency || 'TRY');
  }

  /**
   * C-2a — non-persistent mahsup önizlemesi (D3+D4). MUTATE/CREATE/AUDIT YOK; JWT-only read. Hesap backend'de
   * (after/net/netUnchanged); FE yalnız render. amount>max → OFFSET_EXCEEDS_AVAILABLE. Apply yetkisi GEREKMEZ.
   */
  @Post('preview')
  @AllowViewerReadOnlyPost() // okuma/hesap: yazma YAPMAZ (kaynaktan dogrulandi)
  @ClientFinanceScoped('client', 'clientId', 'body')
  async preview(@Request() req: AuthRequest, @Body() dto: PreviewClientOffsetDto) {
    // S3: önizleme iki dosyanın tutarlarını okur (ödenecek + masraf): ikisi de aktöre görünür olmalı (kapsam dışı / yok 404).
    const viewScope = requireCaseViewScope(this.caseViewScope);
    if (viewScope) {
      await viewScope.assertCaseVisible(req.user.tenantId, req.user.id, dto?.payableCaseId);
      await viewScope.assertCaseVisible(req.user.tenantId, req.user.id, dto?.expenseCaseId);
    }
    return this.service.previewOffset(req.user.tenantId, req.user.id, dto);
  }

  /** Müvekkilin mahsupları (APPLY+REVERSAL). */
  @Get('client/:clientId')
  @ClientFinanceScoped('client', 'clientId')
  @ClientTotalViewScoped() // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async list(
    @Request() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Query('currency') currency?: string,
    @Query('kind') kind?: 'APPLY' | 'REVERSAL',
  ) {
    return this.service.listOffsets(req.user.tenantId, clientId, { currency, kind }, req.user.id);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - OffsetDrawer detail panel → GET /client-offsets/:offsetId/detail (read-only audit/source projection)
  /// </remarks>
  @Get(':offsetId/detail')
  @ClientFinanceScoped('clientOffset', 'offsetId')
  @CaseViewScopedByObject('clientOffset', 'offsetId') // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async detail(@Request() req: AuthRequest, @Param('offsetId') offsetId: string) {
    return this.service.getOffsetDetail(req.user.tenantId, offsetId, req.user.id);
  }
  /** Mahsup uygula (kind=APPLY). Service-level PARTNER/MANAGER enforce (CLIENT_OFFSET_APPLY). */
  @Post()
  @CpeRequired(ActionCode.CLIENT_OFFSET_APPLY)
  @ClientFinanceScoped('client', 'clientId', 'body')
  async create(@Request() req: AuthRequest, @Body() dto: CreateClientOffsetDto) {
    // K-EK-09: mahsup iki dosyaya yazar (ödenecek + masraf); önizlemedeki gibi ikisi de aktöre görünür olmalı (yoksa 404).
    const viewScope = requireCaseViewScope(this.caseViewScope);
    if (viewScope) {
      await viewScope.assertCaseVisible(req.user.tenantId, req.user.id, dto?.payableCaseId);
      await viewScope.assertCaseVisible(req.user.tenantId, req.user.id, dto?.expenseCaseId);
    }
    return this.service.createOffset(req.user.tenantId, req.user.id, dto);
  }

  /** Mahsup iptali (kind=REVERSAL). Service-level PARTNER/MANAGER enforce (CLIENT_OFFSET_REVERSE) + reason≥10. */
  @Post(':offsetId/reverse')
  @ClientFinanceScoped('clientOffset', 'offsetId')
  @CaseViewScopedByObject('clientOffset', 'offsetId') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  @CpeRequired(ActionCode.CLIENT_OFFSET_REVERSE)
  async reverse(@Request() req: AuthRequest, @Param('offsetId') offsetId: string, @Body() dto: ReverseClientOffsetDto) {
    return this.service.reverseOffset(req.user.tenantId, req.user.id, offsetId, dto);
  }
}
