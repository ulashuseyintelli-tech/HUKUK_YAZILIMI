/** F07 K10 — aynı masraf talebi için hatırlatma sınırı. Sınırın tek tanımı bu iki sabittir. */
export const EXPENSE_REMINDER_MIN_INTERVAL_HOURS = 24;
export const EXPENSE_REMINDER_MAX_COUNT = 3;

export interface ExpenseReminderHistory {
  /** Müvekkile gitmiş ya da gitmiş olabilecek (kapatılan belirsizler dahil) hatırlatmalar; kesin başarısız olan sayılmaz. */
  readonly count: number;
  /** Bunların sonuncusunun anı. */
  readonly lastAt: Date | null;
  /** Sonucu kesinleşmemiş ve kapatılmamış (süren ya da belirsiz) hatırlatma var. */
  readonly unresolved: boolean;
}

export interface ExpenseReminderRefusal {
  readonly code: 'EXPENSE_REMINDER_PREVIOUS_UNCERTAIN' | 'EXPENSE_REMINDER_LIMIT_REACHED' | 'EXPENSE_REMINDER_TOO_SOON';
  readonly message: string;
  /** Yeni hatırlatmanın gönderilebileceği an (ISO 8601); yalnız `EXPENSE_REMINDER_TOO_SOON`. */
  readonly nextAllowedAt?: string;
}

export interface ExpenseReminderTurn {
  /** İstenen hatırlatmanın sırası; iç onay bu sıraya bağlıdır. */
  readonly sequence: number;
  /** Yeni hatırlatmanın şu an gönderilememe nedeni; gönderilebilirse null. */
  readonly refusal: ExpenseReminderRefusal | null;
}

function refusalOf({ count, unresolved }: ExpenseReminderHistory, waitUntil: Date | null): ExpenseReminderRefusal | null {
  if (unresolved) {
    return {
      code: 'EXPENSE_REMINDER_PREVIOUS_UNCERTAIN',
      message: 'Hatırlatma gönderilmedi. Önceki hatırlatmanın sonucu belli değil; müvekkile ulaşmış olabilir. Yeni hatırlatma için önce büro ortağı ya da yöneticisi bu gönderimi gerekçe yazarak kapatmalıdır.',
    };
  }
  if (count >= EXPENSE_REMINDER_MAX_COUNT) {
    return {
      code: 'EXPENSE_REMINDER_LIMIT_REACHED',
      message: `Hatırlatma gönderilmedi. Aynı masraf talebi için en çok ${EXPENSE_REMINDER_MAX_COUNT} hatırlatma gönderilebilir ve bu sınır doldu. Müvekkille doğrudan iletişime geçin.`,
    };
  }
  if (waitUntil) {
    const when = waitUntil.toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', dateStyle: 'short', timeStyle: 'short' });
    return {
      code: 'EXPENSE_REMINDER_TOO_SOON',
      message: `Hatırlatma gönderilmedi. Aynı masraf talebi için ${EXPENSE_REMINDER_MIN_INTERVAL_HOURS} saatte en çok bir hatırlatma gönderilebilir. ${when} sonrasında yeniden deneyin.`,
      nextAllowedAt: waitUntil.toISOString(),
    };
  }
  return null;
}

/**
 * Süren, belirsiz ya da bekleme süresi dolmamış hatırlatmanın yinelenmesi yeni hatırlatma değildir: sıra aynı kalır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseSendApprovalService.prepare() (onay açılmadan önce) ve begin() (taşıyıcıdan hemen önce), talep satırı kilidi altında
 * </remarks>
 */
export function expenseReminderTurn(history: ExpenseReminderHistory, now = new Date()): ExpenseReminderTurn {
  const nextAllowedAt = history.lastAt && new Date(history.lastAt.getTime() + EXPENSE_REMINDER_MIN_INTERVAL_HOURS * 3_600_000);
  const waitUntil = nextAllowedAt && nextAllowedAt > now ? nextAllowedAt : null;
  return {
    sequence: history.unresolved || waitUntil ? history.count : history.count + 1,
    refusal: refusalOf(history, waitUntil),
  };
}
