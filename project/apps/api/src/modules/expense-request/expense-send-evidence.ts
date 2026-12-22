/**
 * F07 R03 PR-2 (§3.5) — "gerçekten gönderilmiş" kanıtı. SALT OKUMA.
 *
 * Kanıt, dağıtıcının kalıcı teslimde bıraktığı izdir: aynı büroda, SENT durumunda, anahtarı
 * `EXPENSE_REQUEST:ExpenseRequest:<talep>:<kova>` biçiminde olan bildirim satırı. Talebin durum alanı (SENT / REMINDED)
 * tek başına kanıt DEĞİLDİR; PENDING / FAILED bildirim, başka büronun ya da başka talebin bildirimi ve hatırlatma
 * bildirimi kanıt sayılmaz.
 *
 * Talepteki `notificationId` alanı kanıt için ARANMAZ: gönderim yolu bu alanı yalnız talep ödenmemiş / iptal edilmemişken
 * yazar (önce kısmi ödenip sonra gönderilen talepte e-posta gider ama alan boş kalır) ve alan, yazılmaya başlamadan önce
 * gönderilmiş taleplerde de boştur. İç gönderim onayı burada aranmaz (onay sözleşmesi F05'e aittir:
 * ExpenseSendApprovalService). Bildirim satırı bırakmayan daha eski gönderimler (yalnız EMAIL_SENT denetim kaydı) bu
 * okuyucuda kanıt sayılmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
 * </remarks>
 */
export interface ExpenseSendEvidenceReader {
  clientNotification: {
    findFirst(args: {
      where: { tenantId: string; status: 'SENT'; dedupeKey: { startsWith: string } };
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
  request: { id: string },
): Promise<boolean> {
  const delivered = await db.clientNotification.findFirst({
    where: { tenantId, status: 'SENT', dedupeKey: { startsWith: expenseSendDedupeKeyPrefix(request.id) } },
    select: { id: true },
  });
  return delivered !== null;
}
