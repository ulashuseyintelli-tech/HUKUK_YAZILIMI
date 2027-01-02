import { BadRequestException, ConflictException, Controller, Get, Post, Body, Param, Query, UseGuards, Req, Headers, Optional } from '@nestjs/common';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { BalanceLedgerOwnerService } from './balance-ledger-owner.service';
import { AssignBalanceLedgerOwnerDto } from './balance-ledger-owner.dto';
import { AdvanceCorrectionService } from './advance-correction.service';
import { RecordBalanceDifferenceDto, RecordOfficeLossDto, SplitAdvanceOffsetDto } from './advance-correction.dto';
import { AdvanceLedgerCurrencyException } from './advance-sufficiency';
import { CaseBalanceService, CreditBalanceDto, DebitBalanceDto, InsufficientAdvanceException, PostExpenseActualDto } from './case-balance.service';
import { AuthGuard } from '@nestjs/passport';
import { AdminGuard } from '@/modules/auth/guards/admin.guard';
import { ViewerWriteDenyGuard } from '@/modules/auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '@/modules/case/case-view-scope.guard';
import { CaseViewScopeService } from '@/modules/case/case-view-scope.service';
import {
  assertCaseBalanceExpensesVisible,
  CASE_EXPENSE_TOTALS_HIDDEN_NOTICE,
  caseExpenseTotalsHidden,
} from '@/modules/client-settlement/expense-visibility';
import { ADVANCE_OWNER_UNREADABLE_NOTICE, readCaseAdvanceView, SHARED_CASE_ADVANCE_NOTICE, sharedCaseAdvanceRefusal, unreadableAdvanceRefusal } from '@/modules/client-settlement/shared-case-advance';
import { PrismaService } from '@/prisma/prisma.service';
import { ClientFinanceScoped } from '@/modules/work-scope-permission/client-finance-scope.guard';
import { Request } from 'express';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string; role?: string };
}

// Owner GO 2026-10-05 (karar 5): VIEWER avans yazamaz. Aynı sınıf düzeyi koruma owner'ın 2026-09-27 kararıyla 12 denetleyiciye
// bağlanan ViewerWriteDenyGuard'dır (yeni rol / izin yok); okuma fiilleri (GET) etkilenmez.
// K-EK-09 (owner 23.12.2026): dosya üyesi OLMAYAN kullanıcının yazma yetkisi — orada ayrı karara bırakılmıştı — dosya görünüm
// kapsamına bağlandı (bayrak açıkken); PARTNER / MANAGER ve ADMIN şartları ayrıca aranır.
@Controller('cases/:caseId/balance')
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard, F03ReadGuard)
export class CaseBalanceController {
  constructor(
    private readonly caseBalanceService: CaseBalanceService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly ledgerOwners?: BalanceLedgerOwnerService,
    @Optional() private readonly corrections?: AdvanceCorrectionService,
  ) {}

  private requireCorrections(): AdvanceCorrectionService {
    if (!this.corrections) throw new Error('AdvanceCorrectionService yapılandırılmamış');
    return this.corrections;
  }

  private requireLedgerOwners(): BalanceLedgerOwnerService {
    if (!this.ledgerOwners) throw new Error('BalanceLedgerOwnerService yapılandırılmamış');
    return this.ledgerOwners;
  }

  /** Dosya ortaksa toplam yerine neden yazılır (S41 / K-8). */
  private advanceView(tenantId: string, caseId: string, clientId?: string) {
    if (!this.prisma) throw new Error('PrismaService yapılandırılmamış');
    return readCaseAdvanceView(this.prisma, { tenantId, caseId, clientId });
  }

  /**
   * Y-78 — yazım yetkisi ve kayıt değişmez; dosyanın bütün masraflarını göremeyen kişiye yeni bakiye (null), eşik bilgisi (null) ve
   * "yetersiz bakiye" iletisindeki mevcut tutar yerine neden döner; eski satırın para birimi uyuşmazlığı da ayrıntısız ve kodsuz döner. Denetim yazımdan sonradır.
   * Ortak dosyada yeni bakiye herkes için dosya toplamıdır: aynı biçimde yerine neden döner (K-8). Yazım bittiği için bu okuma
   * başarısız olursa istek hata vermez, tutar gizlenir.
   */
  private async withoutHiddenBalance<T extends { newBalance: number; isLow?: boolean }>(req: AuthRequest, caseId: string, write: () => Promise<T>) {
    const hidden = () => caseExpenseTotalsHidden(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId);
    let result: T;
    try {
      result = await write();
    } catch (error) {
      if (error instanceof InsufficientAdvanceException && (await hidden())) {
        throw new BadRequestException(`Yetersiz bakiye. ${CASE_EXPENSE_TOTALS_HIDDEN_NOTICE}`);
      }
      if (error instanceof AdvanceLedgerCurrencyException && (await hidden())) {
        throw new ConflictException(`Müvekkilin kullanılabilir avansı doğrulanamadı; kayıt yapılmadı. ${CASE_EXPENSE_TOTALS_HIDDEN_NOTICE}`);
      }
      throw error;
    }
    const balanceNotice = (await hidden())
      ? CASE_EXPENSE_TOTALS_HIDDEN_NOTICE
      : (await this.advanceView(req.user.tenantId, caseId).catch(() => ({ shared: true }))).shared ? SHARED_CASE_ADVANCE_NOTICE : null;
    if (!balanceNotice) return result;
    return { ...result, newBalance: null, ...('isLow' in result ? { isLow: null } : {}), balanceNotice };
  }

