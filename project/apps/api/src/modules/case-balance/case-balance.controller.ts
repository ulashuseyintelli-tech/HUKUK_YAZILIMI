import { Controller, Get, Post, Body, Param, UseGuards, Req, Headers } from '@nestjs/common';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { CaseBalanceService, CreditBalanceDto, DebitBalanceDto, PostExpenseActualDto } from './case-balance.service';
import { AuthGuard } from '@nestjs/passport';
import { AdminGuard } from '@/modules/auth/guards/admin.guard';
import { ViewerWriteDenyGuard } from '@/modules/auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '@/modules/case/case-view-scope.guard';
import { Request } from 'express';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string };
}

// Owner GO 2026-10-05 (karar 5): VIEWER avans yazamaz. Aynı sınıf düzeyi koruma owner'ın 2026-09-27 kararıyla 12 denetleyiciye
// bağlanan ViewerWriteDenyGuard'dır (yeni rol / izin yok); okuma fiilleri (GET) etkilenmez. Dosya üyesi OLMAYAN kullanıcının
// yazma yetkisi bu korumayla DEĞİŞMEZ (ayrı karar).
@Controller('cases/:caseId/balance')
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard, F03ReadGuard)
export class CaseBalanceController {
  constructor(private readonly caseBalanceService: CaseBalanceService) {}

  /**
   * Dosya bakiyesini getir
   */
  @CaseViewScoped() // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get()
  async getBalance(
    @Param('caseId') caseId: string,
    @Req() req: AuthRequest,
  ) {
    return this.caseBalanceService.getBalance(req.user.tenantId, caseId);
  }

  /**
   * Bakiye hareketlerini listele
   */
  @CaseViewScoped() // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('ledger')
  async getLedger(
    @Param('caseId') caseId: string,
    @Req() req: AuthRequest,
  ) {
    return this.caseBalanceService.getLedger(req.user.tenantId, caseId);
  }

  @CaseViewScoped()
  @Get('expense-actual-summary')
  async getActualExpenseSummary(@Param('caseId') caseId: string, @Req() req: AuthRequest) {
    return this.caseBalanceService.getActualExpenseSummary(req.user.tenantId, caseId);
  }

  /**
   * Bakiyeye kredi ekle (ödeme geldi)
   * POST /cases/:caseId/balance/credit
   */
  @Post('credit')
  async credit(
    @Param('caseId') caseId: string,
    @Body() dto: CreditBalanceDto,
    @Req() req: AuthRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.caseBalanceService.credit(req.user.tenantId, caseId, dto, req.user.id, undefined, idempotencyKey);
  }

  /**
   * Bakiyeden düş (masraf yapıldı)
   * POST /cases/:caseId/balance/debit
   * Idempotency-Key başlığı İSTEĞE BAĞLIDIR: yoksa eski anahtarsız düşüm aynen sürer; varsa aynı anahtar + aynı içerik
   * tek kayıt üretir, farklı içerik 409 ADVANCE_DEBIT_KEY_CONFLICT, geçersiz biçim 400 ADVANCE_DEBIT_KEY_INVALID döner.
   */
  @Post('debit')
  async debit(
    @Param('caseId') caseId: string,
    @Body() dto: DebitBalanceDto,
    @Req() req: AuthRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.caseBalanceService.debit(req.user.tenantId, caseId, dto, req.user.id, idempotencyKey);
  }

  /**
   * C1-B05-B — YETKİLİ typed gerçekleşen-masraf posting'i (owner kararı).
   * POST /cases/:caseId/balance/expense-actual
   * ADMIN-gate (POL-5: staff nihai finansal yazım yapamaz; repo'nun canonical yükseltilmiş
   * rol yüzeyi = ADMIN). Generic debit'ten farklı olarak typed EXPENSE_ACTUAL sınıflandırması
   * + posting idempotency + QUEUED bildirim intenti üretir.
   */
  @Post('expense-actual')
  @UseGuards(AdminGuard)
  async postExpenseActual(
    @Param('caseId') caseId: string,
    @Body() dto: PostExpenseActualDto,
    @Req() req: AuthRequest,
  ) {
    return this.caseBalanceService.postExpenseActual(req.user.tenantId, caseId, dto, req.user.id);
  }
}
