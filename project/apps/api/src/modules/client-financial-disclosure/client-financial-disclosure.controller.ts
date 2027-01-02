import { CanActivate, Injectable } from '@nestjs/common';
import { limited } from '../../common/f03-boundary';
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
  Optional,
  Inject,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { withFinanceCases } from '../work-scope-permission/client-finance-scope';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import {
  isDisclosurePublicationEnabled,
  isDisclosureWriteEnabled,
} from './client-financial-disclosure-activation';
import { ClientFinancialDisclosureApprovalService } from './client-financial-disclosure-approval.service';
import { ClientFinancialDisclosureOfficeService } from './client-financial-disclosure-office-service';
import { ClientFinancialDisclosurePublicationService } from './client-financial-disclosure-publication.service';
import { ClientFinancialDisclosureWriterService } from './client-financial-disclosure-writer.service';
import { ClientFinancialDisclosureOfficeQueryDto } from './dto/client-financial-disclosure-office.dto';
import {
  CancelClientFinancialDisclosureDto,
  CloseClientFinancialDisclosureSendDto,
  CompleteDisclosureOfficeApprovalDto,
  RequestDisclosureContentApprovalDto,
  ReverseClientFinancialDisclosureDto,
  SupersedeClientFinancialDisclosureDto,
  CreateClientFinancialDisclosureCorrectionDto,
} from './dto/client-financial-disclosure.dto';

// The limited database role has no read or write access to disclosure tables.
@Injectable()
class FinancialDisclosureAccessGuard implements CanActivate {
  canActivate(): boolean {
    if (limited) {
      throw new ForbiddenException({
        code: 'F03_READ_ONLY', message: 'Bu bölüm bu kurulumda kapalı. Gerekiyorsa sistem yöneticinize başvurun.',
      });
    }
    return true;
  }
}

/**
 * Financial Disclosure approval/publication HTTP adapter.
 *
 * Bu controller yalnız JWT'den gelen tenant/actor bağlamını ve strict activation gate'lerini
 * mevcut domain servislerine taşır. Yeterlilik, four-eyes, stale snapshot, tenant/object scope,
 * provider allowlist ve conditional-update kuralları servislerin canonical uygulamasında kalır.
 *
 * F09 K10 — DOSYA KAPSAMI: okuma uçları gibi BÜTÜN yazım uçları (onay, yayın, yeniden gönderim, iptal, gönderimi kapatma,
 * geri alma, supersede, düzeltme, yeni bildirim) aktörün dosya görünüm süzgecini servise taşır. Dosyayı göremeyen kişi, onay
 * yetkisi olsa bile, var olmayan sürümle AYNI 404'ü alır; süzgeç var olan hiçbir denetimin yerine geçmez.
 */
@Controller('client-financial-disclosures')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, FinancialDisclosureAccessGuard)
export class ClientFinancialDisclosureController {
  constructor(
    private readonly approval: ClientFinancialDisclosureApprovalService,
    private readonly publication: ClientFinancialDisclosurePublicationService,
    private readonly office: ClientFinancialDisclosureOfficeService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() @Inject(ClientFinancialDisclosureWriterService) private readonly writer?: ClientFinancialDisclosureWriterService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /** F02 P3 tarama S3 + F09 K10: bildirim okuma ve yazımlarının dosya süzgeci (bayrak kapalı → undefined; bayrak açık + servis yok → 403). */
  private async caseFilter(tenantId: string, actorUserId: string) {
    // Soru 17: mali bildirim dosyanın dağıtım toplamını taşır; bütün müvekkillerinin mali izni olmayan dosya da kapsam dışıdır.
    return withFinanceCases(this.prisma, tenantId, actorUserId, await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId));
  }

  /**
   * Cagrildigi yerler:
   * - Office FD workspace -> GET /client-financial-disclosures/office/clients/:clientId
   */
  @Get('office/clients/:clientId')
  async getOfficeList(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Query() query: ClientFinancialDisclosureOfficeQueryDto,
  ) {
    return this.office.getList({ tenantId, actorUserId, clientId, caseId: query.caseId, caseFilter: await this.caseFilter(tenantId, actorUserId) });
  }

  /**
   * Cagrildigi yerler:
   * - Office FD workspace preparation -> GET /client-financial-disclosures/office/clients/:clientId/preparation-sources
   */
  @Get('office/clients/:clientId/preparation-sources')
  async getOfficePreparationSources(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Query() query: ClientFinancialDisclosureOfficeQueryDto,
  ) {
    return this.office.getPreparationSources({
      tenantId,
      actorUserId,
      clientId,
      caseId: query.caseId,
      caseFilter: await this.caseFilter(tenantId, actorUserId),
    });
  }

