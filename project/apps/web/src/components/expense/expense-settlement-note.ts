/**
 * FINAL R03 B02-EK-3 (= K-EK-05) — kalanı mahsup ya da masraf iadesiyle biten talebin ekran bilgisi (saf; istek atmaz).
 *
 * Kayıtlı durum değişmez ve rozeti belirlemeye devam eder; "ödendi" yalnız doğrudan ödenen tutar için yazılır. Kural sunucudaki
 * `isExpenseClosedByOffsetOrReimbursement` ile aynıdır: açık durum + ortak kalan 0 + ödenen toplamdan küçük. Kalan bilinmiyorsa
 * (eski yanıt) bilgi verilmez; ekran kalanı kendisi hesaplamaz.
 *
 * Kullanıldığı yer: `ExpenseRequestRow.tsx` (dosya ekranı satırı), `ExpensePaymentAction.tsx` (ödeme penceresi).
 */
const OPEN_STATUSES: readonly string[] = ["PENDING", "SENT", "REMINDED", "PARTIAL", "OVERDUE"];

export function expenseSettlementNote(
  row: { status?: string; totalAmount: number; paidAmount: number; remaining: number | null },
  money: (value: number) => string,
): string | null {
  const settled = Math.round(row.totalAmount * 100) - Math.round(row.paidAmount * 100);
  if (!OPEN_STATUSES.includes(row.status ?? "") || row.remaining === null || row.remaining > 0 || settled <= 0) return null;
  const closed = `${money(settled / 100)} mahsup / iade ile kapandı`;
  return `Kalan yok — ${row.paidAmount > 0 ? `${money(row.paidAmount)} ödendi, ` : ""}${closed}`;
}
