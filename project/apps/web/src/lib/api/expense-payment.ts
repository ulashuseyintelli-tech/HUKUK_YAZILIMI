import { api, type ExpensePaymentCommand } from '@/lib/api';
import { toActionError } from '@/lib/action-error';
import { classifyExpensePaymentFailure, type ExpensePaymentRow } from '@/lib/expense-payment-attempt';

/**
 * F07 R03 PR-6 — masraf ödeme ekranının ince istemcisi.
 *
 * Yeni uç ya da yeni taşıma YOKTUR: `lib/api.ts` içindeki mevcut `api` istemcisinin üç çağrısı (GET /expense-requests/:id,
 * GET /expense-requests/:id/three-view, POST /expense-requests/:id/payment) sarılır; yanıt kaynağa göre doğrulanır ve sunucunun
 * kararlı hata kodları ekran metnine eşlenir. İşlem anahtarı mevcut sözleşmedeki gibi GÖVDEDE (`idempotencyKey`) gider.
 *
 * OKUMA ALANLARI (F07 R03 PR-5): sunucu `finance.remaining` (ortak kalan: toplam − ödenen − net mahsup − net iade; sıfırın altı
 * "0.00"), `finance.remainingNeedsReview`, ödeme satırında `reversedAt` ve `idempotencyKeyDigest` verir. Bu alanlar varsa kullanılır;
 * yoksa (eski yanıt) eski yol çalışır: `remainingAmount` "kayıtlı ödemelere göre kalan" diye sunulur, ters kayıt satırı ayrılmaz.
 * Kesin tavanı her durumda sunucu ödeme anında uygular.
 *
 * BİLİNEN SINIRLAR (sunucu okuma yanıtlarında bulunmayan alanlar; istemci UYDURMAZ):
 * - Ödeme yanıtında e-posta sonucu yoktur; `describeExpensePaymentEmail` yalnız bilinen iki kesin durumu (tekrar, TRY dışı) söyler.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpensePaymentAction (ödeme kaydı penceresi)
 * </remarks>
 */

export interface ExpensePaymentSource {
  readonly expenseId: string;
  readonly caseId: string;
  readonly currency: string;
}

export interface ExpensePaymentHistory {
  readonly totalAmount: number;
  readonly paidAmount: number;
  /** Sunucunun `remainingAmount` alanı (eski yanıtta `toplam − ödenen`; yeni yanıtta ortak kalanla aynı). */
  readonly remainingAmount: number;
  /** Ortak kalan (mahsup ve iade dahil; sunucunun `remaining` alanı). Alan yoksa / bozuksa bu anahtar da yoktur — eski yol. */
  readonly commonRemaining?: number;
  /** Uygulanan tutarlar talebi aşıyor (ham ortak kalan negatif): kayıt incelenmelidir. Yalnız `commonRemaining` varken bulunur. */
  readonly remainingNeedsReview?: boolean;
  /** Kesinleşmemiş dağıtımlara ayrılan tutar ve dağıtımın bu hâliyle kesinleştirilememesi (FINAL R03 B02-EK-1). Eski yanıtta yoktur. */
  readonly reservedForDistribution?: string;
  readonly distributionBlocked?: boolean;
  readonly payments: readonly ExpensePaymentRow[];
  /** Ödeme satırları ters kayıt bilgisini taşıyor (`reversedAt` alanı var): ters çevrilmiş satır ayrı gösterilir. */
  readonly reversalsMarked?: true;
  /** Sunucu ters kayıtları bu kurulumda okuyamıyor (FINAL R03 Y-38): liste ters çevrilmiş ödemeyi ayıramaz. */
  readonly auditInfoUnavailable?: true;
  /** Ters çevrilmemiş (ya da işaretlenmemiş) satırların toplamı ödenen toplamı aşıyor: liste ters kaydı ayıramıyor. */
  readonly listExceedsPaid: boolean;
}

