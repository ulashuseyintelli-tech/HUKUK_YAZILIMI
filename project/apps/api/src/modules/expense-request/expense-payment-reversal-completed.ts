import type { Prisma } from '@prisma/client';

/**
 * Y-55 — KESİNLEŞMİŞ ödeme ters kaydının tek tanımı: aynı büroda, REVERSAL türünde, tamamlanmış ve tamamlanma tarihi olan satır.
 * `ExpenseRequest.paidTotal`'ı (dolayısıyla ortak kalanı) düşüren tek komut bu satırı aynı işlemde yazar; bekleyen ya da
 * başarısız ters kayıt ödemeyi düşürmez, hiçbir ekranda ve ekstrede "geri alındı" sayılmaz.
 * Callers: ExpenseRequestService.cancel, ExpenseViewService.loadStatusExtras, ClientAccountingJournalSummaryReaderService,
 * ClientSettlementReadService.getClientAccountingMovements, ClientStatementService.collectClientLevel.
 */
export function completedExpensePaymentReversalWhere(tenantId: string) {
  return { tenantId, kind: 'REVERSAL', status: 'COMPLETED', completedAt: { not: null } } as const satisfies Prisma.ExpensePaymentReversalWhereInput;
}
