import { BadRequestException, ConflictException, Injectable, NotFoundException, ForbiddenException, MethodNotAllowedException, Optional, ServiceUnavailableException } from "@nestjs/common";
import { createHash } from "node:crypto";

/**
 * `dueDate` normalizasyonu (F01 K-F7): tarih-only `YYYY-MM-DD` → UTC gece yarısı; tam ISO-8601 → aynı an (saat dilimi
 * korunur); `null` → temizle; `undefined` → dokunma. Geçersiz değer Prisma'ya ULAŞMAZ: 400 (önceden
 * `Expected ISO-8601 DateTime` ile 500 veriyordu). JS `Date` takvim dışı günü yuvarlar (`2026-02-30` → 2 Mart); tarih-only
 * için geri okuma eşitliği, tam ISO için DTO `strict` doğrulaması bunu reddeder.
 */
export function normalizeDueDate(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const s = String(value).trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const d = dateOnly ? new Date(s + "T00:00:00.000Z") : new Date(s);
  if (Number.isNaN(d.getTime()) || (dateOnly && !d.toISOString().startsWith(s))) {
    throw new BadRequestException("dueDate geçersiz: ISO-8601 (YYYY-MM-DD ya da tam tarih-saat) bekleniyor");
  }
  return d;
}
import { Prisma, type Task, TaskCategory as PrismaTaskCategory, TaskStatus as PrismaTaskStatus } from "@prisma/client";
import { PrismaService } from "@/prisma/prisma.service";
import { limited } from "../../common/f03-boundary";
import { turkeyCalendarDate } from "../../common/turkey-calendar";
import { approvedOfficeHolidays } from "../owner-confirmation/calendar-review";
import { businessCalendarNotice, businessHolidayQuery, type BusinessHolidayRow } from "../greeting/business-calendar";
import { fullBusinessDaysBetween } from "../greeting/turkey-business-days";
import { assertLimitationTaskClosable, overdueLimitationTasks } from "./limitation-task";
import { CancelTaskDto, CreateTaskDto, ListTaskCancellationsQueryDto, ListTaskHistoryQueryDto, ReviewTaskDto, SetTaskReviewRequirementDto, TASK_LIST_DEFAULT_LIMIT, UpdateTaskDto } from "./dto/task.dto";
import {
  TASK_HISTORY_ACTOR,
  TASK_HISTORY_AUTHORITY,
  TASK_HISTORY_EVENT,
  type TaskHistoryChange,
  createdTaskHistory,
  newTaskHistoryCorrelationId,
  userTaskHistoryRows,
} from "./task-history";
import {
  isReviewOverdueAlertEnabled,
  REVIEW_OVERDUE_BUSINESS_DAYS,
  TASK_REVIEW_AUTHORITY,
  TASK_REVIEW_DECISION,
  TASK_REVIEW_ERROR,
  TASK_REVIEW_EVENT,
  TASK_REVIEW_STATUS,
  isAwaitingReview,
  isReviewApplicable,
  reviewEventForDecision,
  reviewStatusAfterDecision,
  statusAfterReviewDecision,
  taskReviewIdentityNotice,
  taskReviewUnprovenMessage,
} from "./task-review";
import { APPROVAL_IDENTITY_UNPROVEN, findUnresolvedApprovalParties, isSameApprovalIdentity } from "@/common/approval-identity";
import { ReviewTaskShape, TaskAssignmentService, rethrowMissingCase } from "./task-assignment.service";
import { AuditService } from "@/modules/audit/audit.service";
import { WorkScopePermissionService } from "@/modules/work-scope-permission/work-scope-permission.service";
import { assertCaseTaskCreateAllowed } from "@/modules/work-scope-permission/case-task-create";
import { TASK_VIEW_ALL_KEY, TASK_WRITE_HIDDEN_MESSAGE, isTaskViewScopeEnabled, taskViewWhereFor, taskWriteWhere } from "./task-view-scope";
import { isCaseViewScopeEnabled, CASE_VIEW_ALL_KEY, caseViewWhereFor } from "../case/case-view-scope";
import { isClientFinanceHidden } from "../work-scope-permission/client-finance-scope";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { serviceDateWarningsOf, withServiceDateWarnings } from "./service-date-warning";
import { withNoticeTaskNotes } from "./notice-task-note";
import { projectTaskCards, taskProducerIds, visibleTaskCases } from "./task-card";

/** TaskController.findAll → TaskService.findAll sorgu parametreleri (ListTasksQueryDto ile uyumlu). */
export interface TaskListParams {
  status?: string;
  assigneeId?: string;
  /** F03-B2: dosya süzgeci (kapsam katmanında; data + total + summary birlikte daralır). */
  caseId?: string;
  /** F03-C: kontrol süzgeci — `AWAITING` yalnız kontrolde bekleyenler; `NOT_AWAITING` kontrolde bekleyenler hariç. */
  review?: string;
  taskCategory?: string;
  page?: number;
  limit?: number;
}

/**
 * GET /tasks `meta.summary`: ekran sayaçları için sunucu toplamları. Kapsam = tenant sınırı
 * (+ varsa `assigneeId`); `status` / `taskCategory` süzgeci bu sayılara UYGULANMAZ.
 * `operationalOpen` = OPERATIONAL_COMPLETENESS ∧ (PENDING ∨ IN_PROGRESS); iptal ve tamamlanmış
 * görev "açık iş" değildir.
 */
export interface TaskListSummary {
  pending: number;
  inProgress: number;
  operationalOpen: number;
}

/** GET /tasks/:id/history: iki tablodan birleştirilen pencerenin üst sınırı (`page * limit`). Ötesi 400 döner. */
export const TASK_HISTORY_MAX_WINDOW = 2000;

/** Dosya kiracıda yoksa VE aktörün dosya kapsamı dışındaysa AYNI ileti (varlık sızmaz). */
const INVALID_TASK_CASE_MESSAGE = "Geçersiz dosya: aynı ofise ait bir dosya değil.";

/** FINAL-R01 B11: masraf talebine bağlı görevin dosya bağını değiştirme / kaldırma reddinin kararlı kodu (PUT /tasks/:id → 409). */
export const TASK_CASE_LINK_LOCKED_BY_EXPENSE = "TASK_CASE_LINK_LOCKED_BY_EXPENSE";
/** Dosyanın mali bilgisini göremeyen kişiye: bağlı kaydın türü yazılmaz. */
const TASK_LINKED_RECORD_DENIED = {
  caseLink: { code: "TASK_CASE_LINK_LOCKED", message: "Bu görev başka bir kayda bağlı olduğu için dosya bağı değiştirilemez." },
  review: { code: TASK_REVIEW_ERROR.NOT_APPLICABLE, message: "Bu görev başka bir kayda bağlı olduğu için kontrole tabi tutulamaz." },
} as const;

const REVIEW_AWAITING_MESSAGE = "Görev kontrolde; durumu yalnız kontrol kararıyla ya da kontrol işaretinin kaldırılmasıyla değişir.";
const CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set(["COMPLETED", "CANCELLED"]);
/** Kontrol izinin sıfırlanması (işaretin kaldırılması / kapalı görevin yeniden açılması). İşaretin kendisine dokunmaz. */
const CLEARED_REVIEW_TRACE = {
  reviewStatus: null,
  reviewSubmittedAt: null,
  reviewSubmittedByUserId: null,
  reviewedAt: null,
  reviewedByUserId: null,
  reviewNote: null,
} as const;

type TaskStatusGroup = { status: PrismaTaskStatus; taskCategory: PrismaTaskCategory; reviewStatus: string | null; _count: { _all: number } };
type TaskDb = PrismaService | Prisma.TransactionClient;
/** F03-C: "kontrol edebilecek kişi" sayımında görevin görünürlüğünü belirleyen alanlar (yazılacak / yazılmış değerler). */

/**
 * F03-C: "kontrolde" görev sunucuda IN_PROGRESS + reviewStatus AWAITING olarak durur. Sayaçlarda AYRI sayılır: `inProgress`
 * kontrolde bekleyenleri İÇERMEZ (ekrandaki "Devam Eden" listesiyle aynı küme), `awaitingReview` onları sayar. `operationalOpen`
 * açık iş tanımıdır ve değişmez (kontrolde görev açık iştir; tamamlanmış değildir).
 */
function summarizeTaskGroups(groups: TaskStatusGroup[]): { summary: TaskListSummary; awaitingReview: number } {
  const summary: TaskListSummary = { pending: 0, inProgress: 0, operationalOpen: 0 };
  let awaitingReview = 0;
  for (const group of groups) {
    const n = group._count._all;
    const open = group.status === "PENDING" || group.status === "IN_PROGRESS";
    const awaiting = isAwaitingReview(group);
    if (group.status === "PENDING") summary.pending += n;
    if (group.status === "IN_PROGRESS" && !awaiting) summary.inProgress += n;
    if (awaiting) awaitingReview += n;
    if (open && group.taskCategory === "OPERATIONAL_COMPLETENESS") summary.operationalOpen += n;
  }
  return { summary, awaitingReview };
}

/** findCancellations ve findHistory. Eski aktör atfı skaler, yalnız aynı büroda doğrulanır. */
function historyAttribution(
  event: { actorUserId: string | null; actorRole: string | null; reason: string | null },
  names: Map<string, string>, restricted: boolean,
) {
  const actorUserId = event.actorUserId && names.has(event.actorUserId) ? event.actorUserId : null;
  return {
    actorUserId,
    actorName: (actorUserId && names.get(actorUserId)) || null,
    actorRole: actorUserId ? event.actorRole : null,
    reason: actorUserId && !restricted ? event.reason : null,
  };
}

