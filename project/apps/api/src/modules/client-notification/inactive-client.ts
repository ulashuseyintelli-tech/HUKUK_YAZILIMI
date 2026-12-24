/**
 * F09 K20 — pasif müvekkile bildirim gönderilmez: elle, toplu ve otomatik gönderimde tek kural, tek metin.
 *
 * Mali bildirim de bu kurala tabidir (owner kararı 3, 24.12.2026); kendi taşıma yolunu kullandığı için denetimi
 * `ClientFinancialDisclosurePublicationService.assertClientActive` içindedir.
 */
export const CLIENT_INACTIVE = {
  code: 'CLIENT_INACTIVE',
  message: 'Müvekkil pasif; ileti gönderilmedi. Göndermek için önce müvekkili etkinleştirin.',
  retryable: false,
} as const;

/** Gönderilmeyen bildirimin kaydına yazılan sabit neden. */
export const CLIENT_INACTIVE_REASON = 'client-inactive';
