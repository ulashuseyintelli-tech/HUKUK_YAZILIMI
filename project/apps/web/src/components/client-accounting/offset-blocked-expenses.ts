import type { EligibleExpenseRequest, OffsetEligibility } from '@/lib/api/client-offset';

/** Ödenmemiş ama yeni mahsuba kapalı masraf ve sunucunun bildirdiği neden (arayüz kural ya da neden üretmez). */
export interface OffsetBlockedExpense extends EligibleExpenseRequest {
  blockedCode: string;
  blockedReason: string;
}

/**
 * F07 R03 K8 / K-EK-22 — uygunluk yanıtının `offsetBlockedExpenseRequests` alanı. Alanı bildirmeyen (eski) sunucuda boş liste
 * döner; bu durumda "kapalı masraf yok" İDDİA EDİLMEZ, ekran bugünkü metinleri gösterir.
 */
export function offsetBlockedExpenses(elig?: OffsetEligibility | null): OffsetBlockedExpense[] {
  const rows = (elig as { offsetBlockedExpenseRequests?: OffsetBlockedExpense[] } | null | undefined)?.offsetBlockedExpenseRequests;
  return Array.isArray(rows) ? rows : [];
}

/** Aynı nedenle kapalı masrafları bir araya getirir (sıra sunucudan gelen ilk görünüşe göredir). */
export function groupByReason(rows: OffsetBlockedExpense[]): Array<[reason: string, rows: OffsetBlockedExpense[]]> {
  const groups = new Map<string, OffsetBlockedExpense[]>();
  for (const row of rows) groups.set(row.blockedReason, [...(groups.get(row.blockedReason) ?? []), row]);
  return [...groups];
}
