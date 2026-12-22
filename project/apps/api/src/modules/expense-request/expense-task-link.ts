import type { Prisma } from '@prisma/client';

/**
 * F07 R03 PR-2 (§3.5) — masraf talebi ↔ görev bağı: üretici anahtarı (`Task.dedupeKey`).
 *
 * Gecikme görevi anahtarı `EXPENSE_OVERDUE:<talep>:<sıra>` biçimindedir. `Task.dedupeKey` bütün görevlerde tekildir
 * (yalnız açık görevlerde değil); sıra numarası, görev kapandıktan sonra yeniden uygun hale gelen talebe YENİ görev
 * açılabilmesini sağlar (eski görev yeniden açılmaz). Aynı talep için en fazla bir AÇIK gecikme görevi bulunur; bunu
 * çağıran, talep satırı kilidi altında `openExpenseOverdueTaskWhere` ile denetler.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
 * </remarks>
 */
const EXPENSE_OVERDUE_TASK_KEY = 'EXPENSE_OVERDUE';

/** Açık görev durumları. "Kontrolde" (IN_PROGRESS + reviewStatus AWAITING) görev de açıktır. */
export const EXPENSE_OVERDUE_OPEN_TASK_STATUSES = ['PENDING', 'IN_PROGRESS'] as const;

export function expenseOverdueTaskKeyPrefix(requestId: string): string {
  return `${EXPENSE_OVERDUE_TASK_KEY}:${requestId}:`;
}

export function expenseOverdueTaskKey(requestId: string, sequence: number): string {
  return `${expenseOverdueTaskKeyPrefix(requestId)}${sequence}`;
}

/** Sıradaki numara: bu talebin önekini taşıyan en büyük numara + 1. Önek dışı / bozuk anahtar sayılmaz. */
export function nextExpenseOverdueTaskSequence(requestId: string, existingKeys: ReadonlyArray<string | null | undefined>): number {
  const prefix = expenseOverdueTaskKeyPrefix(requestId);
  let highest = 0;
  for (const key of existingKeys) {
    if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(suffix)) continue;
    highest = Math.max(highest, Number(suffix));
  }
  return highest + 1;
}

/**
 * Talebin AÇIK gecikme görevi: anahtarı bu talebin önekini taşıyan görev ya da — anahtar öncesi düzenden kalan —
 * talebe `taskId` ile bağlı görev. Büro ve dosya süzgeci her zaman uygulanır; `NOT` süzgeci kullanılmaz.
 */
export function openExpenseOverdueTaskWhere(
  tenantId: string,
  request: { id: string; caseId: string; taskId?: string | null },
): Prisma.TaskWhereInput & { OR: Prisma.TaskWhereInput[] } {
  return {
    tenantId,
    caseId: request.caseId,
    status: { in: [...EXPENSE_OVERDUE_OPEN_TASK_STATUSES] },
    OR: [{ dedupeKey: { startsWith: expenseOverdueTaskKeyPrefix(request.id) } }, ...(request.taskId ? [{ id: request.taskId }] : [])],
  };
}
