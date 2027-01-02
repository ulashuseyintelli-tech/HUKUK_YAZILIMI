import { Controller, Get, Post, Body, Param, Query, UseGuards, ServiceUnavailableException } from '@nestjs/common';
import { ESignService, ESignRequest } from './esign.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

// CLIENT-SEC-H2A: EsignLog modelinde tenantId kolonu yok — /history ve /stats tenant-scope
// UYGULANAMAZ (şema-seviyesi eksiklik, kod-only fix yok). Kalıcı şema/migration çözümü ayrı
// ve yetkilendirilmemiş bir iştir (CLIENT-SEC-H2C). Bu, o çözüme kadar fail-closed containment'tır.
const H2A_CONTAINMENT_ERROR = {
  error: 'TENANT_SCOPED_HISTORY_TEMPORARILY_UNAVAILABLE',
  message: 'Bu uç nokta güvenlik incelemesi nedeniyle geçici olarak kullanılamıyor.',
};

// F02-D-2 dilim 1 (owner devam talimatı 30.10.2026): VIEWER e-imza isteği başlatamaz (tekil/toplu: dış sağlayıcıya istek +
// esignLog yazımı). `verify` de kapalı: saf hesaplama DEĞİL — imzalı belge dış sağlayıcıya aktarılır (fail-closed). Ölçülen
// boşluk: yalnız JWT; servis yalnız tenant bağlamı soruyor. Kapalı kural OWN-13 §51 / AK-1a / B4-B6. GET uçları DEĞİŞMEZ.
@Controller('esign')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class ESignController {
  constructor(private esignService: ESignService) {}

  /**
   * Provider durumunu kontrol et
   */
  @Get('status')
  async getStatus(@CurrentUser('tenantId') tenantId: string) {
    const status = await this.esignService.checkProviderStatus();
    const stats = await this.esignService.getStats(tenantId);
    return { ...status, stats };
  }

  /**
   * İmza isteği başlat
   */
  @Post('sign')
  async requestSignature(@Body() body: ESignRequest, @CurrentUser('tenantId') tenantId: string) {
    return this.esignService.requestSignature(body, tenantId);
  }

  /**
   * Toplu imza isteği
   */
  @Post('sign/bulk')
  async requestBulkSignature(@Body() body: { requests: ESignRequest[] }, @CurrentUser('tenantId') tenantId: string) {
    return this.esignService.requestBulkSignature(body.requests, tenantId);
  }

  /**
   * İmza durumunu sorgula
   */
  @Get('status/:transactionId')
  async checkSignatureStatus(@Param('transactionId') transactionId: string, @CurrentUser('tenantId') tenantId: string) {
    return this.esignService.checkStatus(transactionId, tenantId);
  }

  /**
   * İmzalı belgeyi doğrula
   */
  @Post('verify')
  async verifySignature(@Body() body: { signedDocument: string }) {
    return this.esignService.verifySignature(body.signedDocument);
  }

  /**
   * İmza geçmişi
   */
  @Get('history')
  async getHistory(
    @Query('documentId') _documentId?: string,
    @Query('signerId') _signerId?: string,
    @Query('status') _status?: string,
    @Query('limit') _limit?: string,
  ) {
    // CLIENT-SEC-H2A: fail-closed — service/Prisma'ya hiç ulaşılmaz.
    throw new ServiceUnavailableException(H2A_CONTAINMENT_ERROR);
  }

  /**
   * İstatistikler
   */
  @Get('stats')
  async getStats() {
    // CLIENT-SEC-H2A: fail-closed — service/Prisma'ya hiç ulaşılmaz.
    // NOT: /esign/status kendi getStats() çağrısını KORUR — bu yalnız bu route'a özgüdür.
    throw new ServiceUnavailableException(H2A_CONTAINMENT_ERROR);
  }
}
