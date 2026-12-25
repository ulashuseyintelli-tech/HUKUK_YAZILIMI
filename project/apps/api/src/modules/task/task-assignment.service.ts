import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from "@nestjs/common";
import { Prisma, Task, UserRole } from "@prisma/client";
import { assertAssignmentDay, manualAssignmentTarget, pendingLeaveUpdate, confirmManualLeaveInTx } from "./manual-leave-confirmation";
import { isSameApprovalIdentity } from "@/common/approval-identity";
import { lockCaseOrderForTask } from "@/common/case-task-order";
import { AuditService } from "@/modules/audit/audit.service";
import { PersonAvailabilityService } from "@/modules/person-availability/person-availability.service";
import { WorkScopePermissionService } from "@/modules/work-scope-permission/work-scope-permission.service";
import { TASK_HISTORY_EVENT, TaskHistoryChange, diffTaskHistory, newTaskHistoryCorrelationId, taskHistoryUserAuthority, userTaskHistoryRows } from "./task-history";
import { TASK_REVIEW_ERROR, TASK_REVIEW_EVENT, isAwaitingReview } from "./task-review";
import { CASE_VIEW_ALL_KEY, caseViewWhereFor, isCaseViewScopeEnabled } from "../case/case-view-scope";
import { TASK_VIEW_ALL_KEY, isTaskViewScopeEnabled, taskViewCaseLinkWhere } from "./task-view-scope";

export interface TaskAssignment {
  tenantId: string;
  taskId: string;
  actorUserId: string;
  nextAssigneeId: string | null;
  reason: "MANUAL" | "OFFBOARDING" | "POOL";
  reasonRef?: string;
  expectedAssigneeId?: string | null;
}

/** F03-C (K5-b / K8): ekran bu iletiyi aynen gösterir — neden ve O ANDAKİ çıkış yolu birlikte. */
const REVIEWERS_HINT = "(kontrol edebilenler: görevi ve bağlı dosyayı görebilen büro yöneticileri ve görevi oluşturan)";
const NO_ELIGIBLE_REVIEWER_MESSAGE = {
  /** İşaret konurken (oluşturma / sonradan işaretleme). */
  PLAN: `Bu görevi, işi yapacak kişiden başka kontrol edebilecek kişi yok ${REVIEWERS_HINT}. Görevi başka birine atayın ya da görevi kontrol işareti olmadan kaydedin.`,
  /** İşaretli görev atanırken. */
  ASSIGN: `Bu görevi, işi yapacak kişiden başka kontrol edebilecek kişi yok ${REVIEWERS_HINT}. Görevi başka birine atayın ya da önce kontrol işaretini gerekçeyle kaldırın.`,
  /** Tamamlanırken (K8). */
  COMPLETE: `Bu görevi, işi yapan kişiden başka kontrol edebilecek kişi yok ${REVIEWERS_HINT}. Görevi ve bağlı dosyayı görebilen bir yönetici bulunmalı ya da kontrol işareti gerekçeyle kaldırılmalıdır.`,
} as const;
type NoReviewerMoment = keyof typeof NO_ELIGIBLE_REVIEWER_MESSAGE;

const missingCase = () => new NotFoundException("Dosya bulunamadı. Dosya silinmiş olabilir; listeyi yenileyin.");

/**
 * Görev yazılırken dosya ortak kilide katılmadan (doğrudan SQL ile) silinmişse yabancı anahtar düşer: 500 yerine aynı 404.
 *
 * <remarks>Çağrıldığı yerler: TaskService.create() ve update().</remarks>
 */
export function rethrowMissingCase(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003" && String(error.meta?.field_name).includes("caseId")) throw missingCase();
  throw error;
}

export type ReviewTaskShape = { createdById: string | null; assigneeId: string | null; caseId: string | null };

@Injectable()
export class TaskAssignmentService {
  // review() kişi ve görev kilitlerini ayrı çağrılarda alır. Yalnız bu iki adım arasındaki uygunluk anı.
  private readonly reviewCheckedAt = new WeakMap<Prisma.TransactionClient, Date>();

