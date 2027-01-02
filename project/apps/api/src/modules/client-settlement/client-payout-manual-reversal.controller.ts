import { Body, Controller, Get, Param, Post, Query, Request, UseGuards, Optional } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { ClientPayoutManualReversalReadService } from './client-payout-manual-reversal-read.service';
import { ClientPayoutManualReversalService } from './client-payout-manual-reversal.service';
import { CloseClientPayoutManualReversalDto } from './dto/close-client-payout-manual-reversal.dto';
import { ListClientPayoutManualReversalsDto } from './dto/list-client-payout-manual-reversals.dto';
import { CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { withFinanceCases } from '../work-scope-permission/client-finance-scope';
import { PrismaService } from '../../prisma/prisma.service';

interface AuthRequest {
  user: { id: string; tenantId: string };
}

/**
 * TM47D-4/TM47D-5A - Client payout manual reversal endpoints.
 *
 * Actor and tenant are always taken from JWT request context, never from request body/query.
 * TM47D-5A endpoints are read-only operational projections.
 */
@Controller('client-payout-manual-reversals')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class ClientPayoutManualReversalController {
  constructor(
    private readonly service: ClientPayoutManualReversalService,
    private readonly readService: ClientPayoutManualReversalReadService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - ClientPayoutManualReversalController.list() -> GET /client-payout-manual-reversals (manuel reversal operasyon listesi)
  /// </remarks>
  @Get()
  async list(@Request() req: AuthRequest, @Query() query: ListClientPayoutManualReversalsDto) {
    // S3: kuyruk yalnız aktörün görebildiği dosyaların iş akışlarını taşır (sayı ve sayfalama aynı süzgeçle).
    const inView = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    const caseFilter = await withFinanceCases(this.prisma, req.user.tenantId, req.user.id, inView); // soru 17
    const data = caseFilter ? await this.readService.list(req.user.tenantId, query ?? {}, caseFilter) : await this.readService.list(req.user.tenantId, query ?? {});
    return { data };
  }

  /// <remarks>
  /// Cagrildigi yerler:
  /// - ClientPayoutManualReversalController.detail() -> GET /client-payout-manual-reversals/:id (manuel reversal operasyon detayi)
  /// </remarks>
  @Get(':id')
  @ClientFinanceScoped('clientPayoutManualReversal', 'id')
  @CaseViewScopedByObject('clientPayoutManualReversal', 'id') // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async detail(@Request() req: AuthRequest, @Param('id') id: string) {
    const data = await this.readService.detail(req.user.tenantId, id);
    return { data };
  }

  /// <remarks>
  /// Cagrildigi yerler:
  /// - ClientPayoutManualReversalController.close() -> POST /client-payout-manual-reversals/:id/close (manuel reversal workflow kapatma)
  /// </remarks>
  @Post(':id/close')
  @ClientFinanceScoped('clientPayoutManualReversal', 'id')
  @CaseViewScopedByObject('clientPayoutManualReversal', 'id') // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı = yok, aynı 404)
  async close(@Request() req: AuthRequest, @Param('id') id: string, @Body() body: CloseClientPayoutManualReversalDto) {
    const data = await this.service.close(req.user.tenantId, req.user.id, id, body);
    return { data };
  }
}