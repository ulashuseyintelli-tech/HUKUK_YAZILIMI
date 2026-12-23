import { HttpException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { availableRecipientIds, type CardType } from '../office-lifecycle/access-state';
import type { TaskAssignmentService } from '../task/task-assignment.service';
import { systemTaskHistoryRow, TASK_HISTORY_EVENT } from '../task/task-history';

type Responsible = { userId: string; role: string; cardType: CardType; cardId: string };

/** Dosya Sorumlusu (`Case.responsibleLawyer` ya da `responsibleStaff`): aynı bürodaki kartı ve kartına bağlı hesabı. */
async function caseResponsible(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<Responsible | null> {
  const rows = await tx.$queryRaw<Responsible[]>`
    SELECT u."id" AS "userId", u."role"::text AS "role",
      CASE WHEN l."id" IS NOT NULL THEN 'LAWYER' ELSE 'STAFF' END AS "cardType", COALESCE(l."id", s."id") AS "cardId"
    FROM "Case" c
    LEFT JOIN "Lawyer" l ON l."id" = c."responsibleLawyerId" AND l."tenantId" = c."tenantId"
    LEFT JOIN "StaffMember" s ON s."id" = c."responsibleStaffId" AND s."tenantId" = c."tenantId"
    JOIN "User" u ON u."id" = COALESCE(l."userId", s."userId") AND u."tenantId" = c."tenantId"
    WHERE c."id" = ${caseId} AND c."tenantId" = ${tenantId}`;
  return rows?.[0]?.cardId ? rows[0] : null;
}

/**
 * FINAL R03 F07 K7 — masraf takip görevinin atanacağı kişi: Dosya Sorumlusu. Sorumlu yoksa ya da atanamıyorsa `null` döner ve
 * görev havuza düşer (atanmamış, bekleyen görev; dağıtımı "Havuza ata" ile kullanıcı yapar). Hukuki sorumlu avukat (CaseLawyer)
 * Dosya Sorumlusunun yerine geçirilmez.
 *
 * Uygunluk ortak görev kurallarıdır, burada yeniden yazılmaz: kart / hesap / izin → `TaskAssignmentService.lockPeopleInTx`,
 * görünüm kapsamı → `candidateCanWrite`, süren ayrılış → `availableRecipientIds`. Uygunluk reddi işlemi düşürmez: gönderilmiş
 * e-postanın izi atama yüzünden kaybolmaz.
 *
 * Çağıran talep satırı kilidini tutar; bu adım aktörü ve sorumluyu BİRLİKTE kilitler. Bu yüzden aktörün, dosyanın ve görevin
 * kilitlerinden ÖNCE çağrılır (sıra: talep → kişiler → dosya → görev). Kilit beklenirken sorumlu değişmişse eski kişiye atanmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseNotificationService.sendExpenseRequest() → POST /expense-requests/:id/send-email ve açılış / aşama gönderimleri
 * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
 * </remarks>
 */
export async function lockExpenseTaskAssignee(
  tx: Prisma.TransactionClient, assignment: TaskAssignmentService,
  input: { tenantId: string; caseId: string; actorId: string | null },
): Promise<string | null> {
  const { tenantId, caseId, actorId } = input;
  const responsible = await caseResponsible(tx, tenantId, caseId);
  if (!responsible) return null;
  const { userId } = responsible;
  try {
    if (!(await assignment.lockPeopleInTx(tx, tenantId, actorId ?? userId, userId))) return null;
    const current = await caseResponsible(tx, tenantId, caseId);
    if (current?.userId !== userId || current.cardId !== responsible.cardId || current.role === 'VIEWER') return null;
    if ((await availableRecipientIds(tx, tenantId, current.cardType, [{ id: current.cardId }])).length === 0) return null;
    return (await assignment.candidateCanWrite(tx, tenantId, userId, { createdById: actorId, assigneeId: userId, caseId })) ? userId : null;
  } catch (error) {
    // Kural reddi (izin günü döndü, kapsam çözülemedi) → havuz. Veritabanı hatası işlemi zaten geçersiz kılar; yutulmaz.
    if (error instanceof HttpException) return null;
    throw error;
  }
}

/** Yeni açılan takip görevini kişiye atar ve atamayı görev geçmişine yazar (aynı işlem). Çağıranlar: yukarıdakiyle aynı. */
export async function assignExpenseTaskInTx(
  tx: Prisma.TransactionClient, tenantId: string, taskId: string, assigneeId: string, producer: string,
): Promise<void> {
  await tx.task.update({ where: { id: taskId, tenantId }, data: { assigneeId } });
  await tx.taskHistoryEvent.create({
    data: systemTaskHistoryRow({ tenantId, taskId, producer, change: { eventType: TASK_HISTORY_EVENT.ASSIGNEE_CHANGED, fromValue: null, toValue: assigneeId } }),
  });
}
