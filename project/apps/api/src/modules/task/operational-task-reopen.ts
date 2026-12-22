import { NotFoundException } from "@nestjs/common";
import type { AuditService } from "../audit/audit.service";
import type { Prisma, Task } from "@prisma/client";
import {
  diffTaskHistory, newTaskHistoryCorrelationId, systemTaskHistoryRow,
  TASK_HISTORY_AUTHORITY, TASK_HISTORY_PRODUCER_CLIENT_CONTACT,
} from "./task-history";

/**
 * Müvekkil iletişim, borçlu bilgi ve saha teyidi üreticileri.
 * Satır yoksa da aynı ana kayıttan ikinci üretimi beklet. Manuel güncellemenin
 * bitmesini beklemeden okunan durum, vade veya önceki kapanış atfı kullanılamaz.
 */
export async function lockProducerTask(
  tx: Prisma.TransactionClient, tenantId: string, dedupeKey: string,
  owner: { clientId: string } | { debtorId: string },
) {
  const parent = "clientId" in owner
    ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Client" WHERE "tenantId" = ${tenantId} AND id = ${owner.clientId} FOR UPDATE`
    : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Debtor" WHERE "tenantId" = ${tenantId} AND id = ${owner.debtorId} FOR UPDATE`;
  if (parent.length !== 1) throw new NotFoundException("Görev sahibi bulunamadı.");
  if ("clientId" in owner) {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE "tenantId" = ${tenantId}
      AND "dedupeKey" = ${dedupeKey} AND "clientId" = ${owner.clientId} FOR UPDATE`;
  } else {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE "tenantId" = ${tenantId}
      AND "dedupeKey" = ${dedupeKey} AND "debtorId" = ${owner.debtorId} FOR UPDATE`;
  }
  return tx.task.findUnique({ where: { tenantId, dedupeKey, ...owner } });
}

type Producer = typeof TASK_HISTORY_PRODUCER_CLIENT_CONTACT | "DEBTOR_INFO" | "DEBTOR_INTELLIGENCE";

/**
 * Çağrıldığı yerler: ClientService.syncContactFollowUpTask, DebtorService.syncDebtorTask ve syncIntelligenceTaskSafe.
 * Sistemce yeniden doğan iş önceki atamayı devralmaz. Durum, sürüm ve atama eşleşmezse
 * koşullu UPDATE başarısız olur. Daha yeni atama, kapanış ve geçmiş korunur.
 */
export async function reopenOperationalTask(
  tx: Prisma.TransactionClient, audit: AuditService, task: Task, producer: Producer, dueDate: Date,
  fields: { description: string; missingFields: string[] } | { addressId?: string },
) {
  const { tenantId, id, status, assigneeId } = task;
  if (status !== "CANCELLED" && status !== "COMPLETED") throw new Error("Task is not closed");
  await tx.task.update({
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

  const changes = diffTaskHistory(task, { ...task, status: "PENDING", dueDate, assigneeId: null });
  const correlationId = newTaskHistoryCorrelationId();
  const rows = changes.map(change => systemTaskHistoryRow({ tenantId, taskId: id, producer, change, correlationId }));
  await tx.taskHistoryEvent.createMany({ data: rows });
  await audit.logInTransaction(tx, {
    tenantId, action: "TASK_UPDATED", entityType: "TASK", entityId: id, actorType: "SYSTEM",
    reasonCode: "SYSTEM_REOPEN", decisionResult: "SUCCESS", correlationId,
    description: "Sistem görevi atanmamış olarak yeniden açıldı.",
    oldValues: { status, assigneeId, ...(assigneeId && { ASSIGNEE_CHANGED: assigneeId }) },
    newValues: { status: "PENDING", assigneeId: null, ...(assigneeId && { ASSIGNEE_CHANGED: null }) },
    metadata: { producer, authoritySource: TASK_HISTORY_AUTHORITY.SYSTEM_PRODUCER, historyEvents: changes.map(c => c.eventType) },
  });
}
