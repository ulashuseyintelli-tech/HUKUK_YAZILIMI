/**
 * F09 K20 — pasif müvekkile bildirim gönderilmez: elle, toplu ve otomatik gönderimde tek kural, tek metin.
 *
 * Mali bildirim (tahsilat hesabı) bu kuralın dışındadır: kendi taşıma yolunu kullanır ve pasif müvekkile gidip
 * gitmeyeceği proje sahibinin ayrı kararıdır (F09 K9 ile K20 çelişkisi).
 */
export const CLIENT_INACTIVE = {
  code: 'CLIENT_INACTIVE',
  message: 'Müvekkil pasif; ileti gönderilmedi. Göndermek için önce müvekkili etkinleştirin.',
  retryable: false,
} as const;

/** Gönderilmeyen bildirimin kaydına yazılan sabit neden. */
export const CLIENT_INACTIVE_REASON = 'client-inactive';
