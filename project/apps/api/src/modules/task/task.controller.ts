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
import { ConfirmationTokenService } from "../permission-diagnostics/guided-edge/confirmation-token.service";
import { manualTaskWrite } from "./manual-leave-confirmation";
import { TaskService } from "./task.service";
import { CancelTaskDto, CreateTaskDto, ListTaskCancellationsQueryDto, ListTaskHistoryQueryDto, ListTasksQueryDto, ReviewTaskDto, SeeServiceDateWarningsDto, SetTaskReviewRequirementDto, UpdateTaskDto } from "./dto/task.dto";
import { JwtAuthGuard, RetryJwtReadOnDisconnect } from "../auth/guards/jwt-auth.guard";
import { ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";

@Controller("tasks")
// F02-D / J-27: VIEWER görev oluşturamaz/düzenleyemez/silemez (kapalı kural; B4/B6 yüklemi). Liste/kanban okuması değişmez.
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class TaskController {
  constructor(
    private taskService: TaskService,
    @Optional() private readonly confirmations?: ConfirmationTokenService,
  ) {}

  /**
   * GET /tasks — sorgu sözleşmesi `ListTasksQueryDto` (F01-A). Geçersiz `status`/`page`/`limit` ve
   * bilinmeyen parametre global ValidationPipe ile 400 döner (önceden doğrulanmıyordu). Yanıt zarfı
   * `{ data, meta }` korunur; `meta.summary` eklendi (bkz. TaskService.findAll).
   */
  @Get()
  findAll(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") userId: string, @Query() query: ListTasksQueryDto) {
    return this.taskService.findAll(tenantId, query, userId);
  }

  /** Owner kararı 1-A: aktörün kontrol etmesini iki iş günüdür bekleyen görevler (uygulama içi uyarı). `:id`'den önce durur. */
  @Get("review-alerts")
  reviewAlerts(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") userId: string) {
    return this.taskService.reviewAlerts(tenantId, userId);
  }

  /** F02 P3 tarama S10: tek görev okuması listeyle aynı görev kapsamına bağlıdır; gömülü dosya yalnız dosya görünürse döner. */
  @Get(":id")
  @RetryJwtReadOnDisconnect()
  findOne(@CurrentUser("tenantId") tenantId: string, @CurrentUser("id") userId: string, @Param("id") id: string) {
    return this.taskService.findOneForActor(tenantId, id, userId);
  }

  @Post()
  create(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Body() dto: CreateTaskDto
  ) {
    return manualTaskWrite(this.confirmations, tenantId, userId, null, dto,
      body => this.taskService.create(tenantId, userId, body));
  }

  @Get(":id/cancellations")
  findCancellations(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Query() query: ListTaskCancellationsQueryDto,
  ) {
    return this.taskService.findCancellations(tenantId, id, userId, query);
  }

  /**
   * F03-A2 (OFP-03a): görevin genel geçmişi + gerekçeli iptalleri tek sıralı listede. Yetki iptal geçmişiyle aynıdır
   * (görev görünüm kapsamı); dosya numarası yalnız dosya aktöre görünüyorsa döner. Ham denetim ucu değildir.
   */
  @Get(":id/history")
  @RetryJwtReadOnDisconnect()
  findHistory(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Query() query: ListTaskHistoryQueryDto,
  ) {
    return this.taskService.findHistory(tenantId, id, userId, query);
  }

  @Post(":id/cancel")
  cancel(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: CancelTaskDto,
  ) {
    return this.taskService.cancel(tenantId, id, userId, dto);
  }

  /**
   * F03-C (OFP-04; K4-b, K5-b, K8): "kontrol gerekli" işareti. Koyma yalnız görevi oluşturanındır; kaldırma (gerekçe zorunlu)
   * oluşturan ya da ADMIN. Kontrol edebilecek kişi yoksa işaret konamaz (409 `TASK_REVIEW_NO_ELIGIBLE_REVIEWER`).
   */
  @Post(":id/review-requirement")
  setReviewRequirement(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: SetTaskReviewRequirementDto,
  ) {
    return this.taskService.setReviewRequirement(tenantId, id, userId, dto);
  }

  /**
   * F03-C (OFP-04; K3-a, K5b-a, K9): bağımsız ilk kontrol kararı (onay / revizyon / ret). Karar veren işi yapanla aynı kişi
   * olamaz; nihai avukat onayı değildir, ADR-009 onay motorunu kullanmaz.
   */
  @Post(":id/review")
  review(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: ReviewTaskDto,
  ) {
    return this.taskService.review(tenantId, id, userId, dto);
  }

  /** S35-A: tebliğ günü değişikliği uyarısı kontrol edildi; görevin vadesini değiştirmez. */
  @Post(":id/service-date-warnings/seen")
  serviceDateWarningsSeen(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: SeeServiceDateWarningsDto,
  ) {
    return this.taskService.markServiceDateWarningsSeen(tenantId, id, userId, dto.warningIds);
  }

  @Put(":id")
  update(
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Param("id") id: string,
    @Body() dto: UpdateTaskDto
  ) {
    return manualTaskWrite(this.confirmations, tenantId, userId, id, dto,
      body => this.taskService.update(tenantId, id, userId, body));
  }

  @Delete(":id")
  delete(@CurrentUser("tenantId") tenantId: string, @Param("id") id: string) {
    return this.taskService.delete(tenantId, id);
  }
}
