import type { OffsetBlockedExpenseRequest as OffsetBlockedExpense, OffsetEligibility } from '@/lib/api/client-offset';

export type { OffsetBlockedExpense };

/**
 * F07 R03 K8 / K-EK-22 — uygunluk yanıtının `offsetBlockedExpenseRequests` alanı. Alanı bildirmeyen (eski) sunucuda boş liste
 * döner; bu durumda "kapalı masraf yok" İDDİA EDİLMEZ, ekran bugünkü metinleri gösterir.
 */
export function offsetBlockedExpenses(elig?: OffsetEligibility | null): OffsetBlockedExpense[] {
  const rows = elig?.offsetBlockedExpenseRequests;
  return Array.isArray(rows) ? rows : [];
}

/** Aynı nedenle kapalı masrafları bir araya getirir (sıra sunucudan gelen ilk görünüşe göredir). */
export function groupByReason(rows: OffsetBlockedExpense[]): Array<[reason: string, rows: OffsetBlockedExpense[]]> {
  const groups = new Map<string, OffsetBlockedExpense[]>();
  for (const row of rows) groups.set(row.blockedReason, [...(groups.get(row.blockedReason) ?? []), row]);
  return [...groups];
}
