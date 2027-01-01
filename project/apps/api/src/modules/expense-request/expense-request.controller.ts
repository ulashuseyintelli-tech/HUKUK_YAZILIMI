import { Controller, Get, Post, Put, Body, Param, Query, UseGuards, Req, BadRequestException } from '@nestjs/common';
import { ExpenseRequestService, CreateExpenseRequestDto, UpdateExpenseRequestDto, PaymentInput } from './expense-request.service';
import { activeExpenseCatalogForClient } from './expense-item-catalog';
import { ExpenseGateService } from './expense-gate.service';
import { ExpenseNotificationService } from './expense-notification.service';
import { ExpenseViewService } from './expense-view.service';
import { ExpenseCalculatorService } from './expense-calculator.service';
import { AuthGuard } from '@nestjs/passport';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { ExpenseWriteScopeGuard } from './expense-write-scope.guard';
import { ExpenseRequestStatus } from '@prisma/client';
import { Request } from 'express';
// CPE Integration - Phase 3
import { CpeRequired, CpeRequiredGuard } from '@/modules/policy-engine';
import { ActionCode } from '@/modules/policy-engine/types/action-code.enum';
import { expensePaymentReversalInput } from './expense-payment-reversal-http.dto';
import { requireIsoCalendarDay } from '../../common/calendar-day.validator';
import { checkUserExpenseIdempotencyKey } from './user-expense-idempotency';
import { AUTOMATION_TRANSITION_KEY_EXCLUSIVE } from './automatic-stage-expense-set';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string };
}

/** Son ödeme günü yazıldıysa Türkiye günü olur, bozuksa 400. Callers: create, createFromPackage, update. */
const withDueDay = <T extends { dueDate?: string }>(dto: T): T =>
  dto?.dueDate ? { ...dto, dueDate: requireIsoCalendarDay(dto.dueDate, 'Son ödeme tarihi') } : dto;

@Controller('expense-requests')
// Sıra bağlayıcıdır: ExpenseWriteScopeGuard bütün yazma uçlarının hedefini (talep ya da dosya; görünmüyorsa 404) dosya politikası
// kapısından (403 + karar kaydı) ÖNCE denetler (K-EK-01, K-EK-08).
@UseGuards(AuthGuard('jwt'), F03ReadGuard, ViewerWriteDenyGuard, ExpenseWriteScopeGuard, CpeRequiredGuard)
export class ExpenseRequestController {
  constructor(
    private readonly service: ExpenseRequestService,
    private readonly gateService: ExpenseGateService,
    private readonly notificationService: ExpenseNotificationService,
    private readonly viewService: ExpenseViewService,
    private readonly calculatorService: ExpenseCalculatorService,
  ) {}

  @Get()
  async findAll(
    @Req() req: AuthRequest,
    @Query('caseId') caseId?: string,
    @Query('clientId') clientId?: string,
    @Query('status') status?: ExpenseRequestStatus,
  ) {
    return this.service.findAll(req.user.tenantId, { caseId, clientId, status }, req.user.id);
  }

  // FINAL R03 F07 EK-6: `GET stats` KALDIRILDI (ürün çağıranı yoktu; ödeme komutuyla kaydedilen ödemeleri göstermiyordu).

  /**
   * W4 D1 — kanonik masraf kalemi kataloğu (API-authoritative TEK kaynak; web ikinci
   * bağımsız sabit liste TAŞIMAZ). DİKKAT: ':id' route'undan ÖNCE tanımlı (route-shadow önlemi).
   */
  @Get('catalog')
  getCatalog() {
    return activeExpenseCatalogForClient();
  }

  @Get('by-case/:caseId')
  async findByCaseId(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    // S2: dosyanın talep listesi aktörün masraf kapsamıyla daralır (GET /expense-requests ile aynı kural).
    await this.service.assertCaseFinanceVisible(req.user.tenantId, req.user.id, caseId); // boş liste "kayıt yok" gibi okunurdu
    return this.service.findByCaseId(req.user.tenantId, caseId, await this.service.readScopeWhere(req.user.tenantId, req.user.id), req.user.id);
  }

