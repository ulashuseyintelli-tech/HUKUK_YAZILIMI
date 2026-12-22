/**
 * F07 R03 PR-2 (§3.5) — "gerçekten gönderilmiş" kanıtı. SALT OKUMA.
 *
 * Gönderim yolu (ExpenseNotificationService.sendExpenseRequest) kalıcı teslimde talebe bildirim kimliğini yazar; bildirim
 * satırı SENT durumundadır ve anahtarı `EXPENSE_REQUEST:ExpenseRequest:<talep>:<kova>` biçimindedir. Kanıt bu üçünün
 * birlikte bulunmasıdır: talebin durum alanı (SENT / REMINDED) tek başına kanıt DEĞİLDİR; PENDING / FAILED bildirim,
 * başka büronun ya da başka talebin bildirimi ve hatırlatma bildirimi kanıt sayılmaz. İç gönderim onayı burada aranmaz
 * (onay sözleşmesi F05'e aittir: ExpenseSendApprovalService).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
 * </remarks>
 */
export interface ExpenseSendEvidenceReader {
  clientNotification: {
    findFirst(args: {
      where: { id: string; tenantId: string; status: 'SENT'; dedupeKey: { startsWith: string } };
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
}

/** Masraf talebi gönderim bildirimlerinin anahtar öneki (dağıtıcının ürettiği biçim). */
export function expenseSendDedupeKeyPrefix(requestId: string): string {
  return `EXPENSE_REQUEST:ExpenseRequest:${requestId}:`;
}

export async function hasRecordedExpenseSend(
  db: ExpenseSendEvidenceReader,
  tenantId: string,
  request: { id: string; notificationId?: string | null },
): Promise<boolean> {
  if (!request.notificationId) return false;
  const delivered = await db.clientNotification.findFirst({
    where: { id: request.notificationId, tenantId, status: 'SENT', dedupeKey: { startsWith: expenseSendDedupeKeyPrefix(request.id) } },
    select: { id: true },
  });
  return delivered !== null;
}
