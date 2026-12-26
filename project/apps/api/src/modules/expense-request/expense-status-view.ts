import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isExpensePastDue } from './expense-overdue-eligibility';
import {
  EXPENSE_EMAIL_UNCERTAIN_REASON_CODES,
  describeOpeningExpenseEmailFailure,
  openingExpenseEmailReasonOfAuditDetails,
  type OpeningExpenseEmailReasonCode,
} from './opening-expense-email-outcome';

/**
 * F07 R03 PR-5 — dosya ekranı masraf satırının OKUMA anında türeyen bilgileri (SAF: veritabanı / saat okumaz).
 *
 * - "Vadesi geçti" işareti kayıtlı durumdan AYRIDIR: durum alanı yazılmaz, zamanlayıcı yoktur (K6). İşaret, PR-2'nin tek
 *   vade yüklemi (`isExpensePastDue`, Türkiye takvim günü) + ortak kalan + açık durumla okuma anında hesaplanır; ödemenin
 *   ters kaydından sonra durum SENT'e dönse de işaret yeniden doğar. Vadesiz talep işaret ALMAZ. İşaret gönderim kanıtına
 *   bağlı DEĞİLDİR (kanıt yalnız gecikme GÖREVİ için şarttır: `decideOverdueEligibility`).
 * - Son gönderim sonucu, talebin ödeme durumundan AYRI bir bilgidir: talebin son `EMAIL_SENT` / `EMAIL_FAILED` denetim
 *   kaydından okunur (`opening-status` deseninin bütün taleplere genişletilmiş hali). Hatırlatma kayıtları
 *   (`REMINDER_*`) bu sonuca GİRMEZ.
 * - İşlem anahtarı izi: ham anahtar yanıtta dönmez; yalnız SHA-256 özeti döner (ödeme ekranı kendi anahtarının özetiyle
 *   karşılaştırır).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseViewService.getThreeViewData() → GET /expense-requests/:id/three-view
 * - ExpenseViewService.getThreeViewDataForCase() → GET /expense-requests/case/:caseId/three-view
 * - ExpenseViewService.getExpenseFinanceItems() → GET /expense-requests/case/:caseId/finance-items
 * </remarks>
 */