export interface ExpensePaymentResult {
  readonly status: 'PARTIAL' | 'PAID';
  readonly idempotentReplay: boolean;
}

export interface ExpensePaymentFailure {
  readonly kind: 'REJECTED' | 'RESEND_REJECTED' | 'UNKNOWN';
  readonly code?: string;
  readonly message: string;
}

export type ExpensePaymentEmailOutcome =
  | { readonly kind: 'NOT_RESENT_REPLAY'; readonly message: string }
  | { readonly kind: 'SKIPPED_CURRENCY'; readonly message: string }
  | { readonly kind: 'NOT_REPORTED'; readonly message: string };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const amountOf = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** GET /expense-requests/:id — ödemenin kaynağı (talep, dosya, para birimi) doğrulanır. */
export async function readExpensePaymentSource(expenseId: string, caseId: string): Promise<ExpensePaymentSource> {
  const value = record(await api.getExpenseRequest(expenseId));
  if (!value || value.id !== expenseId || value.caseId !== caseId || typeof value.currency !== 'string' || !/^[A-Z]{3}$/.test(value.currency)) {
    throw new Error('Ödeme kaynağı doğrulanamadı');
  }
  return { expenseId, caseId, currency: value.currency };
}

/** GET /expense-requests/:id/three-view → `finance`: kalan ve önceki ödemeler. Kaynağı uymayan ya da bozuk yanıt reddedilir. */
export async function readExpensePaymentHistory(expenseId: string): Promise<ExpensePaymentHistory> {
  const finance = record(record(await api.getExpenseThreeView(expenseId))?.finance);
  const totalAmount = amountOf(finance?.totalAmount), paidAmount = amountOf(finance?.paidAmount), remainingAmount = amountOf(finance?.remainingAmount);
  if (!finance || finance.id !== expenseId || totalAmount === null || paidAmount === null || remainingAmount === null || !Array.isArray(finance.payments)) {
    throw new Error('Ödeme geçmişi doğrulanamadı');
  }
  const payments: ExpensePaymentRow[] = [];
  for (const entry of finance.payments) {
    const row = record(entry), amount = amountOf(row?.amount);
    if (!row || typeof row.id !== 'string' || !row.id || amount === null || typeof row.date !== 'string' || typeof row.method !== 'string') {
      throw new Error('Ödeme geçmişi doğrulanamadı');
    }
    payments.push({
      id: row.id, amount, date: row.date, method: row.method,
      ...(typeof row.reference === 'string' && row.reference ? { reference: row.reference } : {}),
      ...(row.reversedAt === null || (typeof row.reversedAt === 'string' && row.reversedAt) ? { reversedAt: row.reversedAt as string | null } : {}),
      ...(typeof row.idempotencyKeyDigest === 'string' && /^[0-9a-f]{64}$/.test(row.idempotencyKeyDigest) ? { idempotencyKeyDigest: row.idempotencyKeyDigest } : {}),
    });
  }
  const reversalsMarked = payments.length > 0 && payments.every((row) => row.reversedAt !== undefined);
  const listed = payments.reduce((sum, row) => sum + (row.reversedAt ? 0 : Math.round(row.amount * 100)), 0);
  const commonRemaining = typeof finance.remaining === 'string' && /^\d+\.\d{2}$/.test(finance.remaining) ? Number(finance.remaining) : null;
  const reserved = typeof finance.reservedForDistribution === 'string' && /^\d+\.\d{2}$/.test(finance.reservedForDistribution) ? finance.reservedForDistribution : null;
  // Yeni alanlar yalnız sunucu verdiğinde eklenir: eski yanıtın çıktısı eskisiyle birebir aynıdır.
  return {
    totalAmount, paidAmount, remainingAmount, payments, listExceedsPaid: listed > Math.round(paidAmount * 100),
    ...(commonRemaining !== null ? { commonRemaining, remainingNeedsReview: finance.remainingNeedsReview === true } : {}),
    ...(reserved !== null ? { reservedForDistribution: reserved, distributionBlocked: finance.distributionBlocked === true } : {}),
    ...(reversalsMarked ? { reversalsMarked: true as const } : {}),
    ...(finance.auditInfoUnavailable === true ? { auditInfoUnavailable: true as const } : {}),
  };
}

