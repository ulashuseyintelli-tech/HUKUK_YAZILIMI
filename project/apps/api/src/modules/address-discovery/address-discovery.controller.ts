import { F03ClosedSectionGuard, F03ReadGuard } from '../../common/f03-read.guard';
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  Optional,
  NotFoundException,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CaseViewScoped, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { DebtorCaseViewScoped } from '../debtor/debtor-case-view-scope.guard';
import { attemptsInForce } from '../debtor/service-status-history';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { AddressDiscoveryService } from './address-discovery.service';
import { ClientInfoRequestService } from './client-info-request.service';
import { ConfidenceScoreService } from './confidence-score.service';
import { CrossFileService } from './cross-file.service';
import { UyapQueryService } from './uyap-query.service';
import { InstitutionLetterService } from './institution-letter.service';
import { CreateClientInfoRequestDto } from './dto/client-info-request.dto';
import type { ClientWorkspaceCommandActor } from '../client/client-workspace-command-authority';
import { CreateUyapQueryDto, UpdateUyapQueryResponseDto, ProcessQueryAddressesDto } from './dto/uyap-query.dto';
import { CreateInstitutionLetterDto, MarkLetterAsSentDto, MarkLetterAsRespondedDto } from './dto/institution-letter.dto';

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER müvekkil bilgi talebi / kurum yazısı / UYAP sorgusu / araştırma / adres kopyalama / skor güncelleme YAZAMAZ (17 yazma; servisler rol sormuyor). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('address-discovery')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class AddressDiscoveryController {
  constructor(
    private addressDiscoveryService: AddressDiscoveryService,
    private clientInfoRequestService: ClientInfoRequestService,
    private confidenceScoreService: ConfidenceScoreService,
    private crossFileService: CrossFileService,
    private uyapQueryService: UyapQueryService,
    private institutionLetterService: InstitutionLetterService,
    // F02 P3 tarama S4 / K-EK-09: çapraz dosya okuma ve yazmada dosya süzgeci (bayrak açıkken zorunlu; yoksa 403)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /** D-3a: aktör ve tenant YALNIZ sunucu tarafı JWT'den; gövdeden aktör/tenant alınmaz. */
  private actorOf(req: any): ClientWorkspaceCommandActor {
    return { userId: req?.user?.id, tenantId: req?.user?.tenantId, role: req?.user?.role };
  }

  /**
   * K-EK-09: dosya borçlusu GÖVDEDEN gelir (yol kapısı uygulanamaz). Dosyası aktöre görünmüyorsa ya da kayıt yoksa aynı 404;
   * bayrak kapalı → denetim yok.
   *
   * @remarks Çağrıldığı yerler: createUyapQuery() → POST uyap-query; createInstitutionLetter() → POST institution-letter
   */
  private async assertCaseDebtorVisible(req: any, caseDebtorId: string): Promise<void> {
    const scope = requireCaseViewScope(this.caseViewScope);
    if (scope && !(await scope.isCaseObjectVisible(req.user.tenantId, req.user.id, 'caseDebtor', caseDebtorId))) {
      throw new NotFoundException('Dosya bulunamadı');
    }
  }

  // ==================== CLIENT INFO REQUEST ====================

  /**
   * Müvekkil bilgi talebi oluştur ve gönder
   */
  @Post('client-info-request')
  @UseGuards(F03ReadGuard)
  async createClientInfoRequest(
    @Request() req: any,
    @Body() dto: CreateClientInfoRequestDto,
  ) {
    return this.clientInfoRequestService.createRequest(req.user.tenantId, dto, this.actorOf(req));
  }

  /**
   * Dosya için müvekkil bilgi taleplerini getir
   */
  @CaseViewScoped() // F02 P3 tarama S4: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('client-info-request/case/:caseId')
  async getClientInfoRequestsForCase(
    @Request() req: any,
    @Param('caseId') caseId: string,
    @Query('clientId') clientId?: string,
  ) {
    return this.clientInfoRequestService.getRequestsForCase(req.user.tenantId, caseId, this.actorOf(req), clientId);
  }

  /**
   * F08 R03 (§3.5): talep penceresinin varsayılan alıcısı (sunucunun kanonik çözümleyicisinin
   * seçeceği adres). Yetki gönderimle aynıdır; servis kapısı uygular.
   */
  @CaseViewScoped()
  @Get('client-info-request/case/:caseId/default-recipient')
  async getClientInfoRequestDefaultRecipient(
    @Request() req: any,
    @Param('caseId') caseId: string,
    @Query('clientId') clientId?: string,
  ) {
    return this.clientInfoRequestService.getDefaultRecipient(req.user.tenantId, caseId, clientId, this.actorOf(req));
  }

  /**
   * Tek bir talebi getir
   */
  @CaseViewScopedByObject('clientInfoRequest', 'id') // F02 P3 tarama S4: dosya talep satırından çözülür
  @Get('client-info-request/:id')
  async getClientInfoRequest(
    @Request() req: any,
    @Param('id') id: string,
  ) {
    return this.clientInfoRequestService.getRequest(req.user.tenantId, id, this.actorOf(req));
  }

  /**
   * Yanıt alındı olarak işaretle
   */
  @Put('client-info-request/:id/respond')
  @UseGuards(F03ReadGuard)
  async markClientInfoRequestAsResponded(
    @Request() req: any,
    @Param('id') id: string,
    @Body() body: { notes?: string },
    @Query('clientId') clientId?: string,
    @Query('caseId') caseId?: string,
  ) {
    return this.clientInfoRequestService.markAsResponded(
      req.user.tenantId,
      id,
      this.actorOf(req),
      body.notes,
      clientId === undefined && caseId === undefined ? undefined : { clientId, caseId },
    );
  }

  /**
   * Hatırlatma gönder
   */
  @Post('client-info-request/:id/reminder')
  @UseGuards(F03ReadGuard)
  async sendClientInfoRequestReminder(
    @Request() req: any,
    @Param('id') id: string,
    @Query('clientId') clientId?: string,
    @Query('caseId') caseId?: string,
  ) {
    return this.clientInfoRequestService.sendReminder(req.user.tenantId, id, this.actorOf(req),
      clientId === undefined && caseId === undefined ? undefined : { clientId, caseId });
  }

  /**
   * Yanıt yok olarak işaretle
   */
  @Put('client-info-request/:id/no-response')
  @UseGuards(F03ReadGuard)
  async markClientInfoRequestAsNoResponse(
    @Request() req: any,
    @Param('id') id: string,
    @Query('clientId') clientId?: string,
    @Query('caseId') caseId?: string,
  ) {
    return this.clientInfoRequestService.markAsNoResponse(req.user.tenantId, id, this.actorOf(req),
      clientId === undefined && caseId === undefined ? undefined : { clientId, caseId });
  }

  // ==================== CROSS-FILE ====================

  /**
   * Aynı borçluyu diğer dosyalarda bul
   */
  @DebtorCaseViewScoped('debtorId') // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get('cross-file/:debtorId')
  async findSameDebtor(
    @Request() req: any,
    @Param('debtorId') debtorId: string,
  ) {
    // F02 P3 tarama S4: borçlu kimlikli yanıtta dosya ayrıntıları yalnız aktöre görünen dosyalardan (bayrak kapalı → bugünkü çağrı).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return caseFilter
      ? this.crossFileService.findSameDebtor(req.user.tenantId, debtorId, caseFilter)
      : this.crossFileService.findSameDebtor(req.user.tenantId, debtorId);
  }

  /**
   * Diğer dosyalardaki adresleri getir
   */
  @DebtorCaseViewScoped('debtorId') // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @UseGuards(F03ClosedSectionGuard) // R06b S26: kısıtlı profilde adres listeleri kapalıdır
  @Get('cross-file/:debtorId/addresses')
  async getCrossFileAddresses(
    @Request() req: any,
    @Param('debtorId') debtorId: string,
    @Query('currentCaseId') currentCaseId: string,
  ) {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id); // F02 P3 tarama S4
    return caseFilter
      ? this.crossFileService.getAddressesFromOtherCases(req.user.tenantId, debtorId, currentCaseId, caseFilter)
      : this.crossFileService.getAddressesFromOtherCases(req.user.tenantId, debtorId, currentCaseId);
  }

  /**
   * Adresi mevcut dosyaya kopyala
   */
  @Post('cross-file/copy-address')
  async copyAddressToCase(
    @Request() req: any,
    @Body() body: { sourceAddressId: string; targetDebtorId: string },
  ) {
    // K-EK-09: kaynak ve hedef borçlu aktöre görünen en az bir dosyada olmalı (bayrak kapalı → süzgeç yok).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.crossFileService.copyAddressToCase(
      req.user.tenantId,
      body.sourceAddressId,
      body.targetDebtorId,
      caseFilter,
    );
  }

  /**
   * Cross-file adres sayısını getir
   */
  @DebtorCaseViewScoped('debtorId') // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get('cross-file/:debtorId/count')
  async getCrossFileAddressCount(
    @Request() req: any,
    @Param('debtorId') debtorId: string,
    @Query('currentCaseId') currentCaseId: string,
  ) {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id); // F02 P3 tarama S4
    const count = caseFilter
      ? await this.crossFileService.getCrossFileAddressCount(req.user.tenantId, debtorId, currentCaseId, caseFilter)
      : await this.crossFileService.getCrossFileAddressCount(req.user.tenantId, debtorId, currentCaseId);
    return { count };
  }

  // ==================== CONFIDENCE SCORE ====================

  /**
   * Adres güven skorunu getir.
   *
   * ACT-10 (2026-07-05): GET-içi-yazma anti-pattern'i düzeltildi — önceden `updateAddressScore()`
   * (hesapla+persist) çağrılıyordu, artık `computeAddressScore()` (yalnız hesapla, YAZMAZ) çağrılıyor.
   * Persist eden yol yalnız POST confidence/debtor/:debtorId/update-all'da kalır.
   *
   * @remarks Çağrıldığı yerler:
   * - (yeni FE entegrasyonu olursa) GET /address-discovery/confidence/:addressId
   */
  @Get('confidence/:addressId')
  async getConfidenceScore(
    @Request() req: any,
    @Param('addressId') addressId: string,
  ) {
    // Tenant boundary: ham addressId başka tenant'ın adresine erişemesin (cross-tenant okuma+yazma engeli).
    // F09 Y-19: bayrak açıkken adresin borçlusu aktöre görünen bir dosyada olmalı; değilse var olmayanla aynı 404.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    const scope = caseFilter ? ([caseFilter] as const) : ([] as const);
    await this.confidenceScoreService.assertAddressBelongsToTenant(req.user.tenantId, addressId, ...scope);
    const score = await this.confidenceScoreService.computeAddressScore(req.user.tenantId, addressId, ...scope);
    return { score };
  }

  /**
   * Güven skoru detaylarını getir
   */
  @Get('confidence/:addressId/breakdown')
  async getConfidenceScoreBreakdown(
    @Request() req: any,
    @Param('addressId') addressId: string,
  ) {
    // Tenant boundary: ham addressId başka tenant'ın adresine erişemesin.
    // F09 Y-19 / Y-48: dosya kapsamı; tebligat oranı da yalnız görünen dosyalardan.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    await this.confidenceScoreService.assertAddressBelongsToTenant(req.user.tenantId, addressId, ...(caseFilter ? ([caseFilter] as const) : ([] as const)));
    // Önce adresi al
    const address = await this.confidenceScoreService['prisma'].debtorAddress.findUnique({
      where: { id: addressId },
      include: {
        serviceHistory: { ...(caseFilter ? { where: { caseDebtor: { case: caseFilter } } } : {}), select: { id: true, caseDebtorId: true, note: true, toStatus: true } },
      },
    });

    if (!address) {
      return { error: 'Adres bulunamadı' };
    }

    const attempts = await attemptsInForce(this.confidenceScoreService['prisma'], req.user.tenantId, address.serviceHistory);
    const totalNotifications = attempts.length;
    const successfulNotifications = attempts.filter(
      (h: any) => h.toStatus === 'DELIVERED'
    ).length;

    return this.confidenceScoreService.getScoreBreakdown({
      source: address.source,
      verified: address.verified,
      verifiedAt: address.verifiedAt,
      updatedAt: address.updatedAt,
      totalNotifications,
      successfulNotifications,
    });
  }

  /**
   * Borçlunun tüm adreslerinin skorlarını güncelle
   */
  @Post('confidence/debtor/:debtorId/update-all')
  async updateAllScoresForDebtor(
    @Request() req: any,
    @Param('debtorId') debtorId: string,
  ) {
    // Tenant boundary: ham debtorId başka tenant'ın borçlusuna erişemesin (cross-tenant yazma engeli).
    // K-EK-09: bayrak açıkken borçlu aktöre görünen en az bir dosyada olmalı; değilse var olmayanla aynı 404.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    await (caseFilter
      ? this.confidenceScoreService.assertDebtorBelongsToTenant(req.user.tenantId, debtorId, caseFilter)
      : this.confidenceScoreService.assertDebtorBelongsToTenant(req.user.tenantId, debtorId));
    await this.confidenceScoreService.updateAllScoresForDebtor(req.user.tenantId, debtorId);
    return { success: true };
  }

  // ==================== RESEARCH STATUS ====================

  /**
   * Araştırma durumunu getir
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get('research/:caseDebtorId')
  async getResearchStatus(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    // F09 Y-48: çapraz dosya sayacı yalnız görünen dosyaları sayar.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.addressDiscoveryService.getResearchStatus(
      req.user.tenantId,
      caseDebtorId,
      ...(caseFilter ? ([caseFilter] as const) : ([] as const)),
    );
  }

  /**
   * Araştırmayı başlat
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Post('research/:caseDebtorId/start')
  async startResearch(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    return this.addressDiscoveryService.startResearch(
      req.user.tenantId,
      caseDebtorId,
    );
  }

  /**
   * Sonraki aksiyonu öner
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get('research/:caseDebtorId/suggestions')
  async getSuggestions(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    // F09 Y-48: "başka dosyalarda adres var" önerisi yalnız görünen dosyalardan üretilir.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.addressDiscoveryService.suggestNextAction(
      req.user.tenantId,
      caseDebtorId,
      ...(caseFilter ? ([caseFilter] as const) : ([] as const)),
    );
  }

  /**
   * Araştırma timeline'ını getir
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get('research/:caseDebtorId/timeline')
  async getResearchTimeline(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    return this.addressDiscoveryService.getResearchTimeline(
      req.user.tenantId,
      caseDebtorId,
      this.actorOf(req),
    );
  }

  /**
   * Araştırmayı tamamla
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Put('research/:caseDebtorId/complete')
  async completeResearch(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    return this.addressDiscoveryService.completeResearch(
      req.user.tenantId,
      caseDebtorId,
    );
  }

  /**
   * Araştırmayı tükendi olarak işaretle
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Put('research/:caseDebtorId/exhausted')
  async markAsExhausted(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    return this.addressDiscoveryService.markAsExhausted(
      req.user.tenantId,
      caseDebtorId,
    );
  }

  // ==================== UYAP QUERIES ====================

  /**
   * UYAP sorgusu oluştur
   */
  @Post('uyap-query')
  async createUyapQuery(
    @Request() req: any,
    @Body() dto: CreateUyapQueryDto,
  ) {
    await this.assertCaseDebtorVisible(req, dto.caseDebtorId);
    return this.uyapQueryService.createQuery(
      req.user.tenantId,
      req.user.id,
      dto,
    );
  }

  /**
   * Borçlu için UYAP sorgularını getir
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get('uyap-query/debtor/:caseDebtorId')
  async getUyapQueriesForDebtor(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    return this.uyapQueryService.getQueriesForDebtor(
      req.user.tenantId,
      caseDebtorId,
    );
  }

  /**
   * Tek bir sorguyu getir
   */
  @CaseViewScopedByObject('uyapQuery', 'id') // F02 P3 tarama S4: dosya, sorgunun dosya borçlusundan çözülür
  @Get('uyap-query/:id')
  async getUyapQuery(
    @Request() req: any,
    @Param('id') id: string,
  ) {
    return this.uyapQueryService.getQuery(req.user.tenantId, id);
  }

  /**
   * Sorgu sonucunu kaydet (manuel giriş)
   */
  @CaseViewScopedByObject('uyapQuery', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Put('uyap-query/:id/response')
  async recordUyapQueryResponse(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateUyapQueryResponseDto,
  ) {
    return this.uyapQueryService.recordQueryResponse(
      req.user.tenantId,
      id,
      dto,
      req.user.id,
    );
  }

  /**
   * Sorgudan gelen adresleri işle
   */
  @CaseViewScopedByObject('uyapQuery', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Post('uyap-query/:id/process-addresses')
  async processUyapQueryAddresses(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: ProcessQueryAddressesDto,
  ) {
    return this.uyapQueryService.processQueryAddresses(
      req.user.tenantId,
      id,
      dto.addresses,
    );
  }

  /**
   * Önerilen sorguları getir
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get('uyap-query/debtor/:caseDebtorId/suggestions')
  async getSuggestedUyapQueries(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    return this.uyapQueryService.getSuggestedQueries(
      req.user.tenantId,
      caseDebtorId,
    );
  }

  /**
   * Tüm sorgu tiplerini getir
   */
  @Get('uyap-query-types')
  async getUyapQueryTypes() {
    return this.uyapQueryService.getAllQueryTypes();
  }

  // ==================== INSTITUTION LETTERS ====================

  /**
   * Kurum yazısı oluştur
   */
  @Post('institution-letter')
  async createInstitutionLetter(
    @Request() req: any,
    @Body() dto: CreateInstitutionLetterDto,
  ) {
    await this.assertCaseDebtorVisible(req, dto.caseDebtorId);
    return this.institutionLetterService.createLetter(req.user.tenantId, dto);
  }

  /**
   * Borçlu için kurum yazılarını getir
   */
  @CaseViewScopedByObject('caseDebtor', 'caseDebtorId') // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get('institution-letter/debtor/:caseDebtorId')
  async getInstitutionLettersForDebtor(
    @Request() req: any,
    @Param('caseDebtorId') caseDebtorId: string,
  ) {
    return this.institutionLetterService.getLettersForDebtor(
      req.user.tenantId,
      caseDebtorId,
    );
  }

  /**
   * Tek bir yazıyı getir
   */
  @CaseViewScopedByObject('institutionLetter', 'id') // F02 P3 tarama S4: dosya, yazının dosya borçlusundan çözülür
  @Get('institution-letter/:id')
  async getInstitutionLetter(
    @Request() req: any,
    @Param('id') id: string,
  ) {
    return this.institutionLetterService.getLetter(req.user.tenantId, id);
  }

  /**
   * Yazıyı gönderildi olarak işaretle
   */
  @CaseViewScopedByObject('institutionLetter', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Put('institution-letter/:id/sent')
  async markInstitutionLetterAsSent(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: MarkLetterAsSentDto,
  ) {
    return this.institutionLetterService.markAsSent(
      req.user.tenantId,
      id,
      dto,
    );
  }

  /**
   * Yanıt alındı olarak işaretle
   */
  @CaseViewScopedByObject('institutionLetter', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Put('institution-letter/:id/responded')
  async markInstitutionLetterAsResponded(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: MarkLetterAsRespondedDto,
  ) {
    return this.institutionLetterService.markAsResponded(
      req.user.tenantId,
      id,
      dto,
      req.user.id,
    );
  }

  /**
   * Yanıt yok olarak işaretle
   */
  @CaseViewScopedByObject('institutionLetter', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Put('institution-letter/:id/no-response')
  async markInstitutionLetterAsNoResponse(
    @Request() req: any,
    @Param('id') id: string,
  ) {
    return this.institutionLetterService.markAsNoResponse(req.user.tenantId, id);
  }

  /**
   * Yazıyı sil (sadece taslak)
   */
  @CaseViewScopedByObject('institutionLetter', 'id') // K-EK-09: yazma da dosya kapsamında (kapsam dışı / yok 404)
  @Delete('institution-letter/:id')
  async deleteInstitutionLetter(
    @Request() req: any,
    @Param('id') id: string,
  ) {
    return this.institutionLetterService.deleteLetter(req.user.tenantId, id);
  }

  /**
   * Kurum şablonlarını getir
   */
  @Get('institution-templates')
  async getInstitutionTemplates() {
    return this.institutionLetterService.getInstitutionTemplates();
  }
}
