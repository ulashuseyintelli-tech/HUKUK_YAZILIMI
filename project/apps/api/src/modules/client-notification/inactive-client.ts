/**
 * Müvekkili yeniden etkinleştiren ekran yok (yalnız PUT /clients/:id). "Önce müvekkili etkinleştirin" diyen her ileti bunu da
 * söyler. Ekran eklenince bu cümle ve web karşılığı (`apps/web/src/lib/client-reactivation.ts`) birlikte kaldırılır.
 */
export const CLIENT_REACTIVATION_UNAVAILABLE = 'Etkinleştirme şu anda uygulama ekranlarından yapılamıyor.';

/**
 * F09 K20 — pasif müvekkile bildirim gönderilmez: elle, toplu ve otomatik gönderimde tek kural, tek metin.
 *
 * Mali bildirim de bu kurala tabidir (owner kararı 3, 24.12.2026); kendi taşıma yolunu kullandığı için denetimi
 * `ClientFinancialDisclosurePublicationService.assertClientActive` içindedir.
 */
export const CLIENT_INACTIVE = {
  code: 'CLIENT_INACTIVE',
  message: `Müvekkil pasif; ileti gönderilmedi. Göndermek için önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`,
  retryable: false,
} as const;

/** Gönderilmeyen bildirimin kaydına yazılan sabit neden. */
export const CLIENT_INACTIVE_REASON = 'client-inactive';