@Injectable()
export class TaskService {
  constructor(
    private prisma: PrismaService,
    // F02-B dilim 3: görev liste görünüm kapsamı (bayrak açıkken zorunlu; bkz. viewScopeWhere)
    @Optional() private readonly workScope?: WorkScopePermissionService,
    @Optional() private readonly audit?: AuditService,
    // F02 P3 tarama S10: gömülü dosya nesnesinin görünürlüğü (bayrak açıkken zorunlu; bkz. projectTaskCards)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly assignment: TaskAssignmentService = new TaskAssignmentService(audit, undefined, workScope),
  ) {}

  /**
   * Çağıranlar: create, update, cancel, review, setReviewRequirement.
   * Yazma yetkisi görevi okuma yetkisi sağlamaz. Atama değiştikten sonra da güncel
   * kapsam geçerlidir. Yanıtı aynı işlemde üret, hata hâlinde yazımı da geri al.
   */
  private async writeCard(tx: Prisma.TransactionClient, tenantId: string, userId: string, task: Task) {
    const scope = await this.viewScopeWhere(tenantId, userId, tx);
    if (scope && !(await tx.task.findFirst({ where: { id: task.id, tenantId, AND: [scope] }, select: { id: true } }))) {
      return { id: task.id, scopeRestricted: true };
    }
    return (await projectTaskCards(tx, tenantId, userId, [task], this.caseViewScope))[0];
  }

  /**
   * FINAL R03 Y-50 — elle atanan kişi bağlı dosyayı göremiyorsa yanıta uyarı eklenir; atama engellenmez. Kural burada yazılmaz:
   * `TaskAssignmentService.candidateCanWrite` (atanan kendi görevini görür → ret yalnız dosya kapsamındandır). Uyarı yoksa alan yoktur.
   * Çağıranlar: create, update, findOneForActor (Y-80).
   */
  private async assigneeWarning(tx: Prisma.TransactionClient, task: Task): Promise<{ assigneeWarning?: { code: string; message: string } }> {
    if (!task.assigneeId || !task.caseId || (await this.assignment.candidateCanWrite(tx, task.tenantId, task.assigneeId, task))) return {};
    return { assigneeWarning: { code: "ASSIGNEE_CANNOT_VIEW_CASE", message: "Bu kişi dosyayı göremiyor; görevi tamamlayamaz." } };
  }

  /** Kontrol kararının kişi kimliği kanıtı; `review()`, teslim bilgisi ve bekleyen uyarı aynı ölçüyü kullanır. */
  private unprovenReviewParties(db: TaskDb, tenantId: string, doerUserId: string | null, reviewerUserId: string) {
    return findUnresolvedApprovalParties(db, tenantId, [
      ...(doerUserId ? [{ party: "REQUESTER" as const, userId: doerUserId }] : []),
      { party: "APPROVER", userId: reviewerUserId },
    ]);
  }

  /**
   * R06 / S34 — kontrole gönderilen görevde kart eksikse yanıta bilgi eklenir; teslim engellenmez. Kontrol edebilecek kişilerden
   * birinin kartı bile tamsa kontrolcü yönünden bilgi yazılmaz. Eksik yoksa alan yoktur. Çağıran: update.
   */
  private async reviewIdentityNotice(tx: Prisma.TransactionClient, tenantId: string, shape: ReviewTaskShape, doerUserId: string): Promise<{ reviewIdentityNotice?: string }> {
    let doerMissing = false;
    let proven = false;
    for (const reviewer of await this.assignment.eligibleReviewerIds(tx, tenantId, shape, doerUserId)) {
      const unproven = await this.unprovenReviewParties(tx, tenantId, doerUserId, reviewer);
      doerMissing ||= unproven.includes("REQUESTER");
      proven ||= !unproven.includes("APPROVER");
      if (proven) break;
    }
    const notice = taskReviewIdentityNotice(doerMissing, proven ? null : "NONE_PROVEN");
    return notice ? { reviewIdentityNotice: notice } : {};
  }

  /**
   * F02-B dilim 3 (owner 29–30.10.2026, G3) — liste görünüm kapsamı (data + total + meta.summary birlikte).
   * Bayrak (OFFICE_TASK_VIEW_SCOPE_ENABLED) KAPALI → null = bugünkü davranış (büro geneli).
   * AÇIK → `office.tasks.view_all` çözümü: ALLOW (DENY yoksa) → büro geneli; DENY / NONE → varsayılan kapsam
   * (atanan ∪ oluşturan ∪ dosya bağı; dosyasız yalnız atanan/oluşturan — taskViewScopeWhere). Aktör kimliği ya da
   * izin servisi yoksa FAIL-CLOSED.
   *
   * @remarks Çağıranlar: findAll, findOneForActor, writeCard, cancellationContext, writeScopes.
   */
  private async viewScopeWhere(tenantId: string, actorUserId?: string, db: TaskDb = this.prisma): Promise<Prisma.TaskWhereInput | null> {
    if (!isTaskViewScopeEnabled()) return null;
    if (!actorUserId || !this.workScope) {
      throw new ForbiddenException({ code: "TASK_VIEW_SCOPE_UNRESOLVED", message: "Görev görünüm kapsamı çözümlenemedi" });
    }
    const resolution = await this.workScope.resolve(db, tenantId, actorUserId, TASK_VIEW_ALL_KEY);
    return taskViewWhereFor(resolution, tenantId, actorUserId);
  }

  /**
   * K-EK-09: aktörün YAZABİLDİĞİ görevlerin koşulları (görev görünümü + bağlı dosyanın görünümü). İki bayrak kapalı → boş
   * (bugünkü sorgu). Kural: `taskWriteWhere`.
   *
   * @remarks Çağıranlar: findOne (update'in kilitsiz okuması), update (kilit altında), cancellationContext (yazan uçlar).
   */
  private async writeScopes(tenantId: string, actorUserId: string, db: TaskDb = this.prisma): Promise<{ AND?: Prisma.TaskWhereInput[] }> {
    const view = await this.viewScopeWhere(tenantId, actorUserId, db);
    const cases = await requireCaseViewScope(this.caseViewScope)?.scopeWhere(tenantId, actorUserId, db);
    const scopes = taskWriteWhere(tenantId, view, cases);
    return scopes.length > 0 ? { AND: scopes } : {};
  }

