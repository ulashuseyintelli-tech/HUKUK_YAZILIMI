/**
 * F07 R03 PR-5 — dosya ekranı masraf talebi satırı: durum rozeti, vade göstergesi, son gönderim sonucu, hatırlatma ve
 * tutar metinleri (saf; istek atmaz).
 *
 * Kurallar:
 * - Rozet talebin KAYITLI durumudur. Sekiz durumun her biri ayrı yazılır; tanınmayan değer "Bekliyor" sayılmaz, nötr
 *   rozette ham değeriyle gösterilir. Eski `RECEIVED` kaydı ödeme sayılmaz: nötr "Eski alındı kaydı".
 * - "Vadesi geçti" işareti yalnız sunucunun okuma anında verdiği `pastDue` alanından gelir; ekran vadeyi kendi
 *   saatiyle hesaplamaz ve rozeti değiştirmez.
 * - Son gönderim sonucu ödeme durumundan AYRI bir bilgidir (ayrı satır).
 * - Tutar talebin KENDİ para birimiyle yazılır; farklı para birimleri tek toplamda birleştirilmez.
 *
 * Kullanıldığı yer: `components/expense/ExpenseRequestRow.tsx`, `components/case-detail/OperationDeck.tsx` (kart toplamı).
 */
import { recordCurrencyCode, recordCurrencySuffix } from "./record-currency-display";

export type ExpenseBadgeTone = "neutral" | "pending" | "info" | "warning" | "danger" | "success";

export interface ExpenseStatusBadge {
  label: string;
  tone: ExpenseBadgeTone;
  /** Rozet sınıfları. */
  className: string;
  /** Durum tabloda var mı (false: ham değer gösterilir). */
  known: boolean;
}

const TONE_CLASS: Record<ExpenseBadgeTone, string> = {
  neutral: "bg-slate-100 text-slate-600 border border-slate-300",
  pending: "bg-slate-100 text-slate-600",
  info: "bg-blue-100 text-blue-700",
  warning: "bg-amber-100 text-amber-700",
  danger: "bg-red-100 text-red-700",
  success: "bg-emerald-100 text-emerald-700",
};

const BADGES: Record<string, { label: string; tone: ExpenseBadgeTone }> = {
  PENDING: { label: "Bekliyor", tone: "pending" },
  SENT: { label: "Gönderildi", tone: "info" },
  REMINDED: { label: "Hatırlatıldı", tone: "info" },
  OVERDUE: { label: "Gecikmiş", tone: "danger" },
  PARTIAL: { label: "Kısmi", tone: "warning" },
  LAWYER_PAID: { label: "Avukat karşıladı", tone: "success" },
  PAID: { label: "Ödendi", tone: "success" },
  CANCELLED: { label: "İptal", tone: "neutral" },
  // Eski durum değeri: yeni akış bu değeri yazmaz; ödeme kanıtı değildir.
  RECEIVED: { label: "Eski alındı kaydı", tone: "neutral" },
};

export const EXPENSE_UNKNOWN_STATUS_TEXT = "Durum bilinmiyor";

export function expenseStatusBadge(status: string | null | undefined): ExpenseStatusBadge {
  const key = typeof status === "string" ? status.trim() : "";
  const entry = Object.hasOwn(BADGES, key) ? BADGES[key] : null;
  if (entry) return { ...entry, className: TONE_CLASS[entry.tone], known: true };
  return { label: key || EXPENSE_UNKNOWN_STATUS_TEXT, tone: "neutral", className: TONE_CLASS.neutral, known: false };
}

export const EXPENSE_PAST_DUE_TEXT = "Vadesi geçti";

/**
 * FINAL R03 F07 EK-3 — kayıtlı durumu "Gecikmiş" olan ama vadesi bulunmayan (eski) talebin notu. Rozet ve kayıt değişmez.
 * `dueDate === undefined`: sunucu alanı göndermedi (eski yanıt); bilinmeyen vade "yok" diye yazılmaz.
 */
export const EXPENSE_NO_DUE_DATE_TEXT = "vade tanımlı değil";

export function expenseOverdueWithoutDueDate(row: { dueDate?: string | null }, shownStatus: string | null | undefined): boolean {
  return shownStatus === "OVERDUE" && row.dueDate === null;
}

/** Vade işareti: yalnız sunucunun `pastDue === true` yanıtı. Ekranda iptali doğrulanmış satır işaret taşımaz. */
export function expenseRowPastDue(row: { pastDue?: boolean | null; dueDate?: string | null }, shownStatus: string | null | undefined): boolean {
  return row.pastDue === true && shownStatus !== "CANCELLED";
}

