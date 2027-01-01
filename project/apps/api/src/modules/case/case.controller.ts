import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  BadRequestException,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  Req,
  Res,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import { CaseService } from "./case.service";
import { CreateCaseDto, CreateDueDto, MinimumRecoveryRequestDto, OpeningClaimPreviewRequestDto, UpdateCaseDto, UpdateDueDto } from "./dto/case.dto";
import { CaseOpeningClaimRequestsService } from "./case-opening-claim-requests.service";
import { HistoricalCaseImportDto } from "./dto/historical-case-import.dto";
import { isCaseHistoricalImportEnabled } from "./historical-import/case-historical-import";
import { JwtAuthGuard, RetryJwtReadOnDisconnect } from "../auth/guards/jwt-auth.guard";
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { F03ReadGuard } from "../../common/f03-read.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { CaseViewScoped } from "./case-view-scope.guard";
import { ClientFinanceScoped } from "../work-scope-permission/client-finance-scope.guard";
import { OcrService } from "../ocr/ocr.service";
import { ResponsibleCandidatesService } from "./responsible-candidates.service";
import { TemporalResponsibilityService } from "./temporal-responsibility.service";
import { ResponsibilityHistoryService, type HistoryEventType } from "./responsibility-history.service";
import { AssignResponsiblePersonDto } from "./dto/responsible-person.dto";
import { WarnOnlyAuditService } from "../permission-diagnostics/warn-only-audit.service";
import { PermissionHardGuardService } from "../permission-diagnostics/permission-hard-guard.service";
import { LegalResponsibleLawyerService } from "./legal-responsible-lawyer.service";
import { ChangeLegalResponsibleLawyerDto } from "./dto/legal-responsible-lawyer.dto";
import { GuidedOpenObserveService } from "../permission-diagnostics/guided-open-observe.service";
import { ActionCode } from "../policy-engine/types/action-code.enum";
import { getRequestId } from "../../common/request-id.middleware";
import { turkeyToday } from "../../common/turkey-calendar";
import { calendarDayInput } from "../../common/calendar-day-input";
import {
  RECEIPT_AUTHORIZATION_SURFACES,
  ReceiptObjectScopeAuthorizationService,
} from "../collection/receipt-object-scope-authorization.service";
import type { DebtDesignation } from "../collection/debt-designation";
import { CollectionChannel } from "../collection/dto/collection.dto";
import { requireIsoCalendarDay } from "../../common/calendar-day.validator";

@Controller("cases")
@UseGuards(JwtAuthGuard, F03ReadGuard, ViewerWriteDenyGuard)
export class CaseController {
  constructor(
    private caseService: CaseService,
    private ocrService: OcrService,
    private responsibleCandidatesService: ResponsibleCandidatesService,
    private temporalResponsibilityService: TemporalResponsibilityService,
    private warnOnlyAudit: WarnOnlyAuditService,
    private permissionHardGuard: PermissionHardGuardService,
    private responsibilityHistoryService: ResponsibilityHistoryService,
    private legalResponsibleLawyerService: LegalResponsibleLawyerService,
    // P2b-1: Guided-Open observe adapter (diagnostic only; engelleme yok)
    private guidedOpenObserve: GuidedOpenObserveService,
    @Optional()
    private receiptAuthorization?: ReceiptObjectScopeAuthorizationService,
    @Optional()
    private openingClaimRequests?: CaseOpeningClaimRequestsService,
  ) {}

  @Get()
  findAll(
    @CurrentUser("tenantId") tenantId: string,
    // F02 P3-D1: aktör kimliği — görünüm kapsamı (bayrak açıkken) data + total + sayfalamaya birlikte uygulanır.
    @CurrentUser("id") userId: string,
    @Query("status") status?: string,
    @Query("expenseRequestStatus") expenseRequestStatus?: string,
    @Query("clientId") clientId?: string,
    @Query("noOwner") noOwner?: string,
    @Query("legalResponsibleMissing") legalResponsibleMissing?: string,
    @Query("responsibleLawyerId") responsibleLawyerId?: string,
    @Query("responsibleStaffId") responsibleStaffId?: string,
    // CS4: "Arşiv dahil" checkbox'ı bu parametre olmadığı için hiç okunmuyordu (no-op).
    @Query("includeArchived") includeArchived?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("search") search?: unknown,
  ) {
    return this.caseService.findAll(tenantId, {
      status,
      expenseRequestStatus,
      clientId,
      noOwner: noOwner === "1" || noOwner === "true",
      // WP-3a: LEGAL_RESPONSIBLE_MISSING warn/report filtresi (staff-owner + hukuki sorumlu yok).
      legalResponsibleMissing: legalResponsibleMissing === "1" || legalResponsibleMissing === "true",
      responsibleLawyerId,
      responsibleStaffId,
      includeArchived: includeArchived === "1" || includeArchived === "true",
      ...(search === undefined ? {} : { search }),
      page: page ? parseInt(page) : undefined,
      limit: limit ? parseInt(limit) : undefined,
    }, userId);
  }