  /**
   * Cagrildigi yerler:
   * - Office FD approval panel -> GET /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/recipients
   */
  @Get('office/clients/:clientId/versions/:disclosureVersionId/recipients')
  async getOfficeRecipientSelection(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    return this.office.getRecipientSelection({ tenantId, actorUserId, clientId, caseFilter: await this.caseFilter(tenantId, actorUserId) }, disclosureVersionId);
  }

  /** Office FD workspace detail -> curated version detail. */
  @Get('office/clients/:clientId/versions/:disclosureVersionId')
  async getOfficeDetail(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    return this.office.getDetail(
      { tenantId, actorUserId, clientId, caseFilter: await this.caseFilter(tenantId, actorUserId) },
      disclosureVersionId,
    );
  }

  /**
   * Cagrildigi yerler:
   * - Office FD workspace preview -> GET /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/preview
   */
  @Get('office/clients/:clientId/versions/:disclosureVersionId/preview')
  async getOfficePreview(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    return this.office.getPreview(
      { tenantId, actorUserId, clientId, caseFilter: await this.caseFilter(tenantId, actorUserId) },
      disclosureVersionId,
    );
  }

  /**
   * Cagrildigi yerler:
   * - Office FD workspace history -> GET /client-financial-disclosures/office/clients/:clientId/disclosures/:disclosureId/history
   */
  @Get('office/clients/:clientId/disclosures/:disclosureId/history')
  async getOfficeHistory(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Param('disclosureId') disclosureId: string,
    @Query() query: ClientFinancialDisclosureOfficeQueryDto,
  ) {
    return this.office.getHistory(
      { tenantId, actorUserId, clientId, caseId: query.caseId, caseFilter: await this.caseFilter(tenantId, actorUserId) },
      disclosureId,
    );
  }

  /**
   * Cagrildigi yerler:
   * - Office FD workspace timeline -> GET /client-financial-disclosures/office/clients/:clientId/versions/:disclosureVersionId/timeline
   */
  @Get('office/clients/:clientId/versions/:disclosureVersionId/timeline')
  async getOfficeTimeline(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    return this.office.getTimeline(
      { tenantId, actorUserId, clientId, caseFilter: await this.caseFilter(tenantId, actorUserId) },
      disclosureVersionId,
    );
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.requestOfficeApproval() -> POST /client-financial-disclosures/:disclosureVersionId/request-office-approval (ofis onay talebi)
   */
  @Post(':disclosureVersionId/request-office-approval')
  requestOfficeApproval(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    this.assertWriteEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.approval.requestOfficeApproval({
      tenantId,
      disclosureVersionId,
      requesterUserId: actorUserId,
      caseFilter,
    }));
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.completeOfficeApproval() -> POST /client-financial-disclosures/:disclosureVersionId/complete-office-approval (ofis onay karari)
   */
  @Post(':disclosureVersionId/complete-office-approval')
  completeOfficeApproval(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
    @Body() body: CompleteDisclosureOfficeApprovalDto,
  ) {
    this.assertWriteEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.approval.completeOfficeApproval({
      tenantId,
      disclosureVersionId,
      // F09 R03 PR-4: istemci talep kimliği göndermek zorunda değildir; servis sürümün kendi bağından çözer.
      approvalRequestId: body?.approvalRequestId,
      approverUserId: actorUserId,
      caseFilter,
    }));
  }

