import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma, Task } from "@prisma/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { turkeyCalendarDate, turkeyToday } from "../../common/turkey-calendar";
import { activeAbsenceAt } from "../person-absence/absence-period";
import { stableJsonHash } from "../permission-diagnostics/guided-edge/canonical-json";
import type { ConfirmationTokenService, ConfirmTokenBinding } from "../permission-diagnostics/guided-edge/confirmation-token.service";

type Tx = Prisma.TransactionClient;
type AssignmentEvent = "CREATED" | "ASSIGNEE_CHANGED" | "REOPENED";
type ManualInput = { assigneeId?: string | null; status?: string; leaveConfirmation?: string };
type ManualRequest = {
  tenantId: string;
  actorUserId: string;
  taskId: string | null;
  requestedTarget: string | null | undefined;
  bodyHash: string;
  token?: string;
  confirmations?: ConfirmationTokenService;
  pending?: { tx: Tx; targetId: string };
  checkedAt?: Date;
  confirmed?: AssignmentEvent;
};

// Yalnız TaskController.create/update kapsamı. Kalıcı tek kullanım güvencesi teyit tüketim kaydının PK'sidir.
const requests = new AsyncLocalStorage<ManualRequest>();
class LeaveChallenge extends Error {
  constructor(readonly binding: ConfirmTokenBinding) { super("ON_LEAVE_CONFIRMATION_REQUIRED"); }
}

function stale(): never {
  throw new ConflictException({ code: "ON_LEAVE_CONFIRMATION_STALE", message: "Atama teyidi geçersiz. Görevi yenileyin." });
}

/** TaskController POST/PUT. Teyidi Prisma'ya gönderme, ilk 409 için ancak işlem geri alındıktan sonra imza üret. */
export async function manualTaskWrite<T extends ManualInput, R>(
  confirmations: ConfirmationTokenService | undefined, tenantId: string, actorUserId: string, taskId: string | null,
  input: T, write: (body: Omit<T, "leaveConfirmation">) => Promise<R>,
): Promise<R> {
  const { leaveConfirmation: token, ...body } = input;
  if (token !== undefined && (!token || typeof token !== "string")) throw new BadRequestException("Geçersiz atama teyidi.");
  // CANCELLED → COMPLETED, kontrol gerekiyorsa yeniden açılıp AWAITING olur.
  // Kesin durum ve atama, kilitli satır üzerinden pendingLeaveUpdate içinde doğrulanır.
  if (token && !input.assigneeId && !(taskId && input.assigneeId === undefined &&
    (input.status === "PENDING" || input.status === "IN_PROGRESS" || input.status === "COMPLETED"))) stale();
  try {
    return await requests.run({
      tenantId, actorUserId, taskId, requestedTarget: input.assigneeId, bodyHash: stableJsonHash(body), token, confirmations,
    }, () => write(body));
  } catch (error) {
    if (!(error instanceof LeaveChallenge) || !confirmations) throw error;
    const { token: confirmation } = await confirmations.issue(error.binding);
    throw new ConflictException({
      code: "ON_LEAVE_CONFIRMATION_REQUIRED", message: "Bu kişi izinli. Yine de atamak istiyor musunuz?", confirmation,
    });
  }
}

/** Kişi, dosya veya görev kilidini beklerken izin başlayabilir ya da sona erebilir. */
export function assertAssignmentDay(at?: Date) {
  if (at && turkeyCalendarDate(at) !== turkeyToday()) {
    throw new ConflictException("Atama günü değişti. Güncel bilgileri yeniden yükleyin.");
  }
}

/** TaskAssignmentService.requireEligibleInTx. Kartlar ve hesaplar kilitli. PUT kararı görev kilidinden sonra verilir. */
export function manualAssignmentTarget(tx: Tx, tenantId: string, actorId: string, targetId: string, onLeave: boolean, at: Date) {
  const request = requests.getStore();
  if (!request || request.tenantId !== tenantId || request.actorUserId !== actorId) return;
  request.checkedAt = at;
  if (!onLeave) {
    if (request.token) stale();
    return;
  }
  if (request.requestedTarget !== targetId && !(request.taskId && request.requestedTarget === undefined)) stale();
  request.pending = { tx, targetId };
  return request;
}