  @Get("stats")
  getStats(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") actorUserId: string) {
    return this.caseService.getStats(tenantId, actorUserId); // K-EK-09: dosya listesiyle aynı görünüm kapsamı
  }

  // M2-G2: Dosya Sorumlusu picker kaynağı (aktif gerçek kişiler). İzole servise delege; { data } zarfı.
  @Get("responsible-candidates")
  async getResponsibleCandidates(@CurrentUser("tenantId") tenantId: string) {
    const data =
      await this.responsibleCandidatesService.getResponsibleCandidates(tenantId);
    return { data };
  }

  // Yeni dosya sihirbazı: dosya ekibine avukat seçimi için DAR aday listesi (yalnız seçim alanları; aynı büro, etkin).
  // `GET /lawyers` büro yönetimi kapısındadır ve değişmedi; dosya açabilen kullanıcı ekibi buradan seçer.
  @Get("lawyer-candidates")
  async getLawyerCandidates(@CurrentUser("tenantId") tenantId: string) {
    const data = await this.responsibleCandidatesService.getCaseLawyerCandidates(tenantId);
    return { data };
  }

  // M2-G3b: Dosyanın MEVCUT Dosya Sorumlusu (gerçek kişi); legacy sorumluPersonel fallback. İzole servis.
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/responsible-person")
  getCaseResponsiblePerson(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.responsibleCandidatesService.getCaseResponsiblePerson(
      tenantId,
      id
    );
  }

  // WP-1d-3: read-only combined temporal sorumluluk. "asOf tarihinde Dosya Operasyon Sorumlusu ve
  // Hukuki Sorumlu Avukat kimdi?" İki mevcut temporal service'i birleştirir; yeni reconstruction/mutation YOK.
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/responsibility-at")
  async getResponsibilityAt(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Query("asOf") asOf?: string
  ) {
    let asOfDate: Date;
    if (asOf === undefined || asOf === "") {
      asOfDate = new Date();
    } else {
      asOfDate = new Date(asOf);
      if (Number.isNaN(asOfDate.getTime())) {
        // Geçersiz asOf → mevcut error path korunur; warn-only event YAZILMAZ.
        throw new BadRequestException("Geçersiz asOf tarihi (ISO 8601 bekleniyor).");
      }
    }
    const result = await this.temporalResponsibilityService.getResponsibilityAt(tenantId, id, asOfDate);
    // WP-4d-1: Phase 2 warn-only — response AYNEN döner; ek olarak diagnostic audit (best-effort, block YOK).
    await this.warnOnlyAudit.recordWouldDeny("cases.responsibilityAt", {
      tenantId,
      actorUserId: userId,
      entityId: id,
      requestPath: "/cases/:id/responsibility-at",
    });
    return result;
  }

  // WP-1d-4c-1: Sorumluluk DEĞİŞİM geçmişi (timeline) — READ-ONLY. Mevcut responsibility-at (point-in-time) DEĞİŞMEZ.
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/responsibility-history")
  async getResponsibilityHistory(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("includeInferred") includeInferred?: string,
    @Query("type") type?: string
  ) {
    const fromDate = this.parseHistoryDate(from, "from");
    const toDate = this.parseHistoryDate(to, "to");
    const typeOpt: HistoryEventType | "all" =
      type === "operationOwner" || type === "legalResponsibleLawyer" ? type : "all";
    return this.responsibilityHistoryService.getResponsibilityHistory(tenantId, id, {
      from: fromDate,
      to: toDate,
      includeInferred: includeInferred === undefined ? true : includeInferred !== "false",
      type: typeOpt,
    });
  }

