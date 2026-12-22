import type { PrismaClient, Task } from "@prisma/client";
import {
  diffTaskHistory, newTaskHistoryCorrelationId, systemTaskHistoryRow,
  TASK_HISTORY_AUTHORITY, TASK_HISTORY_EVENT, TASK_HISTORY_PRODUCER_CLIENT_CONTACT,
} from "./task-history";

type Producer = typeof TASK_HISTORY_PRODUCER_CLIENT_CONTACT | "DEBTOR_INFO" | "DEBTOR_INTELLIGENCE";

/**
 * Çağrıldığı yerler: ClientService.syncContactFollowUpTask, DebtorService.syncDebtorTask ve syncIntelligenceTaskSafe.
 * Sistemce yeniden doğan iş önceki atamayı devralmaz. Durum, sürüm ve atama eşleşmezse
 * koşullu UPDATE başarısız olur. Daha yeni atama, kapanış ve geçmiş korunur.
 */
export async function reopenOperationalTask(
  db: PrismaClient, task: Task, producer: Producer, dueDate: Date,
  fields: { description: string; missingFields: string[] } | { addressId?: string },
) {
  const { tenantId, id, status, assigneeId } = task;
  if (status !== "CANCELLED" && status !== "COMPLETED") throw new Error("Task is not closed");
  const update = db.task.update({
    where: {
      id, tenantId, status, assigneeId, updatedAt: task.updatedAt,
      clientId: task.clientId, debtorId: task.debtorId, caseId: task.caseId, addressId: task.addressId,
      taskCategory: "OPERATIONAL_COMPLETENESS", AND: [{ dedupeKey: task.dedupeKey }],
      reviewStatus: task.reviewStatus, reviewSubmittedByUserId: task.reviewSubmittedByUserId,
      completedAt: task.completedAt, completedByUserId: task.completedByUserId, resolutionType: task.resolutionType,
      ...(assigneeId && { assignee: { tenantId } }),
    },
    data: {
      ...fields, status: "PENDING", assigneeId: null, completedAt: null, completedByUserId: null,
      resolutionType: null, dueDate, escalationLevel: "STAFF", nextFollowUpAt: dueDate,
    },
  });

  // F03-A2 kapsamını koru. Borçlu üreticilerinde sadece F04 atama değişikliği izlenir.
  const changes = diffTaskHistory(task, { ...task, status: "PENDING", dueDate, assigneeId: null })
    .filter(change => producer === TASK_HISTORY_PRODUCER_CLIENT_CONTACT || change.eventType === TASK_HISTORY_EVENT.ASSIGNEE_CHANGED);
  if (!changes.length) {
    await update;
    return;
  }
  const correlationId = newTaskHistoryCorrelationId();
  const rows = changes.map(change => systemTaskHistoryRow({ tenantId, taskId: id, producer, change, correlationId }));
  await db.$transaction([
    update,
    db.taskHistoryEvent.createMany({ data: rows }),
    ...(assigneeId ? [db.auditLog.create({ data: {
      tenantId, action: "TASK_UPDATED", entityType: "TASK", entityId: id, actorType: "SYSTEM",
      reasonCode: "SYSTEM_REOPEN", decisionResult: "SUCCESS", correlationId,
      oldValues: { ASSIGNEE_CHANGED: assigneeId }, newValues: { ASSIGNEE_CHANGED: null },
      metadata: { producer, authoritySource: TASK_HISTORY_AUTHORITY.SYSTEM_PRODUCER, historyEvents: changes.map(c => c.eventType) },
    } })] : []),
  ]);
}