  /**
   * PR-1.3 — TÜKETİLMİŞ ONAY KARARINI BİLDİRİME UYGULA (recovery).
   *
   * Cagrildigi yerler:
   * - Office FD workspace "Onay kararını bildirime uygula" ->
   *   POST /client-financial-disclosures/:disclosureVersionId/reconcile-consumed-office-approval
   *
   * AÇIK KOMUTTUR: GET yolunda veya sayfa yüklenirken ASLA çalışmaz. Genel bir
   * status-advance ucu DEĞİLDİR — yalnız kararı VEREN kullanıcı kendi kararını
   * uygulayabilir; kayıtlı approver/decidedAt aynen taşınır, talep yeniden mutate
   * edilmez, yeni kayıt üretilmez, ikinci çağrı idempotent replay'dir.
   */
  @Post(':disclosureVersionId/reconcile-consumed-office-approval')
  reconcileConsumedOfficeApproval(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    this.assertWriteEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.approval.reconcileConsumedOfficeApproval({
      tenantId,
      disclosureVersionId,
      actorUserId,
      caseFilter,
    }));
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.requestContentApproval() -> POST /client-financial-disclosures/:disclosureVersionId/request-content-approval (icerik ve alici onay talebi)
   */
  @Post(':disclosureVersionId/request-content-approval')
  requestContentApproval(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
    @Body() body: RequestDisclosureContentApprovalDto,
  ) {
    this.assertWriteEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.approval.requestContentApproval({
      tenantId,
      disclosureVersionId,
      requesterUserId: actorUserId,
      approvedRecipientEmail: body.approvedRecipientEmail,
      approvedRecipientPortalUserId: body.approvedRecipientPortalUserId,
      caseFilter,
    }));
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.completeContentApproval() -> POST /client-financial-disclosures/:disclosureVersionId/complete-content-approval (icerik onay karari)
   */
  @Post(':disclosureVersionId/complete-content-approval')
  completeContentApproval(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    this.assertWriteEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.approval.completeContentApproval({
      tenantId,
      disclosureVersionId,
      contentApproverUserId: actorUserId,
      caseFilter,
    }));
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.publish() -> POST /client-financial-disclosures/:disclosureVersionId/publish (onayli versiyonu gonderir ve yayinlar)
   *
   * CONTENT_APPROVED -> SEND_PENDING kalıcı niyeti ile provider dispatch'ini tek HTTP
   * komutunda sıralar. Her iki adımın bütünlük ve concurrency kapıları publication servisindedir.
   */
  @Post(':disclosureVersionId/publish')
  async publish(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    this.assertPublicationEnabled();
    const scope = { tenantId, disclosureVersionId, actorUserId, caseFilter: await this.caseFilter(tenantId, actorUserId) };
    await this.publication.beginSend(scope);
    return this.publication.dispatchAndPublish(scope);
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.retryPublication() -> POST /client-financial-disclosures/:disclosureVersionId/retry-publication (basarisiz gonderimi yeniden dener)
   *
   * SEND_FAILED -> SEND_PENDING -> provider dispatch; doğrudan gönderim bypass'ı yoktur.
   */
  @Post(':disclosureVersionId/retry-publication')
  async retryPublication(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    this.assertPublicationEnabled();
    const scope = { tenantId, disclosureVersionId, actorUserId, caseFilter: await this.caseFilter(tenantId, actorUserId) };
    await this.publication.retrySend(scope);
    return this.publication.dispatchAndPublish(scope);
  }

  /**
   * F09 R03 PR-3 (tercih 1) — gönderimi hiç sahiplenilmemiş sürümün gerekçeli iptali.
   *
   * Cagrildigi yerler:
   * - clientFinancialDisclosureApi.cancel() -> Office DisclosureCancelPanel ("Vazgeç / iptal et").
   *
   * Yalnız yazım kapısına bağlıdır (yayın kapısına DEĞİL): iptal gönderim yapmaz ve yayın kapalıyken de bekleyen
   * bir sürümden vazgeçilebilmelidir. Yetki (onaycı yeterliliği), durum, gönderim sahiplenmesi ve eşzamanlılık
   * kapıları yayın servisindedir; kapsam `reverse` ile aynıdır (kiracı + sürüm + F09 K10 dosya kapsamı).
   */
  @Post(':disclosureVersionId/cancel')
  cancel(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
    @Body() body: CancelClientFinancialDisclosureDto,
  ) {
    this.assertWriteEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.publication.cancelUnsentVersion({
      tenantId,
      disclosureVersionId,
      actorUserId,
      reason: body.reason,
      expectedStatus: body.expectedStatus,
      caseFilter,
    }));
  }

