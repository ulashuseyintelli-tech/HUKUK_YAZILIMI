import type { Prisma } from '@prisma/client';
import type { ExpenseSendApprovalService } from '../client-notification/expense-send-approval.service';
import { lockExpenseRequest } from './expense-request-lock';

/**
 * F07 K11 — kalanı mahsup ya da masraf iadesiyle biten talebin bekleyen gönderim / hatırlatma onaylarını, kalanı bitiren
 * işlemin içinde kapatır (ödeme ve iptalle aynı yöntem: `closeOpenApprovals`). Kalan bitmediyse sorgu yapılmaz.
 *
 * Çağıran ortak kalan kilidini tutar; talep satırı burada (görev adımından sonra yeniden) kilitlenir. Ters kayıt kapanan onayı
 * yeniden AÇMAZ: onaylanmamış içerik gönderilmez, yeni gönderim yeni onay ister.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientOffsetService.createOffset() → POST /client-offsets
 * - DispositionPostingService.post() → POST /collection-dispositions/:id/post
 * </remarks>
 */
export async function closeSettledExpenseApprovals(
  tx: Prisma.TransactionClient, sendApproval: ExpenseSendApprovalService | undefined,
  tenantId: string, userId: string, expenseRequestId: string, remainingAfter: Prisma.Decimal,
): Promise<void> {
  if (!sendApproval || remainingAfter.gt(0)) return;
  await lockExpenseRequest(tx, tenantId, expenseRequestId);
  await sendApproval.closeOpenApprovals(tx, tenantId, userId, expenseRequestId);
}
