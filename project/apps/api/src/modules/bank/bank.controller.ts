import { F03ReadGuard } from '../../common/f03-read.guard';
import { Controller, Get, Post, Put, Delete, Body, ForbiddenException, NotFoundException, Param, Query, UseGuards, Req, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { BankService } from './bank.service';
import { normalizeOptionalCaseDebtorId } from '../collection/collection-source-identity';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { GuidedOpenObserveService } from '../permission-diagnostics/guided-open-observe.service';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { instantInput } from '../../common/calendar-day.validator';
import { getRequestId } from '../../common/request-id.middleware';
import {
  RECEIPT_AUTHORIZATION_SURFACES,
  ReceiptObjectScopeAuthorizationService,
} from '../collection/receipt-object-scope-authorization.service';
import { PrismaService } from '../../prisma/prisma.service';
import { assertClientFinanceVisible, CLIENT_FINANCE_SCOPE_DENIED, financeVisibleCaseIds, isOfficeFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { CaseViewScopedBy } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

/**
 * K-EK-09 + S7 ("gereksiz dosya / kişi alanları döndürülmez"): aktörün göremediği dosyayla eşleşmiş hareketin dosyayı ya da kişiyi
 * ele verebilen alanları (açıklama ve referans dosya numarası taşıyabilir). Karşı taraf ADI da kişi kimliğidir: R03 §3 kimliği belli
 * içeriği varsayılan olarak kapalı sayar, daha geniş istisna yeni owner kararı ister. Satır, tarih, tutar, yön ve bankanın kendi
 * referansı büro muhasebesinde kalır.
 */
const HIDDEN_CASE_MOVEMENT_FIELDS: ReadonlySet<string> = new Set([
  'matchedCaseId',
  'matchedCollectionId',
  'matchedById',
  'description',
  'referenceNo',
  'counterpartyName',
  'counterpartyIban',
  'counterpartyBank',
]);

// F02-D-2 dilim 1 (owner devam talimatı 30.10.2026): VIEWER banka hesabı ekleyemez, senkron tetikleyemez, hareket eşleştiremez,
// EFT/havale GÖNDEREMEZ (para hareketi). Ölçülen boşluk: yalnız JWT; BankService rol sormuyor; eşleştirmedeki nesne-kapsam
// yetkisi (receiptAuthorization) rol kapısı DEĞİL. Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`
// (JwtAuthGuard'dan SONRA). Hesap listesi ve bakiye okumaları DEĞİŞMEZ.
// F02 P3 K1 (owner kararı 11.11.2026): banka HAREKET okumaları (hesap hareketleri, eşleşmemiş hareketler, hareket istatistiği)
// mevcut ADMIN rolüyle sınırlıdır (`AdminGuard`, metot düzeyi; rol her istekte DB'den okunan güncel roldür). Yeni muhasebe izni
// YOK; kiracı sınırı (servis) ve P3 maskelemesi (hesap hareketleri) aynen korunur.
@Controller('bank')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, F03ReadGuard)
export class BankController {
  constructor(
    private bankService: BankService,
    // P2b-2: Guided-Open observe adapter (diagnostic only; engelleme yok; finansal mantığa DOKUNMAZ)
    private guidedOpenObserve: GuidedOpenObserveService,
    @Optional()
    private receiptAuthorization?: ReceiptObjectScopeAuthorizationService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Yalnız müvekkil mali izni okuması; test modülleri sağlamayabilir (eksikse kapalı).
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /**
   * K-EK-09: hesap ve hareket uçlarının ortak süzgeci — sahibi müvekkil olan eski hesap ve hareketleri, aktör o müvekkilin bir
   * dosyasını görmüyorsa var olmayan hesap / hareketle aynı yanıtı alır (kural: clientAccountFilter). Bayrak kapalı ya da büro
   * geneli izin → undefined (bugünkü sorgu). Büro hesapları değişmez.
   */
  private async accountScope(tenantId: string, actorUserId?: string): Promise<Prisma.BankAccountWhereInput | undefined> {
    const caseScope = await requireCaseViewScope(this.caseViewScope)?.scopeWhere(tenantId, actorUserId);
    return caseScope ? this.bankService.clientAccountFilter(tenantId, caseScope) : undefined;
  }

  /**
   * Hiçbir dosyayla eşleşmemiş hareket hangi müvekkilin parası olduğu bilinmeyen tutardır, toplamlar da onu içerir: büronun bütün
   * müvekkillerine mali izin aranır (owner kararı 27.12.2026, soru 51-B ve 58-A). Ret sabittir, kayıt olup olmadığını söylemez.
   */
  private async assertOfficeFinanceVisible(tenantId: string, actorUserId?: string): Promise<void> {
    if (await isOfficeFinanceHidden(this.prisma, tenantId, actorUserId)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
  }

  // ==================== HESAP YÖNETİMİ ====================

  /**
   * Banka hesabı ekle
   */
  @Post('accounts')
  async addAccount(@CurrentUser('tenantId') tenantId: string, @Body() body: any) {
    return this.bankService.addBankAccount(tenantId, body);
  }

  /**
   * Banka hesaplarını listele
   */
  @Get('accounts')
  async getAccounts(
    @CurrentUser('tenantId') tenantId: string,
    @Query('ownerType') ownerType?: string,
    @Query('ownerId') ownerId?: string,
    @Query('isActive') isActive?: string,
    @Query('isIntegrated') isIntegrated?: string,
    @CurrentUser('id') actorUserId?: string, // sonda: mevcut konumsal çağrılar değişmez
  ) {
    return this.bankService.getBankAccounts(tenantId, {
      ownerType,
      ownerId,
      isActive: isActive === 'true' ? true : isActive === 'false' ? false : undefined,
      isIntegrated: isIntegrated === 'true' ? true : isIntegrated === 'false' ? false : undefined,
    }, await this.accountScope(tenantId, actorUserId));
  }

  /**
   * Hesap bakiyesi sorgula
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - BankController.getBalance() → GET /bank/accounts/:id/balance (hesap bakiyesi sorgular)
  /// - BankService.getBalance() → tenant kontrollü hesap bakiyesi sorgusu
  /// </remarks>
  @Get('accounts/:id/balance')
  async getBalance(@CurrentUser('tenantId') tenantId: string, @Param('id') id: string, @CurrentUser('id') actorUserId?: string) {
    return this.bankService.getBalance(id, tenantId, await this.accountScope(tenantId, actorUserId));
  }

  // ==================== HESAP HAREKETLERİ ====================

  /**
   * Hesap hareketlerini senkronize et
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - BankController.syncTransactions() → POST /bank/accounts/:id/sync (hesap hareketlerini senkronize eder)
  /// - BankService.syncTransactions() → tenant kontrollü hesap hareketi senkronizasyonu
  /// </remarks>
  @Post('accounts/:id/sync')
  async syncTransactions(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: { startDate?: string; endDate?: string },
    @CurrentUser('id') actorUserId?: string,
  ) {
    return this.bankService.syncTransactions(
      id,
      tenantId,
      instantInput(body.startDate, 'Başlangıç tarihi'),
      instantInput(body.endDate, 'Bitiş tarihi'),
      await this.accountScope(tenantId, actorUserId),
    );
  }

  /**
   * Hesap hareketlerini listele
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - BankController.getTransactions() → GET /bank/accounts/:id/transactions (hesap hareketlerini listeler)
  /// - BankService.getTransactions() → tenant kontrollü hesap hareketi listesi
  /// </remarks>
  @Get('accounts/:id/transactions')
  @UseGuards(AdminGuard) // F02 P3 K1: banka hareketi okuması yalnız ADMIN (kiracı sınırı ve P3 maskelemesi aşağıda aynen)
  async getTransactions(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('transactionType') transactionType?: string,
    @Query('isMatched') isMatched?: string,
    @Query('limit') limit?: string,
    @CurrentUser('id') actorUserId?: string, // sonda: mevcut konumsal çağrılar değişmez
  ) {
    const rows = await this.bankService.getTransactions(id, tenantId, {
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
      transactionType,
      isMatched: isMatched === 'true' ? true : isMatched === 'false' ? false : undefined,
      limit: limit ? parseInt(limit) : undefined,
    }, await this.accountScope(tenantId, actorUserId));
    // F02 P3 tarama S7 (owner kararı 09.11.2026): banka hareketleri büro muhasebesi kapsamında kalır (hareket satırları
    // süzülmez). Bayrak açıkken gereksiz dosya / kişi alanları dönmez: ham banka yükü (`rawData`) hiç dönmez; eşleşen dosya
    // ve tahsilat kimliği yalnız dosya aktöre görünüyorsa döner. Ayrı muhasebe izni YOK; okuma K1 ile ADMIN rolüne sınırlı (yukarıdaki AdminGuard).
    // K-EK-09: görünmeyen dosyayla eşleşmiş satırda dosyayı / kişiyi ele veren öteki serbest alanlar da boş döner (HIDDEN_CASE_MOVEMENT_FIELDS).
    const viewScope = requireCaseViewScope(this.caseViewScope);
    const list = rows as Array<Record<string, unknown> & { matchedCaseId?: string | null }>;
    const matched = list.map((row) => row.matchedCaseId);
    // Soru 61 (A): eşleşme o dosyanın tahsilatıdır; mali izin yoksa satır aynı kuralla dosyasız ve kişisiz döner.
    const finance = await financeVisibleCaseIds(this.prisma, tenantId, actorUserId, matched.filter((id): id is string => !!id));
    const visible = viewScope ? await viewScope.visibleCaseIds(tenantId, actorUserId, matched) : null;
    return list.map(({ rawData: _rawData, ...row }) =>
      row.matchedCaseId && ((visible && !visible.has(row.matchedCaseId)) || !finance.has(row.matchedCaseId))
        ? Object.fromEntries(Object.entries(row).map(([field, value]) => [field, HIDDEN_CASE_MOVEMENT_FIELDS.has(field) ? null : value]))
        : row,
    );
  }

  /**
   * İşlemi dosyayla eşleştir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - BankController.matchTransaction() → POST /bank/transactions/:id/match (banka hareketini dosyayla eşleştirir)
  /// - BankService.matchTransaction() → tenant kontrollü banka hareketi eşleştirme
  /// </remarks>
  @Post('transactions/:id/match')
  @CaseViewScopedBy('body', 'caseId', { optional: true }) // K-EK-09: onay jetonundan ÖNCE dosya kapsamı; kimlik yoksa ucun kendi 400'ü
  async matchTransaction(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    // K3-L: caseDebtorId = hesabına ödeme yapılan borçlu (isteğe bağlı); gönderen banka hareketindeki counterpartyName'dir.
    @Body() body: { caseId: string; caseDebtorId?: string; confirmationToken?: string; confirmedNotSecurityDeposit?: boolean },
    @CurrentUser('id') userId: string,
    @Req() req: any,
  ) {
    if (!this.receiptAuthorization) {
      throw new ServiceUnavailableException({ code: 'RECEIPT_AUTHORIZATION_BOUNDARY_UNAVAILABLE' });
    }
    // Satır içi gövde tipi class-validator'dan geçmez: string olmayan değer 400; AYNI normalize değer hem onay
    // jetonu bağlamasına hem servise verilir.
    const caseDebtorId = normalizeOptionalCaseDebtorId(body?.caseDebtorId);
    const confirmedNotSecurityDeposit = body?.confirmedNotSecurityDeposit === true; // soru 25-A
    // K-EK-09: hareket aktörün göremediği bir dosyayla zaten eşleşmişse ya da görünmeyen müvekkilin hesabındaysa var olmayan
    // hareketle AYNI yanıt (aşağıdaki sınırın "hareket yok" gövdesi); eşleme çakışması (409) ve dosya kimliği eksikliği (400)
    // gizli hareketi ele vermez.
    const viewScope = requireCaseViewScope(this.caseViewScope);
    if (viewScope) {
      const movement = await this.bankService.findMovementCase(id, tenantId, await this.accountScope(tenantId, userId));
      if (!movement || (movement.matchedCaseId && !(await viewScope.isCaseVisible(tenantId, userId, movement.matchedCaseId)))) {
        throw new NotFoundException({ code: 'RECEIPT_BANK_TRANSACTION_NOT_FOUND' });
      }
    }
    const caseId = await this.receiptAuthorization.resolveBankCaseId({
      tenantId,
      transactionId: id,
      requestedCaseId: body.caseId,
    });
    // Soru 61 (A): eşleştirme dosyaya tahsilat yazar.
    await assertClientFinanceVisible(this.prisma, tenantId, userId, { cases: { id: caseId } });
    const authorization = await this.receiptAuthorization.authorize({
      tenantId,
      actorUserId: userId,
      caseId,
      surface: RECEIPT_AUTHORIZATION_SURFACES.BANK_MATCH,
      // Onay jetonu borçlu alanına da bağlanır; alan yoksa eski bağlama hash'i korunur.
      payload: { transactionId: id, caseId, ...(caseDebtorId ? { caseDebtorId } : {}), ...(confirmedNotSecurityDeposit ? { confirmedNotSecurityDeposit } : {}) },
      confirmationToken: body.confirmationToken,
    });
    if (authorization.kind === 'ENVELOPE') return authorization.envelope;

    return this.bankService.matchTransaction(
      id,
      caseId,
      userId,
      tenantId,
      getRequestId(req),
      caseDebtorId || confirmedNotSecurityDeposit ? { ...(caseDebtorId ? { caseDebtorId } : {}), ...(confirmedNotSecurityDeposit ? { confirmedNotSecurityDeposit } : {}) } : undefined,
    );
  }

  /**
   * Eşleşmemiş işlemleri getir
   */
  @Get('transactions/unmatched')
  @UseGuards(AdminGuard) // F02 P3 K1: banka hareketi okuması yalnız ADMIN
  async getUnmatchedTransactions(
    @CurrentUser('tenantId') tenantId: string,
    @Query('limit') limit?: string,
    @CurrentUser('id') actorUserId?: string, // sonda: mevcut konumsal çağrılar değişmez
  ) {
    await this.assertOfficeFinanceVisible(tenantId, actorUserId);
    const rows = await this.bankService.getUnmatchedTransactions(tenantId, limit ? parseInt(limit) : undefined, await this.accountScope(tenantId, actorUserId));
    // S7 + K-EK-09: dosyaya bağlanamayan satır büro yönetimi yetkisinde kalır; ham banka yükü (`rawData`) bayrak açıkken burada da dönmez.
    if (!requireCaseViewScope(this.caseViewScope)) return rows;
    return (rows as Array<Record<string, unknown>>).map(({ rawData: _rawData, ...row }) => row);
  }

  // ==================== TRANSFER ====================

  /**
   * EFT/Havale gönder
   */
  @Post('transfer')
  async sendTransfer(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() body: {
      fromIban: string;
      toIban: string;
      amount: number;
      currency?: string;
      description?: string;
      referenceNo?: string;
    },
  ) {
    // P2b-2 observe (PRE-action; JwtAuthGuard'dan SONRA, business transferden ÖNCE; engelleme YOK).
    // BANK_TRANSFER = guarded-edge APPROVAL → diagnostic yalnız wouldRequireApproval=true yazar.
    // GİZLİLİK: IBAN/tutar/açıklama/referenceNo/alıcı observe'a ASLA geçmez; caseId yok (account-scoped).
    await this.guidedOpenObserve.observe({
      actorUserId: userId,
      tenantId,
      actionCode: ActionCode.BANK_TRANSFER,
    });
    return this.bankService.sendTransfer(tenantId, {
      fromIban: body.fromIban,
      toIban: body.toIban,
      amount: body.amount,
      currency: body.currency || 'TRY',
      description: body.description,
      referenceNo: body.referenceNo,
    }, await this.accountScope(tenantId, userId));
  }

  // ==================== İSTATİSTİKLER ====================

  /**
   * Banka istatistikleri
   */
  @Get('stats')
  @UseGuards(AdminGuard) // F02 P3 K1: hareket sayıları ve gelen / giden toplamları — yalnız ADMIN
  async getStats(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actorUserId?: string) {
    await this.assertOfficeFinanceVisible(tenantId, actorUserId);
    return this.bankService.getStats(tenantId);
  }
}
