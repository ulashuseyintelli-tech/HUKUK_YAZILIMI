import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Query,
  Optional,
  UseGuards,
  Req,
} from "@nestjs/common";
import { CollectionService } from "./collection.service";
import {
  CreateCollectionDto,
  UpdateCollectionDto,
  CancelCollectionDto,
} from "./dto/collection.dto";
import { calendarDayInput } from "../../common/calendar-day-input";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { getRequestId } from "../../common/request-id.middleware";
import {
  RECEIPT_AUTHORIZATION_SURFACES,
  ReceiptObjectScopeAuthorizationService,
} from "./receipt-object-scope-authorization.service";
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from "../case/case-view-scope.guard";
import { PrismaService } from "../../prisma/prisma.service";
import { RECOVERY_HIDDEN, recoveryReportScope } from "../work-scope-permission/case-recovery-scope";
import { ClientFinanceScoped } from "../work-scope-permission/client-finance-scope.guard";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";

@Controller("collections")
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class CollectionController {
  constructor(
    private collectionService: CollectionService,
    private receiptAuthorization: ReceiptObjectScopeAuthorizationService,
    @Optional() private caseViewScope?: CaseViewScopeService,
    // Yalnız müvekkil mali izni okuması; test modülleri sağlamayabilir (eksikse kapalı).
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  // ==================== CRUD ====================

  /**
   * Yeni tahsilat oluştur
   * POST /collections
   */
  @Post()
  @ClientFinanceScoped("case", "caseId", "body") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedBy("body") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok 404)
  async create(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Body() dto: CreateCollectionDto,
    @Req() req: any,
  ) {
    const { confirmationToken, ...collectionDto } = dto;
    const authorization = await this.receiptAuthorization.authorize({
      tenantId,
      actorUserId: userId,
      caseId: collectionDto.caseId,
      surface: RECEIPT_AUTHORIZATION_SURFACES.COLLECTIONS,
      payload: collectionDto,
      confirmationToken,
    });
    if (authorization.kind === 'ENVELOPE') return authorization.envelope;

    return this.collectionService.create(tenantId, collectionDto as CreateCollectionDto, userId, {
      correlationId: getRequestId(req),
      producer: 'COLLECTION_PUBLIC_API',
      actor: { type: 'HUMAN', userId },
    });
  }

  /**
   * Tahsilat detayı getir
   * GET /collections/:id
   */
  @Get(":id")
  @ClientFinanceScoped("collection", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("collection", "id") // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  findById(
    @CurrentUser("tenantId") tenantId: string,
    @Param("id") id: string
  ) {
    return this.collectionService.findById(tenantId, id);
  }

  /**
   * Dosya için tahsilatları getir
   * GET /collections/case/:caseId
   */
  @Get("case/:caseId")
  @ClientFinanceScoped("case", "caseId") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  findByCaseId(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string
  ) {
    return this.collectionService.findByCaseId(tenantId, caseId);
  }

  /**
   * Tahsilat güncelle
   * PUT /collections/:id
   */
  @Put(":id")
  @ClientFinanceScoped("collection", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("collection", "id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok 404)
  update(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Body() dto: UpdateCollectionDto,
    @Req() req: any,
  ) {
    return this.collectionService.update(tenantId, id, dto, actorUserId, {
      correlationId: getRequestId(req),
    });
  }

  /**
   * Tahsilat iptali için onay talebi oluştur
   * POST /collections/:id/cancel
   */
  @Post(":id/cancel")
  @ClientFinanceScoped("collection", "id") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject("collection", "id") // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok 404)
  cancel(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") actorUserId: string,
    @Param("id") id: string,
    @Body() dto: CancelCollectionDto,
    @Req() req: any,
  ) {
    return this.collectionService.requestCancel(
      tenantId,
      id,
      dto,
      actorUserId,
      undefined,
      { correlationId: getRequestId(req) },
    );
  }

  // ==================== KAPAK HESABI ====================

  /**
   * Kapak hesabı (dosya borç özeti) getir
   * GET /collections/cover/:caseId
   */
  @Get("cover/:caseId")
  @ClientFinanceScoped("case", "caseId") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  calculateCover(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string,
    @Query("date") date?: string
  ) {
    const day = calendarDayInput(date);
    const calcDate = day ? new Date(day) : undefined;
    return this.collectionService.calculateCover(tenantId, caseId, calcDate);
  }

  // ==================== İSTATİSTİKLER ====================

  /**
   * Tahsilat özeti getir
   * GET /collections/summary
   */
  @Get("summary")
  @CaseViewScopedBy("query", "caseId", { optional: true }) // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getSummary(
    @CurrentUser("tenantId") tenantId: string,
    @Query("caseId") caseId?: string,
    @Query("currency") currency?: string,
    @CurrentUser("id") actorUserId?: string // sonda: mevcut konumsal çağrılar değişmez
  ) {
    // S1: dosya süzgeçsiz çağrıda toplam yalnız aktörün görebildiği dosyaların tahsilatlarından oluşur (dosya listesiyle aynı
    // kapsam). Dosya kimliği verilmişse kapı (dekoratör) doğrular.
    const caseFilter = caseId ? undefined : await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    const scope = await recoveryReportScope(this.prisma, tenantId, actorUserId, caseId ? { id: caseId } : caseFilter);
    const summary = await this.collectionService.getSummary(tenantId, caseId, currency, scope.filter);
    return scope.hidden ? { ...summary, ...RECOVERY_HIDDEN } : summary;
  }

  /**
   * Dosya kapanış kontrolü
   * GET /collections/check-completion/:caseId
   */
  @Get("check-completion/:caseId")
  @ClientFinanceScoped("case", "caseId") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  checkCaseCompletion(
    @CurrentUser("tenantId") tenantId: string,
    @Param("caseId") caseId: string
  ) {
    return this.collectionService.checkCaseCompletion(tenantId, caseId);
  }
}
