import { buildMonthlyStatementSkipDedupeKey } from './client-statement-monthly-skip-trace';

/**
 * AYLIK EKSTRE — E-POSTASIZ MÜVEKKİL ATLAMASININ KALICI İZİ (F07 R03 PR-8).
 *
 * Sorun: kayıtlı e-posta adresi olmayan aktif müvekkil aylık koşuda `SKIPPED_NO_RECIPIENT` ile atlanıyor, atlama yalnız koşu
 * sonucunda ve günlük satırında ("atlandı=N") kalıyordu; müvekkil ve dönem bakımından KALICI iz yoktu.
 *
 * Karar: para birimi atlamasıyla aynı kalıcı görev mekanizması (yeni tablo / enum / migration YOK). `Task.dedupeKey` UNIQUE
 * olduğundan (büro, müvekkil, dönem) başına ikinci kayıt veritabanı düzeyinde yazılamaz; yeniden koşu ve eşzamanlı koşu mükerrer
 * iz üretmez. Anahtar mevcut `buildMonthlyStatementSkipDedupeKey` ile kurulur; neden parçası ayrıdır, bu yüzden para birimi
 * atlamalarının otomatik kapanışı (yalnız `NON_TRY_SOURCE` / `CURRENCY_UNDETERMINED` arar) bu göreve DOKUNMAZ.
 *
 * Kapsam dışı (bilinçli): yeniden gönderim, alıcı değiştirme, otomatik kapanış. Görev bir insan değerlendirmesi ister;
 * müvekkile sonradan e-posta eklenmesi görevi kendiliğinden kapatmaz. Görev inceleme alanlarına yazılmaz.
 *
 * Görev tutar, kayıt kimliği ya da iletişim bilgisi taşımaz; yalnız müvekkil adı, dönem ve neden yazılır.
 */

/** Anahtarın neden parçası. Yeni enum değildir; yalnız `Task.dedupeKey` metninde yer alır. */
export const MONTHLY_STATEMENT_NO_RECIPIENT_REASON = 'NO_RECIPIENT';

export interface MonthlyStatementNoRecipientTraceInput {
  tenantId: string;
  clientId: string;
  clientName: string;
  periodKey: string;
}

/**
 * Görev kaydının içeriği (Prisma `task.create` verisi).
 *
 * Cagrildigi yerler:
 * - ClientStatementMonthlyDeliveryService.recordNoRecipientSkipTrace() -> görev yazımı
 */
export function buildMonthlyStatementNoRecipientTask(input: MonthlyStatementNoRecipientTraceInput) {
  return {
    tenantId: input.tenantId,
    clientId: input.clientId,
    title: `Aylık ekstre gönderilemedi: ${input.clientName} (${input.periodKey})`,
    description:
      `Müvekkil: ${input.clientName}\n` +
      `Dönem: ${input.periodKey}\n` +
      'Neden: müvekkilin kayıtlı e-posta adresi yok.\n\n' +
      'Bu koşuda otomatik aylık ekstre ÜRETİLMEDİ ve GÖNDERİLMEDİ; gönderilmiş sayılmaz. ' +
      'Aynı dönem için daha önce üretilmiş ya da gönderilmiş bir ekstre varsa bu görev onu değiştirmez. ' +
      'Müvekkile ekstre gerekiyorsa elle değerlendirilmelidir. ' +
      'Aynı müvekkil ve dönem için yeniden koşu bu görevi tekrarlamaz.',
    status: 'PENDING' as const,
    priority: 'MEDIUM' as const,
    dedupeKey: buildMonthlyStatementSkipDedupeKey(input.tenantId, input.clientId, input.periodKey, MONTHLY_STATEMENT_NO_RECIPIENT_REASON),
    createdById: null,
  };
}
