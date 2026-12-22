import { turkeyCalendarDate } from '../../common/turkey-calendar';

/**
 * F07 R03 PR-2 (§3.5) — gecikme görevi uygunluğu: SAF karar (veritabanı / saat okumaz; girdiler çağırandan gelir).
 *
 * Kural: yalnız GERÇEKTEN gönderilmiş, vadesi geçmiş ve ortak kalanı pozitif talep "gecikmiş" olarak işaretlenir.
 * İptal edilmiş, avukatın karşıladığı (K5 kararına kadar), tamamı ödenmiş ve eski "alındı" (K18) kayıtları reddedilir.
 * Kısmi ödenmiş talep, diğer koşullar sağlanıyorsa uygundur. Zamanlayıcı yoktur: karar elle işlem anında verilir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
 * </remarks>
 */
export type ExpenseOverdueRejectionCode =
  | 'EXPENSE_OVERDUE_CANCELLED'
  | 'EXPENSE_OVERDUE_LAWYER_PAID'
  | 'EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE'
  | 'EXPENSE_OVERDUE_NOT_SENT'
  | 'EXPENSE_OVERDUE_NO_DUE_DATE'
  | 'EXPENSE_OVERDUE_NOT_DUE'
  | 'EXPENSE_OVERDUE_NO_REMAINING';

export type ExpenseOverdueDecision = { ok: true } | { ok: false; code: ExpenseOverdueRejectionCode; message: string };

export interface ExpenseOverdueInput {
  status: string;
  dueDate: Date | null | undefined;
  now: Date;
  /** Ortak kalan (`computeExpenseRemaining`): toplam − ödenen − net mahsup − net iade. */
  remaining: { gt(value: number): boolean };
  /** Talebin kalıcı gönderim kanıtı var mı (bkz. expense-send-evidence.ts). Durum alanı tek başına kanıt değildir. */
  hasSendEvidence: boolean;
}

/** Gecikmeye aday durumlar. OVERDUE: görevi kapanmış talep, hâlâ uygunsa yeniden işaretlenebilir. */
const OVERDUE_CANDIDATE_STATUSES: readonly string[] = ['SENT', 'REMINDED', 'PARTIAL', 'OVERDUE'];

/**
 * Vade yüklemi (Türkiye takvim günü): vade günü tümüyle ödenebilir sayılır; gecikme ertesi gün 00:00 TSİ'de başlar.
 * Vade yalnız tarih olarak girilir ve UTC gece yarısı saklanır (TSİ 03:00); an karşılaştırması talebi, müvekkile
 * "son ödeme tarihi" diye bildirilen günün içinde gecikmiş sayardı. Saatli vade de TSİ gününe indirgenir.
 * Vadesiz ya da geçersiz vadeli talep gecikmiş SAYILMAZ.
 */
export function isExpensePastDue(dueDate: Date | null | undefined, now: Date): boolean {
  if (!(dueDate instanceof Date) || Number.isNaN(dueDate.getTime())) return false;
  return turkeyCalendarDate(dueDate) < turkeyCalendarDate(now);
}

const reject = (code: ExpenseOverdueRejectionCode, message: string): ExpenseOverdueDecision => ({ ok: false, code, message });

export function decideOverdueEligibility(input: ExpenseOverdueInput): ExpenseOverdueDecision {
  if (input.status === 'CANCELLED') {
    return reject('EXPENSE_OVERDUE_CANCELLED', 'Ödeme alınmış veya iptal edilmiş talep gecikmiş durumuna taşınamaz');
  }
  if (input.status === 'LAWYER_PAID') {
    return reject('EXPENSE_OVERDUE_LAWYER_PAID', 'Avukatın karşıladığı masraf talebi gecikmiş olarak işaretlenemez');
  }
  if (input.status === 'PENDING') {
    return reject('EXPENSE_OVERDUE_NOT_SENT', 'Müvekkile gönderildiği kayıtlı olmayan masraf talebi gecikmiş olarak işaretlenemez');
  }
  if (!OVERDUE_CANDIDATE_STATUSES.includes(input.status)) {
    return reject('EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE', 'Ödeme alınmış veya iptal edilmiş talep gecikmiş durumuna taşınamaz');
  }
  if (!input.hasSendEvidence) {
    return reject('EXPENSE_OVERDUE_NOT_SENT', 'Müvekkile gönderildiği kayıtlı olmayan masraf talebi gecikmiş olarak işaretlenemez');
  }
  if (!(input.dueDate instanceof Date)) {
    return reject('EXPENSE_OVERDUE_NO_DUE_DATE', 'Vadesi belirlenmemiş masraf talebi gecikmiş olarak işaretlenemez');
  }
  if (!isExpensePastDue(input.dueDate, input.now)) {
    return reject('EXPENSE_OVERDUE_NOT_DUE', 'Vadesi henüz geçmemiş masraf talebi gecikmiş olarak işaretlenemez');
  }
  if (!input.remaining.gt(0)) {
    return reject('EXPENSE_OVERDUE_NO_REMAINING', 'Kalan tutarı bulunmayan masraf talebi gecikmiş olarak işaretlenemez');
  }
  return { ok: true };
}