  private parseHistoryDate(value: string | undefined, label: string): Date | undefined {
    if (value === undefined || value === "") return undefined;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      throw new BadRequestException(`Geçersiz ${label} tarihi (ISO 8601 bekleniyor).`);
    }
    return d;
  }

  // M2-G3a: Dosya Sorumlusu (gerçek kişi) atama. İzole servise delege; case.service.ts'e dokunmadan.
  // WP-1a: userId (actor) servise geçer → owner-change audit "kim değiştirdi" alanını doldurur.
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id/responsible-person")
  assignResponsiblePerson(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: AssignResponsiblePersonDto
  ) {
    return this.responsibleCandidatesService.assignResponsiblePerson(
      tenantId,
      id,
      dto,
      userId
    );
  }

  // WP-1d-5-4: Hukuki Sorumlu Avukat KONTROLLÜ değişikliği (devir DEĞİL — kayıt kurallı değiştirilir).
  // ADMIN-only hard guard servis İÇİNDE; izole servise delege. CaseLawyer.isResponsible⇔role coupling +
  // tek CASE_LAWYER audit (changeType=LEGAL_RESPONSIBLE_LAWYER_CHANGED) → history EVENT_CONFIRMED. Sözleşme #473.
  // Operation owner / sorumluPersonelId / CaseStaff.roleOnCase / Task alanlarına DOKUNMAZ.
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id/legal-responsible-lawyer")
  async changeLegalResponsibleLawyer(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @CurrentUser("role") role: string,
    @Param("id") id: string,
    @Body() dto: ChangeLegalResponsibleLawyerDto
  ) {
    // P2b-1 observe (PRE-action; best-effort; engelleme YOK, response/akış değişmez)
    await this.guidedOpenObserve.observe({
      actorUserId: userId,
      tenantId,
      caseId: id,
      actionCode: ActionCode.ASSIGN_LEGAL_RESPONSIBLE,
    });
    const data = await this.legalResponsibleLawyerService.changeLegalResponsibleLawyer(
      tenantId,
      id,
      dto,
      userId,
      role
    );
    return { data };
  }

  @Get("next-file-number")
  async getNextFileNumber(@CurrentUser("tenantId") tenantId: string) {
    const fileNumber = await this.caseService.getNextFileNumber(tenantId);
    return { fileNumber };
  }

  @Get(":id")
  @RetryJwtReadOnDisconnect()
  findOne(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") userId: string, @Param("id") id: string) {
    // F02 P3-D1: bayrak açıkken kapsam dışı dosya 404 (varlık sızmaz); kapalıyken bugünkü davranış.
    return this.caseService.findOneVisible(tenantId, id, userId);
  }

  // OWN-13 I02-R1: `role` de taşınır — POST /cases inline-yeni müvekkil OLUŞTURABİLDİĞİ için
  // CLIENT D01 yetkisi bu route'tan da geçer. Değer YALNIZ auth context'inden gelir; body'den
  // ASLA okunmaz. CASE davranışı DEĞİŞMEZ, yalnız aktör bağlamı taşınır.
  @Post()
  create(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @CurrentUser("role") userRole: string,
    @Body() dto: CreateCaseDto,
  ) {
    return this.caseService.create(tenantId, dto, userId, userRole);
  }

  /**
   * Açılış önizlemesi — hiçbir kayıt OLUŞTURMAZ ve veritabanına dokunmaz. Yeni dosya formundaki kalemler, borçlular ve
   * kalem beyanları ("faiz işler" + borçlu sorumluluğu seçimi) için kalem tutarları toplamını, borçlu başına dağılımı,
   * girdi hatalarını ve açılış isteğine eklenecek önizleme özetini döndürür. Beyanlar açılışta kaleme yazılmaz; dosya
   * oluşturulduktan sonra mevcut iki kişi onayına gider (bkz. `CaseOpeningClaimRequestsService`).
   */
  @Post("opening-claim-preview")
  openingClaimPreview(@Body() dto: OpeningClaimPreviewRequestDto) {
    if (!this.openingClaimRequests) {
      throw new ServiceUnavailableException("Açılış önizlemesi bu ortamda kullanılamıyor.");
    }
    return this.openingClaimRequests.preview(dto);
  }

  /**
   * Tarihsel dosya aktarımı (başka sistemde açılmış dosya; yeni takip açılışından AYRI). Bayrak
   * (`CASE_HISTORICAL_IMPORT_ENABLED`) kapalıyken uç yokmuş gibi 404; açıkken yalnız ADMIN (reddedilen deneme denetime
   * yazılır). Yeni takip açılışının varsayılan avukat / personel, müvekkil bilgi talebi ve açılış masraf talebi yan
   * etkileri bu yolda ÇALIŞMAZ; ayrıntı `historical-import/case-historical-import.ts`. Normal POST /cases değişmez.
   */
  @Post("historical-import")
  async historicalImport(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @CurrentUser("role") userRole: string,
    @Body() dto: HistoricalCaseImportDto,
  ) {
    if (!isCaseHistoricalImportEnabled()) {
      throw new NotFoundException();
    }
    await this.permissionHardGuard.assertBridgeAdmin("cases.historicalImport", {
      tenantId,
      actorUserId: userId,
      role: userRole,
      requestPath: "/cases/historical-import",
    });
    return this.caseService.createHistoricalImport(tenantId, dto, userId, userRole);
  }

  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Put(":id")
  update(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: UpdateCaseDto
  ) {
    return this.caseService.update(tenantId, id, dto, userId);
  }

  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Delete(":id")
  async delete(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @CurrentUser("role") role: string,
    @Param("id") id: string
  ) {
    // WP-4e-1: Phase 3 İLK hard guard (geçici ADMIN-only bridge). Non-ADMIN → 403 + PERMISSION_DENIED.
    // ADMIN ise success path mevcut silme davranışıyla AYNEN devam eder.
    await this.permissionHardGuard.assertBridgeAdmin("cases.delete", {
      tenantId,
      actorUserId: userId,
      role,
      entityId: id,
      requestPath: "/cases/:id",
    });
    // P2b-1 observe (best-effort; ADMIN guard'dan SONRA; engelleme YOK, response değişmez)
    await this.guidedOpenObserve.observe({
      actorUserId: userId,
      tenantId,
      caseId: id,
      actionCode: ActionCode.DELETE_CASE,
    });
    return this.caseService.delete(tenantId, id, userId);
  }

  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id")
  patchFlags(
    @CurrentUser("tenantId") tenantId: string,
    // CS2: actor — flag değişimleri (isArchived dahil) artık audit'li; userId truthful @CurrentUser.
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: Partial<UpdateCaseDto>
  ) {
    return this.caseService.patchFlags(tenantId, id, dto, { userId });
  }

  /**
   * Metin içeriğinden takip türü öner
   * POST /cases/suggest-type
   */
  @Post("suggest-type")
  @AllowViewerReadOnlyPost() // okuma/hesap: yazma YAPMAZ (kaynaktan dogrulandi)
  suggestCaseType(@Body() body: { text: string }) {
    const result = this.ocrService.classifyDocument(body.text);
    return {
      success: true,
      suggestion: {
        caseType: result.detectedType,
        subCategory: result.detectedSubCategory,
        confidence: result.confidence,
        matchedKeywords: result.matchedKeywords,
        suggestedFormCode: result.suggestedFormCode,
        explanation: result.explanation,
      },
    };
  }

  /**
   * Toplu güncelleme (Batch Update)
   * POST /cases/batch-update
   */
  @Post("batch-update")
  async batchUpdate(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Body()
    body: {
      caseIds: string[];
      updates: {
        riskId?: string | null;
        durumEtiketiId?: string | null;
        sorumluPersonelId?: string | null;
        takipTuruId?: string | null;
        mahiyetTipiId?: string | null;
      };
    }
  ) {
    const result = await this.caseService.batchUpdate(
      tenantId,
      body.caseIds,
      body.updates,
      userId
    );
    return { success: true, data: result };
  }

  /**
   * Eksik UYAP kodlarını düzelt
   * POST /cases/fix-uyap-codes
   */
  @Post("fix-uyap-codes")
  async fixUyapCodes(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") actorUserId?: string) {
    const result = await this.caseService.fixMissingUyapCodes(tenantId, actorUserId); // K-EK-09: yalnız görünen dosyalar
    return { success: true, data: result };
  }

  /**
   * Dosya notları - GET /cases/:id/notes
   */
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/notes")
  async getNotes(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.caseService.getNotes(tenantId, id);
  }

  /**
   * Not ekle - POST /cases/:id/notes
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/notes")
  async addNote(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() body: { content: string; isPrivate?: boolean }
  ) {
    return this.caseService.addNote(tenantId, id, userId, body.content, body.isPrivate);
  }

  /**
   * Not sil - DELETE /cases/:id/notes/:noteId
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Delete(":id/notes/:noteId")
  async deleteNote(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Param("noteId") noteId: string
  ) {
    return this.caseService.deleteNote(tenantId, id, noteId);
  }

  /**
   * Dosya zaman çizelgesi - GET /cases/:id/timeline
   */
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/timeline")
  async getTimeline(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @CurrentUser("id") actorUserId?: string // sonda: mevcut konumsal çağrılar değişmez
  ) {
    return this.caseService.getTimeline(tenantId, id, actorUserId);
  }

  // ==================== TEBLİGAT TAKİP ====================

  /**
   * Dosyadaki borçluların tebligat durumlarını getir
   * GET /cases/:id/debtors/notifications
   */
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/debtors/notifications")
  async getCaseDebtorsWithNotification(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.caseService.getCaseDebtorsWithNotification(tenantId, id);
  }

  /**
   * Borçlu tebligat bilgisini güncelle
   * PATCH /cases/:id/debtors/:caseDebtorId/notification
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id/debtors/:caseDebtorId/notification")
  async updateCaseDebtorNotification(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Param("caseDebtorId") caseDebtorId: string,
    @Body() body: {
      notificationBarcode?: string;
      notificationSentDate?: string;
      notificationDeliveredDate?: string;
      notificationStatus?: string;
      notificationNote?: string;
    }
  ) {
    return this.caseService.updateCaseDebtorNotification(tenantId, id, caseDebtorId, body);
  }

  // ==================== AVUKAT YÖNETİMİ ====================

  /**
   * Dosyadaki avukatları getir
   * GET /cases/:id/lawyers
   */
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/lawyers")
  async getCaseLawyers(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.caseService.getCaseLawyers(tenantId, id);
  }

  /**
   * Dosyaya avukat ekle
   * POST /cases/:id/lawyers
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/lawyers")
  async addCaseLawyer(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() body: {
      lawyerId: string;
      role?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
      canSign?: boolean;
    }
  ) {
    return this.caseService.addCaseLawyer(tenantId, id, body, userId);
  }

  /**
   * Dosyadan avukat çıkar
   * DELETE /cases/:id/lawyers/:caseLawyerId
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Delete(":id/lawyers/:caseLawyerId")
  async removeCaseLawyer(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Param("caseLawyerId") caseLawyerId: string
  ) {
    return this.caseService.removeCaseLawyer(tenantId, id, caseLawyerId, userId);
  }

  /**
   * Dosyadaki avukatın rol ve yetkilerini güncelle
   * PATCH /cases/:id/lawyers/:caseLawyerId
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id/lawyers/:caseLawyerId")
  async updateCaseLawyer(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Param("caseLawyerId") caseLawyerId: string,
    @Body() body: {
      role?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
      canSign?: boolean;
      hasSignatureAuthority?: boolean;
      isResponsible?: boolean;
      casePermissions?: {
        canEditCase?: boolean;
        canGenerateDocs?: boolean;
        canSyncUYAP?: boolean;
        canViewFinance?: boolean;
        canEditFinance?: boolean;
        canChangeStatus?: boolean;
        canEditParties?: boolean;
      };
      receiveNotifications?: boolean;
    }
  ) {
    return this.caseService.updateCaseLawyer(tenantId, id, caseLawyerId, body, userId);
  }

  /**
   * Dosyadaki personelleri getir
   * GET /cases/:id/staff
   */
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/staff")
  async getCaseStaff(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.caseService.getCaseStaff(tenantId, id);
  }

  /**
   * Dosyaya personel ekle
   * POST /cases/:id/staff
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/staff")
  async addCaseStaff(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() body: {
      staffMemberId: string;
      roleOnCase?: string;
    }
  ) {
    return this.caseService.addCaseStaff(tenantId, id, body, userId);
  }

  /**
   * Dosyadan personel çıkar
   * DELETE /cases/:id/staff/:caseStaffId
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Delete(":id/staff/:caseStaffId")
  async removeCaseStaff(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Param("caseStaffId") caseStaffId: string
  ) {
    return this.caseService.removeCaseStaff(tenantId, id, caseStaffId, userId);
  }

  /**
   * Dosyadaki personelin bu-dosyaya özel rol/yetki/bildirim ayarlarını güncelle (ASSIGN-3a).
   * PATCH /cases/:id/staff/:caseStaffId
   * @remarks Çağıran: apps/web/.../cases/[id]/page.tsx (personel drawer "Bu dosya için kaydet").
   *   Body INLINE tip (class-DTO DEĞİL): global ValidationPipe forbidNonWhitelisted=true olduğu için
   *   class-DTO canSign/permissions'ı 400'lerdi → frontend kırılırdı. Inline tip + service-whitelist:
   *   yalnız CaseStaff alanları güncellenir; canSign/permissions (lawyer-kopyası, PR-ASSIGN-3b'de
   *   kaldırılacak) SESSİZCE yok sayılır → 3a tek başına 404'ü çözer, geçişte kırmaz.
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id/staff/:caseStaffId")
  async updateCaseStaff(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Param("caseStaffId") caseStaffId: string,
    @Body() body: {
      roleOnCase?: string;
      canEdit?: boolean;
      canApprove?: boolean;
      canView?: boolean;
      receiveNotifications?: boolean;
      notes?: string;
    }
  ) {
    return this.caseService.updateCaseStaff(tenantId, id, caseStaffId, body, userId);
  }

  // ==================== ALACAK KALEMLERİ (DUES) ====================

  /**
   * Dosyanın alacak kalemlerini getir
   * GET /cases/:id/dues
   */
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/dues")
  async getCaseDues(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.caseService.getCaseDues(tenantId, id);
  }

  /**
   * Alacak kalemi ekleme TALEBİ (iki kişi onayı; owner kararı 19.11.2026)
   * POST /cases/:id/dues → 202: Due / kalem OLUŞMAZ, onay talebi açılır (`approvalRequired: true`).
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/dues")
  @HttpCode(HttpStatus.ACCEPTED)
  async createDue(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Body() body: CreateDueDto,
  ) {
    return this.caseService.createDue(tenantId, id, body, actorUserId);
  }

  /**
   * TTK m.1530/7 asgari giderim tutarını ekleme TALEBİ (iki kişi onayı); tutarı sunucu onaylı ilandan okur.
   * POST /cases/:id/dues/minimum-recovery → 202
   */
  @CaseViewScoped("id")
  @Post(":id/dues/minimum-recovery")
  @HttpCode(HttpStatus.ACCEPTED)
  async requestMinimumRecovery(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Body() body: MinimumRecoveryRequestDto,
  ) {
    return this.caseService.requestMinimumRecovery(tenantId, id, body, actorUserId);
  }

  /**
   * Alacak kalemi güncelle
   * PATCH /cases/:id/dues/:dueId
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id/dues/:dueId")
  async updateDue(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Param("dueId") dueId: string,
    @Body() body: UpdateDueDto,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const result = await this.caseService.updateDue(tenantId, id, dueId, body, actorUserId);
    // Onaya giden değişiklik (kaleme ulaşmayan etkili alan): hiçbir kayıt değişmedi → 202 (owner kararı 19.11.2026).
    if ((result as { approvalRequired?: boolean }).approvalRequired === true) res.status(HttpStatus.ACCEPTED);
    return result;
  }

  /**
   * Alacak kalemi sil
   * DELETE /cases/:id/dues/:dueId
   */
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Delete(":id/dues/:dueId")
  async deleteDue(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Param("dueId") dueId: string,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const result = await this.caseService.deleteDue(tenantId, id, dueId, actorUserId);
    // Onaya giden silme (bağlı kalemi olmayan Due): satır yerinde → 202 (owner kararı 19.11.2026).
    if ((result as { approvalRequired?: boolean }).approvalRequired === true) res.status(HttpStatus.ACCEPTED);
    return result;
  }

  // ==================== TAHSİLATLAR (COLLECTIONS) ====================

  /**
   * Dosyanın tahsilatlarını getir
   * GET /cases/:id/collections
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/collections")
  async getCaseCollections(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @CurrentUser("id") actorUserId?: string
  ) {
    return this.caseService.getCaseCollections(tenantId, id, actorUserId);
  }

  /**
   * Tahsilat ekle
   * POST /cases/:id/collections
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/collections")
  async createCollection(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() body: {
      idempotencyKey: string; // P0-1: zorunlu — çift tahsilat engeli
      caseDebtorId?: string;
      amount: number;
      currency?: string;
      type: string;
      channel: string;
      date: string;
      valueDate?: string;
      description?: string;
      receiptNo?: string;
      bankName?: string;
      accountNo?: string;
      notes?: string;
      // K3-L Faz 1e: gönderen / ileten icra dairesi (borçlu kimliği DEĞİL)
      payerName?: string;
      forwardingOfficeName?: string;
      confirmedNotSecurityDeposit?: boolean; // soru 25-A
      debtDesignation?: DebtDesignation; // S22-A (TBK 101)
      confirmationToken?: string;
    },
    @Req() req: any,
  ) {
    // Y-28: gövde satır içi tiptir, doğrulayıcıdan geçmez. Geçersiz kanal onay zarfına ve veritabanına ulaşmadan durur.
    const channels: string[] = Object.values(CollectionChannel);
    if (body.channel && !channels.includes(body.channel)) {
      throw new BadRequestException(`Geçersiz ödeme kanalı. Geçerli değerler: ${channels.join(", ")}`);
    }
    const receiptAuthorization = this.requireReceiptAuthorization();
    const { confirmationToken, valueDate, ...input } = body;
    // V-1: gün de doğrulayıcıdan geçmez; `new Date` "2026" ya da "01.02.2026" yazımını başka güne çevirirdi.
    const collectionInput = {
      ...input,
      date: requireIsoCalendarDay(input.date, "Tahsilat tarihi"),
      ...(valueDate ? { valueDate: requireIsoCalendarDay(valueDate, "Valör tarihi") } : {}),
    };
    const authorization = await receiptAuthorization.authorize({
      tenantId,
      actorUserId: userId,
      caseId: id,
      surface: RECEIPT_AUTHORIZATION_SURFACES.CASE_COLLECTIONS,
      payload: { caseId: id, ...collectionInput },
      confirmationToken,
    });
    if (authorization.kind === 'ENVELOPE') return authorization.envelope;

    return this.caseService.createCollection(
      tenantId,
      id,
      collectionInput,
      userId,
      getRequestId(req),
    );
  }

  private requireReceiptAuthorization(): ReceiptObjectScopeAuthorizationService {
    if (!this.receiptAuthorization) {
      throw new ServiceUnavailableException({ code: 'RECEIPT_AUTHORIZATION_BOUNDARY_UNAVAILABLE' });
    }
    return this.receiptAuthorization;
  }

  /**
   * Tahsilat güncelle
   * PATCH /cases/:id/collections/:collectionId
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Patch(":id/collections/:collectionId")
  async updateCollection(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Param("collectionId") collectionId: string,
    @Body() body: {
      amount?: number;
      type?: string;
      channel?: string;
      date?: string;
      valueDate?: string;
      description?: string;
      receiptNo?: string;
      bankName?: string;
      notes?: string;
      status?: string;
      confirmedNotSecurityDeposit?: boolean; // soru 25-A
    },
    @Req() req: any,
  ) {
    return this.caseService.updateCollection(
      tenantId,
      id,
      collectionId,
      {
        ...body,
        ...(body.date !== undefined ? { date: requireIsoCalendarDay(body.date, "Tahsilat tarihi") } : {}),
        ...(body.valueDate !== undefined ? { valueDate: requireIsoCalendarDay(body.valueDate, "Valör tarihi") } : {}),
      },
      actorUserId,
      getRequestId(req),
    );
  }

  /**
   * Tahsilat iptal et
   * POST /cases/:id/collections/:collectionId/cancel
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/collections/:collectionId/cancel")
  async cancelCollection(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Param("collectionId") collectionId: string,
    @Body() body: { reason?: string },
    @Req() req: any,
  ) {
    return this.caseService.cancelCollection(
      tenantId,
      id,
      collectionId,
      actorUserId,
      body.reason,
      getRequestId(req),
    );
  }

  /**
   * S32-A — iptal edilmiş tahsilatı gerekçeyle yeniden kaydet (tahsilat kaydıyla aynı RECORD_COLLECTION L2 kapısı)
   * POST /cases/:id/collections/:collectionId/reentry
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/collections/:collectionId/reentry")
  async reenterCollection(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Param("collectionId") collectionId: string,
    @Body() body: { reason?: string; confirmedNotSecurityDeposit?: boolean; confirmationToken?: string },
    @Req() req: any,
  ) {
    const receiptAuthorization = this.requireReceiptAuthorization();
    const confirmedNotSecurityDeposit = body?.confirmedNotSecurityDeposit === true;
    const authorization = await receiptAuthorization.authorize({
      tenantId,
      actorUserId: userId,
      caseId: id,
      surface: RECEIPT_AUTHORIZATION_SURFACES.REENTER_COLLECTION,
      payload: { caseId: id, collectionId, reason: body?.reason, ...(confirmedNotSecurityDeposit ? { confirmedNotSecurityDeposit } : {}) },
      confirmationToken: body?.confirmationToken,
    });
    if (authorization.kind === 'ENVELOPE') return authorization.envelope;

    return this.caseService.reenterCollection(
      tenantId,
      { caseId: id, collectionId, reason: body?.reason, confirmedNotSecurityDeposit },
      userId,
      getRequestId(req),
    );
  }

  /**
   * K3-L — bekletilen mahsubu tamamla (hesabına ödeme yapılan borçlu girilir)
   * POST /cases/:id/collections/:collectionId/allocation/complete
   * Tahsilat kaydıyla AYNI RECORD_COLLECTION L2 kapısı (üye → ALLOW; üye değil → onay zarfı). Yetki, transaction
   * içinde yeniden doğrulanır (ReceiptObjectScopeAuthorizationService.assertStillAuthorizedInTx).
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Post(":id/collections/:collectionId/allocation/complete")
  async completeCollectionAllocation(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Param("collectionId") collectionId: string,
    @Body() body: { caseDebtorId?: string; paymentRate?: unknown; confirmationToken?: string },
    @Req() req: any,
  ) {
    const receiptAuthorization = this.requireReceiptAuthorization();
    const { confirmationToken, ...completionInput } = body;
    const authorization = await receiptAuthorization.authorize({
      tenantId,
      actorUserId: userId,
      caseId: id,
      surface: RECEIPT_AUTHORIZATION_SURFACES.COMPLETE_HELD_ALLOCATION,
      payload: { caseId: id, collectionId, ...completionInput },
      confirmationToken,
    });
    if (authorization.kind === 'ENVELOPE') return authorization.envelope;

    return this.caseService.completeCollectionAllocation(
      tenantId,
      id,
      collectionId,
      { caseDebtorId: completionInput.caseDebtorId, paymentRate: completionInput.paymentRate, authorizationBasis: authorization.basis },
      userId,
      getRequestId(req),
    );
  }

  /**
   * Tahsilat sil
   * DELETE /cases/:id/collections/:collectionId
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı 404)
  @Delete(":id/collections/:collectionId")
  async deleteCollection(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Param("collectionId") collectionId: string
  ) {
    return this.caseService.deleteCollection(tenantId, id, collectionId);
  }

  /**
   * Dosya finans özeti
   * GET /cases/:id/finance-summary
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/finance-summary")
  async getCaseFinanceSummary(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.caseService.getCaseFinanceSummary(tenantId, id);
  }

  /**
   * Hesap özeti (computed values from engines)
   * GET /cases/:id/calculation-summary
   * 
   * TEK KAYNAK PRENSİBİ:
   * - Faiz hesabı: interest-engine
   * - Masraf/harç: fee-engine
   * - Vekalet ücreti: fee-engine/attorney-fee
   * 
   * @see ARCHITECTURE.md - Source of Truth Matrix
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/calculation-summary")
  async getCalculationSummary(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Query("date") date?: string
  ) {
    // K3-L KP-11: varsayılan hesap tarihi Türkiye takvimine göre bugün (UTC günü değil)
    const calculationDate = calendarDayInput(date) ?? turkeyToday();
    return this.caseService.getCalculationSummary(tenantId, id, calculationDate);
  }

  /**
   * K3-L Faz 1c — borçlu bazlı bakiye (kalıcı defterden; işleyen faiz hariç).
   * GET /cases/:id/debtor-balances — hesap özetiyle aynı kiracı kapsamı.
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/debtor-balances")
  async getDebtorLedgerBalances(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
  ) {
    return this.caseService.getDebtorLedgerBalances(tenantId, id);
  }

  /**
   * Seçimlik sorumluluk — kalem başına sorumluluk durumu (salt okuma; bayraktan bağımsız).
   * GET /cases/:id/claim-liability — hesap özetiyle aynı kiracı kapsamı.
   */
  @ClientFinanceScoped("case", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped("id") // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get(":id/claim-liability")
  async getClaimLiabilityState(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
  ) {
    return this.caseService.getClaimLiabilityState(tenantId, id);
  }
}