  /**
   * Vadesi yaklaşan masraf taleplerini getir
   * GET /expense-requests/due-reminders
   * DİKKAT: ':id' route'undan ÖNCE tanımlı (route-shadow önlemi; F06 R03 PR-3 — önceden ':id' gölgesinde 404 dönüyordu).
   */
  @Get('due-reminders')
  async getDueReminders(@Req() req: AuthRequest, @Query('days') days?: string) {
    // Uç artık erişilebilir: `days` doğrulanır (sayı olmayan / aralık dışı değer geçersiz tarih üretip 500'e düşmesin)
    const daysBeforeDue = days === undefined || days === '' ? 2 : Number(days);
    if (!Number.isInteger(daysBeforeDue) || daysBeforeDue < 0 || daysBeforeDue > 365) {
      throw new BadRequestException('days 0 ile 365 arasında tam sayı olmalıdır');
    }
    // S2: kuyruk aktörün masraf kapsamıyla daralır
    return this.notificationService.findDueReminders(req.user.tenantId, daysBeforeDue, await this.service.readScopeWhere(req.user.tenantId, req.user.id));
  }

  /**
   * Yapılacaklar paneli için bekleyen masraf task'ları
   * GET /expense-requests/pending-tasks
   * DİKKAT: ':id' route'undan ÖNCE tanımlı (route-shadow önlemi; F06 R03 PR-3).
   */
  @Get('pending-tasks')
  async getPendingTasks(@Req() req: AuthRequest) {
    // S2: kuyruk aktörün masraf kapsamıyla daralır
    return this.viewService.getPendingExpenseTasks(req.user.tenantId, await this.service.readScopeWhere(req.user.tenantId, req.user.id));
  }

  /**
   * FINAL R03 F06R03-S9-172 — kullanıcının görebildiği dosyalarda dağıtım kararı bekleyen masraf talepleri (salt okuma, sayfalı).
   * GET /expense-requests/pending-distribution-decisions?page=1&limit=20 (limit en çok 100). Karar dosyada verilir.
   * DİKKAT: ':id' route'undan ÖNCE tanımlı (route-shadow önlemi).
   */
  @Get('pending-distribution-decisions')
  async getPendingDistributionDecisions(@Req() req: AuthRequest, @Query('page') page?: string, @Query('limit') limit?: string) {
    const read = (raw: unknown, name: string, fallback: number, max: number) => {
      const value = raw === undefined || raw === '' ? fallback : typeof raw === 'string' ? Number(raw) : Number.NaN;
      if (!Number.isInteger(value) || value < 1 || value > max) throw new BadRequestException(`${name} 1 ile ${max} arasında tam sayı olmalıdır`);
      return value;
    };
    return this.service.findPendingDistributionDecisions(req.user.tenantId, req.user.id, {
      page: read(page, 'page', 1, 100_000), limit: read(limit, 'limit', 20, 100),
    });
  }

  /**
   * Dosya listesinin masraf kovaları: verilen dosyaların (aktörün kapsamındaki) bütün masraf taleplerinin durum kümesi (salt okuma).
   * GET /expense-requests/case-buckets?caseIds=<kimlik>,<kimlik>… (en çok 100 kimlik)
   * DİKKAT: ':id' route'undan ÖNCE tanımlı (route-shadow önlemi). F07 R03 PR-5.
   */
  @Get('case-buckets')
  async getCaseBuckets(@Req() req: AuthRequest, @Query('caseIds') caseIds?: string | string[]) {
    const ids = (Array.isArray(caseIds) ? caseIds : [caseIds ?? '']).flatMap((value) => String(value).split(',')).map((value) => value.trim()).filter(Boolean);
    // Satır süzgeci büro sınırı + aktörün masraf ve dosya kapsamıdır (GET /expense-requests?caseId ile aynı kural).
    return this.viewService.getCaseExpenseBuckets(req.user.tenantId, ids, await this.service.caseListScopeWhere(req.user.tenantId, req.user.id));
  }

