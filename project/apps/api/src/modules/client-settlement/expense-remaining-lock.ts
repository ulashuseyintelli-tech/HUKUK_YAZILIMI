import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/**
 * ROLL-001 — computeExpenseRemaining üzerinde eşzamanlı APPLY yarışını önleyen advisory-lock key'i.
 *
 * ClientOffsetService (APPLY/REVERSAL) ve DispositionPostingService (reimbursement APPLY) AYNI kaynağı
 * (bir ExpenseRequest'in "remaining" değeri) okuyup yazıyor. Postgres pg_advisory_xact_lock(hashtext(key))
 * yalnız AYNI key string'i kullanan çağrılar arasında serialize eder — bu yüzden iki servis de BİREBİR aynı
 * string'i üretmeli (yeni/farklı bir namespace, ClientOffsetService'e de dokunulmadan cross-service race'i
 * ÇÖZMEZ). client-payout.service.ts'in kendi `payout:...` namespace'i KASITLI olarak AYRI (computeOutstanding/
 * CLIENT_PAYABLE farklı bir kaynak) — bununla KARIŞTIRILMAZ.
 *
 * Kapsam: client-scope (expenseRequestId-scope DEĞİL) — o client'ın tüm offset+reimbursement işlemleri
 * serialize olur. ClientOffsetService zaten bu ödünü veriyor (APPLY/REVERSAL çifti için); düşük-frekanslı
 * manuel finans operasyonu için kabul edilebilir.
 */
export function clientOffsetLockKey(tenantId: string, clientId: string, currency: string): string {
  return `client-offset:${tenantId}:${clientId}:${currency}`;
}

/**
 * Birden çok masraf talebinin ortak kalan kilitlerini TEK SIRAYLA (anahtar sırası) alır. Kilidi satır satır alan iki işlem, aynı iki
 * müvekkili ters sırada kilitleyip birbirini bekleyebilir (iki iptal; iptal ile kesinleştirme). Kilit beklenirken talebin müvekkili
 * değiştiyse tutulan kilit yanlıştır → 409. Bulunamayan talep burada sessizce atlanır; çağıran kendi kodlu reddini verir.
 *
 * <remarks>Çağrıldığı yerler: DispositionPostingService.recommend() ve post(), writeReimbursementReversals (tahsilat iptali).</remarks>
 */
export async function lockExpenseTargets(
  tx: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, targets: ReadonlyArray<{ expenseRequestId: string; currency: string }>,
): Promise<void> {
  if (targets.length === 0) return;
  const keys = async () => {
    const requests = await tx.expenseRequest.findMany({
      where: { id: { in: [...new Set(targets.map((target) => target.expenseRequestId))] }, tenantId: scope.tenantId, caseId: scope.caseId },
      select: { id: true, clientId: true },
    });
    const clientOf = new Map(requests.map((request) => [request.id, request.clientId]));
    return [...new Set(targets.flatMap(({ expenseRequestId, currency }) => {
      const clientId = clientOf.get(expenseRequestId);
      return clientId ? [clientOffsetLockKey(scope.tenantId, clientId, currency)] : [];
    }))].sort();
  };
  const locked = await keys();
  for (const key of locked) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  if ((await keys()).some((key) => !locked.includes(key))) {
    throw new ConflictException({ code: 'EXPENSE_REMAINING_LOCK_TARGET_CHANGED', message: 'Masraf talebinin müvekkili işlem sırasında değişti; işlemi yeniden deneyin' });
  }
}