/** Ödeme beklenen (açık) durumlar: yalnız bunlar "vadesi geçti" işareti alabilir ve mahsup / iade ile kapanmış sayılabilir. */
export const EXPENSE_PAST_DUE_MARK_STATUSES: readonly string[] = ['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'OVERDUE'];

export interface ExpensePastDueMarkInput {
  status: string;
  dueDate: Date | null | undefined;
  now: Date;
  /** Ortak kalan (`computeExpenseRemaining`, ham): toplam − ödenen − net mahsup − net iade. */
  remaining: { gt(value: number): boolean };
}

export function expensePastDueMark(input: ExpensePastDueMarkInput): boolean {
  if (!EXPENSE_PAST_DUE_MARK_STATUSES.includes(input.status)) return false;
  if (!input.remaining.gt(0)) return false;
  return isExpensePastDue(input.dueDate, input.now);
}

/**
 * FINAL R03 B02-EK-3 (= K-EK-05) — "kalan yok, mahsup / iade ile kapandı": açık durumdaki talebin ortak kalanı bitmiş (fazla
 * uygulamada sıfırın altı) ve DOĞRUDAN ödenen toplamdan küçük. Kayıtlı durum DEĞİŞMEZ; "ödendi" yalnız nakit ödemeyi anlatır.
 * Görünümler ve kısmi ödeme e-postası bu kuralı okur; görev kapanışı aynı kalanı ölçer (`syncExpenseTasksWithRemaining`,
 * `recordPayment`). Ekrandaki karşılığı: web `components/expense/expense-settlement-note.ts`.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseViewService.expenseToTask() / expenseToClientRequest() / getPendingExpenseTasks() → üç görünüm, GET /expense-requests/pending-tasks,
 *   GET /expense-requests/client/:clientId/requests
 * - ExpenseRequestService.notifyPayment() → kısmi ödeme e-postasının kapanış alanı
 * </remarks>
 */
export function isExpenseClosedByOffsetOrReimbursement(input: {
  status: string; totalAmount: Prisma.Decimal; paidTotal: Prisma.Decimal; remaining: Prisma.Decimal;
}): boolean {
  return EXPENSE_PAST_DUE_MARK_STATUSES.includes(input.status) && input.remaining.lte(0) && input.paidTotal.lt(input.totalAmount);
}

/**
 * FINAL R03 B02-EK-1 — kalanın yanında gösterilen ikinci sayı: dağıtıma ayrılan tutar, yani bu talebe iade satırı yazmış ama henüz
 * kesinleşmemiş (önerilmiş / onaylanmış) dağıtımların toplamı (`sumOpenReimbursementReservations`). Kalandan DÜŞÜLMEZ ve ödemeyi
 * sınırlamaz. Dağıtım ise kesinleşirken kalanla sınırlıdır ve iptal edilmiş talebe yazılamaz; bu yüzden ayrılan kalanı aşınca ya da
 * talep iptal edilmişse dağıtım o hâliyle kesinleştirilemez (`distributionBlocked`).
 * Ekrandaki karşılığı: web `components/expense/expense-reservation-note.ts`.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseViewService.expenseToFinanceItem() → üç görünüm ve finans kalemleri (dosya satırı, ödeme ekranı)
 * </remarks>
 */
export function expenseReservationView(input: {
  status: string; remaining: Prisma.Decimal; reserved: Prisma.Decimal;
}): { reservedForDistribution: string; distributionBlocked: boolean } {
  return {
    reservedForDistribution: input.reserved.toFixed(2),
    distributionBlocked: input.reserved.gt(0) && (input.status === 'CANCELLED' || input.reserved.gt(input.remaining)),
  };
}

/**
 * Karar 19 (07.11.2026 kararı, OFFICE-EXPENSE-CANCEL-3C-SA01) — ödeme görmüş talep iptal edilemez. Kısmi ödeme, tam ödeme ve
 * TAMAMI GERİ ALINMIŞ ödeme aynı kurala girer: ödenen toplamın sıfır olması ödeme görülmediğini göstermez, ödeme satırına bakılır.
 * Kuralın tek yeri burasıdır: iptal komutu bununla reddeder, okuma uçları aynı nedeni `cancelBlock` ile verir, ekran onu yazar.
 * İptal edilmiş talebe uygulanmaz: önceki kuralla iptal edilmiş, ödemesi geri alınmış kayıt olduğu gibi kalır.
 * `null` yalnız "ödeme engel değil" demektir; öteki iptal koşullarını (yetki, mahsup, iade, dağıtım) komut denetler.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.cancel() → POST /expense-requests/:id/cancel (karar, talep satırı kilidi altında)
 * - ExpenseViewService.expenseToFinanceItem() → üç görünüm ve finans kalemleri (dosya satırı)
 * </remarks>
 */
export function expenseCancelPaymentBlock(input: {
  status: string; paidTotal: Prisma.Decimal; hasPayment: boolean;
}): { code: string; message: string } | null {
  if (input.status === 'CANCELLED') return null;
  if (!input.hasPayment && !input.paidTotal.gt(0) && !['RECEIVED', 'PAID', 'PARTIAL'].includes(input.status)) return null;
  return {
    code: 'EXPENSE_CANCEL_PAYMENT_HISTORY',
    message: 'Ödeme görmüş masraf talebi iptal edilemez; ödemenin tamamı geri alınmış olsa da talep açık kalır ve ödeme geçmişi korunur',
  };
}

export interface ExpenseLastEmailAttemptView {
  /** SENT: sağlayıcı kabul etti (alıcıya teslim doğrulanmaz). NOT_SENT: kesin gönderilmedi. UNCERTAIN: sonuç doğrulanamadı. */
  result: 'SENT' | 'NOT_SENT' | 'UNCERTAIN';
  /** Denemenin kayıt anı (ISO 8601). */
  at: string;
  reasonCode?: OpeningExpenseEmailReasonCode;
  message?: string;
  requiredInfo?: readonly string[];
}

export interface ExpenseEmailAttemptAuditRow {
  action: string;
  details: unknown;
  createdAt: Date;
}

/** Talebin SON e-posta denemesi kaydından görünüm; kayıt yoksa ya da eylem e-posta denemesi değilse `null`. */
export function lastEmailAttemptView(row: ExpenseEmailAttemptAuditRow | null | undefined): ExpenseLastEmailAttemptView | null {
  if (!row || !(row.createdAt instanceof Date) || Number.isNaN(row.createdAt.getTime())) return null;
  const at = row.createdAt.toISOString();
  if (row.action === 'EMAIL_SENT') return { result: 'SENT', at };
  if (row.action !== 'EMAIL_FAILED') return null;
  const failure = describeOpeningExpenseEmailFailure(openingExpenseEmailReasonOfAuditDetails(row.details));
  const uncertain = (EXPENSE_EMAIL_UNCERTAIN_REASON_CODES as readonly string[]).includes(failure.reasonCode);
  return {
    result: uncertain ? 'UNCERTAIN' : 'NOT_SENT',
    at,
    reasonCode: failure.reasonCode,
    message: failure.message,
    requiredInfo: failure.requiredInfo,
  };
}

/** Ödeme işlem anahtarının SHA-256 özeti (küçük harf onaltılık). Anahtar metin değilse ya da boşsa `null`. */
export function paymentKeyDigest(key: unknown): string | null {
  if (typeof key !== 'string' || key.length === 0) return null;
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Para birimi kodu (ISO, büyük harf); alan boşsa şema varsayılanı (ExpenseRequest.currency = TRY). */
export function expenseCurrencyCode(currency: unknown): string {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  return code || 'TRY';
}

/**
 * Görev / müvekkil talebi metnindeki tutar: talebin KENDİ para birimiyle yazılır (çevirme yok). TRY'de eski metinle
 * birebir aynıdır ("1.500,00 TL"); diğer para birimlerinde ISO kodu yazılır ("1.500,00 USD").
 */
export function formatExpenseAmountText(amount: number, currency: unknown): string {
  const code = expenseCurrencyCode(currency);
  return `${amount.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ${code === 'TRY' ? 'TL' : code}`;
}