  @Get(':id')
  async findOne(@Req() req: AuthRequest, @Param('id') id: string) {
    await this.service.assertRequestVisible(req.user.tenantId, id, req.user.id); // S2: kapsam dışı = var olmayan (404)
    return this.service.findOne(req.user.tenantId, id);
  }

  @Get(':id/payments/reversal-options')
  getPaymentReversalOptions(@Req() req: AuthRequest, @Param('id') id: string) {
    return this.service.getPaymentReversalOptions(req.user.tenantId, id, req.user.id);
  }

  // No generic collection/approval action substitutes for the POL-A expense-reversal gate in the service.
  @Post(':id/payments/:paymentId/reverse')
  reversePayment(@Req() req: AuthRequest, @Param('id') id: string,
    @Param('paymentId') paymentId: string, @Body() body: unknown) {
    const { reason, documentId } = expensePaymentReversalInput(body);
    return this.service.reversePaymentForActor(req.user.tenantId, id, paymentId, reason, req.user.id, documentId);
  }

  /**
   * Elle masraf talebi. Gövde `idempotencyKey` ZORUNLUDUR (F06 R03 PR-1): aynı kullanıcı işleminin tekrarı AYNI anahtarı,
   * meşru yeni talep YENİ anahtarı gönderir. Eksik anahtar 400; `automation:` önekli anahtar 400.
   */
  @Post()
  async create(@Req() req: AuthRequest, @Body() dto: CreateExpenseRequestDto & { idempotencyKey?: unknown }) {
    return this.service.create(req.user.tenantId, req.user.id, withDueDay(dto), { idempotencyKey: this.userIdempotencyKey(dto?.idempotencyKey, true) });
  }

  /**
   * Kullanıcı uçlarının istek anahtarı kapısı: zorunluluk (elle, paket) ve sunucuya ayrılmış önek reddi (elle, paket, aşama).
   * Callers: create, createFromPackage, createStageExpenses.
   */
  private userIdempotencyKey(raw: unknown, required: boolean): string | undefined {
    const check = checkUserExpenseIdempotencyKey(raw, { required });
    if (!check.ok) throw new BadRequestException({ code: check.code, message: check.message });
    return check.key ?? undefined;
  }

  @Post('from-package')
  async createFromPackage(
    @Req() req: AuthRequest,
    @Body() dto: {
      caseId: string;
      clientId?: string;
      packageCode: string;
      items: Array<{
        itemCode: string;
        label: string;
        suggestedAmount: number;
        finalAmount: number;
        wasOverridden?: boolean;
      }>;
      dueDate?: string;
      notes?: string;
      sendEmail?: boolean;
      sendSms?: boolean;
      sendWhatsapp?: boolean;
      paidByLawyer?: boolean;
      closedCaseReason?: string;
      idempotencyKey?: unknown;
    },
  ) {
    return this.service.createFromPackage(req.user.tenantId, req.user.id, withDueDay(dto), { idempotencyKey: this.userIdempotencyKey(dto?.idempotencyKey, true) });
  }

  @Put(':id')
  async update(@Req() req: AuthRequest, @Param('id') id: string, @Body() dto: UpdateExpenseRequestDto) {
    return this.service.update(req.user.tenantId, id, withDueDay(dto), req.user.id);
  }

  // F06 R03 PR-3: `POST :id/send`, `POST :id/remind` ve `POST :id/finalize` KALDIRILDI. Üçünün de ürün çağıranı yoktu ve
  // gönderim / hatırlatma YAPMADAN yalnız durumu değiştiriyorlardı (`remind` kanıt da aramıyordu). "Gönderildi" ve
  // "hatırlatıldı" durumu yalnız kalıcı gönderim kanıtıyla, gerçek gönderim yollarında yazılır: `POST :id/send-email`,
  // `POST :id/send-reminder`.

