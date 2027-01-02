import { INTEREST_WARNING_HEADER, UNVERIFIED_INTEREST_WARNING } from '../template-engine/verified-interest-rate';
import { carriesUnverifiedInterest } from './client-statement-shared-interest';
import { Body, Controller, Get, NotFoundException, Optional, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsDateString, IsString, MaxLength, MinLength } from 'class-validator';
import type { Response } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScopeService } from '../case/case-view-scope.service';
import { assertStatementExpensesVisible } from '../client-settlement/expense-visibility';
import { assertClientStatementCasesVisible } from '../work-scope-permission/client-finance-scope';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { ClientStatementNativeService } from './client-statement-native.service';
import { ClientStatementNativeMonthlyService } from './client-statement-native-monthly.service';

class NativeStatementPeriodDto {
  @IsDateString() periodStart: string;
  @IsDateString() periodEnd: string;
}
class NativeStatementVoidDto {
  @IsString() @MinLength(1) @MaxLength(500) note: string;
}
interface NativeRequest { user: { id: string; tenantId: string; role: string } }

/** New E2 namespace; no arbitrary document path, recipient, currency subset or trusted-system selector. */
@Controller('client-statement-sets')
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard)
export class ClientStatementNativeController {
  constructor(
    private readonly native: ClientStatementNativeService,
    private readonly monthly: ClientStatementNativeMonthlyService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /** Y-73: set masraf tutarı taşır. Müvekkil / set kapsamından SONRA sorulur. */
  private assertExpensesVisible(req: NativeRequest, clientId: string): Promise<void> {
    return assertStatementExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, { clientId });
  }

  /** Kimliğiyle yazılan set. Bulunamayan / kapsam dışı set burada karara bağlanmaz: servis kendi 404'ünü verir ve hiçbir şey yazmaz. */
  private async assertSetExpensesVisible(req: NativeRequest, id: string): Promise<string | undefined> {
    const set = await this.native.get(req.user.tenantId, id, this.actor(req)).catch(error => {
      if (error instanceof NotFoundException) return null;
      throw error;
    });
    if (set) await this.assertExpensesVisible(req, set.clientId);
    return set?.clientId;
  }

  /** Caller: nativeStatementApi.create -> POST /client-statement-sets/client/:clientId. */
  @Post('client/:clientId')
  async create(@Req() req: NativeRequest, @Param('clientId') clientId: string, @Body() dto: NativeStatementPeriodDto) {
    await this.native.assertClientVisible(req.user.tenantId, clientId, this.actor(req));
    await this.assertExpensesVisible(req, clientId);
    await assertClientStatementCasesVisible(this.prisma, req.user.tenantId, req.user.id, clientId);
    return this.native.create(req.user.tenantId, clientId, this.actor(req), dto);
  }

  /** Caller: nativeStatementApi.list -> GET /client-statement-sets/client/:clientId. */
  @Get('client/:clientId')
  async list(@Req() req: NativeRequest, @Param('clientId') clientId: string) {
    const sets = await this.native.list(req.user.tenantId, clientId, this.actor(req));
    await this.assertExpensesVisible(req, clientId);
    return sets;
  }

  /** Caller: bounded HTTP detail consumers -> GET /client-statement-sets/:id. */
  @Get(':id')
  @ClientFinanceScoped('clientStatementNativeSet', 'id')
  async get(@Req() req: NativeRequest, @Param('id') id: string) {
    const set = await this.native.get(req.user.tenantId, id, this.actor(req));
    await this.assertExpensesVisible(req, set.clientId);
    return set;
  }

  /** Caller: nativeStatementApi.pdf -> GET /client-statement-sets/:id/pdf/:currency. */
  @Get(':id/pdf/:currency')
  @ClientFinanceScoped('clientStatementNativeSet', 'id')
  async download(@Req() req: NativeRequest, @Param('id') id: string, @Param('currency') currency: string, @Res() res: Response) {
    await this.assertSetExpensesVisible(req, id);
    const artifact = await this.native.download(req.user.tenantId, id, currency, this.actor(req));
    res.type('application/pdf').setHeader('Content-Disposition', `attachment; filename="ekstre-${artifact.currency}.pdf"`);
    res.setHeader('X-Content-SHA256', artifact.sha256);
    if (carriesUnverifiedInterest([artifact])) res.setHeader(INTEREST_WARNING_HEADER, UNVERIFIED_INTEREST_WARNING); // soru 56-A: eski belge uyarıyla iner
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(artifact.content);
  }

  /** Caller: nativeStatementApi.supersede -> POST /client-statement-sets/:id/supersede. */
  @Post(':id/supersede')
  @ClientFinanceScoped('clientStatementNativeSet', 'id')
  async supersede(@Req() req: NativeRequest, @Param('id') id: string) {
    const clientId = await this.assertSetExpensesVisible(req, id);
    if (clientId) await assertClientStatementCasesVisible(this.prisma, req.user.tenantId, req.user.id, clientId);
    return this.native.supersede(req.user.tenantId, id, this.actor(req));
  }

  /** Caller: nativeStatementApi.void -> POST /client-statement-sets/:id/void. */
  @Post(':id/void')
  @ClientFinanceScoped('clientStatementNativeSet', 'id')
  async void(@Req() req: NativeRequest, @Param('id') id: string, @Body() dto: NativeStatementVoidDto) {
    await this.assertSetExpensesVisible(req, id);
    return this.native.void(req.user.tenantId, id, this.actor(req), dto.note);
  }

  /** Caller: nativeStatementApi.retry -> POST /client-statement-sets/:id/monthly-delivery/retry. */
  @Post(':id/monthly-delivery/retry')
  @ClientFinanceScoped('clientStatementNativeSet', 'id')
  async retry(@Req() req: NativeRequest, @Param('id') id: string, @Body('confirmed') confirmed?: unknown) {
    await this.assertSetExpensesVisible(req, id);
    return this.monthly.retry(req.user.tenantId, id, this.actor(req), confirmed === true);
  }

  /** F07 K14 — Caller: nativeStatementApi.reopen -> POST /client-statement-sets/:id/monthly-delivery/reopen. */
  @Post(':id/monthly-delivery/reopen')
  @ClientFinanceScoped('clientStatementNativeSet', 'id')
  async reopen(@Req() req: NativeRequest, @Param('id') id: string, @Body('confirmed') confirmed?: unknown) {
    await this.assertSetExpensesVisible(req, id);
    return this.monthly.reopen(req.user.tenantId, id, this.actor(req), confirmed === true);
  }

  private actor(req: NativeRequest) { return { userId: req.user.id, role: req.user.role }; }
}
