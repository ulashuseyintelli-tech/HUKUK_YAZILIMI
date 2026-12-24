import { F03ReadGuard } from '../../common/f03-read.guard';
import { Controller, Get, Post, Body, Param, Query, UseGuards, Req, Optional } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Request } from 'express';
import { ClientIntelStatus } from '@prisma/client';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { ClientIntelStatementService } from './client-intel-statement.service';
import {
  CreateClientIntelStatementDto,
  TransitionClientIntelStatementDto,
  SupersedeClientIntelStatementDto,
} from './dto/client-intel-statement.dto';
import { CaseViewScoped, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { DebtorCaseViewScoped } from '../debtor/debtor-case-view-scope.guard';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string };
}

/**
 * Müvekkil İstihbarat Beyanı controller (Faz 4.0).
 * Yalnız create + transition (retract/false-positive/supersede) + read.
 * İçerik PATCH/PUT/DELETE YOK (append-only). tenantId/userId daima CurrentUser'dan.
 */
@Controller('client-intel-statements')
// F02-D / J-27: VIEWER yazma reddi (create dahil; kapalı kural OWN-13 §51 / AK-1a; B4/B6 yüklemi). Okuma değişmez.
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard, F03ReadGuard)
export class ClientIntelStatementController {
  constructor(
    private readonly service: ClientIntelStatementService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}
  /** Beyan oluştur (ACTIVE) — POST /client-intel-statements/case/:caseId */
  @Post('case/:caseId')
  @CaseViewScoped() // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  async create(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Body() dto: CreateClientIntelStatementDto,
  ) {
    // FINAL R04 8-A: beyanın borçlusu da aktöre görünmeli (dosyaya bağlı değilse var olmayan borçluyla aynı 404).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.service.create(req.user.tenantId, caseId, req.user.id, dto, caseFilter);
  }

  /** Geri al (ACTIVE → RETRACTED) — POST /client-intel-statements/:id/retract */
  @Post(':id/retract')
  @CaseViewScopedByObject('clientIntelStatement', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  async retract(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: TransitionClientIntelStatementDto,
  ) {
    return this.service.retract(req.user.tenantId, id, req.user.id, body.note);
  }

  /** Yanlış çıktı (ACTIVE → FALSE_POSITIVE) — POST /client-intel-statements/:id/false-positive */
  @Post(':id/false-positive')
  @CaseViewScopedByObject('clientIntelStatement', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  async falsePositive(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: TransitionClientIntelStatementDto,
  ) {
    return this.service.falsePositive(req.user.tenantId, id, req.user.id, body.note);
  }

  /** Düzeltme (eski SUPERSEDED + yeni ACTIVE) — POST /client-intel-statements/:id/supersede */
  @Post(':id/supersede')
  @CaseViewScopedByObject('clientIntelStatement', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  async supersede(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() dto: SupersedeClientIntelStatementDto,
  ) {
    return this.service.supersede(req.user.tenantId, id, req.user.id, dto);
  }

  /** Dosya bazlı liste (default ACTIVE) — GET /client-intel-statements/case/:caseId?status= */
  @Get('case/:caseId')
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async listByCase(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Query('status') status?: ClientIntelStatus,
  ) {
    return this.service.listByCase(req.user.tenantId, caseId, status);
  }

  /** Borçlu bazlı liste (default ACTIVE) — GET /client-intel-statements/debtor/:debtorId?status= */
  @DebtorCaseViewScoped('debtorId') // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get('debtor/:debtorId')
  async listByDebtor(
    @Req() req: AuthRequest,
    @Param('debtorId') debtorId: string,
    @Query('status') status?: ClientIntelStatus,
  ) {
    // S5: borçlu hakkındaki beyanlar yalnız aktörün görebildiği dosyalardan gelir.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.service.listByDebtor(req.user.tenantId, debtorId, status, caseFilter);
  }

  /** Detay — GET /client-intel-statements/:id */
  @Get(':id')
  @CaseViewScopedByObject('clientIntelStatement', 'id') // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async findOne(@Req() req: AuthRequest, @Param('id') id: string) {
    return this.service.findOne(req.user.tenantId, id);
  }
}