  /**
   * Dosya bakiyesini getir. Ortak dosyada toplam, eşik ve son hareketler yerine neden döner; `clientId` seçilmişse o müvekkilin
   * kendi avansı `advanceShared` alanındadır (müvekkil carisiyle aynı hesap, yalnız dosya düzeyi kapılar).
   * GET /cases/:caseId/balance?clientId=
   */
  @CaseViewScoped() // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get()
  async getBalance(
    @Param('caseId') caseId: string,
    @Req() req: AuthRequest,
    @Query('clientId') clientId?: string,
  ) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    const balance = await this.caseBalanceService.getBalance(req.user.tenantId, caseId);
    const { shared, ownerUnreadable, advance } = await this.advanceView(req.user.tenantId, caseId, clientId);
    if (!balance.exists || !(shared || ownerUnreadable)) return balance;
    return {
      ...balance, balance: null, lowThreshold: null, isLow: null, recentLedger: [], balanceNotice: shared ? SHARED_CASE_ADVANCE_NOTICE : ADVANCE_OWNER_UNREADABLE_NOTICE, ...(advance ? { advanceShared: advance } : {}),
    };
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
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    const { shared, ownerUnreadable } = await this.advanceView(req.user.tenantId, caseId);
    if (shared) throw sharedCaseAdvanceRefusal(); // müvekkilin satırları: /ownership?clientId=
    if (ownerUnreadable) throw unreadableAdvanceRefusal();
    return this.caseBalanceService.getLedger(req.user.tenantId, caseId);
  }

  /**
   * K2-A — hareketlerin müvekkili, geçmişi ve dosyanın müvekkilleri (salt okunur)
   * GET /cases/:caseId/balance/ownership?clientId=
   */
  @CaseViewScoped()
  @Get('ownership')
  async getOwnership(@Param('caseId') caseId: string, @Req() req: AuthRequest, @Query('clientId') clientId?: string) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    const ownership = await this.requireLedgerOwners().list(req.user.tenantId, caseId, req.user.id, clientId);
    // expense-actual ucunun AdminGuard koşulu (hesap rolü); `canWrite` ise büro konumuna bakar. Ekran içindir, ucu gevşetmez.
    return { ...ownership, canPostActualExpense: req.user.role === 'ADMIN' };
  }

  /**
   * K2-A — sahibi belirsiz TEK hareketin müvekkilini belgeyle belirleme / düzeltme TALEBİ; ikinci kişi onaylayınca yazılır (R06b S13)
   * POST /cases/:caseId/balance/ledger/:ledgerId/owner
   */
  @CaseViewScoped()
  @Post('ledger/:ledgerId/owner')
  async assignOwner(
    @Param('caseId') caseId: string,
    @Param('ledgerId') ledgerId: string,
    @Body() dto: AssignBalanceLedgerOwnerDto,
    @Req() req: AuthRequest,
  ) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.requireLedgerOwners().assign(req.user.tenantId, caseId, ledgerId, dto, req.user.id);
  }

  /**
   * R06b A2 — sahip değişirse eski ve yeni müvekkilin avansı ne olur (salt okunur; talepten önce gösterilir)
   * GET /cases/:caseId/balance/ledger/:ledgerId/owner/preview?clientId=
   */
  @CaseViewScoped()
  @Get('ledger/:ledgerId/owner/preview')
  async previewOwner(@Param('caseId') caseId: string, @Param('ledgerId') ledgerId: string, @Query('clientId') clientId: string, @Req() req: AuthRequest) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.requireLedgerOwners().preview(req.user.tenantId, caseId, ledgerId, clientId, req.user.id);
  }

  /**
   * Soru 12 (A) — mahsubun serbest kısmı müvekkilin avansını ne yapar (salt okunur; talepten önce gösterilir)
   * GET /cases/:caseId/balance/ledger/:ledgerId/offset-split/preview?freeAmount=
   */
  @CaseViewScoped()
  @Get('ledger/:ledgerId/offset-split/preview')
  async previewOffsetSplit(@Param('caseId') caseId: string, @Param('ledgerId') ledgerId: string, @Query('freeAmount') freeAmount: string, @Req() req: AuthRequest) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.requireCorrections().previewOffsetSplit(req.user.tenantId, caseId, ledgerId, freeAmount, req.user.id);
  }

  /**
   * Soru 12 (A) — mahsubu "borç kapattı" / "serbest avans" diye ayırma TALEBİ; ikinci kişi onaylayınca yazılır
   * POST /cases/:caseId/balance/ledger/:ledgerId/offset-split
   */
  @CaseViewScoped()
  @Post('ledger/:ledgerId/offset-split')
  async requestOffsetSplit(@Param('caseId') caseId: string, @Param('ledgerId') ledgerId: string, @Body() dto: SplitAdvanceOffsetDto, @Req() req: AuthRequest) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.requireCorrections().requestOffsetSplit(req.user.tenantId, caseId, ledgerId, dto, req.user.id);
  }

  /**
   * Soru 64 (A) — açıklanamayan bakiye farkı bir müvekkile yazılırsa avansı ne olur (salt okunur; talepten önce gösterilir)
   * GET /cases/:caseId/balance/difference/preview?clientId=&amount=
   */
  @CaseViewScoped()
  @Get('difference/preview')
  async previewDifference(@Param('caseId') caseId: string, @Query('clientId') clientId: string, @Query('amount') amount: string, @Req() req: AuthRequest) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.requireCorrections().previewDifference(req.user.tenantId, caseId, clientId, amount, req.user.id);
  }

  /**
   * Soru 64 (A) — farkın belgeli düzeltme TALEBİ; ikinci kişi onaylayınca yeni satır yazılır, eski satır ve bakiye değişmez
   * POST /cases/:caseId/balance/difference
   */
  @CaseViewScoped()
  @Post('difference')
  async requestDifference(@Param('caseId') caseId: string, @Body() dto: RecordBalanceDifferenceDto, @Req() req: AuthRequest) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.requireCorrections().requestDifference(req.user.tenantId, caseId, dto, req.user.id);
  }

  /**
   * S33 (A) — açıklanamayan eksiği büronun üstlenme TALEBİ; ikinci kişi onaylayınca yazılır, hiçbir müvekkilin hareketi değişmez
   * POST /cases/:caseId/balance/office-loss
   */
  @CaseViewScoped()
  @Post('office-loss')
  async requestOfficeLoss(@Param('caseId') caseId: string, @Body() dto: RecordOfficeLossDto, @Req() req: AuthRequest) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.requireCorrections().requestOfficeLoss(req.user.tenantId, caseId, dto, req.user.id);
  }

  /** Yalnız EXPENSE_ACTUAL satırlarını toplar; öteki okuma uçlarıyla aynı masraf kapsamı aranır (tutar ve adet yerine neden döner). */
  @CaseViewScoped()
  @Get('expense-actual-summary')
  async getActualExpenseSummary(@Param('caseId') caseId: string, @Req() req: AuthRequest) {
    await assertCaseBalanceExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, caseId); // Y-76
    return this.caseBalanceService.getActualExpenseSummary(req.user.tenantId, caseId);
  }

  /**
   * Bakiyeye kredi ekle (ödeme geldi)
   * POST /cases/:caseId/balance/credit
   */
  @ClientFinanceScoped('case', 'caseId') // Soru 17 (B): avans yazımı da dosyanın müvekkil mali iznini ister
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post('credit')
  async credit(
    @Param('caseId') caseId: string,
    @Body() dto: CreditBalanceDto,
    @Req() req: AuthRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.withoutHiddenBalance(req, caseId, () =>
      this.caseBalanceService.credit(req.user.tenantId, caseId, dto, req.user.id, undefined, idempotencyKey),
    );
  }

  /**
   * Bakiyeden düş (masraf yapıldı)
   * POST /cases/:caseId/balance/debit
   * Idempotency-Key başlığı İSTEĞE BAĞLIDIR: yoksa eski anahtarsız düşüm aynen sürer; varsa aynı anahtar + aynı içerik
   * tek kayıt üretir, farklı içerik 409 ADVANCE_DEBIT_KEY_CONFLICT, geçersiz biçim 400 ADVANCE_DEBIT_KEY_INVALID döner.
   */
  @ClientFinanceScoped('case', 'caseId') // Soru 17 (B): avans yazımı da dosyanın müvekkil mali iznini ister
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post('debit')
  async debit(
    @Param('caseId') caseId: string,
    @Body() dto: DebitBalanceDto,
    @Req() req: AuthRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.withoutHiddenBalance(req, caseId, () => this.caseBalanceService.debit(req.user.tenantId, caseId, dto, req.user.id, idempotencyKey));
  }

  /**
   * C1-B05-B — YETKİLİ typed gerçekleşen-masraf posting'i (owner kararı).
   * POST /cases/:caseId/balance/expense-actual
   * ADMIN-gate (POL-5: staff nihai finansal yazım yapamaz; repo'nun canonical yükseltilmiş
   * rol yüzeyi = ADMIN). Generic debit'ten farklı olarak typed EXPENSE_ACTUAL sınıflandırması
   * + posting idempotency + QUEUED bildirim intenti üretir.
   */
  @ClientFinanceScoped('case', 'caseId')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister; AdminGuard'dan SONRA çalışır (yönetici olmayan her dosyada aynı 403)
  @Post('expense-actual')
  @UseGuards(AdminGuard)
  async postExpenseActual(
    @Param('caseId') caseId: string,
    @Body() dto: PostExpenseActualDto,
    @Req() req: AuthRequest,
  ) {
    return this.withoutHiddenBalance(req, caseId, () => this.caseBalanceService.postExpenseActual(req.user.tenantId, caseId, dto, req.user.id));
  }
}