  /**
   * F09 K1 — yayımlanamayan gönderimin (sonucu belirsiz, kalıcı reddedilmiş ya da yarım kalmış) gerekçeyle kapatılması.
   *
   * Cagrildigi yerler:
   * - closeDisclosureSend() -> Office DisclosureSendClosurePanel ("Gönderimi kapat").
   *
   * İptal gibi yalnız yazım kapısına bağlıdır: sağlayıcı çağrılmaz, yayın kapalıyken de kapatılabilir. Sağlayıcının kabul
   * ettiği (K2) ve hiç gönderilmemiş sürüm reddedilir; bütün kapılar yayın servisindedir, kapsam iptal ile aynıdır.
   */
  @Post(':disclosureVersionId/close-send')
  closeSend(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
    @Body() body: CloseClientFinancialDisclosureSendDto,
  ) {
    this.assertWriteEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.publication.closeClaimedSend({
      tenantId,
      disclosureVersionId,
      actorUserId,
      reason: body.reason,
      expectedStatus: body.expectedStatus,
      caseFilter,
    }));
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.reverse() -> POST /client-financial-disclosures/:disclosureVersionId/reverse (yayinlanmis versiyonu geri alir)
   */
  @Post(':disclosureVersionId/reverse')
  reverse(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
    @Body() body: ReverseClientFinancialDisclosureDto,
  ) {
    this.assertPublicationEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.publication.reversePublishedVersion({
      tenantId,
      disclosureVersionId,
      actorUserId,
      correctionReason: body.correctionReason,
      caseFilter,
    }));
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.supersede() -> POST /client-financial-disclosures/:supersededVersionId/supersede (yayinlanmis versiyonu onayli yeni versiyonla degistirir)
   */
  @Post(':supersededVersionId/supersede')
  supersede(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('supersededVersionId') supersededVersionId: string,
    @Body() body: SupersedeClientFinancialDisclosureDto,
  ) {
    this.assertPublicationEnabled();
    return this.caseFilter(tenantId, actorUserId).then((caseFilter) => this.publication.supersedePublishedVersion({
      tenantId,
      supersededVersionId,
      supersedingVersionId: body.supersedingVersionId,
      actorUserId,
      correctionReason: body.correctionReason,
      caseFilter,
    }));
  }

  /**
   * Cagrildigi yerler:
   * - clientFinancialDisclosureApi.createCorrection() -> Office DisclosureCorrectionPanel.
   * Reuses preparation eligibility and the existing office case-scope filter.
   */
  @Post('office/clients/:clientId/versions/:disclosureVersionId/corrections')
  async createCorrection(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
    @Body() body: CreateClientFinancialDisclosureCorrectionDto,
  ) {
    this.assertWriteEnabled();
    if (!this.writer) throw new ForbiddenException('Disclosure correction writer is unavailable.');
    const created = await this.writer.createCorrectionVersion({ tenantId, actorUserId, clientId, disclosureVersionId,
      correctionReason: body.correctionReason, caseFilter: await this.caseFilter(tenantId, actorUserId) });
    return { disclosureId: created.disclosureId, disclosureVersionId: created.versionId,
      version: created.version, status: created.status, replayed: created.replayed };
  }

  /**
   * F09 R03 PR-3 (tercih 2) — iptal ya da geri alma sonrası aynı dağıtım için yeni bildirim taslağı.
   *
   * Cagrildigi yerler:
   * - clientFinancialDisclosureApi.reissue() -> Office DisclosureCancelPanel ("Yeni bildirim hazırla").
   * Düzeltme taslağıyla aynı hazırlama yetkisini ve aynı büro dosya süzgecini kullanır; gövde almaz.
   */
  @Post('office/clients/:clientId/versions/:disclosureVersionId/reissue')
  async createReissue(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('clientId') clientId: string,
    @Param('disclosureVersionId') disclosureVersionId: string,
  ) {
    this.assertWriteEnabled();
    if (!this.writer) throw new ForbiddenException('Disclosure reissue writer is unavailable.');
    const created = await this.writer.createReissueVersion({ tenantId, actorUserId, clientId, disclosureVersionId,
      caseFilter: await this.caseFilter(tenantId, actorUserId) });
    return { disclosureId: created.disclosureId, disclosureVersionId: created.versionId,
      version: created.version, status: created.status, replayed: created.replayed };
  }

  /** Flag kapalıyken tenant/version lookup yapılmadan tek tip fail-closed cevap. */
  private assertWriteEnabled(): void {
    if (!isDisclosureWriteEnabled()) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Client Financial Disclosure Write Disabled',
        code: 'DISCLOSURE_WRITE_NOT_ENABLED',
        message: 'Client financial disclosure write operations are not enabled.',
      });
    }
  }

  /** Publication hiçbir durumda write kapısını veya ayrı publication kapısını atlayamaz. */
  private assertPublicationEnabled(): void {
    this.assertWriteEnabled();
    if (!isDisclosurePublicationEnabled()) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Client Financial Disclosure Publication Disabled',
        code: 'DISCLOSURE_PUBLICATION_NOT_ENABLED',
        message: 'Client financial disclosure publication is not enabled.',
      });
    }
  }
}
