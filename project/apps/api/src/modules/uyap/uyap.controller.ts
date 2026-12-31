import { BadRequestException, Controller, Get, Post, Body, Param, Query, UseGuards, Req, Res, Headers, ServiceUnavailableException, UseInterceptors } from '@nestjs/common';
import { AddressWarningInterceptor } from '../debtor/address-warning.interceptor';
import { PathWarningInterceptor } from '../template-engine/path-warning.interceptor';
import { Response } from 'express';
import { UyapService } from './uyap.service';
import { UYAP_SUBMISSION_IDENTITY, UyapXmlService } from './uyap-xml.service';
import { maskIdentity } from '../../common/pii-mask.util';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
// Güvenlik paketi 01 P1: salt okur (VIEWER) rolü bu denetleyicide yazma / yürütme POST'u çağıramaz.
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
// CPE Integration - Phase 3
import { CpeRequired, ScopeResolvers } from '@/modules/policy-engine';
import { ActionCode } from '@/modules/policy-engine/types/action-code.enum';
import { GuidedOpenObserveService } from '../permission-diagnostics/guided-open-observe.service';
import { PushHacizRequestDto } from './dto/haciz-request.dto';
import { isCaseViewScopeEnabled } from '../case/case-view-scope';
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from '../case/case-view-scope.guard';

// CLIENT-SEC-H2A: UyapRequestLog modelinde tenantId kolonu yok — /history tenant-scope
// UYGULANAMAZ (şema-seviyesi eksiklik, kod-only fix yok). Kalıcı şema/migration çözümü ayrı
// ve yetkilendirilmemiş bir iştir (CLIENT-SEC-H2C). Bu, o çözüme kadar fail-closed containment'tır.
const H2A_CONTAINMENT_ERROR = {
  error: 'TENANT_SCOPED_HISTORY_TEMPORARILY_UNAVAILABLE',
  message: 'Bu uç nokta güvenlik incelemesi nedeniyle geçici olarak kullanılamıyor.',
};

// UYAP-RETRY-CONTAIN-01: fail-closed — retryFailedRequests() hiç çağrılmaz, Prisma'ya hiç
// ulaşılmaz. Önceki hâl global (tenant-scope'suz) seçim + kimliksiz çağıran + POA/CPE
// re-doğrulaması olmadan re-dispatch yapıyordu (TRANSPORT-RISK-07). Owner Model D (hard disable)
// seçimiyle kapatıldı; yeniden açılış ayrı bir retry-contract birimine bağlıdır.
const RETRY_CONTAINMENT_ERROR = {
  error: 'UYAP_RETRY_TEMPORARILY_UNAVAILABLE',
  message: 'UYAP yeniden deneme işlemi, tenant ve hukukî yetki doğrulaması tamamlanana kadar kullanılamıyor.',
};

