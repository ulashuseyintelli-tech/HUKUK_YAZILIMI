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
  Optional,
} from "@nestjs/common";
import { DebtorService } from "./debtor.service";
import {
  CreateDebtorDto,
  UpdateDebtorDto,
  CheckDuplicateDto,
  AddDebtorAddressDto,
  UpdateDebtorAddressDto,
  CreateDebtorIntelligenceDto,
} from "./dto/debtor.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { DebtorCrossCaseNotificationService } from "./debtor-cross-case-notification.service";
import { CaseDebtorService } from "./case-debtor.service";
import { DebtorCrossCaseNotificationTaskLinkService } from "./debtor-cross-case-notification-task-link.service";
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from "../case/case-view-scope.guard";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { DebtorCaseViewScoped } from "./debtor-case-view-scope.guard";

// F02 P3 Bulgu 3 (09.11.2026): web'in kullandığı dosyaya bağlı borçlu OKUMALARI dosya görünüm kapsamına bağlı (mevcut CaseViewScopeService sözleşmesi;
//   yeni kural / anahtar / bayrak YOK). Bayrak kapalıyken ek sorgu yok, davranış aynı. Bayrak açıkken kapsam dışı ve olmayan dosya / dosya borçlusu AYNI 404.
//   - `case/:caseId`, `case/:caseId/:caseDebtorId`, `case/:caseId/:caseDebtorId/service/history` → yoldaki dosya kiracı + kapsamla doğrulanır
//     (CaseViewScopeGuard). Dosya borçlusu servis sorgusunda `id + caseId + case.tenantId` ile o dosyaya bağlıdır: başka dosyanın borçlusu 404.
//   - `case-debtors/:caseDebtorId/active-process-summary` → dosya CaseDebtor satırından (aktör kiracısında) çözülür (CaseObjectViewScopeGuard).
// FINAL R04 8-A (owner 24.12.2026): borçlu listesi, sayaçları, mükerrer denetimi servis süzgeciyle; borçlu kimlikli okumalar DebtorCaseViewScopeGuard ile kapsamdadır.
// K-EK-09 (owner 23.12.2026): YAZIM uçları dosya kapsamı ister. Dosya yolda ise dosyanın kendisi; borçlu ana kaydı ve adresinde borçlunun görünen en az bir
//   dosyası (DebtorCaseViewScopeGuard); çapraz dosya bildiriminde bildirimin dosyası. Kapısız iki uç büro ana kaydıdır: `POST /debtors`, `check-duplicate`.
// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER borçlu / adres / istihbarat / tebligat durumu / çapraz dosya bildirimi YAZAMAZ (13 yazma); `check-duplicate` saf arama → açık. Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller("debtors")
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class DebtorController {
  constructor(
    private debtorService: DebtorService,
    private crossCaseNotification: DebtorCrossCaseNotificationService,
    private caseDebtorService: CaseDebtorService,
    private taskLink: DebtorCrossCaseNotificationTaskLinkService,
    // K-EK-09: kişinin bildirim listesinde satır süzgeci (bayrak açıkken zorunlu; yoksa 403)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  // ==================== CASE DEBTORS (FAZ 1) ====================

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.getDebtorsForCase() → GET /debtors/case/:caseId (operasyonel dosya borçlusu listesi)
  /// - web: dosya detayı "Borçlular" kartı, UyapPanel, müvekkil başvurusu dönüştürme (api.getCaseDebtors)
  /// </remarks>
  @CaseViewScoped() // F02 P3 Bulgu 3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok aynı 404)
  @Get("case/:caseId")
  getDebtorsForCase(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string,
    @Query("includePassive") includePassive?: string,
    @CurrentUser("id") actorUserId?: string // sonda: mevcut konumsal çağrılar değişmez
  ) {
    return this.debtorService.getDebtorsForCase(
      tenantId,
      caseId,
      includePassive === "true",
      actorUserId
    );
  }

  @CaseViewScoped() // F02 P3 Bulgu 3 (web: DebtorDetailDrawer); dosya borçlusu servis sorgusunda bu dosyaya bağlı
  @Get("case/:caseId/:caseDebtorId")
  getCaseDebtorDetail(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string,
    @Param("caseDebtorId") caseDebtorId: string,
    @CurrentUser("id") actorUserId?: string // sonda: mevcut konumsal çağrılar değişmez
  ) {
    return this.debtorService.getCaseDebtorDetail(tenantId, caseId, caseDebtorId, actorUserId);
  }

  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Put("case/:caseId/:caseDebtorId/note")
  updateQuickNote(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("caseId") caseId: string,
    @Param("caseDebtorId") caseDebtorId: string,
    @Body("text") text: string
  ) {
    return this.debtorService.updateQuickNote(tenantId, caseId, caseDebtorId, userId, text);
  }

  // ==================== FAZ 2: TEBLİGAT YÖNETİMİ ====================

  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Put("case/:caseId/:caseDebtorId/service")
  updateServiceStatus(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("caseId") caseId: string,
    @Param("caseDebtorId") caseDebtorId: string,
    @Body() data: {
      status: string;
      channel?: string;
      trackingNo?: string;
      sentAt?: string;
      deliveredAt?: string;
      returnedAt?: string;
      returnReason?: string;
      note?: string;
      directEntry?: boolean;
    }
  ) {
    return this.debtorService.updateServiceStatus(
      tenantId,
      caseId,
      caseDebtorId,
      userId,
      data as any
    );
  }

  @CaseViewScoped() // F02 P3 Bulgu 3 (web: DebtorDetailDrawer tebligat geçmişi); dosya borçlusu servis sorgusunda bu dosyaya bağlı
  @Get("case/:caseId/:caseDebtorId/service/history")
  getServiceHistory(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string,
    @Param("caseDebtorId") caseDebtorId: string
  ) {
    return this.debtorService.getServiceHistory(tenantId, caseId, caseDebtorId);
  }

  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("case/:caseId/:caseDebtorId/service/retry")
  startNewServiceAttempt(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("caseId") caseId: string,
    @Param("caseDebtorId") caseDebtorId: string,
    @Body("newAddressId") newAddressId?: string,
    @Body("addressReason") addressReason?: string,
    @Body("addressBasis") addressBasis?: string
  ) {
    return this.debtorService.startNewServiceAttempt(
      tenantId,
      caseId,
      caseDebtorId,
      userId,
      newAddressId,
      { addressReason, addressBasis }
    );
  }

  // ==================== DEBTOR CRUD ====================

  @Get()
  findAll(
    @CurrentUser("tenantId") tenantId: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("search") search?: string,
    @Query("type") type?: string,
    @Query("riskLevel") riskLevel?: string,
    @Query("city") city?: string,
    @Query("sortBy") sortBy?: string,
    @Query("sortOrder") sortOrder?: string,
    @CurrentUser("id") actorUserId?: string // sonda: mevcut konumsal çağrılar değişmez
  ) {
    return this.debtorService.findAll(tenantId, {
      page: page ? parseInt(page) : undefined,
      limit: limit ? parseInt(limit) : undefined,
      search,
      type,
      riskLevel,
      city,
      sortBy,
      sortOrder,
    }, actorUserId);
  }

  @Get("statistics")
  getStatistics(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") actorUserId?: string) {
    return this.debtorService.getStatistics(tenantId, actorUserId);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - (ileride) Ofis-içi "görülmemiş bildirimlerim" listesi → GET /debtors/cross-case-notifications
  ///   (DBND-D6A-2-SURFACE). tenantId/recipientUserId YALNIZ JWT'den (@CurrentUser) türetilir —
  ///   client bu ikisini query/body ile ASLA veremez. Statik route, :id route'undan ÖNCE
  ///   tanımlanmalı (aksi halde Nest bunu debtor id'si sanır).
  /// </remarks>
  @Get("cross-case-notifications")
  async listCrossCaseNotifications(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") recipientUserId: string,
    @Query("status") status?: "PENDING" | "ACKNOWLEDGED" | "EXPIRED"
  ) {
    // K-EK-09: alıcı, artık göremediği dosyanın bildirimini (dosya no, kimlik) listede görmez; bayrak kapalı → bugünkü çağrı.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, recipientUserId);
    return caseFilter
      ? this.crossCaseNotification.listForRecipient(tenantId, recipientUserId, status, caseFilter)
      : this.crossCaseNotification.listForRecipient(tenantId, recipientUserId, status);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - (ileride) "Gördüm" aksiyonu → POST /debtors/cross-case-notifications/:id/acknowledge
  ///   (DBND-D6A-2-SURFACE). Yalnız görüldü bilgisi — hukuki kabul/önlem/dosya işlemi anlamına
  ///   GELMEZ. tenantId/recipientUserId YALNIZ JWT'den türetilir; compare-and-set kendi
  ///   recipientUserId + tenantId + status=PENDING dışındaki kayıtları etkilemez.
  /// </remarks>
  @CaseViewScopedByObject("debtorCrossCaseNotification", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("cross-case-notifications/:id/acknowledge")
  acknowledgeCrossCaseNotification(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") recipientUserId: string,
    @Param("id") notificationId: string
  ) {
    return this.crossCaseNotification.acknowledge(tenantId, notificationId, recipientUserId);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - (ileride) D6 bildirim ekranı / dosya-borçlu detay → GET /debtors/case-debtors/:caseDebtorId/active-process-summary
  ///   (DBND-D6-TEBLIGAT-BRIDGE; salt-okuma sinyal — D6A-2'ye YAZMA yapmaz, otomatik hukukî
  ///   hüküm ÜRETMEZ; yalnız "manuel hukukî inceleme önerilir" gözlemi). Statik route,
  ///   :id route'undan ÖNCE tanımlı (aksi halde Nest bunu debtor id'si sanır).
  /// </remarks>
  @CaseViewScopedByObject("caseDebtor", "caseDebtorId") // F02 P3 Bulgu 3: dosya CaseDebtor satırından çözülür (web çağıranı yok)
  @Get("case-debtors/:caseDebtorId/active-process-summary")
  getCaseDebtorActiveProcessSummary(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseDebtorId") caseDebtorId: string
  ) {
    return this.caseDebtorService.getActiveProcessSummary(tenantId, caseDebtorId);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - (ileride) "Görev oluştur" aksiyonu → POST /debtors/cross-case-notifications/:id/create-task
  ///   (DBND-D6-TASK-LINK; kullanıcı-tetikli, idempotent — D6A-2 çekirdeğine YAZMA yapmaz,
  ///   D6A-2-SURFACE DTO'suna dokunmaz). tenantId/recipientUserId YALNIZ JWT'den türetilir.
  /// </remarks>
  @CaseViewScopedByObject("debtorCrossCaseNotification", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("cross-case-notifications/:id/create-task")
  createTaskForCrossCaseNotification(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") recipientUserId: string,
    @Param("id") notificationId: string
  ) {
    return this.taskLink.createTaskForNotification(tenantId, notificationId, recipientUserId);
  }

  /** Gömülü dosya ayrıntıları yalnız aktöre görünen dosyalardan gelir (F02 P3 tarama S4). */
  @DebtorCaseViewScoped("id") // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get(":id")
  findOne(@CurrentUser("tenantId") tenantId: string, @Param("id") id: string, @CurrentUser("id") actorUserId?: string) {
    return this.debtorService.findOneForActor(tenantId, id, actorUserId);
  }

  @Post()
  create(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Body() dto: CreateDebtorDto
  ) {
    return this.debtorService.create(tenantId, dto, { userId });
  }

  @CaseViewScopedBy("body", "sourceCaseId", { optional: true }) // K-EK-09: gövdedeki dosya verilmişse o da görünmeli
  @DebtorCaseViewScoped("id") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Put(":id")
  update(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: UpdateDebtorDto
  ) {
    return this.debtorService.update(tenantId, id, dto, { userId });
  }

  @DebtorCaseViewScoped("id") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Delete(":id")
  delete(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string
  ) {
    return this.debtorService.delete(tenantId, id, { userId });
  }

  // ==================== DUPLICATE CHECK ====================

  @AllowViewerReadOnlyPost() // saf: mükerrer borçlu araması (DebtorService.checkDuplicate yalnız okur) — DB yazma / denetim izi / dış çağrı yok (servis yan etki haritası)
  @Post("check-duplicate")
  checkDuplicate(
    @CurrentUser("tenantId") tenantId: string,
    @Body() dto: CheckDuplicateDto,
    @CurrentUser("id") actorUserId?: string
  ) {
    return this.debtorService.checkDuplicate(tenantId, dto, actorUserId);
  }

  // ==================== ADDRESS MANAGEMENT ====================

  // ==================== INTELLIGENCE (PR-D4e-3a) ====================

  @CaseViewScopedBy("body", "caseId", { optional: true }) // K-EK-09: gövdedeki dosya verilmişse o da görünmeli
  @DebtorCaseViewScoped("id") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post(":id/intelligence")
  createIntelligence(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") debtorId: string,
    @Body() dto: CreateDebtorIntelligenceDto
  ) {
    return this.debtorService.createIntelligence(tenantId, debtorId, userId, dto);
  }

  @CaseViewScopedBy("body", "sourceCaseId", { optional: true }) // K-EK-09: gövdedeki dosya verilmişse o da görünmeli
  @DebtorCaseViewScoped("id") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post(":id/addresses")
  addAddress(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") debtorId: string,
    @Body() dto: AddDebtorAddressDto
  ) {
    return this.debtorService.addAddress(tenantId, debtorId, dto);
  }

  @CaseViewScopedBy("body", "sourceCaseId", { optional: true }) // K-EK-09: gövdedeki dosya verilmişse o da görünmeli
  @DebtorCaseViewScoped("id") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Put(":id/addresses/:addressId")
  updateAddress(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") debtorId: string,
    @Param("addressId") addressId: string,
    @Body() dto: UpdateDebtorAddressDto
  ) {
    return this.debtorService.updateAddress(tenantId, debtorId, addressId, dto, { userId });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorDetailDrawer (frontend) → GET /debtors/:id/cross-file-alerts (drawer açılışında
  ///   paylaşılan Debtor.id'nin başka aktif dosyada yakın zamanda güncellenip güncellenmediğini
  ///   kontrol eder; DBND-D6A-1 pull/MVP, push bildirim DEĞİL)
  /// </remarks>
  @DebtorCaseViewScoped("id") // FINAL R04 8-A: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Get(":id/cross-file-alerts")
  getCrossFileAlerts(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") debtorId: string,
    @Query("excludeCaseId") excludeCaseId?: string,
    @CurrentUser("id") actorUserId?: string
  ) {
    // FINAL R04 8-A: uyarı yalnız görünen dosyalara dayanır; görünmeyen dosyanın varlığı ve sayısı söylenmez.
    return this.debtorService.getCrossFileDebtorAlerts(tenantId, debtorId, excludeCaseId, actorUserId);
  }

  @DebtorCaseViewScoped("id") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Delete(":id/addresses/:addressId")
  deleteAddress(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") debtorId: string,
    @Param("addressId") addressId: string,
    @CurrentUser("id") actorUserId: string
  ) {
    return this.debtorService.deleteAddress(tenantId, debtorId, addressId, actorUserId);
  }

  @DebtorCaseViewScoped("id") // K-EK-09: borçlunun görünen bir dosyası gerekir (kapsam dışı / yok aynı 404)
  @Post(":id/addresses/:addressId/set-primary")
  setPrimaryAddress(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") debtorId: string,
    @Param("addressId") addressId: string
  ) {
    return this.debtorService.setPrimaryAddress(tenantId, debtorId, addressId);
  }
}
