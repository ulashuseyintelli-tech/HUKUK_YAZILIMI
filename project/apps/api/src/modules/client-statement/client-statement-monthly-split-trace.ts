import { buildMonthlyStatementSkipDedupeKey } from './client-statement-monthly-skip-trace';

/**
 * AYLIK EKSTRE — ANAPARA / FAİZ AYRIMI DOĞRULANAMADIĞI İÇİN ÜRETİLMEYEN YA DA GÖNDERİLMEYEN EKSTRENİN KALICI İZİ
 * (YR-4b; talimat tercihi 26.12.2026, kesin onay ayrıca alınacak).
 *
 * Öteki atlama izleriyle aynı görev mekanizması: (büro, müvekkil, dönem) başına `Task.dedupeKey` ile TEK görev; otomatik kapanış ve
 * yeniden gönderim yoktur. Görev tutar, kayıt kimliği ya da iletişim bilgisi taşımaz.
 * Görevi mali izni olmayan kişi de okur: neden adıyla yazılmaz, ekstreyi oluşturmayı deneyen izinli kişi görür (soru 61-A).
 */
export const MONTHLY_STATEMENT_SPLIT_REASON = 'COLLECTION_SPLIT_UNVERIFIED';

/** Caller: ClientStatementMonthlyDeliveryService.recordRenewalTrace() → görev yazımı. */
export function buildMonthlyStatementSplitTask(input: { tenantId: string; clientId: string; clientName: string; periodKey: string }) {
  return {
    tenantId: input.tenantId,
    clientId: input.clientId,
    title: `Aylık ekstre gönderilmedi, dosya kayıtları kontrol edilmeli: ${input.clientName} (${input.periodKey})`,
    description:
      `Müvekkil: ${input.clientName}\n` +
      `Dönem: ${input.periodKey}\n` +
      'Neden: müvekkilin dosyalarındaki kayıtlar bu dönemin ekstresi için doğrulanamadı.\n\n' +
      'Bu dönemin ekstresi müvekkile GÖNDERİLMEDİ. Mali bilgileri görme izni olan kişi ekstreyi müvekkilin muhasebe ekranından ' +
      'oluşturmayı ya da yenilemeyi denediğinde ayrıntılı nedeni görür; kayıtlar düzeldikten sonra ekstre aynı ekrandan üretilir. ' +
      'Aynı müvekkil ve dönem için yeniden koşu bu görevi tekrarlamaz.',
    status: 'PENDING' as const,
    priority: 'MEDIUM' as const,
    dedupeKey: buildMonthlyStatementSkipDedupeKey(input.tenantId, input.clientId, input.periodKey, MONTHLY_STATEMENT_SPLIT_REASON),
    createdById: null,
  };
}
