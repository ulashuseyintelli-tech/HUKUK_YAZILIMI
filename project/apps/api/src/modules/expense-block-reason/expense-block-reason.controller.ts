import { Controller, Get, Post, Body, Param, Query, UseGuards, Req, Optional, NotFoundException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { Request } from 'express';
import { ExpenseBlockStatus, Prisma } from '@prisma/client';
import { ExpenseBlockReasonService } from './expense-block-reason.service';
import { PrismaService } from '../../prisma/prisma.service';
import { assertCaseExpensesVisible, expenseCaseLinkWhere, expenseFlagScopeWhere, isExpenseReadScoped } from '../expense-request/expense-view-scope';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { CaseViewScoped, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import {
  CreateExpenseBlockReasonDto,
  TransitionExpenseBlockReasonDto,
} from './dto/expense-block-reason.dto';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string };
}

/**
 * Masraf Blok Gerekçesi controller (PR-1).
 * Yalnız create + transition (resolve/cancel) + list. İçerik PATCH/PUT/DELETE YOK (immutability).
 * tenantId/userId daima CurrentUser'dan (req.user), body'den ASLA.
 */
// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER masraf blokaj nedeni açamaz / çözemez / iptal edemez (3 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('expense-block-reasons')
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard)
export class ExpenseBlockReasonController {
  constructor(
    private readonly service: ExpenseBlockReasonService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly workScope?: WorkScopePermissionService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * Savunma kaydı oluştur (OPEN)
   * POST /expense-block-reasons/case/:caseId
   */
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post('case/:caseId')
  async create(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Body() dto: CreateExpenseBlockReasonDto,
  ) {
    // K-EK-09: okuma ucunun masraf kapısı (S2) yazımda da aranır.
    await assertCaseExpensesVisible(this.prisma as never, this.workScope as never, req.user.tenantId, caseId, req.user.id);
    return this.service.create(req.user.tenantId, caseId, req.user.id, dto, await this.requestCaseFilter(req.user.tenantId, req.user.id));
  }

  /**
   * K-EK-09: gövdedeki masraf talebinin aranacağı dosyalar: dosya ve masraf görünüm kapsamının kesişimi. Kapsam dışı dosyanın
   * talebi olmayan taleple aynı 404'ü alır (varlık sızmaz). Bayraklar kapalı → süzgeç ve ek sorgu yok. Çağıran: create.
   */
  private async requestCaseFilter(tenantId: string, userId: string): Promise<Prisma.CaseWhereInput | undefined> {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, userId);
    if (!(await expenseFlagScopeWhere(this.prisma, this.workScope as never, tenantId, userId))) return caseFilter;
    return { AND: [caseFilter ?? {}, expenseCaseLinkWhere(tenantId, userId)] };
  }

  /**
   * K-EK-09: çözme / iptal de okuma ucunun masraf kapısını (S2) arar; masraflarını göremediği dosyanın gerekçesi olmayan kayıtla
   * aynı 404'ü alır. Bayrak kapalı → ek sorgu yok. Çağıranlar: resolve, cancel.
   */
  private async assertReasonExpensesVisible(tenantId: string, userId: string, id: string): Promise<void> {
    if (!isExpenseReadScoped()) return;
    const reason = await this.prisma?.expenseBlockReason.findFirst({ where: { id, tenantId }, select: { caseId: true } });
    try {
      await assertCaseExpensesVisible(this.prisma as never, this.workScope as never, tenantId, reason?.caseId, userId);
    } catch (error) {
      throw error instanceof NotFoundException ? new NotFoundException('Blok gerekçesi bulunamadı') : error;
    }
  }

  /**
   * Gerekçeyi çöz (OPEN → RESOLVED)
   * POST /expense-block-reasons/:id/resolve
   */
  @ClientFinanceScoped('expenseBlockReason', 'id')
  @CaseViewScopedByObject('expenseBlockReason', 'id') // K-EK-09: dosya kayıttan çözülür (kapsam dışı / yok aynı 404)
  @Post(':id/resolve')
  async resolve(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: TransitionExpenseBlockReasonDto,
  ) {
    await this.assertReasonExpensesVisible(req.user.tenantId, req.user.id, id);
    return this.service.resolve(req.user.tenantId, id, req.user.id, body.note);
  }

  /**
   * Gerekçeyi iptal et (OPEN → CANCELLED) — silinmez
   * POST /expense-block-reasons/:id/cancel
   */
  @ClientFinanceScoped('expenseBlockReason', 'id')
  @CaseViewScopedByObject('expenseBlockReason', 'id') // K-EK-09: dosya kayıttan çözülür (kapsam dışı / yok aynı 404)
  @Post(':id/cancel')
  async cancel(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: TransitionExpenseBlockReasonDto,
  ) {
    await this.assertReasonExpensesVisible(req.user.tenantId, req.user.id, id);
    return this.service.cancel(req.user.tenantId, id, req.user.id, body.note);
  }

  /**
   * Dosya bazlı liste (default: OPEN)
   * GET /expense-block-reasons/case/:caseId?status=OPEN
   */
  @Get('case/:caseId')
  async listByCase(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Query('status') status?: ExpenseBlockStatus,
  ) {
    // F02 P3 tarama S2: dosyanın masraf engel nedenleri dosya düzeyi masraf okumasıdır → masraf kapsamının dosya kapısı.
    await assertCaseExpensesVisible(this.prisma as never, this.workScope as never, req.user.tenantId, caseId, req.user.id);
    return this.service.listByCase(req.user.tenantId, caseId, status);
  }
}