/** POST /expense-requests/:id/payment — mevcut istemci çağrısı; anahtar gövdededir. Otomatik tekrar YOKTUR. */
export function postExpensePayment(expenseId: string, command: ExpensePaymentCommand): Promise<unknown> {
  return api.recordExpensePayment(expenseId, command);
}

/** Ödeme yanıtı kaynağa (talep, dosya, para birimi) uyuyor ve PARTIAL / PAID bildiriyorsa sonuç; aksi halde `null` (sonuç bilinmiyor). */
export function verifyExpensePaymentResult(value: unknown, source: ExpensePaymentSource): ExpensePaymentResult | null {
  const row = record(value);
  if (!row || row.id !== source.expenseId || row.caseId !== source.caseId || row.currency !== source.currency) return null;
  if (row.status !== 'PARTIAL' && row.status !== 'PAID') return null;
  return { status: row.status, idempotentReplay: row.idempotentReplay === true };
}

/**
 * Sunucunun kararlı ödeme ret kodları → ekran metni. Kodlar sunucu kaynağından alınmıştır (expense-request.service.ts
 * `recordPayment` / `findRemainingLockedRequest`, case-balance.service.ts ödeme hesabı çözümü); listede olmayan kodda sunucunun
 * kendi metni gösterilir. Hepsi "ödeme YAZILMADI" anlamına gelir (ret işlem içinde, yazımdan önce ya da geri alınarak verilir).
 */
export const EXPENSE_PAYMENT_REJECTION_TEXT: Readonly<Record<string, string>> = {
  EXPENSE_PAYMENT_ADVANCE_MISSING: 'Bu dosyada masraf avansı hesabı yok ve talebin müvekkili dosyanın tek alacaklısı olmadığı için hesap ödemeyle kendiliğinden açılamadı. Ödeme kaydedilmedi; önce dosyanın avans hesabı açılmalıdır.',
  EXPENSE_PAYMENT_CURRENCY_MISMATCH: 'Dosyanın masraf avansı hesabı ile talebin para birimi farklı. Ödeme kaydedilmedi; iki para birimi aynı olmalıdır.',
  EXPENSE_PAYMENT_CURRENCY_MISSING: 'Talebin para birimi belirtilmemiş. Ödeme kaydedilmedi.',
  EXPENSE_PAYMENT_LAWYER_PAID_BLOCKED: 'Bu masrafı avukat karşılamış; talebe ödeme kaydedilemez. Ödeme kaydedilmedi.',
  EXPENSE_PAYMENT_PARENT_CANCELLED: 'Talep iptal edilmiş; ödeme kaydedilemez. Ödeme kaydedilmedi.',
  EXPENSE_PAYMENT_LEGACY_RECEIPT_REQUIRES_RECONCILIATION: 'Bu talepte eski "alındı" kaydı var; yeni ödemeye otomatik dönüştürülemez. Ödeme kaydedilmedi.',
  EXPENSE_PAYMENT_STATE_INCONSISTENT: 'Talebin ödeme toplamı ile durumu birbirini tutmuyor. Ödeme kaydedilmedi; kayıt incelenmelidir.',
  EXPENSE_PAYMENT_TASK_SCOPE_MISMATCH: 'Talebe bağlı görev aynı büro ve dosyada bulunamadı. Ödeme kaydedilmedi; görev bağı düzeltilmelidir.',
  EXPENSE_REMAINING_LOCK_TARGET_CHANGED: 'Talebin müvekkili ya da para birimi işlem sırasında değişti. Ödeme kaydedilmedi; listeyi yenileyip yeniden deneyin.',
  IDEMPOTENCY_KEY_CONFLICT: 'Bu işlem anahtarı daha önce farklı bir içerikle kullanılmış. Bu içerik kaydedilmedi; önceki ödemeleri kontrol edin.',
};