// Güvenlik paketi 01 P1 (owner Ek 90): ViewerWriteDenyGuard JwtAuthGuard'dan SONRA. Okuma nitelikli POST'lar
// (xml/validate, debtor/assets) @AllowViewerReadOnlyPost ile işaretli; öteki POST'lar (gönderim uçları, haciz, test/payment-order,
// xml/import taslağı, retry-failed) salt okura 403 VIEWER_WRITE_DENIED verir.
//
// K-EK-09 (owner 23.12.2026): dosya kimliği taşıyan HER uç (okuma + yazma) D1 dosya görünüm kapsamını ister; kapsam dışı = var
// olmayan = aynı 404, politika kararı ve istek kaydı oluşmaz. Sayaçlar ve müvekkil düzeyi vekâlet sorusu görünen dosyalarla
// sınırlıdır. Kapsam işlem yetkisinin (politika motoru, vekâlet, atama, VIEWER reddi) yerine GEÇMEZ. Bayrak kapalı → bugünkü davranış.
// Kapısız kalanlar dosyaya bağlanmaz: mts/:referenceNo ve lawsuit/status/:evkNo (dış referans sorgusu, dosya satırı okumaz),
// history ve retry-failed (503), xml/validate (saf) ve xml/import (sabit taslak yanıt).
@Controller('uyap')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class UyapController {
  constructor(
    private uyapService: UyapService,
    private uyapXmlService: UyapXmlService,
    // P2b-2: Guided-Open observe adapter (diagnostic only; engelleme yok)
    private guidedOpenObserve: GuidedOpenObserveService,
  ) {}

  /**
   * Vekalet geçerliliğini kontrol et (UYAP işlemi öncesi)
   * @query clientId - Müvekkil ID
   * @query lawyerId - Avukat ID
   */
  @Get('poa/validate')
  async validatePoa(
    @Query('clientId') clientId: string,
    @Query('lawyerId') lawyerId: string,
    @Req() req: any,
  ) {
    const tenantId = req.user?.tenantId;
    // K-EK-09: müvekkilin görünen dosyası yoksa yanıt "vekâlet bulunamadı" ile aynıdır (vekâlet varlığı sızmaz).
    const result = isCaseViewScopeEnabled()
      ? await this.uyapService.validatePowerOfAttorneyForActor(clientId, lawyerId, tenantId, req.user?.id)
      : await this.uyapService.validatePowerOfAttorney(clientId, lawyerId, tenantId);
    return {
      ...result,
      canProceedToUyap: result.isValid,
    };
  }

  /**
   * Takip için tüm vekaletleri kontrol et (UYAP gönderimi öncesi)
   * @param caseId - Takip ID
   */
  @CaseViewScoped() // K-EK-09
  @Get('poa/validate/case/:caseId')
  async validateCasePoa(@Param('caseId') caseId: string, @Req() req: any) {
    const tenantId = req.user?.tenantId;
    const result = await this.uyapService.validateCasePoaForUyap(caseId, tenantId);
    return {
      ...result,
      canProceedToUyap: result.isValid,
      errorCount: result.errors.length,
    };
  }

  /**
   * UYAP bağlantı durumu
   */
  // SEC-XTEN-UYAP-STATS-01: tenantId authenticated principal'dan (@CurrentUser) gelir; body/query
  // tenant authority DEĞİLDİR. Aggregate sayılar artık cross-tenant sızdırılmaz.
  @Get('status')
  async getStatus(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actorUserId?: string) {
    const isConnected = await this.uyapService.checkConnection();
    const stats = await this.uyapService.getStats(tenantId, ...this.scopeActor(actorUserId));

    return {
      connected: isConnected,
      mode: 'STUB', // Gerçek entegrasyon yapıldığında 'LIVE' olacak
      message: 'UYAP entegrasyonu henüz aktif değil. Stub modunda çalışıyor.',
      stats,
    };
  }

  /**
   * İstek istatistikleri
   */
  // SEC-XTEN-UYAP-STATS-01: tenantId authenticated principal'dan (@CurrentUser) gelir.
  @Get('stats')
  async getStats(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actorUserId?: string) {
    return this.uyapService.getStats(tenantId, ...this.scopeActor(actorUserId));
  }

  /** K-EK-09: sayaçlar yalnız aktörün gördüğü dosyaların istekleridir; bayrak kapalıyken servis çağrısı bugünküyle aynıdır. */
  private scopeActor(actorUserId?: string): [string?] {
    return isCaseViewScopeEnabled() ? [actorUserId] : [];
  }

  /**
   * Ödeme emri gönder (test)
   */
  @CaseViewScopedBy('body') // K-EK-09
  @Post('test/payment-order')
  async testPaymentOrder(
    @Body() body: any,
    @CurrentUser('tenantId') tenantId: string,
    @Req() req: any,
    // P05C-P04: opaque retry-token; yalnız evidence flag ON iken kullanılır (default-OFF → yok sayılır).
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.uyapService.sendPaymentOrder(
      {
        caseId: body.caseId || 'test-case',
        executionOfficeCode: body.executionOfficeCode || 'TEST-001',
        creditor: body.creditor || { name: 'Test Alacaklı' },
        debtor: body.debtor || { name: 'Test Borçlu' },
        amount: body.amount || 10000,
        currency: body.currency || 'TRY',
        tenantId,
      },
      tenantId,
      req?.user?.id, // actorUserId = authenticated principal (server-authoritative)
      idempotencyKey,
    );
  }

  /**
   * Tebligat durumu sorgula
   */
  @CaseViewScopedByObject('tebligat', 'id') // K-EK-09
  @Get('tebligat/:id')
  async checkTebligat(@Param('id') id: string, @CurrentUser('tenantId') tenantId: string) {
    return this.uyapService.checkTebligatStatus(id, tenantId);
  }

  /**
   * MTS durumu sorgula
   */
  @Get('mts/:referenceNo')
  async checkMts(@Param('referenceNo') referenceNo: string, @CurrentUser('tenantId') tenantId: string) {
    return this.uyapService.checkMtsStatus(referenceNo, tenantId);
  }

  /**
   * Başarısız istekleri yeniden dene
   */
  @Post('retry-failed')
  async retryFailed() {
    // UYAP-RETRY-CONTAIN-01: fail-closed — service çağrılmaz, Prisma'ya ulaşılmaz.
    throw new ServiceUnavailableException(RETRY_CONTAINMENT_ERROR);
  }

  /**
   * UYAP'a evrak gönder
   */
  /// <remarks>
  /// Güvenlik paketi 01 P1: politika kapısı UYAP_DOCUMENT_SUBMIT (aşamadan bağımsız; kapıları UYAP_SEND ile aynı); aktör
  /// req.user.id. HACIZ_TALEBI 400 UYAP_HACIZ_TALEBI_ENDPOINT_REQUIRED (yalnız /uyap/haciz). Gerçek iletim YOK (taslak).
  /// P5 (owner Ek 94): TAKIP_TALEBI 400 UYAP_TAKIP_TALEBI_XML_SUBMIT_REQUIRED (yalnız xml/submit); aktör vekalete EK olarak
  /// dosyaya atanmış olmalı (kapı ACTING_LAWYER_NOT_ASSIGNED_TO_CASE).
  /// </remarks>
  @CaseViewScopedBy('body') // K-EK-09
  @Post('document/submit')
  async submitDocument(@Body() body: any, @CurrentUser('tenantId') tenantId: string, @Req() req?: any) {
    return this.uyapService.submitDocument({
      caseId: body.caseId,
      documentType: body.documentType,
      documentContent: body.documentContent,
      documentName: body.documentName,
      clientId: body.clientId,
      lawyerId: body.lawyerId,
      tenantId,
    }, tenantId, req?.user?.id);
  }

  /**
   * Takip durumunu sorgula
   */
  @CaseViewScoped() // K-EK-09
  @Get('case/:caseId/status')
  async queryCaseStatus(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('uyapDosyaId') uyapDosyaId?: string,
  ) {
    return this.uyapService.queryCaseStatus(caseId, tenantId, uyapDosyaId);
  }

  /**
   * Borçlu mal varlığı sorgula
   */
  @CaseViewScopedBy('body') // K-EK-09
  @Post('debtor/assets')
  @AllowViewerReadOnlyPost() // okuma: taslak mal varlığı sorgusu; dosya / iş verisi yazmaz (yalnız UyapRequestLog izi, GET sorguları gibi)
  async queryDebtorAssets(@Body() body: { debtorIdentityNo: string; caseId: string }, @CurrentUser('tenantId') tenantId: string) {
    return this.uyapService.queryDebtorAssets(body.debtorIdentityNo, body.caseId, tenantId);
  }

  /**
   * UYAP istek geçmişi
   */
  @Get('history')
  async getRequestHistory(
    @Query('caseId') _caseId?: string,
    @Query('limit') _limit?: string,
  ) {
    // CLIENT-SEC-H2A: fail-closed — service/Prisma'ya hiç ulaşılmaz.
    throw new ServiceUnavailableException(H2A_CONTAINMENT_ERROR);
  }

  /**
   * Haciz talebi gönder
   * 
   * @CpeRequired - Haciz talebi HIGH risk aksiyon
   */
  @CaseViewScopedBy('body') // K-EK-09
  @Post('haciz')
  @CpeRequired(ActionCode.TRIGGER_HACIZ, ScopeResolvers.fromBody)
  async pushHacizRequest(
    // I15-D1-R1: `body: any` KALDIRILDI — dar, typed, class-validator DTO (global
    // ValidationPipe: whitelist+forbidNonWhitelisted+transform). `caseDebtorId` zorunlu.
    @Body() dto: PushHacizRequestDto,
    @CurrentUser('tenantId') tenantId: string,
    @Req() req: any,
    // P05C-P04: opaque retry-token; yalnız evidence flag ON iken kullanılır (default-OFF → yok sayılır).
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.uyapService.pushHacizRequest(
      {
        caseId: dto.caseId,
        caseDebtorId: dto.caseDebtorId,
        targetType: dto.targetType,
        targetDetails: dto.targetDetails,
        amount: dto.amount,
        // tenantId/userId: client-supplied DEĞİLDİR — yalnız trusted execution
        // context'ten (I15-D1-R1: clientId/lawyerId contract'tan kaldırıldı).
        tenantId,
        userId: req.user?.id, // PR-D4e-6: karar-anı audit aktörü
      },
      tenantId,
      req?.user?.id, // P05C-P04: actorUserId = authenticated principal (server-authoritative)
      idempotencyKey,
    );
  }

  // ==================== İLGİLİ DAVA AÇMA ENDPOINT'LERİ ====================

  /**
   * UYAP'a ceza davası (şikayet) gönder
   * Karşılıksız çek, dolandırıcılık vb.
   */
  /// <remarks>
  /// Güvenlik paketi 01 P1: politika kapısı UYAP_LAWSUIT_FILE (aşamadan bağımsız; kapıları UYAP_SEND ile aynı); aktör req.user.id.
  /// </remarks>
  @CaseViewScopedBy('body') // K-EK-09
  @Post('lawsuit/criminal')
  async submitCriminalComplaint(@Body() body: any, @CurrentUser('tenantId') tenantId: string, @Req() req?: any) {
    return this.uyapService.submitCriminalComplaint({
      caseId: body.caseId,
      lawsuitType: body.lawsuitType,
      uyapDavaTuru: body.uyapDavaTuru,
      courtType: body.courtType,
      documentContent: body.documentContent,
      documentName: body.documentName,
      complainant: body.complainant,
      suspect: body.suspect,
      instrumentInfo: body.instrumentInfo,
      clientId: body.clientId,
      lawyerId: body.lawyerId,
      tenantId,
    }, tenantId, req?.user?.id);
  }

  /**
   * UYAP'a hukuk davası gönder
   * İtirazın iptali, tasarrufun iptali vb.
   */
  /// <remarks>
  /// Güvenlik paketi 01 P1: politika kapısı UYAP_LAWSUIT_FILE (aşamadan bağımsız; kapıları UYAP_SEND ile aynı); aktör req.user.id.
  /// </remarks>
  @CaseViewScopedBy('body') // K-EK-09
  @Post('lawsuit/civil')
  async submitCivilLawsuit(@Body() body: any, @CurrentUser('tenantId') tenantId: string, @Req() req?: any) {
    return this.uyapService.submitCivilLawsuit({
      caseId: body.caseId,
      lawsuitType: body.lawsuitType,
      uyapDavaTuru: body.uyapDavaTuru,
      courtType: body.courtType,
      documentContent: body.documentContent,
      documentName: body.documentName,
      plaintiff: body.plaintiff,
      defendant: body.defendant,
      claimAmount: body.claimAmount,
      currency: body.currency,
      relatedExecutionFile: body.relatedExecutionFile,
      clientId: body.clientId,
      lawyerId: body.lawyerId,
      tenantId,
    }, tenantId, req?.user?.id);
  }

  /**
   * İlgili dava durumunu sorgula
   */
  @Get('lawsuit/status/:evkNo')
  async queryRelatedLawsuitStatus(@Param('evkNo') evkNo: string, @CurrentUser('tenantId') tenantId: string) {
    return this.uyapService.queryRelatedLawsuitStatus(evkNo, tenantId);
  }

  // ==================== E-TAKİP XML ENDPOINT'LERİ ====================

  /**
   * Case'den UYAP e-Takip XML'i oluştur
   * GET /uyap/xml/case/:caseId
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapController.generateXmlFromCase() → GET /uyap/xml/case/:caseId (case bazlı UYAP XML üretimi)
  /// </remarks>
  @CaseViewScoped() // K-EK-09
  @UseInterceptors(AddressWarningInterceptor, PathWarningInterceptor)
  @Get('xml/case/:caseId')
  async generateXmlFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ) {
    const xml = await this.uyapXmlService.generateFromCase(caseId, tenantId, { actorUserId: userId });
    const validation = this.uyapXmlService.validateXml(xml);
    
    return {
      xml,
      validation,
      // F1 (DBP-P2-UYAP-CONTRACT-A-P01): legacy/local envelope — resmî sözleşme uyumluluğu İDDİA EDİLMEZ.
      contractMode: 'LEGACY_LOCAL' as const,
      officialContractCompliant: false as const,
      officialContractVersion: null,
      cutoverStatus: 'HOLD' as const,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Case'den UYAP e-Takip XML dosyası indir
   * GET /uyap/xml/case/:caseId/download
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapController.downloadXmlFromCase() → GET /uyap/xml/case/:caseId/download (case bazlı UYAP XML indirme)
  /// </remarks>
  @CaseViewScoped() // K-EK-09
  @UseInterceptors(AddressWarningInterceptor, PathWarningInterceptor)
  @Get('xml/case/:caseId/download')
  async downloadXmlFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
  ) {
    const xml = await this.uyapXmlService.generateFromCase(caseId, tenantId, { actorUserId: userId });
    
    // Dosya adı için case bilgisini al (tenantId zaten bu metotta scope'ta — CLIENT-SEC-H2B)
    const caseData = await this.uyapService.queryCaseStatus(caseId, tenantId);
    const fileName = `e-takip-${caseData.data?.localStatus || caseId}.xml`;
    
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(xml);
  }

  /**
   * XML doğrulama
   * POST /uyap/xml/validate
   */
  @Post('xml/validate')
  @AllowViewerReadOnlyPost() // okuma: saf XML doğrulaması; yazma YAPMAZ (kaynaktan doğrulandı)
  validateXml(@Body() body: { xml?: unknown }) {
    if (typeof body?.xml !== 'string' || !body.xml.trim()) throw new BadRequestException('Doğrulanacak XML metni gönderilmedi');
    return this.uyapXmlService.validateXml(body.xml);
  }

  /**
   * UYAP'a e-Takip XML gönder (STUB)
   * POST /uyap/xml/submit/:caseId
   * 
   * @CpeRequired - UYAP gönderimi HIGH risk aksiyon
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapController.submitXmlToUyap() → POST /uyap/xml/submit/:caseId (case bazlı UYAP XML gönderimi)
  /// Güvenlik paketi 01 P1 (owner Ek 91 B2-a): `@CpeRequired` yalnız işarettir (CpeRequiredGuard bu denetleyiciye bağlı DEĞİL);
  /// UYAP_SEND politika kapısı artık iç `submitDocument(..., UYAP_SEND)` çağrısında TEK kez değerlendirilir (ikinci karar yok).
  /// Mevcut aşama kısıtı KORUNUR (UYAP_SEND aşamaya bağlı); personel / avukat olmayan aktör reddedilir.
  /// </remarks>
  @CaseViewScoped() // K-EK-09
  @UseInterceptors(AddressWarningInterceptor, PathWarningInterceptor)
  @Post('xml/submit/:caseId')
  @CpeRequired(ActionCode.UYAP_SEND)
  async submitXmlToUyap(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Req() req: any,
  ) {
    // Önce vekalet kontrolü
    const poaCheck = await this.uyapService.validateCasePoaForUyap(caseId, tenantId);
    if (!poaCheck.isValid) {
      return {
        success: false,
        error: 'POA_VALIDATION_FAILED',
        message: 'Geçerli vekalet bulunamadı',
        errors: poaCheck.errors,
      };
    }

    // P2b-2 observe (PRE-action; POA gate'ten SONRA, business gönderimden ÖNCE; engelleme YOK).
    // UYAP_SEND = HARDWARE → diagnostic yalnız wouldRequireHardware=true yazar.
    // GÜVENLİK: e-imza/UYAP credential observe'a ASLA geçmez (yalnız actionCode + caseId).
    await this.guidedOpenObserve.observe({
      actorUserId: req.user?.id,
      tenantId,
      caseId,
      actionCode: ActionCode.UYAP_SEND,
    });

    // XML oluştur (Y-60: gönderim belgesi numarayı tam taşır; yanıttaki kısa önizleme maskelenir)
    const xml = await this.uyapXmlService.generateFromCase(caseId, tenantId, UYAP_SUBMISSION_IDENTITY);
    
    // XML doğrula
    const validation = this.uyapXmlService.validateXml(xml);
    if (!validation.isValid) {
      return {
        success: false,
        error: 'XML_VALIDATION_FAILED',
        message: 'XML doğrulama hatası',
        errors: validation.errors,
      };
    }

    // UYAP'a gönder (STUB)
    const result = await this.uyapService.submitDocument({
      caseId,
      documentType: 'TAKIP_TALEBI',
      documentContent: Buffer.from(xml).toString('base64'),
      documentName: `e-takip-${caseId}.xml`,
      tenantId,
    }, tenantId, req?.user?.id, ActionCode.UYAP_SEND);

    // F3 (DBP-P2-UYAP-CONTRACT-A-P01): submitDocument STUB'tir; GERCEK UYAP ILETIMI YOKTUR.
    // Response sahte resmi EVK veya UYAP-a-gonderildi izlenimi URETMEZ.
    return {
      success: result.success,
      mode: 'STUB' as const,
      transmitted: false as const,
      evkNo: null,
      // Yerel simulasyon izleme referansi; resmi dis EVK/evrak numarasi DEGILDIR.
      stubReference: result.evkNo ?? null,
      message: result.success
        ? 'Yerel simülasyon tamamlandı; UYAP sistemine herhangi bir iletim yapılmadı.'
        : (result.errorMessage ?? 'Yerel simülasyon başarısız'),
      xml: xml.replace(/<(tcKimlikNo|vergiNo|mersisNo)>([^<]+)</g, (_m, tag, no) => `<${tag}>${maskIdentity(no)}<`).substring(0, 500) + '...',
    };
  }

  /**
   * UYAP XML Import - XML'den Case oluştur (STUB)
   * POST /uyap/xml/import
   */
  @Post('xml/import')
  async importXml(@Body() body: { xml: string }, @Req() req: any) {
    // Bu endpoint şimdilik stub - gerçek implementasyon için XML parser gerekli
    return {
      success: false,
      message: 'XML import özelliği henüz aktif değil (STUB)',
      hint: 'Bu özellik UYAP entegrasyonu tamamlandığında aktif olacaktır.',
    };
  }
}
