import { buildMonthlyStatementSkipDedupeKey } from './client-statement-monthly-skip-trace';

/**
 * AYLIK EKSTRE — ANAPARA / FAİZ AYRIMI DOĞRULANAMADIĞI İÇİN ÜRETİLMEYEN YA DA GÖNDERİLMEYEN EKSTRENİN KALICI İZİ
 * (YR-4b; talimat tercihi 26.12.2026, kesin onay ayrıca alınacak).
 *
 * Öteki atlama izleriyle aynı görev mekanizması: (büro, müvekkil, dönem) başına `Task.dedupeKey` ile TEK görev; otomatik kapanış ve
 * yeniden gönderim yoktur. Görev tutar, kayıt kimliği ya da iletişim bilgisi taşımaz.
 */
export const MONTHLY_STATEMENT_SPLIT_REASON = 'COLLECTION_SPLIT_UNVERIFIED';

/** Caller: ClientStatementMonthlyDeliveryService.recordRenewalTrace() → görev yazımı. */
export function buildMonthlyStatementSplitTask(input: { tenantId: string; clientId: string; clientName: string; periodKey: string }) {
  return {
    tenantId: input.tenantId,
    clientId: input.clientId,
    title: `Aylık ekstre gönderilmedi, tahsilat ayrımı doğrulanamadı: ${input.clientName} (${input.periodKey})`,
    description:
      `Müvekkil: ${input.clientName}\n` +
      `Dönem: ${input.periodKey}\n` +
      'Neden: bu dönemdeki bir tahsilatın anapara ve faiz ayrımı dosyanın faiz hesabıyla doğrulanamadı.\n\n' +
      'Bu dönemin ekstresi müvekkile GÖNDERİLMEDİ. Dosyanın faiz bilgilerini ve tahsilatın mahsubunu kontrol edin; ' +
      'kayıtlar düzeldikten sonra ekstreyi müvekkilin muhasebe ekranından oluşturun ya da yenileyin. ' +
      'Aynı müvekkil ve dönem için yeniden koşu bu görevi tekrarlamaz.',
    status: 'PENDING' as const,
    priority: 'MEDIUM' as const,
    dedupeKey: buildMonthlyStatementSkipDedupeKey(input.tenantId, input.clientId, input.periodKey, MONTHLY_STATEMENT_SPLIT_REASON),
    createdById: null,
  };
}