  @Post(':id/receive')
  @CpeRequired(ActionCode.RECORD_EXPENSE_PAYMENT, { caseIdFromExpenseParam: true })
  async markAsReceived(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.service.markAsReceived(req.user.tenantId, id, this.paymentInput(body, 'paidAmount'), req.user.id);
  }

  @Post(':id/cancel')
  async cancel(@Req() req: AuthRequest, @Param('id') id: string, @Body() body: { reason?: string } | null) {
    return this.service.cancel(req.user.tenantId, id, body?.reason as string, req.user.id);
  }

  // F06 R03 PR-3: `DELETE :id` KAPATILDI — silme, talebin denetim izini ve istek anahtarını da siliyordu (geçmiş silinmez).
  // Talebi geri çekmenin yolu gerekçeli iptaldir: `POST :id/cancel`.

  // ==================== YENİ ENDPOINT'LER ====================

  /**
   * Otomatik açılış masraf seti oluştur (kapalı / arşivdeki dosyada gövde `closedCaseReason` zorunlu — FINAL R03 K-EK-07)
   * POST /expense-requests/case/:caseId/opening
   */
  @Post('case/:caseId/opening')
  async createOpeningExpenses(@Req() req: AuthRequest, @Param('caseId') caseId: string, @Body() body?: { clientId?: unknown; closedCaseReason?: unknown }) {
    return this.service.createOpeningExpenseSet(caseId, req.user.tenantId, req.user.id, body?.clientId, body?.closedCaseReason);
  }

  /**
   * Otomatik açılış masraf setinin durumu (salt okuma): talep var mı, yoksa peşin harç hesaplanabiliyor mu?
   * GET /expense-requests/case/:caseId/opening-status
   */
  @Get('case/:caseId/opening-status')
  async getOpeningExpenseStatus(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2
    return this.service.getOpeningExpenseAutomationStatus(caseId, req.user.tenantId);
  }