const UNKNOWN_RESULT = 'Ödeme isteğinin sonucu alınamadı; ödeme kaydedilmiş olabilir. Otomatik tekrar yapılmadı.';
const REJECTED_FALLBACK = 'Ödeme kaydedilmedi.';

/**
 * Başarısız ödeme isteğini kesin ret / yinelemenin reddi / bilinmeyen sonuç olarak ayırır ve gösterilecek metni seçer.
 * `resend`: istek, sonucu bilinmeyen bir denemenin AYNI anahtarla yinelemesiydi. O durumda "Ödeme kaydedilmedi" DENMEZ:
 * ret yalnız yinelemeye aittir, ilk isteğin sonucu bilinmez.
 */
export function describeExpensePaymentFailure(error: unknown, resend = false): ExpensePaymentFailure {
  const kind = classifyExpensePaymentFailure(error, resend);
  if (kind === 'UNKNOWN') return { kind: 'UNKNOWN', message: UNKNOWN_RESULT };
  if (kind === 'RESEND_REJECTED') {
    const code = toActionError(error, REJECTED_FALLBACK).code;
    const status = (error as { status: number }).status;
    return {
      kind, ...(code ? { code } : {}),
      message: `Bu yineleme reddedildi (${code ?? `HTTP ${status}`}); ilk denemenin sonucu hâlâ bilinmiyor. Deneme ve işlem anahtarı korundu, otomatik tekrar yapılmadı. Önceki ödemeleri kontrol edin; gerekirse oturumu yenileyip aynı içeriği yeniden onaylayın.`,
    };
  }
  const surface = toActionError(error, REJECTED_FALLBACK);
  const mapped = surface.code ? EXPENSE_PAYMENT_REJECTION_TEXT[surface.code] : undefined;
  return { kind: 'REJECTED', ...(surface.code ? { code: surface.code } : {}), message: mapped ?? surface.message };
}

/**
 * Ödeme bilgilendirme e-postası — ödeme kaydından AYRI sonuç.
 * Sunucu ödeme yanıtında e-posta sonucu döndürmez. Kesin bilinen iki durum: aynı anahtarın tekrarında e-posta yeniden gönderilmez;
 * TRY dışı ödemede e-posta hiç denenmez (mevcut şablon TL etiketlidir). TRY ödemede sonuç bu yanıttan ÖĞRENİLEMEZ.
 */
export function describeExpensePaymentEmail(input: { currency: string; idempotentReplay: boolean }): ExpensePaymentEmailOutcome {
  if (input.idempotentReplay) return { kind: 'NOT_RESENT_REPLAY', message: 'Bilgilendirme e-postası: bu tekrar için yeni e-posta gönderilmedi.' };
  if (input.currency !== 'TRY') {
    return { kind: 'SKIPPED_CURRENCY', message: `Bilgilendirme e-postası: gönderilmedi. ${input.currency} ödemelerde müvekkile ödeme e-postası atlanır; müvekkil ayrıca bilgilendirilmelidir.` };
  }
  return { kind: 'NOT_REPORTED', message: 'Bilgilendirme e-postası: gönderim sonucu bu ekrana bildirilmez; e-postanın gittiği varsayılmamalıdır.' };
}

/** Tutarı `1.234,50 TRY` biçiminde gösterir (yalnız gösterim; hesap yapılmaz). */
export function formatExpensePaymentAmount(amount: number, currency: string): string {
  const [whole, fraction] = Math.abs(amount).toFixed(2).split('.');
  return `${amount < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${fraction} ${currency}`;
}
