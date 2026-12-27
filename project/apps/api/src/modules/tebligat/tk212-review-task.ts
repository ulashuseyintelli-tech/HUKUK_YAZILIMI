import type { Prisma } from "@prisma/client";
import { diffTaskHistory, newTaskHistoryCorrelationId, systemTaskHistoryRow, systemTransition, taskHistoryUserAuthority, userTaskHistoryRows, withSystemCreation } from "../task/task-history";
import { CASE_ASSIGNMENT_COUNTED_ROLES } from "../lawyer/acting-lawyer-resolver.service";

/**
 * Muhtara bırakılan ve inceleme bekleyen ya da süresi hesaplanamayan (TERM; soru 27) tebligatın görevi (R06b S21 K7). Tebligat başına tek görev; `TebligatService.recordPttResult`
 * işleminde, tebligat satırı kilitliyken yazılır. Dosya görevi olduğu için geciktiğinde mevcut dosya görevi hatırlatmaları işler.
 */
const PRODUCER = "TK21_2_REVIEW";
const REASONS = { SEPARATE: "tereke / kamu kurumu", TK_21_1_DATE: "yapıştırma günü eksik", TK_21_2: "TK 21/2", TERM: null } as const;
type ReviewKind = keyof typeof REASONS;
const titleOf = (kind: ReviewKind) => (REASONS[kind] ? `Muhtara bırakılan tebligatı inceleyin (${REASONS[kind]})` : "Tebliğ süresi hesaplanamadı, mazbatayı inceleyin");
const keyOf = (tebligatId: string) => `TK21_2_REVIEW:${tebligatId}`;
const isOpen = (task: { status: string }) => task.status === "PENDING" || task.status === "IN_PROGRESS";

async function lockTask(tx: Prisma.TransactionClient, tenantId: string, tebligatId: string) {
  await tx.$queryRaw`SELECT id FROM "Task" WHERE "tenantId" = ${tenantId} AND "dedupeKey" = ${keyOf(tebligatId)} FOR UPDATE`;
  return tx.task.findFirst({ where: { tenantId, dedupeKey: keyOf(tebligatId) } });
}

/** Sorumlu avukat; yoksa dosyada görevli öteki avukat, o da yoksa yönetici. Hesabı kapalı ya da başka büronun kaydı seçilmez. */
async function reviewer(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<string | null> {
  const usable = { tenantId, isActive: true, user: { tenantId, isActive: true } } satisfies Prisma.LawyerWhereInput;
  const file = await tx.case.findFirst({
    where: { id: caseId, tenantId },
    select: {
      responsibleLawyerId: true,
      lawyers: { where: { lawyer: usable }, orderBy: { id: "asc" }, select: { role: true, isResponsible: true, lawyer: { select: { userId: true, lawyerRank: true } } } },
    },
  });
  const responsible = file?.responsibleLawyerId ? await tx.lawyer.findFirst({ where: { id: file.responsibleLawyerId, ...usable }, select: { userId: true } }) : null;
  if (responsible?.userId) return responsible.userId;
  const lawyers = (file?.lawyers ?? []).filter((row) => row.lawyer.lawyerRank !== "INTERN" && row.role !== "INTERN");
  const other = lawyers.find((row) => row.isResponsible) ?? lawyers.find((row) => CASE_ASSIGNMENT_COUNTED_ROLES.has(row.role)) ?? lawyers[0];
  if (other?.lawyer.userId) return other.lawyer.userId;
  return (await tx.user.findFirst({ where: { tenantId, role: "ADMIN", isActive: true }, orderBy: { createdAt: "asc" }, select: { id: true } }))?.id ?? null;
}

/** Görevi açar; açıksa yalnız açıklaması yenilenir, kapatılmışsa yeniden açılır. */
export async function openTk212ReviewTask(tx: Prisma.TransactionClient, input: { tenantId: string; caseId: string; tebligatId: string; kind: ReviewKind; description: string }) {
  const { tenantId, caseId, tebligatId, kind, description } = input;
  const task = await lockTask(tx, tenantId, tebligatId);
  if (task && isOpen(task)) return void (await tx.task.update({ where: { id: task.id, tenantId }, data: { description } }));
  const assigneeId = await reviewer(tx, tenantId, caseId);
  const dueDate = new Date(); // aynı gün; tahmini bir son gün vade diye yazılmaz (soru 27)
  if (!task) {
    await tx.task.create({
      data: withSystemCreation({ tenantId, caseId, title: titleOf(kind), description, status: "PENDING", priority: "URGENT", dedupeKey: keyOf(tebligatId), dueDate, assigneeId }, PRODUCER),
    });
    return;
  }
  const next = { status: "PENDING" as const, dueDate, assigneeId };
  await tx.task.update({
    where: { id: task.id, tenantId, status: task.status },
    data: { ...next, description, completedAt: null, completedByUserId: null, resolutionType: null },
  });
  const correlationId = newTaskHistoryCorrelationId();
  await tx.taskHistoryEvent.createMany({
    data: diffTaskHistory(task, { ...task, ...next }).map((change) => systemTaskHistoryRow({ tenantId, taskId: task.id, producer: PRODUCER, change, correlationId })),
  });
}

/** Sonuç kesin yazıldı ya da başka sonuç girildi: inceleme görevi kalmaz. `userId`: incelemeyi muhatap kararıyla kapatan avukat (soru 26/A). */
export async function closeTk212ReviewTask(tx: Prisma.TransactionClient, tenantId: string, tebligatId: string, userId?: string) {
  const task = await lockTask(tx, tenantId, tebligatId);
  if (!task || !isOpen(task)) return;
  if (userId) {
    const actor = await tx.user.findFirstOrThrow({ where: { id: userId, tenantId }, select: { id: true, role: true } });
    await tx.task.update({
      where: { id: task.id, tenantId, status: task.status },
      data: { status: "COMPLETED", completedAt: new Date(), resolutionType: "MANUAL", completedByUserId: userId },
    });
    await tx.taskHistoryEvent.createMany({
      data: userTaskHistoryRows({
        tenantId, taskId: task.id, actor, authoritySource: taskHistoryUserAuthority(actor, task), correlationId: newTaskHistoryCorrelationId(),
        changes: diffTaskHistory(task, { ...task, status: "COMPLETED" }),
      }),
    });
    return;
  }
  await tx.task.update({
    where: { id: task.id, tenantId, status: task.status },
    data: { status: "COMPLETED", completedAt: new Date(), resolutionType: "AUTO_SYSTEM", completedByUserId: null, historyEvents: systemTransition(task, PRODUCER, "COMPLETED") },
  });
}
