import { F03ReadGuard } from '../../common/f03-read.guard';
import {
  Controller,
  Get,
  Post,
  Put,
  Param,
  Body,
  ParseEnumPipe,
  UseGuards,
  Optional,
  GoneException,
} from "@nestjs/common";
import { NotificationService } from "./notification.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { GuidedOpenObserveService } from "../permission-diagnostics/guided-open-observe.service";
import { ActionCode } from "../policy-engine/types/action-code.enum";
import { NotificationStatus } from "@prisma/client";
import { instantInput, requireIsoCalendarDay } from "../../common/calendar-day.validator";
import { CaseViewScoped } from "../case/case-view-scope.guard";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";

// F02-D-2 dilim 1 (owner devam talimatı 30.10.2026): VIEWER tebligat oluşturamaz, durum yazamaz, durum sorgusu tetikleyemez,
// SMS / e-posta GÖNDEREMEZ. Ölçülen boşluk: bu denetleyici yalnız JWT taşıyordu; servis katmanında rol kontrolü YOK
// (NotificationService). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard` (JwtAuthGuard'dan SONRA).
// Okuma uçları ve saf şablon üretimi (collection-templates: DB okumaz/yazmaz, kaynaktan doğrulandı) DEĞİŞMEZ.
@Controller("notifications")
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, F03ReadGuard)
export class NotificationController {
  constructor(
    private notificationService: NotificationService,
    // P2b-2: Guided-Open observe adapter (diagnostic only; engelleme yok)
    private guidedOpenObserve: GuidedOpenObserveService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /** K-EK-09: kendi kimliğiyle yazılan bildirimin dosyası kayıttan çözülür (bayrak kapalı → undefined, ek sorgu yok). */
  private caseVisibility(tenantId: string, actorUserId?: string) {
    const viewScope = requireCaseViewScope(this.caseViewScope);
    return viewScope ? (caseId: string) => viewScope.isCaseVisible(tenantId, actorUserId, caseId) : undefined;
  }

  // Dosya için tebligatları getir
  @Get("case/:caseId")
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async findByCaseId(@CurrentUser("tenantId") tenantId: string, @Param("caseId") caseId: string) {
    return this.notificationService.findByCaseId(tenantId, caseId);
  }

  // S32 / 45-b: kapalı uç. Dosyanın aşamasına bakmadan "ödeme emri" yazıyordu; ekranda çağıranı yoktur. Rota korunur, erişim
  // denetimleri çalışır, sonra 410 döner. Talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
  @Post("case/:caseId/payment-order")
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok aynı 404)
  createPaymentOrder(@Param("caseId") _caseId: string): never {
    throw new GoneException({
      code: "NOTIFICATION_PAYMENT_ORDER_CLOSED",
      message: "Bu yoldan ödeme emri tebligatı oluşturulamaz. Tebligatı dosyanın tebligat bölümünden kaydedin.",
    });
  }

  // Tebligat durumunu güncelle
  @Put(":id/status")
  async updateStatus(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Body("status", new ParseEnumPipe(NotificationStatus)) status: NotificationStatus,
    @Body() body: { deliveredAt?: string; errorMessage?: string },
    @CurrentUser("id") actorUserId?: string
  ) {
    return this.notificationService.updateStatus(tenantId, id, status, {
      deliveredAt: instantInput(body.deliveredAt, "Teslim tarihi"),
      errorMessage: body.errorMessage,
    }, this.caseVisibility(tenantId, actorUserId));
  }

  // E-Tebligat durumu kontrol et
  @Post(":id/check-status")
  async checkStatus(@CurrentUser("tenantId") tenantId: string, @Param("id") id: string, @CurrentUser("id") actorUserId?: string) {
    return this.notificationService.checkETebligatStatus(tenantId, id, this.caseVisibility(tenantId, actorUserId));
  }

  // Ödeme süresi bilgisi
  @Get("case/:caseId/payment-deadline")
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getPaymentDeadline(@CurrentUser("tenantId") tenantId: string, @Param("caseId") caseId: string) {
    return this.notificationService.getPaymentDeadline(tenantId, caseId);
  }

  // SMS gönder
  @Post("case/:caseId/sms")
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok aynı 404)
  async sendSMS(
    @CurrentUser("id") userId: string,
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string,
    @Body() body: { phone: string; message: string }
  ) {
    // P2b-2 observe (PRE-action; JwtAuthGuard'dan SONRA; engelleme YOK, response değişmez).
    // GİZLİLİK: body.phone / body.message observe'a GEÇMEZ (yalnız actionCode + caseId referansı).
    await this.guidedOpenObserve.observe({
      actorUserId: userId,
      tenantId,
      caseId,
      actionCode: ActionCode.SEND_NOTIFICATION,
    });
    return this.notificationService.sendSMS(tenantId, caseId, body.phone, body.message);
  }

  // Email gönder
  @Post("case/:caseId/email")
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok aynı 404)
  async sendEmail(
    @CurrentUser("id") userId: string,
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string,
    @Body() body: { email: string; subject: string; content: string }
  ) {
    // P2b-2 observe (PRE-action; JwtAuthGuard'dan SONRA; engelleme YOK, response değişmez).
    // GİZLİLİK: body.email / subject / content observe'a GEÇMEZ (yalnız actionCode + caseId referansı).
    await this.guidedOpenObserve.observe({
      actorUserId: userId,
      tenantId,
      caseId,
      actionCode: ActionCode.SEND_NOTIFICATION,
    });
    return this.notificationService.sendEmail(
      tenantId,
      caseId,
      body.email,
      body.subject,
      body.content
    );
  }

  // Bekleyen tebligatlar
  @Get("pending")
  async findPending(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") actorUserId?: string) {
    // S7: dosyalı bildirimler yalnız görünen dosyalarla; dosyasız (büro) bildirimleri mevcut yetkisinde kalır.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    return this.notificationService.findPending(tenantId, caseFilter);
  }

  // Süresi dolan tebligatlar
  @Get("expired")
  async findExpired(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") actorUserId?: string) {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId); // S7
    return this.notificationService.findExpired(tenantId, caseFilter);
  }

  // İstatistikler
  @Get("stats")
  async getStats(@CurrentUser("tenantId") tenantId: string) {
    return this.notificationService.getStats(tenantId);
  }

  // ==================== TAHSİLAT BİLDİRİMİ ŞABLONLARI ====================

  /**
   * Tahsilat bildirimi şablonlarını oluştur (SMS ve E-posta)
   * POST /notifications/collection-templates
   */
  @Post("collection-templates")
  @AllowViewerReadOnlyPost() // saf şablon üretimi: DB okumaz/yazmaz, dış çağrı yok (notification.service.ts getCollectionTemplates — kaynaktan doğrulandı)
  async getCollectionTemplates(
    @Body() body: {
      debtorName: string;
      amount: number;
      currency: string;
      dueDate?: string;
      documentNo?: string;
      documentType?: string;
      creditorName?: string;
      fileNumber?: string;
      bankName?: string;
      iban?: string;
    }
  ) {
    const templates = this.notificationService.getCollectionTemplates({
      ...body,
      dueDate: body.dueDate ? requireIsoCalendarDay(body.dueDate, "Vade tarihi") : undefined,
    });
    return {
      success: true,
      data: templates,
    };
  }
}