/** FINAL R03 F07 EK-4 — müvekkile gönderildiğinin kanıtı olmayan talepte vade geçmesi "müvekkil gecikti" diye okunmaz. */
export const EXPENSE_PAST_DUE_NOT_SENT_TEXT = "Gönderilmedi; vadesi geçti";
export const EXPENSE_PAST_DUE_UNCONFIRMED_TEXT = "Gönderim doğrulanmadı; vadesi geçti";

/**
 * Vade işaretinin metni. Ayrı metin yalnız sunucu `hasSendEvidence === false` dediğinde yazılır (alanı taşımayan eski yanıtta
 * bugünkü metin). Son denemenin sonucu belirsizse "gönderilmedi" diye kesinleştirilmez; son deneme gönderilmişse
 * (bildirim izi bırakmayan eski gönderim) bugünkü metin kalır.
 */
export function expensePastDueText(row: { hasSendEvidence?: boolean; lastEmailAttempt?: ExpenseLastEmailAttempt | null; auditInfoUnavailable?: boolean }): string {
  // Deneme bilgisi okunamıyorsa "gönderilmedi" denmez (FINAL R03 Y-38).
  if (row.auditInfoUnavailable === true) return EXPENSE_PAST_DUE_TEXT;
  if (row.hasSendEvidence !== false || row.lastEmailAttempt?.result === "SENT") return EXPENSE_PAST_DUE_TEXT;
  return row.lastEmailAttempt?.result === "UNCERTAIN" ? EXPENSE_PAST_DUE_UNCONFIRMED_TEXT : EXPENSE_PAST_DUE_NOT_SENT_TEXT;
}

export interface ExpenseLastEmailAttempt {
  result: "SENT" | "NOT_SENT" | "UNCERTAIN";
  at: string;
  reasonCode?: string;
  message?: string;
  requiredInfo?: readonly string[];
}

const dateText = (value: string | null | undefined): string => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString("tr-TR") : "tarih okunamadı";
};

/** FINAL R03 Y-38 — kısıtlı kurulumda sunucu bu iki bilgiyi okuyamaz; ekran "kayıt yok" / "geri alma yok" yerine bunu yazar. */
export const EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT = "Gönderim denemesi ve ödeme geri alma bilgisi bu kurulumda okunamıyor.";

export const EXPENSE_NO_SEND_RECORD_TEXT = "Gönderim kaydı yok";

/** Son e-posta denemesinin metni. Deneme yoksa "kayıt yok"; tanınmayan sonuç "gönderildi" sayılmaz. */
export function expenseLastSendText(attempt: ExpenseLastEmailAttempt | null | undefined): string {
  if (!attempt) return EXPENSE_NO_SEND_RECORD_TEXT;
  const when = dateText(attempt.at);
  if (attempt.result === "SENT") return `Son gönderim: gönderildi (${when})`;
  if (attempt.result === "UNCERTAIN") return `Son gönderim: sonuç belirsiz (${when})${attempt.message ? ` — ${attempt.message}` : ""}`;
  if (attempt.result === "NOT_SENT") return `Son gönderim: gönderilemedi (${when})${attempt.message ? ` — ${attempt.message}` : ""}`;
  return "Son gönderim sonucu okunamadı";
}

/** Hatırlatma sayısı + son hatırlatma tarihi; hatırlatma yoksa null. */
export function expenseReminderText(count: number | null | undefined, lastReminderAt: string | null | undefined): string | null {
  const total = Number(count);
  if (!Number.isInteger(total) || total <= 0) return null;
  return lastReminderAt ? `${total} hatırlatma · son: ${dateText(lastReminderAt)}` : `${total} hatırlatma`;
}

/** Tutar talebin kendi para birimiyle (TRY'de eski metinle birebir: "750 ₺"). */
export function formatExpenseAmount(amount: number, currency?: string | null): string {
  return amount.toLocaleString("tr-TR", { minimumFractionDigits: 0 }) + recordCurrencySuffix(currency);
}

export interface ExpenseCardTotal {
  currency: string;
  total: number;
  paid: number;
}

/**
 * "Masraf Talebi" kartının toplamı: para birimi başına ayrı satır (çevirme / birleştirme yok). İptal edilmiş talep
 * (sunucudan `CANCELLED` gelen ya da bu ekranda iptali doğrulanmış) toplama girmez.
 */
export function expenseCardTotals(
  items: ReadonlyArray<{ id: string; amount: number; paidAmount?: number; currency?: string | null; status?: string }>,
  cancelledIds: readonly string[] = [],
): ExpenseCardTotal[] {
  const totals = new Map<string, ExpenseCardTotal>();
  for (const item of items) {
    if (item.status === "CANCELLED" || cancelledIds.includes(item.id)) continue;
    const currency = recordCurrencyCode(item.currency);
    const entry = totals.get(currency) ?? { currency, total: 0, paid: 0 };
    entry.total += item.amount;
    entry.paid += item.paidAmount || 0;
    totals.set(currency, entry);
  }
  return [...totals.values()];
}
