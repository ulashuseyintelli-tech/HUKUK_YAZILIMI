import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Req,
  Optional,
} from "@nestjs/common";
import { CaseViewScoped, CaseViewScopedByObject } from "../case/case-view-scope.guard";
import { PrismaService } from "../../prisma/prisma.service";
import { hideExternalCaseRecovery } from "../work-scope-permission/case-recovery-scope";
import { isClientFinanceHidden } from "../work-scope-permission/client-finance-scope";
import { ClientFinanceScoped } from "../work-scope-permission/client-finance-scope.guard";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { ThirdPartyService } from "./third-party.service";
import type { ExternalCaseReceiptInput } from "./third-party.service";
import {
  CreateThirdPartyDto,
  UpdateThirdPartyDto,
  RecordIhbarnameDto,
  RecordResponseDto,
  SendNextIhbarnameDto,
  UpdateExternalCaseDto,
  CreateExternalCaseDto,
  TransitionExternalCaseStatusDto,
  CloseExternalCaseDto,
} from "./dto/third-party.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { requireIsoCalendarDay } from "../../common/calendar-day.validator";
import { getRequestId } from "../../common/request-id.middleware";
import {
  RECEIPT_AUTHORIZATION_SURFACES,
  ReceiptObjectScopeAuthorizationService,
} from "../collection/receipt-object-scope-authorization.service";
import { ExternalCaseStatusTransitionService } from "./external-case-status-transition.service";

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER üçüncü şahıs / ihbarname / dış dosya / tahsilat kaydı YAZAMAZ (12 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller()
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class ThirdPartyController {
  constructor(
    private thirdPartyService: ThirdPartyService,
    private receiptAuthorization: ReceiptObjectScopeAuthorizationService,
    private externalCaseStatusTransition: ExternalCaseStatusTransitionService,
    // F02 P3 tarama S4: kiracı geneli gecikmiş ihbarname listesinde satır süzgeci (bayrak açıkken zorunlu; yoksa 403)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Yalnız müvekkil mali izni okuması; test modülleri sağlamayabilir (eksikse kapalı).
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  // ==================== THIRD PARTY CRUD ====================

  @CaseViewScopedByObject("caseDebtor", "caseDebtorId") // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get("case-debtors/:caseDebtorId/third-parties")
  getThirdParties(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseDebtorId") caseDebtorId: string
  ) {
    return this.thirdPartyService.getThirdPartiesForCaseDebtor(tenantId, caseDebtorId);
  }

  @CaseViewScopedByObject("caseDebtor", "caseDebtorId") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("case-debtors/:caseDebtorId/third-parties")
  createThirdParty(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseDebtorId") caseDebtorId: string,
    @Body() dto: CreateThirdPartyDto
  ) {
    return this.thirdPartyService.create(tenantId, caseDebtorId, dto);
  }

  @CaseViewScopedByObject("thirdParty", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Put("third-parties/:id")
  updateThirdParty(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Body() dto: UpdateThirdPartyDto
  ) {
    return this.thirdPartyService.update(tenantId, id, dto);
  }

  @CaseViewScopedByObject("thirdParty", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Delete("third-parties/:id")
  deleteThirdParty(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.thirdPartyService.delete(tenantId, id);
  }

  // ==================== İHBARNAME ====================

  @CaseViewScopedByObject("thirdParty", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("third-parties/:id/ihbarname")
  recordIhbarname(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Body() dto: RecordIhbarnameDto,
    @CurrentUser("id") actorUserId: string
  ) {
    return this.thirdPartyService.recordIhbarname(tenantId, id, dto, actorUserId);
  }

  @CaseViewScopedByObject("thirdParty", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("third-parties/:id/response")
  recordResponse(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Body() dto: RecordResponseDto
  ) {
    return this.thirdPartyService.recordResponse(tenantId, id, dto);
  }

  // ==================== ALERTS ====================

  @Get("third-parties/overdue")
  async getOverdueIhbarnames(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") actorUserId?: string) {
    // F02 P3 tarama S4: kiracı geneli liste yalnız aktöre görünen dosyaların ihbarnameleri (bayrak kapalı → bugünkü çağrı).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    return caseFilter ? this.thirdPartyService.getOverdueIhbarnames(tenantId, caseFilter) : this.thirdPartyService.getOverdueIhbarnames(tenantId);
  }

  // ==================== 89 İHBARNAME ZİNCİRİ ====================

  /**
   * Üçüncü şahısları durum bilgisiyle getir
   * GET /case-debtors/:caseDebtorId/third-parties/with-status
   */
  @CaseViewScopedByObject("caseDebtor", "caseDebtorId") // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get("case-debtors/:caseDebtorId/third-parties/with-status")
  getThirdPartiesWithStatus(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseDebtorId") caseDebtorId: string
  ) {
    return this.thirdPartyService.getThirdPartiesWithStatus(tenantId, caseDebtorId);
  }

  /**
   * Sonraki ihbarnameyi gönder (89/1 -> 89/2 -> 89/3)
   * POST /third-parties/:id/send-next
   *
   * <remarks>Çağrıldığı yerler: ThirdPartyPanel (89 sekmesi, "89/1 Gönder" onayı).</remarks>
   */
  @CaseViewScopedByObject("thirdParty", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("third-parties/:id/send-next")
  sendNextIhbarname(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Body() dto: SendNextIhbarnameDto
  ) {
    return this.thirdPartyService.sendNextIhbarname(tenantId, id, dto?.date);
  }

  /**
   * Dosya için 89 ihbarname özeti
   * GET /cases/:caseId/ihbarname-summary
   */
  @CaseViewScoped() // F02 P3 tarama S4: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get("cases/:caseId/ihbarname-summary")
  getIhbarnameSummary(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string
  ) {
    return this.thirdPartyService.getIhbarnameSummary(tenantId, caseId);
  }

  // ==================== DIŞ DOSYALAR (ALACAK HACZİ) ====================

  /**
   * Borçlunun alacaklı olduğu dış dosyaları getir
   * GET /case-debtors/:caseDebtorId/external-cases
   */
  @CaseViewScopedByObject("caseDebtor", "caseDebtorId") // F02 P3 tarama S4: dosya, dosya borçlusu satırından çözülür
  @Get("case-debtors/:caseDebtorId/external-cases")
  async getExternalCases(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("caseDebtorId") caseDebtorId: string
  ) {
    const rows = await this.thirdPartyService.getExternalCases(tenantId, caseDebtorId, actorUserId);
    return (await this.recoveryHidden(tenantId, actorUserId, caseDebtorId)) ? rows.map(hideExternalCaseRecovery) : rows;
  }

  /** Soru 61 (A): dosyanın tahsilat bilgisi bu kişiden gizli mi? Haricî dosyanın durumu ve tahsil edileni buna bağlıdır. */
  private recoveryHidden(tenantId: string, actorUserId: string, caseDebtorId: string): Promise<boolean> {
    return isClientFinanceHidden(this.prisma, tenantId, actorUserId, { cases: { debtors: { some: { id: caseDebtorId } } } });
  }

  /**
   * Yeni dış dosya ekle (alacak haczi)
   * POST /case-debtors/:caseDebtorId/external-cases
   */
  @CaseViewScopedByObject("caseDebtor", "caseDebtorId") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("case-debtors/:caseDebtorId/external-cases")
  async createExternalCase(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("caseDebtorId") caseDebtorId: string,
    @Body() dto: CreateExternalCaseDto
  ) {
    const row = await this.thirdPartyService.createExternalCase(tenantId, caseDebtorId, dto, actorUserId);
    // Aynı kayıt daha önce açılmışsa var olan satır döner; izinsiz kişide yeni kayıtla aynı biçimdedir.
    return (await this.recoveryHidden(tenantId, actorUserId, caseDebtorId)) ? hideExternalCaseRecovery(row) : row;
  }

  /**
   * Dış dosya güncelle (yalnız metadata — attachmentStatus BURADAN değişmez)
   * PUT /external-cases/:id
   */
  @ClientFinanceScoped("externalCase", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("externalCase", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Put("external-cases/:id")
  updateExternalCase(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string,
    @Body() dto: UpdateExternalCaseDto
  ) {
    return this.thirdPartyService.updateExternalCase(tenantId, id, dto);
  }

  /**
   * Dış dosya durumunu manuel geçir (HACIZ_TALEP->CEVAP_BEKLENIYOR /
   * HACIZ_TALEP->HACIZ_KONDU / CEVAP_BEKLENIYOR->HACIZ_KONDU).
   * DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I02 (OWNER-RATIFIED).
   * POST /external-cases/:id/transition-status
   */
  @ClientFinanceScoped("externalCase", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("externalCase", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("external-cases/:id/transition-status")
  transitionExternalCaseStatus(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Body() dto: TransitionExternalCaseStatusDto
  ) {
    return this.externalCaseStatusTransition.transitionManual(tenantId, id, dto, actorUserId);
  }

  /**
   * Dış dosyayı manuel kapat (yalnız atanmış avukat).
   * DEBTOR-EXTERNAL-CASE-STATUS-INTEGRITY-P1-I15-D2-I02 (OWNER-RATIFIED).
   * POST /external-cases/:id/close
   */
  @ClientFinanceScoped("externalCase", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("externalCase", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("external-cases/:id/close")
  closeExternalCase(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Body() dto: CloseExternalCaseDto
  ) {
    return this.externalCaseStatusTransition.closeManual(tenantId, id, dto, actorUserId);
  }

  /**
   * Dış dosyaya tahsilat ekle
   * POST /external-cases/:id/collection
   */
  @ClientFinanceScoped("externalCase", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("externalCase", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post("external-cases/:id/collection")
  async addExternalCaseCollection(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Body() dto: ExternalCaseReceiptInput,
    @Req() req: any,
  ) {
    const { confirmationToken, ...input } = dto;
    // V-1: gövde satır içi tiptir, doğrulayıcıdan geçmez. Gün yazılmadıysa servis bugünü yazar.
    const receiptInput = { ...input, ...(input.date ? { date: requireIsoCalendarDay(input.date, "Tahsilat tarihi") } : {}) };
    const caseId = await this.receiptAuthorization.resolveExternalCaseId({
      tenantId,
      externalCaseId: id,
    });
    const authorization = await this.receiptAuthorization.authorize({
      tenantId,
      actorUserId,
      caseId,
      surface: RECEIPT_AUTHORIZATION_SURFACES.EXTERNAL_CASE_COLLECTION,
      payload: { externalCaseId: id, ...receiptInput },
      confirmationToken,
    });
    if (authorization.kind === 'ENVELOPE') return authorization.envelope;

    return this.thirdPartyService.addExternalCaseCollection(
      tenantId,
      id,
      receiptInput,
      actorUserId,
      getRequestId(req),
    );
  }

  /**
   * Dış dosya sil
   * DELETE /external-cases/:id
   */
  @ClientFinanceScoped("externalCase", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("externalCase", "id") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Delete("external-cases/:id")
  deleteExternalCase(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string
  ) {
    return this.thirdPartyService.deleteExternalCase(tenantId, id, actorUserId);
  }
}
