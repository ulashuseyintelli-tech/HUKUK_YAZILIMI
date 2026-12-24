import { F03ReadGuard } from "../../common/f03-read.guard";
import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Query,
  UseGuards,
  ForbiddenException,
  BadRequestException,
  Res,
  Optional,
} from "@nestjs/common";
import type { Response } from "express";
import { ClientNotificationHistoryAccessService } from "./client-notification-history-access.service";
import { ClientNotificationService } from "./client-notification.service";
import { MessageTemplateService } from "../message-template/message-template.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import {
  CreateClientNotificationTemplateDto,
  SendClientNotificationBulkEmailDto,
  SendClientNotificationEmailDto,
  SendClientNotificationSmsDto,
  UpdateClientNotificationTemplateDto,
} from "./dto/client-notification.dto";
import {
  CLIENT_WORKSPACE_COMMAND,
} from "../client/client-workspace-command-authority";
import { ClientNotificationAuthorityAdapter } from "./client-notification-authority.adapter";
import { OfficeF01AuthorizationGuard } from "../office-approval/office-f01-authorization.guard";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";

@Controller("client-notifications")
@UseGuards(JwtAuthGuard)
export class ClientNotificationController {
  constructor(
    private service: ClientNotificationService,
    private readonly authority: ClientNotificationAuthorityAdapter,
    private readonly history: ClientNotificationHistoryAccessService,
    private readonly templates: MessageTemplateService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  // Bildirim Kontrol Merkezi — sağlık/özet/teşhis. ADMIN gate: teslimat istatistiği ve hata
  // mesajları operasyonel/hassas veridir, salt-JWT yetmez (office.controller / reports ile aynı çizgi).
  @Get("overview")
  async getOverview(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("role") role: string,
    @CurrentUser("id") actorUserId?: string
  ) {
    if (role !== "ADMIN") {
      throw new ForbiddenException(
        "Bildirim Kontrol Merkezi'ne yalnız yönetici (ADMIN) erişebilir"
      );
    }
    // S5: son gönderimler listesinde dosyalı bildirimler yalnız görünen dosyalarla; dosyasız bildirimler mevcut (ADMIN) yetkisinde kalır.
    const viewScope = requireCaseViewScope(this.caseViewScope);
    const data = await this.service.getNotificationOverview(tenantId, viewScope ? (caseIds) => viewScope.visibleCaseIds(tenantId, actorUserId, caseIds) : undefined, actorUserId);
    return { success: true, data };
  }

  // F02-D / J-27 (owner F02 devam talimatı 29.10.2026): VIEWER gönderim / bağlantı testi / gerçek test gönderimi / toplu
  // e-posta uçlarını çağıramaz (OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`). Kapı METOT düzeyindedir: şablon YAZMA
  // uçları ölçülmüş kodlu F01 kapısını (`OFFICE_WRITE_DENIED_VIEWER`) zaten taşır; sınıf düzeyi ikinci kapı o ölçülen kodu
  // değiştirirdi. Ölçülen boşluk: test-smtp / test-sms rol SORMUYORDU (VIEWER kayıtlı kimlik bilgisiyle dış sağlayıcıya
  // bağlanabiliyordu); gönderim uçları servis katmanında zaten VIEWER_DENIED idi — rota katmanı tek tip 403 verir,
  // adaptör / servis HİÇ çağrılmaz (dış gönderim 0). Okuma uçları DEĞİŞMEZ.

  // E-posta gönder
  @Post("send-email")
  @UseGuards(ViewerWriteDenyGuard, F03ReadGuard)
  sendEmail(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Body() body: SendClientNotificationEmailDto,
    @CurrentUser("role") role: string
  ) {
    return this.authority.run(
      { userId, tenantId, role },
      body.clientId,
      CLIENT_WORKSPACE_COMMAND.NOTIFICATION_SEND_EMAIL,
      () => this.service.sendEmailForActor(tenantId, userId, body),
      (result) => ({ status: result.success ? "sent" : "failed" })
    );
  }

  // SMS gönder
  @Post("send-sms")
  @UseGuards(ViewerWriteDenyGuard, F03ReadGuard)
  sendSms(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Body() body: SendClientNotificationSmsDto,
    @CurrentUser("role") role: string
  ) {
    return this.authority.run(
      { userId, tenantId, role },
      body.clientId,
      CLIENT_WORKSPACE_COMMAND.NOTIFICATION_SEND_SMS,
      () => this.service.sendSmsForActor(tenantId, userId, body),
      (result) => ({ status: result.success ? "sent" : "failed" })
    );
  }

  // Müvekkilin bildirim geçmişi
  @Get("client/:clientId")
  async getClientNotifications(
    @CurrentUser("tenantId") tenantId: string,
    @Param("clientId") clientId: string,
    @CurrentUser("id") userId: string,
    @Query("limit") limit: unknown,
    @Query("cursor") cursor: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const page = await this.history.read(tenantId, userId, { kind: "client", id: clientId }, { limit, cursor });
    response.setHeader("Access-Control-Expose-Headers", "X-Next-Cursor");
    if (page.nextCursor) response.setHeader("X-Next-Cursor", page.nextCursor);
    return page.items;
  }

  // Dosya bazlı bildirimler
  @Get("case/:caseId")
  async getCaseNotifications(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string,
    @CurrentUser("id") userId: string,
    @Query("limit") limit: unknown,
    @Query("cursor") cursor: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const page = await this.history.read(tenantId, userId, { kind: "case", id: caseId }, { limit, cursor });
    response.setHeader("Access-Control-Expose-Headers", "X-Next-Cursor");
    if (page.nextCursor) response.setHeader("X-Next-Cursor", page.nextCursor);
    return page.items;
  }

  // E-posta şablonları
  @Get("templates")
  getEmailTemplates(
    @CurrentUser("tenantId") tenantId: string,
    @Query("category") category?: string
  ) {
    return this.service.getEmailTemplates(tenantId, category);
  }

  // ŞABLON YAZMA KAPISI (owner kararı 4, 05.10.2026): aşağıdaki üç şablon YAZMA ucu büro ayarlarının yazma rotalarıyla
  // AYNI F01 kapısını taşır (`OfficeF01AuthorizationGuard`: VIEWER elenir; yazan = ADMIN ya da aynı büroya bağlı,
  // personel olmayan PARTNER / MANAGER / delege avukat). Yeni rol / izin kodu / politika YOKTUR. Kapı handler
  // düzeyindedir: sınıf düzeyinde bağlansaydı aynı denetleyicideki gönderim / bağlantı testi uçlarının (bu işin kapsamı
  // DIŞI) davranışı da değişirdi. Okuma uçları DEĞİŞMEZ.

  // Şablon oluştur
  @Post("templates")
  @UseGuards(OfficeF01AuthorizationGuard)
  createEmailTemplate(
    @CurrentUser("tenantId") tenantId: string,
    @Body() body: CreateClientNotificationTemplateDto
  ) {
    return this.service.createEmailTemplate(tenantId, body);
  }

  // Şablon güncelle
  @Put("templates/:id")
  @UseGuards(OfficeF01AuthorizationGuard)
  updateEmailTemplate(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") templateId: string,
    @Body() body: UpdateClientNotificationTemplateDto
  ) {
    return this.service.updateEmailTemplate(tenantId, templateId, body);
  }

  // Varsayılan şablonları yükle: POST /message-templates/seed ile aynı liste ve aynı işlem (Y-63)
  @Post("templates/create-defaults")
  @UseGuards(OfficeF01AuthorizationGuard)
  createDefaultTemplates(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") actorUserId?: string) {
    return this.templates.seedDefaultTemplates(tenantId, actorUserId);
  }

  // SMTP bağlantı testi
  @Post("test-smtp")
  @UseGuards(ViewerWriteDenyGuard, F03ReadGuard)
  testSmtpConnection(@CurrentUser("tenantId") tenantId: string) {
    return this.service.testSmtpConnection(tenantId);
  }

  // SMS bağlantı testi
  @Post("test-sms")
  @UseGuards(ViewerWriteDenyGuard, F03ReadGuard)
  testSmsConnection(@CurrentUser("tenantId") tenantId: string) {
    return this.service.testSmsConnection(tenantId);
  }

  // Gerçek Test Gönderimi — seçili müvekkile GERÇEK [TEST] bildirimi (bağlantı testinden AYRI).
  // ADMIN gate + confirm zorunlu (yanlışlıkla gerçek gönderimi engeller). Mevcut send yolu kullanılır;
  // sonuç ClientNotification'a loglanır ve "Son Gönderimler"de Test etiketiyle görünür.
  @Post("test-send")
  @UseGuards(ViewerWriteDenyGuard, F03ReadGuard)
  async testSend(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @CurrentUser("role") role: string,
    @Body() body: { clientId?: string; channel?: "EMAIL" | "SMS"; confirm?: boolean }
  ) {
    if (role !== "ADMIN") {
      throw new ForbiddenException(
        "Gerçek test gönderimi yalnız yönetici (ADMIN) tarafından yapılabilir"
      );
    }
    if (body?.confirm !== true) {
      throw new BadRequestException(
        "Onay gerekli: bu işlem seçili müvekkilin gerçek adresine GERÇEK bildirim gönderir"
      );
    }
    if (!body?.clientId) {
      throw new BadRequestException("Müvekkil seçilmedi");
    }
    if (body?.channel !== "EMAIL" && body?.channel !== "SMS") {
      throw new BadRequestException("Geçersiz kanal (EMAIL veya SMS olmalı)");
    }
    const data = await this.service.testSendForActor(tenantId, userId, {
      clientId: body.clientId,
      channel: body.channel,
    });
    return { success: data.success, data };
  }

  // Toplu e-posta gönder
  @Post("bulk-email")
  @UseGuards(ViewerWriteDenyGuard, F03ReadGuard)
  sendBulkEmail(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Body() body: SendClientNotificationBulkEmailDto,
    @CurrentUser("role") role: string
  ) {
    const targetScopeId = this.authority.createBulkTargetScopeId(body.type, body.recipients);
    return this.authority.run(
      { userId, tenantId, role },
      targetScopeId,
      CLIENT_WORKSPACE_COMMAND.NOTIFICATION_BULK_EMAIL,
      () => {
        const viewScope = requireCaseViewScope(this.caseViewScope);
        return viewScope
          ? this.service.sendBulkEmailForActor(tenantId, userId, body, () => viewScope.caseRowFilter(tenantId, userId))
          : this.service.sendBulkEmailForActor(tenantId, userId, body);
      },
      (result) => ({
        status: result.success && result.details.failed === 0 ? "sent" : "failed",
        recipientCount: body.recipients.length,
        sentCount: result.details.sent,
        failedCount: result.details.failed,
        ...(result.details.rejectedInactive ? { inactiveCount: result.details.rejectedInactive } : {}),
      })
    );
  }
}
