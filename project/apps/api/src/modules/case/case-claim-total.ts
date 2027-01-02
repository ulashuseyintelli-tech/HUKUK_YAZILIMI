import { Prisma } from '@prisma/client';
import { DUE_OVERLAY_EXCLUDED_ITEM_STATUSES } from './due-canonical-overlay';

export interface CaseClaimSummary {
  /** Dosyanın para biriminde tek toplam; kalemlerden biri başka para birimindeyse `null` (tek sayı yazılmaz). */
  totalClaim: number | null;
  /** Para birimi başına talep edilen alacak. */
  claimTotals: Array<{ currency: string; total: number }>;
}

export interface CaseClaimSummaryRow {
  id: string;
  currency: string | null;
  principalAmount: unknown;
}

/**
 * Dosya listesinin ve müvekkilin dosyalarının TEK alacak ölçüsü: talep edilen kalem tutarları. İptal ve feragat edilmiş
 * kalem hesap motorundaki gibi sayılmaz; para birimleri birleştirilmez ve çevrilmez. Hiç kalemi olmayan eski dosyada
 * asıl alacak alanı okunur. İşleyen faiz ve tahsilat bu tutarda yoktur; borç hesap motorundan okunur.
 *
 * @remarks Çağrıldığı yerler:
 *  - CaseService.findAll → GET /cases
 *  - ClientCasesReadService.listClientCases → GET /clients/:clientId/cases
 */
export async function loadCaseClaimSummaries(
  db: Pick<Prisma.TransactionClient, 'claimItem'>,
  tenantId: string,
  rows: readonly CaseClaimSummaryRow[],
): Promise<(row: CaseClaimSummaryRow) => CaseClaimSummary> {
  const groups = rows.length === 0 ? [] : await db.claimItem.groupBy({
    by: ['caseId', 'currency', 'status'],
    where: { tenantId, caseId: { in: rows.map((row) => row.id) } },
    _sum: { demandedAmount: true },
  });
  const excluded: readonly string[] = DUE_OVERLAY_EXCLUDED_ITEM_STATUSES;
  return (row) => {
    const caseCurrency = row.currency || 'TRY';
    const own = groups.filter((group) => group.caseId === row.id);
    const totals = new Map<string, Prisma.Decimal>();
    if (own.length === 0) totals.set(caseCurrency, new Prisma.Decimal(String(row.principalAmount ?? 0)));
    for (const group of own) {
      if (excluded.includes(group.status)) continue;
      const currency = group.currency || caseCurrency;
      totals.set(currency, (totals.get(currency) ?? new Prisma.Decimal(0)).plus(group._sum.demandedAmount ?? 0));
    }
    const claimTotals = [...totals].map(([currency, total]) => ({ currency, total: total.toNumber() })).sort((a, b) => (a.currency < b.currency ? -1 : 1));
    const single = claimTotals.every((line) => line.currency === caseCurrency);
    return { totalClaim: single ? claimTotals[0]?.total ?? 0 : null, claimTotals };
  };
}