  constructor(
    @Optional() private readonly audit?: AuditService,
    private readonly availability: PersonAvailabilityService = new PersonAvailabilityService(),
    @Optional() private readonly workScope?: WorkScopePermissionService,
  ) {}

  /**
   * Cagrildigi yerler:
   * - TaskService.review() -> kişi kilitleri dosya ve görevden önce alınır.
   *
   * Aktörün işlem yetkisi ile hedefin atanabilirliği farklı kararlardır.
   * Revizyonda uygun olmayan kişiye geri atama yapılmaz, karar yine kaydedilir.
   */
  async lockPeopleInTx(tx: Prisma.TransactionClient, tenantId: string, actorId: string, targetId?: string | null) {
    const at = new Date();
    const availability = await this.lockAvailabilityInTx(tx, tenantId, actorId, targetId, at);
    if (targetId) this.reviewCheckedAt.set(tx, at);
    return availability?.eligible === true;
  }

  /** Çağıranlar: lockPeopleInTx (revizyon), assignInTx (havuz, devir), requireEligibleInTx (görev yazımı). */
  private async lockAvailabilityInTx(
    tx: Prisma.TransactionClient, tenantId: string, actorId: string, targetId: string | null | undefined, at: Date,
  ) {
    if (!targetId) {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${actorId} FOR SHARE`;
      return { eligible: true, reason: "OK" as const };
    }
    const people = await this.availability.getAvailability(tx, tenantId, [actorId, targetId], at);
    assertAssignmentDay(at);
    return people.get(targetId);
  }

  /** Çağıranlar: TaskService.create/update(). Yalnız doğrulanan manuel uç izin istisnasını kullanabilir. */
  async requireEligibleInTx(tx: Prisma.TransactionClient, tenantId: string, actorId: string, targetId?: string | null) {
    const at = new Date();
    const availability = await this.lockAvailabilityInTx(tx, tenantId, actorId, targetId, at);
    if (!targetId) return;
    const manual = manualAssignmentTarget(tx, tenantId, actorId, targetId, availability?.reason === "ON_LEAVE", at);
    if (availability?.eligible) return;
    if (!manual) throw new BadRequestException("Geçersiz atanan: aktif ve aynı ofise ait bir kullanıcı değil.");
    if (manual.taskId === null) {
      await this.historyActor(tx, tenantId, actorId);
      await confirmManualLeaveInTx(tx, manual);
    }
  }

  /** Cagrildigi yerler: TaskService.create/update/review() ve assignInTx() -> Case, Task'tan önce. */
  async lockCasesInTx(tx: Prisma.TransactionClient, tenantId: string, ...ids: (string | null | undefined)[]) {
    const keys = [...new Set(ids.filter((id): id is string => !!id))];
    if (!keys.length) return;
    // Kısıtlı rol dosya satırını kilitleyemez; sırayı dosyayı değiştirenlerle ortak danışma kilidi kurar.
    const ordered = await lockCaseOrderForTask(tx, keys);
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Case" WHERE "tenantId" = ${tenantId} AND "id" IN (${Prisma.join(keys)}) ORDER BY "id" ${ordered ? Prisma.empty : Prisma.sql`FOR SHARE`}`;
    if (locked.length !== keys.length) throw missingCase();
  }

  /** Cagrildigi yerler: TaskService.update/review() ve assignInTx() -> son kilit. */
  async lockTaskInTx(tx: Prisma.TransactionClient, tenantId: string, id: string) {
    const at = this.reviewCheckedAt.get(tx);
    this.reviewCheckedAt.delete(tx);
    await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
    assertAssignmentDay(at);
  }

  /** Cagrildigi yerler: TaskService.update/review() ve assignInTx() -> kilitsiz ön okuma artık geçersizse dur. */
  assertUnchanged(before: Task, task: Task) {
    if (before.caseId !== task.caseId || before.status !== task.status || before.reviewStatus !== task.reviewStatus
      || before.reviewSubmittedByUserId !== task.reviewSubmittedByUserId || before.assigneeId !== task.assigneeId
      || before.reviewSubmittedAt?.getTime() !== task.reviewSubmittedAt?.getTime()) {
      throw new ConflictException("Görev değişti. Güncel görevi yeniden yükleyin.");
    }
  }

  /** Cagrildigi yerler: TaskService.create/update() ve assignInTx(). F03-A2: aktör aktif ve aynı büroda olmalı; rolü geçmiş satırına anlık görüntü olarak yazılır (iptal yoluyla aynı doğrulama). */
  async historyActor(db: Prisma.TransactionClient, tenantId: string, userId: string) {
    const actor = await db.user.findFirst({ where: { id: userId, tenantId, isActive: true }, select: { id: true, role: true } });
    if (!actor || actor.role === "VIEWER") throw new ForbiddenException("Görev aktörü doğrulanamadı.");
    return actor;
  }

  /**
   * Cagrildigi yerler:
   * - Büro içi görev devri ve dağıtımı (iç servis sözleşmesi).
   * Yetki ve nesne kapsamı çağıranda. İşlem sahibi önce havuz ve varsa toplu kişi kilitlerini alır.
   */
  async assignInTx(tx: Prisma.TransactionClient, input: TaskAssignment): Promise<{ changed: boolean }> {
    const { tenantId, taskId, actorUserId, nextAssigneeId, expectedAssigneeId, reason, reasonRef } = input;
    if (![tenantId, taskId, actorUserId].every(value => value?.trim()) || (nextAssigneeId !== null && !nextAssigneeId?.trim())) {
      throw new BadRequestException("Görev ataması için eksik kimlik.");
    }
    const where = { id: taskId, tenantId };
    const before = await tx.task.findFirst({ where });
    if (!before) throw new NotFoundException("Görev bulunamadı");
    const checkedAt = new Date();
    const availability = await this.lockAvailabilityInTx(tx, tenantId, actorUserId, nextAssigneeId, checkedAt);
    if (!availability?.eligible) {
      throw new BadRequestException("Geçersiz atanan: aktif ve aynı ofise ait bir kullanıcı değil.");
    }
    const actor = await this.historyActor(tx, tenantId, actorUserId);
    await this.lockCasesInTx(tx, tenantId, before.caseId);
    await this.lockTaskInTx(tx, tenantId, taskId);
    const task = await tx.task.findFirst({ where });
    if (!task) throw new NotFoundException("Görev bulunamadı");
    if (expectedAssigneeId !== undefined && task.assigneeId !== expectedAssigneeId) {
      throw new ConflictException("Görev ataması değişti.");
    }
    if (task.assigneeId === nextAssigneeId) return { changed: false };
    this.assertUnchanged(before, task);
    if (task.status === "CANCELLED" || task.status === "COMPLETED") {
      throw new ConflictException("Kapalı görev devredilemez.");
    }
    if (task.reviewRequired && !isAwaitingReview(task) && nextAssigneeId) {
      await this.assertReviewerExists(tx, tenantId, { ...task, assigneeId: nextAssigneeId }, nextAssigneeId, "ASSIGN");
    }
    if (nextAssigneeId) assertAssignmentDay(checkedAt);
    await this.updateLockedInTx(tx, task, actor, { assigneeId: nextAssigneeId }, false, reason, reasonRef);
    return { changed: true };
  }

  /**
   * Cagrildigi yerler:
   * - TaskService.update() -> PUT /tasks/:id (görev alanları ve atama tek yazımdır)
   * - TaskAssignmentService.assignInTx() -> yalnız atama
   */
  async updateLockedInTx(
    tx: Prisma.TransactionClient, existing: Task, actor: { id: string; role: UserRole },
    data: Prisma.TaskUncheckedUpdateInput, submittedForReview: boolean, reason: TaskAssignment["reason"], reasonRef?: string,
  ) {
    const { id, tenantId } = existing;
    const audit = this.audit;
    if (!audit) throw new ServiceUnavailableException("Görev geçmişi denetim kaydı kullanılamıyor.");
    const manual = pendingLeaveUpdate(tx, existing, actor.id, data);
    if (manual) {
      if (reason !== "MANUAL" || !(await this.candidateCanWrite(tx, tenantId, actor.id, existing))) {
        throw new NotFoundException("Görev bulunamadı");
      }
      await confirmManualLeaveInTx(tx, manual, existing);
    }
    const updated = await tx.task.update({ where: { id, tenantId }, data });
    // F03-A2 (OFP-03a / OFF-INV-08): yalnız DEĞİŞEN izlenen alanlar (atama, durum, öncelik, son tarih, dosya bağı, yeniden açma)
    // geçmişe yazılır; değişmeyen değer ve izlenmeyen alan (başlık, açıklama) satır üretmez. Geçmiş + denetim kaydı bu
    // işlemin parçasıdır: yazılamazsa görev değişikliği de geri alınır.
    let changes: TaskHistoryChange[] = diffTaskHistory(existing, updated);
    if (submittedForReview) {
      // Kontrole gönderme tek olaydır: "bekliyor → devam ediyor" durum satırı yerine REVIEW_SUBMITTED yazılır.
      changes = [
        ...changes.filter(change => change.eventType !== TASK_HISTORY_EVENT.STATUS_CHANGED),
        { eventType: TASK_REVIEW_EVENT.SUBMITTED, fromValue: existing.status, toValue: updated.status },
      ];
    }
    if (changes.length > 0) {
      const correlationId = newTaskHistoryCorrelationId();
      const authoritySource = taskHistoryUserAuthority(actor, existing);
      await tx.taskHistoryEvent.createMany({ data: userTaskHistoryRows({ tenantId, taskId: id, actor, authoritySource, correlationId, changes }) });
      await audit.logInTransaction(tx, {
        tenantId, userId: actor.id, action: "TASK_UPDATED", entityType: "TASK", entityId: id,
        description: "Görev güncellendi.",
        oldValues: Object.fromEntries(changes.map(change => [change.eventType, change.fromValue])),
        newValues: Object.fromEntries(changes.map(change => [change.eventType, change.toValue])),
        correlationId,
        metadata: {
          authoritySource, historyEvents: changes.map(change => change.eventType),
          ...(changes.some(change => change.eventType === TASK_HISTORY_EVENT.ASSIGNEE_CHANGED)
            ? { assignmentReason: reason, ...(reasonRef ? { reasonRef } : {}) } : {}),
        },
      });
    }
    return updated;
  }

  /**
   * F03-C (K5b-a) — kontrol edebilenler: aynı büronun aktif ADMIN'leri + görevi oluşturan (aktif, VIEWER değil). `doerUserId`
   * verilirse onunla AYNI KİŞİ olanlar (aynı hesap ya da aynı kişinin başka hesabı; `common/approval-identity`) çıkarılır.
   * Karar ucu görev yazma kapsamına bağlıdır (review() → cancellationContext; K-EK-09); sayım da AYNI kapsamı uygular: görevi ya
   * da bağlı dosyayı göremeyen yönetici "kontrol edebilecek kişi" SAYILMAZ (rol tek başına kapsam üretmez). Sorgular sıralıdır
   * (işlem istemcisi eşzamanlı sorgu çalıştırmaz).
   *
   * `only` verilirse yalnız o kişi sınanır.
   *
   * @remarks Çağrıldığı yerler: assertReviewerExists() → create / update / setReviewRequirement; TaskService.reviewAlerts().
   */
  async eligibleReviewerIds(db: Prisma.TransactionClient, tenantId: string, shape: ReviewTaskShape, doerUserId: string | null, only?: string): Promise<string[]> {
    const admins = await db.user.findMany({ where: { tenantId, isActive: true, role: "ADMIN" }, select: { id: true } });
    const candidates = new Set(admins.map(admin => admin.id));
    if (shape.createdById) {
      const creator = await db.user.findFirst({ where: { id: shape.createdById, tenantId, isActive: true, role: { not: "VIEWER" } }, select: { id: true } });
      if (creator) candidates.add(creator.id);
    }
    const eligible: string[] = [];
    for (const candidate of candidates) {
      if (only !== undefined && candidate !== only) continue;
      if (doerUserId && (await isSameApprovalIdentity(db, candidate, doerUserId, tenantId))) continue;
      if (!(await this.candidateCanWrite(db, tenantId, candidate, shape))) continue;
      eligible.push(candidate);
    }
    return eligible;
  }

  /**
   * F03-C / K-EK-09: adayın görevde yazıp yazamayacağı — görev yazma kapsamıyla AYNI kural (`taskWriteWhere`): görev görünümü
   * (oluşturan, atanan, `office.tasks.view_all` ALLOW ya da dosya bağı) VE bağlı dosyanın görünümü (`office.cases.view_all` ALLOW
   * ya da dosya kapsamı). Kapalı bayrağın koşulu aranmaz. Bayrak açık + izin servisi yok → fail-closed. Görev henüz yazılmamış
   * olabilir (oluşturma / atama değişikliği) → satır yerine yazılacak değerlerle sınanır.
   *
   * @remarks Çağrıldığı yerler: eligibleReviewerIds() (kontrol edebilecek kişi), updateLockedInTx() (izinli kişiye elle atayan),
   * AssignmentPoolService.assign() (atanacak havuz üyesi), TaskService.assigneeWarning() (elle atamada uyarı, Y-50),
   * lockExpenseTaskAssignee() (masraf takip görevinin sorumlusu, F07 K7).
   */
  async candidateCanWrite(db: Prisma.TransactionClient, tenantId: string, candidateId: string, shape: ReviewTaskShape): Promise<boolean> {
    const taskScoped = isTaskViewScopeEnabled();
    const caseScoped = isCaseViewScopeEnabled();
    if (!taskScoped && !caseScoped) return true;
    if (!this.workScope) {
      throw new ForbiddenException(taskScoped
        ? { code: "TASK_VIEW_SCOPE_UNRESOLVED", message: "Görev görünüm kapsamı çözümlenemedi" }
        : { code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const { caseId } = shape;
    const own = shape.createdById === candidateId || shape.assigneeId === candidateId;
    const linked = async (scope: Prisma.CaseWhereInput) =>
      !!caseId && (await db.case.count({ where: { id: caseId, tenantId, AND: [scope] } })) > 0;
    if (taskScoped && !own && (await this.workScope.resolve(db, tenantId, candidateId, TASK_VIEW_ALL_KEY)) !== "ALLOW"
      && !(await linked(taskViewCaseLinkWhere(tenantId, candidateId)))) return false;
    if (!caseScoped || !caseId) return true;
    const cases = caseViewWhereFor(await this.workScope.resolve(db, tenantId, candidateId, CASE_VIEW_ALL_KEY), tenantId, candidateId);
    return !cases || linked(cases);
  }

  /** Cagrildigi yerler: TaskService.create/update/setReviewRequirement(), assignInTx(). F03-C: işi yapandan (yapacak olandan) başka kontrol edebilecek kişi yoksa 409; ekran nedeni yazar. */
  async assertReviewerExists(db: Prisma.TransactionClient, tenantId: string, shape: ReviewTaskShape, doerUserId: string | null, moment: NoReviewerMoment): Promise<void> {
    if ((await this.eligibleReviewerIds(db, tenantId, shape, doerUserId)).length === 0) {
      throw new ConflictException({ code: TASK_REVIEW_ERROR.NO_ELIGIBLE_REVIEWER, message: NO_ELIGIBLE_REVIEWER_MESSAGE[moment] });
    }
  }
}