  /** Çağıranlar: create/update; dosyasız görev ve açık null ile bağı kaldırma korunur. */
  private async assertCaseTenant(tenantId: string, caseId: string | null | undefined): Promise<void> {
    if (caseId === undefined || caseId === null) return;
    const record = await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!record) throw new BadRequestException(INVALID_TASK_CASE_MESSAGE);
  }

  /**
   * F03-B2 (OFP-02; owner kararı K2-a, 25.11.2026) — görev bir dosyaya BAĞLANIRKEN (oluşturma ya da dosya bağının değişmesi)
   * aktör o dosyayı görebilmelidir: dosya görünüm kapsamı (`OFFICE_CASE_VIEW_SCOPE_ENABLED`). Kapsam dışı dosya, var olmayan /
   * başka büronun dosyasıyla AYNI 400 gövdesini alır (varlık sızmaz). Bayrak kapalı ya da büro geneli dosya izni → bugünkü
   * davranış (yalnız kiracı sınırı). Bayrak açık + servis yok → fail-closed. Dosyasız görev ve bağın kaldırılması etkilenmez.
   * R06 / EK-E22 (talimat tercihi): kısıtlı kullanımda dosya erişimi bayraktan BAĞIMSIZ aranır (bkz. assertLimitedCaseAccess).
   *
   * @remarks Çağrıldığı yerler: create() → POST /tasks; update() → PUT /tasks/:id (yalnız `caseId` DEĞİŞİYORSA).
   */
  private async assertCaseBindable(tenantId: string, actorUserId: string, caseId: string | null | undefined): Promise<void> {
    if (caseId === undefined || caseId === null) return;
    await this.assertCaseVisible(tenantId, actorUserId, caseId);
    // Owner kararı 27.12.2026, soru 5: görünürlükten SONRA (görülmeyen dosya kendi yanıtını alır); işlem içinde yeniden aranır.
    await assertCaseTaskCreateAllowed(this.workScope, this.prisma, tenantId, actorUserId);
  }

  /** Çağıran: assertCaseBindable. */
  private async assertCaseVisible(tenantId: string, actorUserId: string, caseId: string): Promise<void> {
    await this.assertCaseTenant(tenantId, caseId);
    if (limited) return this.assertLimitedCaseAccess(this.prisma, tenantId, actorUserId, caseId);
    if (!isCaseViewScopeEnabled()) return;
    if (!this.caseViewScope) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const visible = await this.caseViewScope.visibleCaseIds(tenantId, actorUserId, [caseId]);
    if (visible && !visible.has(caseId)) throw new BadRequestException(INVALID_TASK_CASE_MESSAGE);
  }

  /** EK-E22: kısıtlı kullanımda aktörün dosya erişimi. Kural aynı (`caseViewWhereFor`); yalnız bayrağa bakılmaz. İzin servisi yoksa 403. */
  private async assertLimitedCaseAccess(db: TaskDb, tenantId: string, userId: string, caseId: string): Promise<void> {
    if (!this.workScope) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const scope = caseViewWhereFor(await this.workScope.resolve(db, tenantId, userId, CASE_VIEW_ALL_KEY), tenantId, userId);
    if (scope && !(await db.case.findFirst({ where: { tenantId, id: caseId, AND: [scope] }, select: { id: true } }))) {
      throw new BadRequestException(INVALID_TASK_CASE_MESSAGE);
    }
  }

  /** Cagrildigi yerler: create/update -> F03-B2, yalnız yeni bağ, kişi ve dosya kilitleri alındıktan sonra. */
  private async recheckCaseBinding(tx: Prisma.TransactionClient, tenantId: string, userId: string, caseId?: string | null) {
    if (!caseId) return;
    await this.recheckCaseVisible(tx, tenantId, userId, caseId);
    // Kişi satırı bu işlemde kilitlidir; izin verme / geri alma aynı satırı kilitler → geri alınan izinle görev yazılamaz.
    await assertCaseTaskCreateAllowed(this.workScope, tx, tenantId, userId);
  }

  /** Çağıran: recheckCaseBinding. */
  private async recheckCaseVisible(tx: Prisma.TransactionClient, tenantId: string, userId: string, caseId: string) {
    if (limited) return this.assertLimitedCaseAccess(tx, tenantId, userId, caseId);
    if (!isCaseViewScopeEnabled()) return;
    if (!this.caseViewScope) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const scope = await this.caseViewScope.scopeWhere(tenantId, userId, tx);
    if (scope && !(await tx.case.findFirst({ where: { tenantId, id: caseId, AND: [scope] }, select: { id: true } }))) {
      throw new BadRequestException(INVALID_TASK_CASE_MESSAGE);
    }
  }

  /**
   * Çağıran: TaskController.findAll → GET /tasks.
   *
   * F01-A (OFP-01): sunucu taraflı süzgeç + üst sınırlı sayfalama + sayaçlar. `where` iki katmanlıdır:
   *   scopeWhere = tenant sınırı (+ assigneeId, caseId)  → data, total VE summary bu kapsamdadır
   *   where      = scopeWhere + status + taskCategory    → yalnız data ve total
   * Ekran sayaçları böylece seçili sekmeden bağımsız ve ilk sayfadan değil sunucu toplamından gelir.
   * Sıralama `id` ile kesinleştirilir: aynı öncelik/tarihli görevlerde sayfa sınırı kaymaz, kayıtlar
   * sayfalar arasında tekil kalır. Tenant sınırı (caseId null ∨ case.tenantId) değişmez.
   */
  async findAll(tenantId: string, params?: TaskListParams, actorUserId?: string) {
    const { status, assigneeId, caseId, taskCategory, review, page = 1, limit = TASK_LIST_DEFAULT_LIMIT } = params || {};

    const scopeWhere: Prisma.TaskWhereInput = { tenantId, OR: [{ caseId: null }, { case: { tenantId } }] };
    if (assigneeId) {
      scopeWhere.assigneeId = assigneeId;
      scopeWhere.assignee = { tenantId };
    }
    // F03-B2: dosya süzgeci tenant sınırıyla (case.tenantId) VE görünüm kapsamıyla kesişir; kapsam genişletmez.
    if (caseId) {
      scopeWhere.caseId = caseId;
      const caseScope = await requireCaseViewScope(this.caseViewScope)?.scopeWhere(tenantId, actorUserId);
      if (caseScope) scopeWhere.case = { tenantId, AND: [caseScope] };
    }
    // F02-B dilim 3: görünüm kapsamı scopeWhere katmanına → data, total VE summary birlikte daralır.
    const viewScope = await this.viewScopeWhere(tenantId, actorUserId);
    if (viewScope) scopeWhere.AND = [viewScope];

    const where: Prisma.TaskWhereInput = { ...scopeWhere };
    if (status) where.status = status as PrismaTaskStatus;
    if (taskCategory) where.taskCategory = taskCategory as PrismaTaskCategory;
    // F03-C: kontrol süzgeci durum süzgeciyle KESİŞİR (yalnız data ve total; sayaçlar süzgeçten bağımsız kalır).
    const awaitingWhere: Prisma.TaskWhereInput = { status: "IN_PROGRESS", reviewStatus: TASK_REVIEW_STATUS.AWAITING };
    // "Kontrolde bekleyenler hariç" `NOT: awaitingWhere` ile YAZILMAZ: reviewStatus boş (NULL) satırda SQL
    // `NOT (status = … AND NULL)` ifadesi NULL verir ve satır düşer — hiç kontrole girmemiş "devam ediyor" görevler kaybolur.
    const notAwaitingWhere: Prisma.TaskWhereInput = {
      OR: [{ status: { not: "IN_PROGRESS" } }, { reviewStatus: null }, { reviewStatus: { not: TASK_REVIEW_STATUS.AWAITING } }],
    };
    if (review === "AWAITING") where.AND = [...((scopeWhere.AND as Prisma.TaskWhereInput[] | undefined) ?? []), awaitingWhere];
    if (review === "NOT_AWAITING") where.AND = [...((scopeWhere.AND as Prisma.TaskWhereInput[] | undefined) ?? []), notAwaitingWhere];

    const [tasks, total, groups] = await Promise.all([
      this.prisma.task.findMany({
        where,
        orderBy: [{ priority: "desc" }, { dueDate: "asc" }, { id: "asc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.task.count({ where }),
      this.prisma.task.groupBy({
        by: ["status", "taskCategory", "reviewStatus"],
        where: scopeWhere,
        _count: { _all: true },
      }),
    ]);

    const counts = summarizeTaskGroups(groups as TaskStatusGroup[]);
    return {
      data: await this.withWarnings(tenantId, await projectTaskCards(this.prisma, tenantId, actorUserId, tasks, this.caseViewScope)),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        summary: counts.summary,
        // F03-C: kontrolde bekleyen görev sayısı (aynı kapsam; durum / kontrol süzgecinden bağımsız).
        awaitingReview: counts.awaitingReview,
      },
    };
  }

  /** Kartın uyarıları: düzeltilen tebliğ günü ve gereksiz kalan 89 görevi. Çağıranlar: findAll, findOneForActor. */
  private async withWarnings(tenantId: string, cards: Awaited<ReturnType<typeof projectTaskCards>>) {
    return withNoticeTaskNotes(this.prisma, tenantId, await withServiceDateWarnings(this.prisma, tenantId, cards));
  }

  // Yalnız update() kilit öncesi görüntüsü (K-EK-09: yazma kapsamıyla). Aktöre dönen tek görev findOneForActor üzerinden geçer.
  private async findOne(tenantId: string, id: string, actorUserId: string) {
    const scope = await this.writeScopes(tenantId, actorUserId);
    const task = await this.prisma.task.findFirst({
      where: { id, tenantId, OR: [{ caseId: null }, { case: { tenantId } }], ...scope },
    });

    if (!task) {
      throw new NotFoundException(scope.AND ? TASK_WRITE_HIDDEN_MESSAGE : "Görev bulunamadı");
    }

    return task;
  }

  /**
   * Çağıran: TaskController.findOne → GET /tasks/:id (F02 P3 tarama S10, owner kararı 09.11.2026).
   * Tek görev okuması listeyle AYNI görünüm kapsamına bağlıdır (`OFFICE_TASK_VIEW_SCOPE_ENABLED`; kapalı → bugünkü davranış):
   * kapsam dışı görev, var olmayanla aynı 404'ü alır. Gömülü dosya nesnesi yalnız dosya aktöre görünürse döner.
   * Yazım yolları kendi kapsamını uygular (K-EK-09, 23.12.2026; bkz. writeScopes): okunamayan görev yazılamaz.
   */
  async findOneForActor(tenantId: string, id: string, actorUserId: string) {
    const scope = await this.viewScopeWhere(tenantId, actorUserId);
    const task = await this.prisma.task.findFirst({
      where: { id, tenantId, OR: [{ caseId: null }, { case: { tenantId } }], ...(scope ? { AND: [scope] } : {}) },
    });

    if (!task) {
      throw new NotFoundException("Görev bulunamadı");
    }

    const [card] = await this.withWarnings(tenantId, await projectTaskCards(this.prisma, tenantId, actorUserId, [task], this.caseViewScope));
    // Y-80: oluşturma yanıtı yolda kaybolduysa oluşturan uyarıyı burada görür (ekran sonucu bu uçtan doğrular). Başkasına yazılmaz.
    if (task.createdById !== actorUserId || CLOSED_TASK_STATUSES.has(task.status)) return card;
    return { ...card, ...(await this.assigneeWarning(this.prisma, task)) };
  }

  /**
   * Çağıran: TaskController.reviewAlerts → GET /tasks/review-alerts (owner kararı 1-A; R06 / S28).
   * İki iş günüdür kontrol bekleyen ve aktörün kontrol edebildiği görevler, en eski bekleyiş önce. Süre OKURKEN hesaplanır:
   * zamanlayıcının ya da genel görev yükseltme ayarının açık olması gerekmez. Zamanlayıcının bu bekleyiş için yazdığı olay
   * varsa uyarı takvim sonradan değişse de durur. Kendi ayarı `TASK_REVIEW_OVERDUE_ALERT_ENABLED`; yalnız "false" kapatır.
   * Takvim eksikse ya da okunamıyorsa uyarı yine çıkar; eksik yıl ve yarım gün yanıtta bildirilir. Büronun girdiği tatiller yalnız yılın
   * takvimi onaylıysa sayılır (S35-A); onaysız yıl da bildirilir.
   * `limitation`: üç iş gündür kaydı girilmemiş zamanaşımı görevleri (soru 30); kontrol uyarısının ayarından bağımsızdır.
   * Arife yarım iş günüdür (owner kararı 27.12.2026, soru 32); kalan yarım yukarı yuvarlanır, uyarı erken çıkar.
   */
  async reviewAlerts(tenantId: string, actorUserId: string, now: Date = new Date()) {
    let holidays: BusinessHolidayRow[] | null = null;
    let recorded: BusinessHolidayRow[] = [];
    let approvedYears = new Set<number>();
    let calendarUnreadable = false;
    const loadHolidays = async () => {
      if (holidays) return holidays;
      try {
        const rows = await this.prisma.specialDay.findMany(businessHolidayQuery(tenantId));
        const approved = await approvedOfficeHolidays(this.prisma, tenantId, rows);
        [holidays, recorded, approvedYears] = [approved.rows, rows, approved.years];
      } catch {
        calendarUnreadable = true; // hafta sonu ve tarihi sabit resmî tatillerle hesaplanır
        holidays = [];
      }
      return holidays;
    };
    const limitation = await this.limitationAlerts(tenantId, actorUserId, loadHolidays, now);
    const serviceDate = await this.serviceDateAlerts(tenantId, actorUserId);
    if (!isReviewOverdueAlertEnabled()) return { data: [], limitation, serviceDate, meta: { enabled: false, calendarMissingYears: [], calendarUnapprovedYears: [], calendarUnreadable, halfDay: false } };
    const eventType = TASK_REVIEW_EVENT.OVERDUE_ALERT;
    const rows = await this.prisma.task.findMany({
      where: { tenantId, status: "IN_PROGRESS", reviewStatus: TASK_REVIEW_STATUS.AWAITING, reviewSubmittedAt: { not: null }, OR: [{ caseId: null }, { case: { tenantId } }] },
      include: { historyEvents: { where: { tenantId, eventType }, select: { toValue: true } } },
      orderBy: [{ reviewSubmittedAt: "asc" }, { id: "asc" }],
    });
    const calendar = rows.length > 0 ? await loadHolidays() : [];
    const mine: Task[] = [];
    const decisionNotices = new Map<string, string>();
    const missingYears = new Set<number>();
    const unapprovedYears = new Set<number>();
    let halfDay = false;
    for (const { historyEvents, ...task } of rows) {
      const submittedAt = task.reviewSubmittedAt!;
      const alerted = historyEvents.some(event => event.toValue === submittedAt.toISOString());
      if (!alerted && fullBusinessDaysBetween(submittedAt, now, calendar) < REVIEW_OVERDUE_BUSINESS_DAYS) continue;
      if (!(await this.assignment.eligibleReviewerIds(this.prisma, tenantId, task, task.reviewSubmittedByUserId, actorUserId)).length) continue;
      mine.push(task);
      const unproven = await this.unprovenReviewParties(this.prisma, tenantId, task.reviewSubmittedByUserId, actorUserId);
      const decisionNotice = taskReviewIdentityNotice(unproven.includes("REQUESTER"), unproven.includes("APPROVER") ? "SELF_UNPROVEN" : null);
      if (decisionNotice) decisionNotices.set(task.id, decisionNotice);
      const notice = businessCalendarNotice(submittedAt, now, recorded);
      notice.missingYears.forEach(year => missingYears.add(year));
      for (let year = Number(turkeyCalendarDate(submittedAt).slice(0, 4)); year <= Number(turkeyCalendarDate(now).slice(0, 4)); year++) {
        if (recorded.length && !approvedYears.has(year)) unapprovedYears.add(year);
      }
      halfDay ||= notice.halfDay;
    }
    const cards = await projectTaskCards(this.prisma, tenantId, actorUserId, mine, this.caseViewScope);
    return {
      data: cards.map(card => ({ id: card.id, title: card.title, reviewSubmittedAt: card.reviewSubmittedAt, decisionNotice: decisionNotices.get(card.id) })),
      limitation,
      serviceDate,
      meta: { enabled: true, calendarMissingYears: [...missingYears].sort(), calendarUnapprovedYears: [...unapprovedYears].sort(), calendarUnreadable, halfDay },
    };
  }

  /** S35-A: aktöre atanmış, tebliğ günü düzeltildiği için vadesi kontrol edilecek görevler. */
  private async serviceDateAlerts(tenantId: string, actorUserId: string) {
    if (limited) return [];
    const scope = await this.viewScopeWhere(tenantId, actorUserId);
    const tasks = await this.prisma.task.findMany({
      where: { tenantId, assigneeId: actorUserId, status: { in: ["PENDING", "IN_PROGRESS"] }, serviceDateWarnings: { some: { tenantId, resolvedAt: null } }, ...(scope ? { AND: [scope] } : {}) },
      orderBy: [{ dueDate: "asc" }, { id: "asc" }],
    });
    const cards = await withServiceDateWarnings(this.prisma, tenantId, await projectTaskCards(this.prisma, tenantId, actorUserId, tasks, this.caseViewScope));
    return cards.flatMap(({ id, title, serviceDateWarnings }) => (serviceDateWarnings ? [{ id, title, text: serviceDateWarnings.map((row) => row.text).join(" ") }] : []));
  }

  /**
   * TaskController.serviceDateWarningsSeen → POST /tasks/:id/service-date-warnings/seen (S35-A). Yalnız ekranda görülen uyarılar kapanır; bu
   * sırada yazılan yeni uyarı durur ve yanıtta döner. Görevin vadesi ve durumu değişmez.
   */
  async markServiceDateWarningsSeen(tenantId: string, id: string, userId: string, warningIds: string[]) {
    this.assertCancellationIdentity(tenantId, id, userId);
    if (!warningIds.length) throw new BadRequestException("Görülen uyarı belirtilmedi.");
    const audit = this.requireHistoryAudit();
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const { task } = await this.cancellationContext(tx, tenantId, id, userId, true);
      const { count } = await tx.taskServiceDateWarning.updateMany({
        where: { tenantId, taskId: id, id: { in: warningIds }, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedById: userId, resolution: "SEEN" },
      });
      if (count) {
        await audit.logInTransaction(tx, {
          tenantId, userId, action: "TASK_SERVICE_DATE_WARNING_SEEN", entityType: "TASK", entityId: id,
          description: "Tebliğ günü değişikliği uyarısı kontrol edildi; görevin vadesi bu işlemle değişmedi.", metadata: { warningIds },
        });
      }
      return { serviceDateWarnings: (await serviceDateWarningsOf(tx, tenantId, [task])).get(id) ?? [] };
    });
  }

  /** Kaydı girilmemiş zamanaşımı görevleri: kural `overdueLimitationTasks`. Pasif hesap ve salt okuma rolü yönetici sayılmaz. */
  private async limitationAlerts(tenantId: string, actorUserId: string, holidays: () => Promise<BusinessHolidayRow[]>, now: Date) {
    const isAdmin = !!(await this.prisma.user.findFirst({ where: { id: actorUserId, tenantId, isActive: true, role: "ADMIN" }, select: { id: true } }));
    const caseScope = isAdmin ? await requireCaseViewScope(this.caseViewScope)?.scopeWhere(tenantId, actorUserId) ?? null : null;
    return overdueLimitationTasks(this.prisma, tenantId, { id: actorUserId, isAdmin }, caseScope,
      async from => fullBusinessDaysBetween(from, now, await holidays()));
  }

  // Çağıran: TaskController.create → POST /tasks.
  // The expected ID is a precondition only. Always derive the persisted ID from authenticated scope.
  async create(tenantId: string, userId: string, dto: CreateTaskDto) {
    const { manualAttempt, expectedTaskId, ...fields } = dto;
    const manualId = manualAttempt
      ? "m" + createHash("sha256").update(JSON.stringify(["manual-task-v1", tenantId, userId, dto.caseId ?? null, manualAttempt])).digest("hex")
      : undefined;
    if (manualId !== expectedTaskId) {
      throw new ForbiddenException("Görev için oturum eşleşmedi. Sayfayı yenileyin.");
    }
    try {
      if (dto.status === "CANCELLED") {
        throw new BadRequestException("İptal için mevcut görevde gerekçeli iptal işlemini kullanın.");
      }
      // F03-B2: dosyaya bağlı görev yalnız aktörün gördüğü dosyaya açılır (kiracı sınırı + dosya görünüm kapsamı).
      await this.assertCaseBindable(tenantId, userId, dto.caseId);
      const dueDate = normalizeDueDate(dto.dueDate);
      const audit = this.requireHistoryAudit();
      // F03-C: kontrol tamamlama anında işler; tamamlanmış olarak açılan görev kontrolü atlamış olurdu.
      if (dto.reviewRequired === true && dto.status === "COMPLETED") {
        throw new ConflictException({ code: TASK_REVIEW_ERROR.NOT_APPLICABLE, message: "Tamamlanmış olarak açılan görev kontrole tabi tutulamaz." });
      }

      // F03-A2 (OFP-03a / OFF-INV-08): görev + geçmiş satırı + denetim kaydı TEK işlemde; biri yazılamazsa hiçbiri kalmaz.
      return await this.prisma.$transaction(async tx => {
        await this.assignment.requireEligibleInTx(tx, tenantId, userId, dto.assigneeId);
        const actor = await this.assignment.historyActor(tx, tenantId, userId);
        await this.assignment.lockCasesInTx(tx, tenantId, dto.caseId);
        await this.recheckCaseBinding(tx, tenantId, userId, dto.caseId);
        // F03-C (K4-b, K5-b): işareti oluşturan koyar; işi yapacak kişiden başka kontrol edebilecek kişi yoksa işaret konamaz.
        if (dto.reviewRequired === true) {
          await this.assignment.assertReviewerExists(tx, tenantId, { createdById: userId, assigneeId: dto.assigneeId || null, caseId: dto.caseId || null }, dto.assigneeId || null, "PLAN");
        }
        const created = await tx.task.create({
          data: {
            tenantId,
            createdById: userId,
            ...fields,
            ...(manualId ? { id: manualId } : {}),
            dueDate,
          },
        });
        const correlationId = newTaskHistoryCorrelationId();
        const change = createdTaskHistory(created);
        const changes: TaskHistoryChange[] = [change];
        if (created.reviewRequired) changes.push({ eventType: TASK_REVIEW_EVENT.REQUIREMENT_SET, fromValue: "false", toValue: "true" });
        await tx.taskHistoryEvent.createMany({
          data: userTaskHistoryRows({ tenantId, taskId: created.id, actor, authoritySource: TASK_HISTORY_AUTHORITY.CREATOR, correlationId, changes }),
        });
        await audit.logInTransaction(tx, {
          tenantId, userId: actor.id, action: "TASK_CREATED", entityType: "TASK", entityId: created.id,
          description: "Görev oluşturuldu.",
          newValues: created.reviewRequired ? { ...(change.details as Record<string, unknown>), reviewRequired: true } : (change.details as Record<string, unknown>),
          correlationId,
          metadata: { authoritySource: TASK_HISTORY_AUTHORITY.CREATOR, historyEvents: changes.map(item => item.eventType) },
        });
        return { ...(await this.writeCard(tx, tenantId, userId, created)), ...(await this.assigneeWarning(tx, created)) };
      });
    } catch (error) {
      // Aynı deneme daha önce yazıldıysa ret nedeni ne olursa olsun (kimlik çakışması, tüketilmiş izin teyidi…) sonuç "yazılmadı" değildir.
      if (manualId && await this.prisma.task.findFirst({ where: { id: manualId, tenantId, createdById: userId }, select: { id: true } })) {
        throw new ConflictException({ code: "TASK_MANUAL_ATTEMPT_RECORDED", message: "Bu gönderim daha önce kaydedildi. Görevi listeden kontrol edin." });
      }
      rethrowMissingCase(error);
    }
  }

  /** F03-A2: geçmiş + denetim kaydı domain yazımıyla AYNI işlemdedir; denetim servisi yoksa yazım hiç başlamaz (fail-closed). */
  private requireHistoryAudit(): AuditService {
    if (!this.audit) throw new ServiceUnavailableException("Görev geçmişi denetim kaydı kullanılamıyor.");
    return this.audit;
  }

  /**
   * <remarks>
   * Çağrıldığı yerler:
   * - TaskController.update() → PUT /tasks/:id (görev güncelleme; manuel kapanış)
   * </remarks>
   * PR-PERF-1 kapanış atfı: status=COMPLETED → completedByUserId=userId + resolutionType=MANUAL.
   * Görev COMPLETED'dan çıkarılırsa (yeniden açılır) kapanış alanları temizlenir (yalan veri bırakmaz).
   *
   * F03-A1 (K-7; owner yetkisi 25.11.2026): kapanış atfı yalnız GERÇEK geçişte (COMPLETED olmayan → COMPLETED) yazılır.
   * Zaten tamamlanmış göreve aynı durumun yeniden gönderilmesi (ör. düzenleme formunun durumu aynen geri göndermesi) atfı ve
   * tamamlanma anını EZMEZ; sistem kapanışı (AUTO_SYSTEM) insan atfına dönüşmez. Geçişin gerçek olup olmadığına satır kilidi
   * altında okunan duruma göre karar verilir: eşzamanlı iki tamamlamada atfı ilk yazan alır, ikincisi ezmez.
   */
  async update(tenantId: string, id: string, userId: string, dto: UpdateTaskDto) {
    // Kilitsiz okuma yalnız kapsam ve kilit planı içindir. Yazım kararı kilit altında verilir.
    const current = await this.findOne(tenantId, id, userId);
    if (dto.status === "CANCELLED" && current.status !== "CANCELLED") {
      throw new BadRequestException("Durum değişikliği için gerekçeli iptal işlemini kullanın.");
    }
    // F03-B2: dosya bağı DEĞİŞİYORSA yeni dosya da aktörün kapsamında olmalı. Bağ aynı kalıyorsa (ekran formu `caseId`'yi aynen
    // geri gönderir) yalnız kiracı sınırı sınanır; bağlı dosyanın görünümü yazma kapsamında (findOne) zaten arandı (K-EK-09).
    if (dto.caseId !== undefined && dto.caseId !== current.caseId) await this.assertCaseBindable(tenantId, userId, dto.caseId);
    else await this.assertCaseTenant(tenantId, dto.caseId);

    this.requireHistoryAudit();
    return this.prisma.$transaction(async tx => {
      // Ayrılışta kapalı işler devredilmez. Yeniden açarken eski atanan da yeni hedef gibi
      // dosya ve görevden önce kilitlenir. Açık null atamayı kaldırır.
      const opens = dto.status === "PENDING" || dto.status === "IN_PROGRESS";
      const willReopen = (row: Pick<typeof current, "status" | "reviewRequired">) =>
        (opens && CLOSED_TASK_STATUSES.has(row.status)) ||
        (dto.status === "COMPLETED" && row.status === "CANCELLED" && row.reviewRequired);
      const reopens = willReopen(current);
      const target = reopens && dto.assigneeId === undefined ? current.assigneeId : dto.assigneeId;
      await this.assignment.requireEligibleInTx(tx, tenantId, userId, target);
      await this.assignment.lockCasesInTx(tx, tenantId, current.caseId, dto.caseId);
      await this.assignment.lockTaskInTx(tx, tenantId, id);
      // K-EK-09: kapsam kilit altında yeniden sınanır; beklerken görevden ya da dosyadan alınan aktör eski bağıyla yazamaz.
      const scope = await this.writeScopes(tenantId, userId, tx);
      const existing = await tx.task.findFirst({ where: { id, tenantId, ...scope } });
      if (!existing) throw new NotFoundException(scope.AND ? TASK_WRITE_HIDDEN_MESSAGE : "Görev bulunamadı");
      if (dto.assigneeId !== undefined || dto.caseId !== undefined || reopens || willReopen(existing)) {
        this.assignment.assertUnchanged(current, existing);
        if (current.reviewRequired !== existing.reviewRequired) throw new ConflictException("Kontrol gereksinimi değişti. Görevi yeniden yükleyin.");
      }
      if (dto.caseId !== existing.caseId) await this.recheckCaseBinding(tx, tenantId, userId, dto.caseId);
      // An unchanged CANCELLED field is not authority to cancel again after a concurrent reopen.
      if (dto.status === "CANCELLED" && existing.status !== "CANCELLED") {
        throw new BadRequestException("Durum değişikliği için gerekçeli iptal işlemini kullanın.");
      }
      const actor = await this.assignment.historyActor(tx, tenantId, userId);

      // F03-C: kontrolde bekleyen görevin durumu yalnız kontrol kararıyla ya da işaretin kaldırılmasıyla değişir. Durumu aynen
      // geri gönderen düzenleme (ekran formu) serbesttir.
      const awaiting = isAwaitingReview(existing);
      if (awaiting && dto.status !== undefined && dto.status !== "IN_PROGRESS") {
        throw new ConflictException({ code: TASK_REVIEW_ERROR.AWAITING, message: REVIEW_AWAITING_MESSAGE });
      }
      // F03-C (K5-b): işaretli açık görev, kontrol edebilecek kişi bırakmayan birine atanamaz. Kontrolde bekleyen görevde işi
      // yapan zaten bellidir; atama değişikliği kontrol edebilecekleri değiştirmez.
      const nextAssigneeId = dto.assigneeId !== undefined ? dto.assigneeId || null : existing.assigneeId;
      const reviewShape: ReviewTaskShape = {
        createdById: existing.createdById,
        assigneeId: nextAssigneeId,
        caseId: dto.caseId !== undefined ? dto.caseId || null : existing.caseId,
      };
      if (existing.reviewRequired && !awaiting && nextAssigneeId &&
        ((reopens && opens) || (!CLOSED_TASK_STATUSES.has(existing.status) && nextAssigneeId !== existing.assigneeId))) {
        await this.assignment.assertReviewerExists(tx, tenantId, reviewShape, nextAssigneeId, "ASSIGN");
      }

      // FINAL-R01 B11: masraf talebine bağlı görevin dosya bağı değişmez ve kaldırılmaz. Tam ödeme, bağlı görevi talebin
      // dosyasında arar; taşınmış görev ödemeyi her denemede 409 ile geri aldırır. Bağ, kartla aynı oluşum kaydından ve
      // talebin `taskId` alanından kilit altında okunur (açık ve kapalı görevde aynı). Aynı dosyayı geri gönderen form serbesttir.
      if (dto.caseId !== undefined && (dto.caseId || null) !== existing.caseId) {
        const sources = await taskProducerIds(tx, tenantId, [existing]);
        if (sources.expenses.has(id) || (await tx.expenseRequest.count({ where: { tenantId, taskId: id } })) > 0) {
          // Soru 17 (B) ve 61 (A): kart mali izni olmayana masraf bağını söylemez; ret de söylemez.
          if (await isClientFinanceHidden(tx, tenantId, userId, existing.caseId ? { cases: { id: existing.caseId } } : { office: true })) throw new ConflictException(TASK_LINKED_RECORD_DENIED.caseLink);
          throw new ConflictException({ code: TASK_CASE_LINK_LOCKED_BY_EXPENSE, message: "Masraf talebine bağlı görevin dosya bağı değiştirilemez." });
        }
      }

      const data: any = { ...dto, dueDate: normalizeDueDate(dto.dueDate) };
      if (dto.status === "CANCELLED") delete data.status;
      let submittedForReview = false;
      if (dto.status === "COMPLETED") {
        if (existing.status !== "COMPLETED") {
          await assertLimitationTaskClosable(tx, tenantId, existing);
          if (existing.reviewRequired) {
            // F03-C (K3-a, K8): "kontrol gerekli" görev tamamlanınca TAMAMLANMIŞ SAYILMAZ; kontrolde bekler (durum IN_PROGRESS
            // kalır, kapanış atfı yazılmaz). İşi yapan = tamamlayan hesap. Ondan başka kontrol edebilecek kişi yoksa tamamlama
            // reddedilir (409); görev değişmez.
            await this.assignment.assertReviewerExists(tx, tenantId, reviewShape, userId, "COMPLETE");
            submittedForReview = true;
            data.status = "IN_PROGRESS";
            data.reviewStatus = TASK_REVIEW_STATUS.AWAITING;
            data.reviewSubmittedAt = new Date();
            data.reviewSubmittedByUserId = userId;
            // Önceki karar (revizyon / ret) satırdan düşer; geçmişte kalır.
            data.reviewedAt = null;
            data.reviewedByUserId = null;
            data.reviewNote = null;
          } else {
            data.completedAt = new Date();
            data.completedByUserId = userId; // insan kapanışı → kapatanı yakala
            data.resolutionType = "MANUAL";
          }
        }
      } else if (dto.status !== undefined && dto.status !== "CANCELLED") {
        // COMPLETED dışı bir statüye geçiş (yeniden açma vb.) → kapanış izini temizle.
        data.completedAt = null;
        data.completedByUserId = null;
        data.resolutionType = null;
        // F03-C: kapalı görevin yeniden açılması kontrol izini sıfırlar; işaret kalır → yeniden tamamlama yeniden kontrole girer.
        if (CLOSED_TASK_STATUSES.has(existing.status) && existing.reviewStatus) Object.assign(data, CLEARED_REVIEW_TRACE);
      }

      const updated = await this.assignment.updateLockedInTx(tx, existing, actor, data, submittedForReview, "MANUAL");
      // Uyarı yalnız atama yeni verildiğinde: kişi ya da dosya değişti, ya da kapalı görev eski atananıyla yeniden açıldı.
      const assignmentChanged = updated.assigneeId !== existing.assigneeId || updated.caseId !== existing.caseId || willReopen(existing);
      return {
        ...(await this.writeCard(tx, tenantId, userId, updated)),
        ...(assignmentChanged ? await this.assigneeWarning(tx, updated) : {}),
        ...(submittedForReview ? await this.reviewIdentityNotice(tx, tenantId, reviewShape, userId) : {}),
      };
    }).catch(rethrowMissingCase);
  }

  async delete(tenantId: string, id: string) {
    throw new MethodNotAllowedException({ code: "TASK_PHYSICAL_DELETE_DISABLED", message: "Görev fiziksel silinemez; gerekçeli iptal işlemini kullanın." });
  }

  private assertCancellationIdentity(tenantId: string, id: string, userId: string): void {
    if (![tenantId, id, userId].every(value => typeof value === "string" && value.trim().length > 0)) {
      throw new ForbiddenException("Görev aktörü ve kapsamı doğrulanamadı.");
    }
  }

  /**
   * Çağıranlar: findCancellations / findHistory (görünüm kapsamı) ve cancel / setReviewRequirement / review (`write`: K-EK-09 yazma
   * kapsamı — görev görünümü + bağlı dosyanın görünümü). Kapsam dışı görev var olmayanla aynı 404'ü alır.
   */
  private async cancellationContext(db: TaskDb, tenantId: string, id: string, userId: string, write = false) {
    const actor = await db.user.findFirst({ where: { id: userId, tenantId, isActive: true }, select: { id: true, role: true } });
    if (!actor) throw new ForbiddenException("Görev aktörü doğrulanamadı.");
    const view = write ? null : await this.viewScopeWhere(tenantId, userId, db);
    const scope = write ? await this.writeScopes(tenantId, userId, db) : view ? { AND: [view] } : {};
    const task = await db.task.findFirst({ where: { id, tenantId, OR: [{ caseId: null }, { case: { tenantId } }], ...scope } });
    if (!task) throw new NotFoundException(write && scope.AND ? TASK_WRITE_HIDDEN_MESSAGE : "Görev bulunamadı.");
    return { actor, task };
  }

  /** TaskController.cancel -> POST /tasks/:id/cancel. Trusted Client/expense system writers remain separate. */
  async cancel(tenantId: string, id: string, userId: string, dto: CancelTaskDto) {
    this.assertCancellationIdentity(tenantId, id, userId);
    const reason = typeof dto?.reason === "string" ? dto.reason.trim() : "";
    if (!reason || reason.length > 2000 || reason.includes("\u0000")) throw new BadRequestException("İptal gerekçesi 1–2000 karakter olmalıdır.");
    if (!this.audit) throw new ServiceUnavailableException("Görev iptal denetim kaydı kullanılamıyor.");
    return this.prisma.$transaction(async tx => {
      // Lock account authority first, then the task state; concurrent cancellation sees the first commit.
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} AND "tenantId" = ${tenantId} FOR SHARE`;
      await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const { actor, task } = await this.cancellationContext(tx, tenantId, id, userId, true);
      if (actor.role === "VIEWER" || (actor.role !== "ADMIN" && task.createdById !== actor.id)) {
        throw new ForbiddenException("Görevi yalnız oluşturan yazma yetkili kullanıcı veya ADMIN iptal edebilir.");
      }
      if (task.status === "CANCELLED") throw new ConflictException({ code: "TASK_ALREADY_CANCELLED", message: "Görev zaten iptal edilmiş." });
      await assertLimitationTaskClosable(tx, tenantId, task);
      const event = await tx.taskCancellationEvent.create({ data: {
        tenantId, taskId: id, actorUserId: actor.id, actorRole: actor.role,
        authoritySource: actor.role === "ADMIN" ? "ADMIN" : "CREATOR",
        fromStatus: task.status, toStatus: "CANCELLED", reason,
        previousCompletedAt: task.completedAt, previousCompletedByUserId: task.completedByUserId,
        previousResolutionType: task.resolutionType,
      } });
      const updated = await tx.task.update({ where: { id }, data: {
        status: "CANCELLED", completedAt: null, completedByUserId: null, resolutionType: null,
        // F03-C: iptal, bekleyen kontrolü / son karar izini düşürür (iptal kaydı önceki durumu ayrıca saklar).
        ...(task.reviewStatus ? { reviewStatus: null } : {}),
      } });
      await this.audit!.logInTransaction(tx, {
        tenantId, userId: actor.id, action: "TASK_CANCELLED", entityType: "TASK", entityId: id,
        description: "Görev gerekçeli olarak iptal edildi.",
        oldValues: { status: task.status }, newValues: { status: "CANCELLED" },
        metadata: { cancellationId: event.id, authoritySource: event.authoritySource,
          reasonPresent: true, reasonLength: reason.length, reasonHash: createHash("sha256").update(reason).digest("hex") },
      });
      return { task: await this.writeCard(tx, tenantId, userId, updated), cancellationId: event.id };
    });
  }

  /**
   * TaskController.setReviewRequirement -> POST /tasks/:id/review-requirement (F03-C; owner kararları K4-b, K5-b, K8).
   * - Koyma: YALNIZ görevi oluşturan; kullanıcının açtığı açık görevde (sistem görevi kontrole girmez); işi yapacak kişiden başka
   *   kontrol edebilecek kişi yoksa konamaz (409).
   * - Kaldırma: görevi oluşturan ya da ADMIN; gerekçe ZORUNLU; kontrol bekleniyorsa bekleyen kontrol düşer (görev "devam ediyor"
   *   kalır). Kaldırma gerekçesiyle geçmişe yazılır.
   * Yetki: aktif büro kullanıcısı + görev yazma kapsamı (kapsam dışı görev var olmayanla aynı 404); VIEWER yazamaz.
   */
  async setReviewRequirement(tenantId: string, id: string, userId: string, dto: SetTaskReviewRequirementDto) {
    this.assertCancellationIdentity(tenantId, id, userId);
    const required = dto?.required === true;
    const reason = typeof dto?.reason === "string" ? dto.reason.trim() : "";
    if (!required && (!reason || reason.length > 2000 || reason.includes("\u0000"))) {
      throw new BadRequestException("Kontrol işaretini kaldırma gerekçesi 1–2000 karakter olmalıdır.");
    }
    const audit = this.requireHistoryAudit();
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} AND "tenantId" = ${tenantId} FOR SHARE`;
      await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const { actor, task } = await this.cancellationContext(tx, tenantId, id, userId, true);
      const isCreator = !!task.createdById && task.createdById === actor.id;
      const mayChange = actor.role !== "VIEWER" && (isCreator || (!required && actor.role === "ADMIN"));
      if (!mayChange) {
        throw new ForbiddenException({
          code: TASK_REVIEW_ERROR.NOT_AUTHORIZED,
          message: required ? "Kontrol işaretini yalnız görevi oluşturan koyabilir." : "Kontrol işaretini yalnız görevi oluşturan ya da büro yöneticisi kaldırabilir.",
        });
      }
      if (CLOSED_TASK_STATUSES.has(task.status) || (required && !isReviewApplicable(task))) {
        throw new ConflictException({ code: TASK_REVIEW_ERROR.NOT_APPLICABLE, message: "Bu görev kontrole tabi tutulamaz (kapalı görev ya da sistem görevi)." });
      }
      if (required) {
        // Üreticinin oluşturduğu görevde kullanıcı kimliği bulunabilir. Masrafın taskId bağı da
        // sonraki gecikme komutunda değişebilir. Kartla aynı oluşum kaydını kilit altında oku.
        const sources = await taskProducerIds(tx, tenantId, [task]);
        if (sources.produced.has(id) || sources.expenses.has(id) ||
            (await tx.expenseRequest.count({ where: { tenantId, taskId: id } })) > 0) {
          if (await isClientFinanceHidden(tx, tenantId, userId, task.caseId ? { cases: { id: task.caseId } } : { office: true })) throw new ConflictException(TASK_LINKED_RECORD_DENIED.review);
          throw new ConflictException({ code: TASK_REVIEW_ERROR.NOT_APPLICABLE, message: "Üreticiye veya masraf talebine bağlı görev kontrole tabi tutulamaz." });
        }
      }
      if (task.reviewRequired === required) {
        throw new ConflictException({
          code: TASK_REVIEW_ERROR.NOT_APPLICABLE,
          message: required ? "Görev zaten kontrol gerekli olarak işaretli." : "Görevde kontrol işareti yok.",
        });
      }
      if (required) {
        await this.assignment.assertReviewerExists(tx, tenantId, { createdById: task.createdById, assigneeId: task.assigneeId, caseId: task.caseId }, task.assigneeId, "PLAN");
      }

      const droppedAwaitingReview = !required && isAwaitingReview(task);
      const updated = await tx.task.update({
        where: { id },
        data: required ? { reviewRequired: true } : { reviewRequired: false, ...CLEARED_REVIEW_TRACE },
      });
      const correlationId = newTaskHistoryCorrelationId();
      const authoritySource = isCreator ? TASK_HISTORY_AUTHORITY.CREATOR : TASK_HISTORY_AUTHORITY.ADMIN;
      const change: TaskHistoryChange = required
        ? { eventType: TASK_REVIEW_EVENT.REQUIREMENT_SET, fromValue: "false", toValue: "true" }
        : { eventType: TASK_REVIEW_EVENT.REQUIREMENT_REMOVED, fromValue: "true", toValue: "false", reason, details: { droppedAwaitingReview, previousReviewStatus: task.reviewStatus } };
      await tx.taskHistoryEvent.createMany({ data: userTaskHistoryRows({ tenantId, taskId: id, actor, authoritySource, correlationId, changes: [change] }) });
      await audit.logInTransaction(tx, {
        tenantId, userId: actor.id, action: required ? "TASK_REVIEW_REQUIREMENT_SET" : "TASK_REVIEW_REQUIREMENT_REMOVED", entityType: "TASK", entityId: id,
        description: required ? "Görev kontrol gerekli olarak işaretlendi." : "Görevin kontrol işareti gerekçeyle kaldırıldı.",
        oldValues: { reviewRequired: task.reviewRequired, reviewStatus: task.reviewStatus },
        newValues: { reviewRequired: updated.reviewRequired, reviewStatus: updated.reviewStatus },
        correlationId,
        // Gerekçe domain kaydındadır (TaskHistoryEvent.reason); ham denetim kaydına yazılmaz.
        metadata: {
          authoritySource, historyEvents: [change.eventType], droppedAwaitingReview,
          ...(required ? {} : { reasonPresent: true, reasonLength: reason.length, reasonHash: createHash("sha256").update(reason).digest("hex") }),
        },
      });
      return this.writeCard(tx, tenantId, userId, updated);
    });
  }

  /**
   * TaskController.review -> POST /tasks/:id/review (F03-C / OFP-04; owner kararları K3-a, K5b-a, K9). Bağımsız İLK kontrol:
   * nihai avukat onayı DEĞİLDİR ve ADR-009 onay motorunu kullanmaz; görevin kendi durum makinesidir.
   * - Karar verebilen: aynı büronun ADMIN'i ya da görevi oluşturan; işi yapanla AYNI KİŞİ olamaz (kişi düzeyi: aynı hesap ya da
   *   aynı kişinin başka hesabı). Atanmış olmak ya da büro kullanıcısı olmak yetki vermez.
   * - Onay → TAMAMLANDI; tamamlama atfı İŞİ YAPANA yazılır (kontrol eden `reviewedByUserId`'dedir).
   * - Revizyon → işi yapanda "devam ediyor" (atanan işi yapan değilse ve işi yapan hâlâ aktifse görev ona atanır).
   * - Ret → HAVUZA: görev "bekliyor" olur ve ATANANI KALDIRILIR (iş yapılmamış sayılır; görev başka birine atanmayı bekler).
   *   Owner kararının metni "Revizyon kişiye, ret havuza"dır; seçilmeyen seçenek "ikisi de aynı kişiye" idi. Reddedilen görev
   *   işi yapanın üstünde kalsaydı ret de "aynı kişiye" dönmüş olurdu.
   * Ret ve revizyonda gerekçe zorunludur; karar ve gerekçe görevde ve geçmişte kalır.
   */
  async review(tenantId: string, id: string, userId: string, dto: ReviewTaskDto) {
    this.assertCancellationIdentity(tenantId, id, userId);
    const decision = dto?.decision;
    if (decision !== TASK_REVIEW_DECISION.APPROVE && decision !== TASK_REVIEW_DECISION.REJECT && decision !== TASK_REVIEW_DECISION.REQUEST_REVISION) {
      throw new BadRequestException("Geçersiz kontrol kararı.");
    }
    const note = typeof dto?.note === "string" ? dto.note.trim() : "";
    if (note.length > 2000 || note.includes("\u0000")) throw new BadRequestException("Kontrol notu en çok 2000 karakter olabilir.");
    if (decision !== TASK_REVIEW_DECISION.APPROVE && !note) throw new BadRequestException("Ret ve revizyon için gerekçe zorunludur (1–2000 karakter).");
    const audit = this.requireHistoryAudit();
    return this.prisma.$transaction(async tx => {
      // İadede atama, onayda completedByUserId FK'si işi yapan hesabı kullanır.
      // Aktör ile birlikte kilitle. Pasiflik onayı engellemez, yalnız geri atamayı önler.
      // İlk okuma da yazma kapsamındadır: var olmayan ile kapsam dışı görev aynı yanıtı alır, kapsam dışı görev kilitlenmez.
      const { task: before } = await this.cancellationContext(tx, tenantId, id, userId, true);
      const eligible = await this.assignment.lockPeopleInTx(tx, tenantId, userId, before.reviewSubmittedByUserId);
      await this.assignment.lockCasesInTx(tx, tenantId, before.caseId);
      await this.assignment.lockTaskInTx(tx, tenantId, id);
      const { actor, task } = await this.cancellationContext(tx, tenantId, id, userId, true);
      const isCreator = !!task.createdById && task.createdById === actor.id;
      if (actor.role === "VIEWER" || (actor.role !== "ADMIN" && !isCreator)) {
        throw new ForbiddenException({ code: TASK_REVIEW_ERROR.NOT_AUTHORIZED, message: "Kontrol kararını yalnız büro yöneticisi ya da görevi oluşturan verebilir." });
      }
      const doerUserId = task.reviewSubmittedByUserId;
      if (!isAwaitingReview(task) || !doerUserId) {
        throw new ConflictException({ code: TASK_REVIEW_ERROR.NOT_AWAITING, message: "Bu görev için bekleyen bir kontrol yok." });
      }
      this.assignment.assertUnchanged(before, task);
      if (decision === TASK_REVIEW_DECISION.APPROVE) await assertLimitationTaskClosable(tx, tenantId, task);
      if (await isSameApprovalIdentity(tx, actor.id, doerUserId, tenantId)) {
        throw new ForbiddenException({ code: TASK_REVIEW_ERROR.SAME_PERSON, message: "İşi yapan kişi kendi işini kontrol edemez (aynı kişinin başka hesabı da sayılır)." });
      }
      // R06 / S34, B2: iki tarafın kişi kimliği kanıtlı olmalı (ayardan bağımsız). Kanıtsızsa görev kontrolde bekler; kart tamamlanınca karara açılır.
      const unproven = await this.unprovenReviewParties(tx, tenantId, doerUserId, actor.id);
      if (unproven.length > 0) {
        throw new ForbiddenException({ code: APPROVAL_IDENTITY_UNPROVEN, unproven, message: taskReviewUnprovenMessage(unproven) });
      }

      const now = new Date();
      const nextStatus = statusAfterReviewDecision(decision);
      const data: Prisma.TaskUncheckedUpdateInput = {
        status: nextStatus,
        reviewStatus: reviewStatusAfterDecision(decision),
        reviewedAt: now,
        reviewedByUserId: actor.id,
        reviewNote: note || null,
      };
      if (decision === TASK_REVIEW_DECISION.APPROVE) {
        data.completedAt = now;
        data.completedByUserId = doerUserId; // tamamlama atfı işi yapanındır; kontrol eden ayrı alandadır
        data.resolutionType = "MANUAL";
      }
      if (decision === TASK_REVIEW_DECISION.REQUEST_REVISION && task.assigneeId !== doerUserId) {
        if (eligible) data.assigneeId = doerUserId;
      }
      // K9 "ret havuza": reddedilen görev kimsenin üstünde kalmaz (atanan işi yapan olsun olmasın). Atama değişikliği aşağıda
      // aynı korelasyonla geçmişe yazılır.
      if (decision === TASK_REVIEW_DECISION.REJECT && task.assigneeId) data.assigneeId = null;
      const updated = await tx.task.update({ where: { id }, data });

      const correlationId = newTaskHistoryCorrelationId();
      const authoritySource = isCreator ? TASK_REVIEW_AUTHORITY.CREATOR : TASK_REVIEW_AUTHORITY.ADMIN;
      const changes: TaskHistoryChange[] = [{
        eventType: reviewEventForDecision(decision) as TaskHistoryChange["eventType"],
        fromValue: task.status,
        toValue: updated.status,
        ...(note ? { reason: note } : {}),
        details: { doerUserId, reviewSubmittedAt: task.reviewSubmittedAt ? task.reviewSubmittedAt.toISOString() : null },
      }];
      if ((task.assigneeId ?? null) !== (updated.assigneeId ?? null)) {
        changes.push({ eventType: TASK_HISTORY_EVENT.ASSIGNEE_CHANGED, fromValue: task.assigneeId ?? null, toValue: updated.assigneeId ?? null });
      }
      await tx.taskHistoryEvent.createMany({ data: userTaskHistoryRows({ tenantId, taskId: id, actor, authoritySource, correlationId, changes }) });
      await audit.logInTransaction(tx, {
        tenantId, userId: actor.id, action: "TASK_REVIEW_DECIDED", entityType: "TASK", entityId: id,
        description: "Görev kontrol kararı verildi.",
        oldValues: { status: task.status, reviewStatus: task.reviewStatus },
        newValues: { status: updated.status, reviewStatus: updated.reviewStatus },
        correlationId,
        // Not / gerekçe domain kaydındadır (Task.reviewNote + TaskHistoryEvent.reason); ham denetim kaydına yazılmaz.
        metadata: {
          decision, authoritySource, doerUserId, historyEvents: changes.map(change => change.eventType),
          notePresent: !!note, ...(note ? { noteLength: note.length, noteHash: createHash("sha256").update(note).digest("hex") } : {}),
        },
      });
      return this.writeCard(tx, tenantId, userId, updated);
    });
  }

  /** TaskController.findCancellations -> GET /tasks/:id/cancellations; domain projection, no raw audit endpoint. */
  async findCancellations(tenantId: string, id: string, userId: string, query: ListTaskCancellationsQueryDto = {}) {
    this.assertCancellationIdentity(tenantId, id, userId);
    const page = query.page ?? 1, limit = query.limit ?? TASK_LIST_DEFAULT_LIMIT;
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException("Geçersiz geçmiş sayfası.");
    return this.prisma.$transaction(async tx => {
      const { task } = await this.cancellationContext(tx, tenantId, id, userId);
      const where = { tenantId, taskId: id };
      const [events, total] = await Promise.all([
        tx.taskCancellationEvent.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * limit, take: limit,
          select: { id: true, actorUserId: true, actorRole: true, authoritySource: true, fromStatus: true, toStatus: true, reason: true, createdAt: true } }),
        tx.taskCancellationEvent.count({ where }),
      ]);
      const actors = await tx.user.findMany({ where: { tenantId, id: { in: [...new Set(events.map(event => event.actorUserId))] } }, select: { id: true, name: true, surname: true } });
      const names = new Map(actors.map(actor => [actor.id, `${actor.name ?? ""} ${actor.surname ?? ""}`.trim()]));
      const [card] = await projectTaskCards(tx, tenantId, userId, [task], this.caseViewScope);
      return {
        data: events.map(event => ({ ...event, ...historyAttribution(event, names, card.scopeRestricted) })),
        meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    });
  }

  /**
   * TaskController.findHistory -> GET /tasks/:id/history (F03-A2 / OFP-03a). Genel geçmiş (`TaskHistoryEvent`) ile gerekçeli
   * iptaller (`TaskCancellationEvent`) TEK listede, yeni → eski sıralı döner. Yetki iptal geçmişiyle AYNIDIR (aktif büro kullanıcısı
   * + görev görünüm kapsamı; kapsam dışı görev var olmayanla aynı 404). Ham denetim ucu DEĞİLDİR: alan izdüşümü sabittir
   * (`details`, kiracı ve görev kimliği dönmez). Görünmeyen bağlarda hem kimlik hem etiket gizlenir.
   * `meta.coverage` bu görevin kayıtlı olgularını gösterir. Sistem olayları geriye dönük doldurulmaz.
   */
  async findHistory(tenantId: string, id: string, userId: string, query: ListTaskHistoryQueryDto = {}) {
    this.assertCancellationIdentity(tenantId, id, userId);
    const page = query.page ?? 1, limit = query.limit ?? TASK_LIST_DEFAULT_LIMIT;
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException("Geçersiz geçmiş sayfası.");
    // İki tablo bellekte birleştirilir: her birinden en çok `page * limit` satır okunur; pencere üst sınırlıdır.
    const window = page * limit;
    if (window > TASK_HISTORY_MAX_WINDOW) throw new BadRequestException("Geçmiş sayfası sınırın ötesinde.");

    const read = await this.prisma.$transaction(async tx => {
      const { task } = await this.cancellationContext(tx, tenantId, id, userId);
      const where = { tenantId, taskId: id };
      const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];
      // İşlem istemcisi eşzamanlı sorgu çalıştırmaz → sorgular sıralıdır.
      const history = await tx.taskHistoryEvent.findMany({ where, orderBy, take: window,
        select: { id: true, eventType: true, actorType: true, actorUserId: true, actorRole: true, authoritySource: true, fromValue: true, toValue: true, reason: true, correlationId: true, createdAt: true } });
      const cancellations = await tx.taskCancellationEvent.findMany({ where, orderBy, take: window,
        select: { id: true, actorUserId: true, actorRole: true, authoritySource: true, fromStatus: true, toStatus: true, reason: true, createdAt: true } });
      const total = (await tx.taskHistoryEvent.count({ where })) + (await tx.taskCancellationEvent.count({ where }));
      const creationRecorded = (await tx.taskHistoryEvent.count({ where: { ...where, eventType: TASK_HISTORY_EVENT.CREATED } })) > 0;
      const systemEventsRecorded = (await tx.taskHistoryEvent.count({ where: { ...where, actorType: TASK_HISTORY_ACTOR.SYSTEM } })) > 0;

      const merged = [
        ...history.map(event => ({ ...event, kind: "HISTORY" as const, actorRole: event.actorRole as string | null })),
        ...cancellations.map(event => ({
          id: event.id, kind: "CANCELLATION" as const, eventType: "CANCELLED", actorType: TASK_HISTORY_ACTOR.USER as string,
          actorUserId: event.actorUserId as string | null, actorRole: event.actorRole as string | null, authoritySource: event.authoritySource,
          fromValue: event.fromStatus as string | null, toValue: event.toStatus as string | null, reason: event.reason as string | null,
          correlationId: null as string | null, createdAt: event.createdAt,
        })),
      ]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice((page - 1) * limit, page * limit);

      const userIds = new Set<string>();
      const caseIds = new Set<string>();
      for (const event of merged) {
        if (event.actorUserId) userIds.add(event.actorUserId);
        for (const value of [event.fromValue, event.toValue]) {
          if (!value) continue;
          if (event.eventType === TASK_HISTORY_EVENT.ASSIGNEE_CHANGED) userIds.add(value);
          if (event.eventType === TASK_HISTORY_EVENT.CASE_LINK_CHANGED) caseIds.add(value);
        }
      }
      const users = userIds.size ? await tx.user.findMany({ where: { tenantId, id: { in: [...userIds] } }, select: { id: true, name: true, surname: true } }) : [];
      const cases = caseIds.size
        ? await visibleTaskCases(tx, tenantId, userId, [...caseIds], requireCaseViewScope(this.caseViewScope))
        : [];
      const [card] = await projectTaskCards(tx, tenantId, userId, [task], this.caseViewScope);
      return { merged, users, cases, total, creationRecorded, systemEventsRecorded, scopeRestricted: card.scopeRestricted };
    });

    const userNames = new Map(read.users.map(user => [user.id, `${user.name ?? ""} ${user.surname ?? ""}`.trim()]));
    const fileNumbers = new Map(read.cases.map(row => [row.id, row.fileNumber]));
    const endpoint = (type: string, value: string | null) => {
      const labels = type === TASK_HISTORY_EVENT.CASE_LINK_CHANGED ? fileNumbers
        : type === TASK_HISTORY_EVENT.ASSIGNEE_CHANGED ? userNames : null;
      const restricted = labels !== null && value !== null && !labels.has(value);
      return { value: restricted ? null : value, label: (value && labels?.get(value)) || null, restricted };
    };

    return {
      data: read.merged.map(event => {
        const from = endpoint(event.eventType, event.fromValue);
        const to = endpoint(event.eventType, event.toValue);
        return {
          id: event.id, kind: event.kind, eventType: event.eventType, actorType: event.actorType,
          ...historyAttribution(event, userNames, read.scopeRestricted || from.restricted || to.restricted),
          authoritySource: event.authoritySource,
          fromValue: from.value, fromLabel: from.label, fromRestricted: from.restricted,
          toValue: to.value, toLabel: to.label, toRestricted: to.restricted,
          correlationId: event.correlationId, createdAt: event.createdAt,
        };
      }),
      meta: {
        page, limit, total: read.total, totalPages: Math.ceil(read.total / limit),
        coverage: { creationRecorded: read.creationRecorded, systemWritersRecorded: false, systemEventsRecorded: read.systemEventsRecorded },
      },
    };
  }
}