  /**
   * Oluşmamış otomatik masraf setleri ve nedeni (salt okuma): hedef seçimi gerekli / alacaklı ilişkisi eksik / dövizli
   * matrah / beklenmeyen hata. Dosyanın Finans bölümü okur.
   * GET /expense-requests/case/:caseId/automatic-sets
   */
  @Get('case/:caseId/automatic-sets')
  async getAutomaticExpenseSetStatus(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id);
    return this.service.getAutomaticExpenseSetStatus(caseId, req.user.tenantId);
  }

  /**
   * Dağıtım kararındaki masraf iadesi satırına bağlanabilecek masraf talepleri (salt okuma; sunucu taraflı seçici) — F06 R03 PR-4.
   * GET /expense-requests/case/:caseId/reimbursable?currency=<ISO>&caseClientId=<CaseClient.id>
   * `currency` zorunludur; `caseClientId` isteğe bağlıdır (verilirse bu dosyanın ALACAKLI / ORTAK_ALACAKLI kaydı olmalıdır).
   */
  @Get('case/:caseId/reimbursable')
  async getReimbursableExpenses(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Query('currency') currency?: string,
    @Query('caseClientId') caseClientId?: string,
  ) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2: kapsam dışı / başka büro dosyası = 404
    return this.service.listReimbursableExpensesForCase(req.user.tenantId, caseId, currency, caseClientId);
  }

  /**
   * Aşama bazlı masraf seti oluştur
   * POST /expense-requests/case/:caseId/stage/:stageCode
   *
   * Gövde `idempotencyKey` (isteğe bağlı): aynı kullanıcı işleminin tekrarı (çift tıklama, yeniden deneme) AYNI anahtarı,
   * meşru yeni işlem YENİ anahtarı gönderir. Aynı büro + anahtar + aynı içerik → mevcut talep (`idempotentReplay: true`);
   * farklı içerik → 409. Anahtarsız çağrılar mükerrer korumasının DIŞINDADIR. `automation:` önekli anahtar 400 (sunucuya ayrılmış).
   *
   * Gövde `automationTransitionId` (isteğe bağlı): oluşmamış otomatik seti tamamlar. Anahtar kullanıcıdan alınmaz, aşama
   * geçişinden türetilir (aynı geçiş için tek set); `idempotencyKey` ile birlikte gönderilemez (400).
   *
   * Gövde `closedCaseReason`: kapalı / arşivdeki dosyada zorunlu gerekçe (FINAL R03 K-EK-07); yoksa 409.
   */
  @Post('case/:caseId/stage/:stageCode')
  async createStageExpenses(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Param('stageCode') stageCode: string,
    @Body() body?: { idempotencyKey?: unknown; clientId?: unknown; automationTransitionId?: unknown; closedCaseReason?: unknown },
  ) {
    if (body?.automationTransitionId !== undefined && body.automationTransitionId !== null) {
      if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
        throw new BadRequestException({ code: AUTOMATION_TRANSITION_KEY_EXCLUSIVE, message: 'automationTransitionId ile idempotencyKey birlikte gönderilemez' });
      }
      return this.service.createStageExpenseSetForTransition(caseId, stageCode, req.user.tenantId, req.user.id, body.automationTransitionId, body.clientId, body.closedCaseReason);
    }
    return this.service.createStageExpenseSet(caseId, stageCode, req.user.tenantId, req.user.id, {
      idempotencyKey: this.userIdempotencyKey(body?.idempotencyKey, false),
      clientId: body?.clientId,
      closedCaseReason: body?.closedCaseReason,
    });
  }

  /**
   * S8-B FAZ-1b — Masraf DAĞITIM-UYGUNLUĞU onayı (PENDING_APPROVAL → APPROVED). Yalnız APPROVED masraf
   * otomatik dağıtıma (reimbursement) girer. Müvekkile gönderim (send-email) AYRI eksendir; bu iç dağıtım-onayı.
   * POST /expense-requests/:id/approve
   */
  @Post(':id/approve')
  @CpeRequired(ActionCode.APPROVE_EXPENSE, { caseIdFromExpenseParam: true })
  async approveForDistribution(@Req() req: AuthRequest, @Param('id') id: string) {
    return this.service.approveForDistribution(req.user.tenantId, id, req.user.id);
  }

  /**
   * S8-B FAZ-1b — Masraf dağıtım-onayını reddet (PENDING_APPROVAL → REJECTED). Gerekçe (note) ZORUNLUDUR
   * (boşsa servis 400 döner).
   * POST /expense-requests/:id/reject
   */
  @Post(':id/reject')
  @CpeRequired(ActionCode.APPROVE_EXPENSE, { caseIdFromExpenseParam: true })
  async rejectForDistribution(@Req() req: AuthRequest, @Param('id') id: string, @Body() body: { note: string } | null) {
    return this.service.rejectForDistribution(req.user.tenantId, id, req.user.id, body?.note);
  }

  /**
   * Ödeme kaydet
   * POST /expense-requests/:id/payment
   * 
   * @CpeRequired - Tahsilat kaydı MEDIUM risk aksiyon
   */
  @Post(':id/payment')
  @CpeRequired(ActionCode.RECORD_EXPENSE_PAYMENT, { caseIdFromExpenseParam: true })
  async recordPayment(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.service.recordPayment(req.user.tenantId, id, this.paymentInput(body, 'amount'), req.user.id);
  }

  /** Callers: recordPayment and markAsReceived. Runtime validation completes in the shared service command. */
  private paymentInput(body: unknown, amountField: 'amount' | 'paidAmount'): PaymentInput {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Ödeme girdisi geçersiz');
    const input = body as Record<string, unknown>;
    if (typeof input.paymentDate !== 'string' || input.paymentDate.length === 0) throw new BadRequestException('Ödeme tarihi metin olmalıdır');
    return {
      idempotencyKey: input.idempotencyKey as string,
      amount: input[amountField] as number,
      paymentDate: new Date(requireIsoCalendarDay(input.paymentDate, 'Ödeme tarihi')),
      method: input.method as string,
      reference: input.reference as string | undefined,
      notes: input.notes as string | undefined,
      ...(amountField === 'paidAmount' ? { receiptDocId: input.receiptDocId as string | undefined } : {}),
    };
  }

  /**
   * Dosya masraf özeti
   * GET /expense-requests/case/:caseId/summary
   */
  @Get('case/:caseId/summary')
  async getExpenseSummary(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Query('clientId') clientId?: string,
    @Query('remainingCurrency') remainingCurrency?: string,
  ) {
    // clientId opsiyonel → seçili müvekkile filtreli masraf özeti (TM3 Faz7-V). Salt-okuma.
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2: eksik taleplerle özet üretilmez
    if (remainingCurrency !== undefined) return this.service.getExpenseSummaryForCase(req.user.tenantId, caseId, clientId, remainingCurrency);
    return this.service.getExpenseSummaryForCase(req.user.tenantId, caseId, clientId);
  }

  /**
   * Dosya masrafları detaylı
   * GET /expense-requests/case/:caseId/details
   */
  @Get('case/:caseId/details')
  async getExpenseDetails(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2
    return this.service.getExpenseRequestsWithDetails(req.user.tenantId, caseId);
  }

  // ==================== GATE ENDPOINT'LERİ ====================
  // Üç uç da çağıranın bürosuna bağlıdır: başka büronun dosyası, var olmayan dosyayla aynı 404 "Takip bulunamadı" alır.
  // Açılış masrafı belirlenememiş (dövizli / karma) dosyada kapı kilitlidir; okuma / sorgu / indirme muaf.

  /**
   * Gate durumu kontrol et
   * GET /expense-requests/case/:caseId/gate-status
   */
  @Get('case/:caseId/gate-status')
  async getGateStatus(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2
    return this.gateService.checkGateForCase(req.user.tenantId, caseId);
  }

  /**
   * UYAP işlem izni kontrol et
   * GET /expense-requests/case/:caseId/can-perform/:actionType
   */
  @Get('case/:caseId/can-perform/:actionType')
  async canPerformAction(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Param('actionType') actionType: string,
  ) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2
    const canPerform = await this.gateService.canPerformUyapActionForCase(req.user.tenantId, caseId, actionType);
    return { canPerform, actionType };
  }

  /**
   * Gate özeti
   * GET /expense-requests/case/:caseId/gate-summary
   */
  @Get('case/:caseId/gate-summary')
  async getGateSummary(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2
    return this.gateService.getGateSummaryForCase(req.user.tenantId, caseId);
  }

  // ==================== NOTIFICATION ENDPOINT'LERİ ====================

  /**
   * E-posta gönder
   * POST /expense-requests/:id/send-email
   */
  @Post(':id/send-email')
  async sendExpenseEmail(@Req() req: AuthRequest, @Param('id') id: string) {
    // F07 R03 PR-3: aktör / görünüm kapsamı bütün gönderim kapılarından ÖNCE; kapsam dışı = var olmayan talep (404), iz yok.
    await this.service.assertSendActorScope(req.user.tenantId, id, req.user.id);
    return this.service.sendExpenseEmailWithOutcome(req.user.tenantId, id, req.user.id);
  }

  /**
   * Hatırlatma gönder
   * POST /expense-requests/:id/send-reminder
   */
  @Post(':id/send-reminder')
  async sendReminder(@Req() req: AuthRequest, @Param('id') id: string) {
    // F07 R03 PR-3: aktör / görünüm kapsamı hatırlatmanın bütün kapılarından ÖNCE (bkz. send-email).
    await this.service.assertSendActorScope(req.user.tenantId, id, req.user.id);
    return this.notificationService.sendReminder(req.user.tenantId, id, req.user.id);
  }

  /**
   * Gecikme görevi oluştur
   * POST /expense-requests/:id/create-overdue-task
   */
  @Post(':id/create-overdue-task')
  async createOverdueTask(@Req() req: AuthRequest, @Param('id') id: string) {
    // F07 R03 PR-2 (§3.12), K-EK-01: gecikme işaretleme yazma kapsamına bağlıdır; kapsam dışı talep var olmayan taleple aynı
    // 404'ü alır (yazım yok). Bayraklar kapalıyken ek sorgu yoktur; roller değişmez.
    await this.service.assertRequestWritable(req.user.tenantId, id, req.user.id);
    return this.notificationService.createOverdueTask(req.user.tenantId, id, req.user.id);
  }

  // ==================== 3-VIEW ENDPOINT'LERİ ====================

  /**
   * Tek masraf için 3 görünüm
   * GET /expense-requests/:id/three-view
   */
  @Get(':id/three-view')
  async getThreeView(@Req() req: AuthRequest, @Param('id') id: string) {
    await this.service.assertRequestVisible(req.user.tenantId, id, req.user.id); // S2: kapsam dışı = var olmayan (404)
    return this.viewService.getThreeViewData(req.user.tenantId, id);
  }

  /**
   * Dosya için tüm masrafların 3 görünümü
   * GET /expense-requests/case/:caseId/three-view
   */
  @Get('case/:caseId/three-view')
  async getThreeViewForCase(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2
    return this.viewService.getThreeViewDataForCase(req.user.tenantId, caseId);
  }

  /**
   * Finans paneli için dosya masrafları
   * GET /expense-requests/case/:caseId/finance-items
   */
  @Get('case/:caseId/finance-items')
  async getFinanceItems(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    await this.service.assertCaseExpensesVisible(req.user.tenantId, caseId, req.user.id); // S2
    return this.viewService.getExpenseFinanceItems(req.user.tenantId, caseId);
  }

  /**
   * Müvekkil Talepleri paneli için masraf talepleri
   * GET /expense-requests/client/:clientId/requests
   */
  @Get('client/:clientId/requests')
  async getClientRequests(@Req() req: AuthRequest, @Param('clientId') clientId: string) {
    // S2: müvekkilin talepleri aktörün masraf kapsamıyla daralır
    await this.service.assertFinanceVisible(req.user.tenantId, req.user.id, { clientIds: [clientId] }); // boş liste "kayıt yok" gibi okunurdu
    return this.viewService.getExpenseClientRequests(req.user.tenantId, clientId, await this.service.readScopeWhere(req.user.tenantId, req.user.id));
  }

  // ==================== CALCULATOR ENDPOINT'LERİ ====================

  /**
   * Masraf hesaplama önizleme
   * POST /expense-requests/calculate-preview
   */
  @Post('calculate-preview')
  @AllowViewerReadOnlyPost() // okuma/hesap: yazma YAPMAZ (kaynaktan dogrulandi)
  async calculatePreview(
    @Req() req: AuthRequest,
    @Body() body: { principalAmount: number; caseType?: string; stageCode?: string },
  ) {
    const caseData = {
      principalAmount: body.principalAmount,
      caseType: body.caseType || 'ILAMSIZ',
    };

    if (!Number.isFinite(body.principalAmount) || body.principalAmount < 0) {
      throw new BadRequestException('Asıl alacak tutarı belirtilmemiş ya da geçersiz; masraf hesaplanamadı');
    }
    if (body.stageCode && !this.calculatorService.getTemplate(body.stageCode)) {
      throw new BadRequestException(`Bilinmeyen masraf aşaması: ${String(body.stageCode)}`);
    }
    if (body.stageCode && body.stageCode !== 'OPENING') {
      const items = this.calculatorService.calculateStageExpenses(body.stageCode, caseData);
      const total = this.calculatorService.calculateTotal(items);
      return { stageCode: body.stageCode, items, total };
    }

    const items = this.calculatorService.calculateOpeningExpenses(caseData);
    const total = this.calculatorService.calculateTotal(items);
    return { stageCode: 'OPENING', items, total };
  }
}
