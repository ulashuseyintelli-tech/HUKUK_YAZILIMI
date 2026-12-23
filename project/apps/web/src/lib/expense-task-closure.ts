/**
 * FINAL R03 F07 EK-10 — sistemin kapattığı masraf görevinin nedeni. Kod sunucudan gelir (`GET /tasks` → `closureReason`: görev
 * geçmişindeki son kapanışın üreticisi); kullanıcının kapattığı ya da iptal ettiği görevde ve tanınmayan kodda metin yoktur.
 *
 * Kullanıldığı yer: `app/(dashboard)/tasks/page.tsx` (görev kartı, durum etiketinin yanı).
 */
const LABELS: ReadonlyMap<string, string> = new Map([
  ["EXPENSE_CANCEL", "Masraf talebi iptal edildiği için kapandı"],
  ["EXPENSE_PAYMENT", "Ödeme alındığı için kapandı"],
  ["EXPENSE_EMAIL_SENT", "E-posta gönderildiği için kapandı"],
  ["EXPENSE_OFFSET", "Kalan mahsupla bittiği için kapandı"],
  ["EXPENSE_REIMBURSEMENT", "Kalan masraf iadesiyle bittiği için kapandı"],
  ["EXPENSE_PAYMENT_REVERSAL", "Ödeme ters kaydı sonrasında kapandı"],
  ["EXPENSE_OFFSET_REVERSAL", "Mahsup ters kaydı sonrasında kapandı"],
  ["EXPENSE_REIMBURSEMENT_REVERSAL", "Masraf iadesi ters kaydı sonrasında kapandı"],
]);

export function expenseTaskClosureText(task: { status: string; closureReason?: string | null }): string | null {
  return task.status === "COMPLETED" ? LABELS.get(task.closureReason ?? "") ?? null : null;
}
