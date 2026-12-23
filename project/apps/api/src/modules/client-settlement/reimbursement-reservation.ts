import { Prisma } from '@prisma/client';

/** Finansal etkisi henüz doğmamış ama satırları yazılmış dağıtım durumları (öneri bekliyor / onaylandı, post edilmedi). */
const OPEN_DISPOSITION_STATUSES = ['DISTRIBUTION_RECOMMENDED', 'DISTRIBUTION_APPROVED'] as const;

/**
 * F06 R03 PR-4 — bir masraf talebine, henüz post EDİLMEMİŞ açık dağıtımların (önerilmiş / onaylanmış) iade satırlarıyla
 * ayrılmış tutar. `computeExpenseRemaining` yalnız post anında yazılan uygulama kayıtlarını düşer; bu ayrılan tutar
 * düşülmezse iki dağıtım aynı kalanı ayrı ayrı önerip onaylatabilir ve ikincisi post'ta reddedilip onaylı durumda takılır.
 * Öneri kararı bunu ortak kilit altında okur (Y-56); seçici ve ekran kilitsiz okur. Kesinleşme kararı post() içinde advisory kilit altındaki gerçek kalandır.
 * Callers: DispositionPostingService.assertReimbursementTargetsBindable, ExpenseRequestService.listReimbursableExpensesForCase.
 */
export async function sumOpenReimbursementReservations(
  db: Pick<Prisma.TransactionClient, 'collectionDispositionLine'>,
  tenantId: string,
  expenseRequestIds: string[],
  excludeDispositionId?: string,
): Promise<Map<string, Prisma.Decimal>> {
  const reserved = new Map<string, Prisma.Decimal>();
  if (expenseRequestIds.length === 0) return reserved;
  const rows = await db.collectionDispositionLine.groupBy({
    by: ['expenseRequestId'],
    where: {
      expenseRequestId: { in: expenseRequestIds },
      disposition: {
        tenantId,
        status: { in: [...OPEN_DISPOSITION_STATUSES] },
        ...(excludeDispositionId ? { id: { not: excludeDispositionId } } : {}),
      },
    },
    _sum: { amount: true },
  });
  for (const row of rows) {
    if (row.expenseRequestId) reserved.set(row.expenseRequestId, row._sum.amount ?? new Prisma.Decimal(0));
  }
  return reserved;
}