/** TaskAssignmentService.updateLockedInTx. Olağan düzenlemede atananın aynen gönderilmesi yeni atama değildir. */
export function pendingLeaveUpdate(
  tx: Tx, task: Task, actorId: string, data: Prisma.TaskUncheckedUpdateInput,
) {
  const request = requests.getStore();
  if (!request) return;
  assertAssignmentDay(request.checkedAt);
  if (!request.pending) {
    if (request.token) stale();
    return;
  }
  const { tenantId, actorUserId, taskId, pending } = request;
  const targetId = data.assigneeId === undefined ? task.assigneeId : data.assigneeId;
  if (pending.tx !== tx || tenantId !== task.tenantId || actorUserId !== actorId || taskId !== task.id ||
      pending.targetId !== targetId) stale();
  const reopened = (task.status === "CANCELLED" || task.status === "COMPLETED")
    && (data.status === "PENDING" || data.status === "IN_PROGRESS");
  if (targetId !== task.assigneeId || reopened) return request;
  if (request.token) stale();
}

/** Aktör ve nesne erişimi doğrulandı. Dönemi kişi kilidinin altında yeniden oku, izin detaylarını aktarma. */
export async function confirmManualLeaveInTx(tx: Tx, request: ManualRequest, task?: Task) {
  const { pending, tenantId, actorUserId, taskId, confirmations, token } = request;
  if (!pending || pending.tx !== tx || taskId !== (task?.id ?? null)) stale();
  const { targetId } = pending;
  const card = { tenantId, userId: targetId, isActive: true };
  const period = await tx.personAbsence.findFirst({
    where: { tenantId, ...activeAbsenceAt(new Date()), AND: [{ OR: [{ lawyer: card }, { staffMember: card }] }] },
    select: { id: true, updatedAt: true, startsAt: true, endsAt: true, lawyerId: true, staffMemberId: true },
  });
  assertAssignmentDay(request.checkedAt);
  if (!period) stale();
  if (!confirmations?.isSecretConfigured()) throw new ServiceUnavailableException("Atama teyidi doğrulanamıyor.");
  const binding: ConfirmTokenBinding = {
    tenantId, actorUserId, actionCode: "TASK_ASSIGN_ON_LEAVE", surface: task ? "PUT" : "POST", targetRef: taskId ?? "NEW_TASK",
    payloadHash: stableJsonHash({
      request: request.bodyHash, targetId, taskVersion: task?.updatedAt.toISOString(), previousTarget: task?.assigneeId,
      absence: period.id, version: period.updatedAt.toISOString(), lawyer: period.lawyerId, staff: period.staffMemberId,
      start: period.startsAt.toISOString(), end: period.endsAt?.toISOString(),
    }),
  };
  if (!token) throw new LeaveChallenge(binding);
  const verified = confirmations.verify(token, binding);
  if (verified.result !== "VALID" || !verified.payload?.nonce) stale();
  // Tek kullanım anahtarı genel görev geçmişinde görünmez. Tüketim ve görev aynı işlemde geri alınır.
  const { nonce } = verified.payload;
  const { actionCode, surface, targetRef, payloadHash } = binding;
  const receipt = await tx.auditLog.createMany({
    data: [{
      id: stableJsonHash({ actionCode, tenantId, nonce }), tenantId, userId: actorUserId,
      action: "CONFIRM_TOKEN_CONSUMED", entityType: "GUIDED_OPEN_CONFIRM", entityId: targetRef,
      metadata: { nonce, actionCode, surface, targetRef, payloadHash, result: "CONSUMED" },
    }],
    skipDuplicates: true,
  });
  if (receipt.count !== 1) stale();
  request.confirmed = !task ? "CREATED" : task.assigneeId === targetId ? "REOPENED" : "ASSIGNEE_CHANGED";
}

/** userTaskHistoryRows. Ek satır üretmeden yalnız ilgili kullanıcı olayına bağla. */
export function confirmedLeaveEvent(tenantId: string, actorId: string, taskId: string) {
  const request = requests.getStore();
  assertAssignmentDay(request?.checkedAt);
  if (!request?.confirmed) return;
  if (request.tenantId !== tenantId || request.actorUserId !== actorId || (request.taskId && taskId !== request.taskId)) stale();
  return request.confirmed;
}
