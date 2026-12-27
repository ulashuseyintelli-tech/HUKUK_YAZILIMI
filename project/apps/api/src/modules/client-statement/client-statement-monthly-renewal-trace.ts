import type { StatementRenewalBlock } from './client-statement-shared-interest';
import { buildMonthlyStatementSkipDedupeKey } from './client-statement-monthly-skip-trace';

/**
 * AYLIK EKSTRE — YENİLENMESİ GEREKTİĞİ İÇİN GÖNDERİLMEYEN EKSTRENİN KALICI İZİ (FINAL R04 K1-B / K3-A).
 *
 * E-postasız atlamayla aynı görev mekanizması: (büro, müvekkil, dönem) başına `Task.dedupeKey` ile TEK görev; otomatik kapanış ve
 * yeniden gönderim yoktur. Görev tutar, kayıt kimliği ya da iletişim bilgisi taşımaz.
 */
export const MONTHLY_STATEMENT_RENEWAL_REASON = 'RENEWAL_REQUIRED';

const VOID_SET = 'müvekkilin muhasebe ekranındaki "Para birimi başına ekstreler" bölümünden gerekçe yazarak geçersiz kılın';
/** Sistem yeni sürümü neden üretmedi ve insan ne yapmalı. */
const NEXT_STEP: Record<StatementRenewalBlock | 'DELIVERY_BOUND', string> = {
  DELIVERY_BOUND:
    'Bu dönem için teslim kaydı bulunduğundan sistem yeni sürümü kendiliğinden üretmedi. ' +
    'Önce dönemin teslim durumuna bakın; müvekkile ekstre gerekiyorsa güncel ekstreyi "Yenilenmesi Gerekebilecek Ekstreler" listesinden yenileyip ' +
    'elle değerlendirin. Para birimi başına belgelerde: gönderimi hiç denenmemiş (yalnız bekletilmiş) set yenilenebilir ve bekleyen teslim yeni sürüme geçer; ' +
    'gönderimi denenmiş sette yenileme reddedilir. ',
  EMPTY_PERIOD:
    'Güncel kuralda bu dönem için bu müvekkile ait hareket ya da devir yok; yeni sürüm üretilemez ve yenileme reddedilir. ' +
    `Dönemi kontrol edin; eksik kayıt yoksa ekstreyi ${VOID_SET}. `,
  SOURCE_REFUSED:
    'Sistem güncel kuralla yeni sürüm üretemedi: kaynak kayıtları (para birimi, faiz hesabı ya da dosya bağı) doğrulanamadı. ' +
    `Müvekkilin dosyalarındaki kayıtları düzeltip ekstreyi "Yenilenmesi Gerekebilecek Ekstreler" listesinden yenileyin; ekstre gerekmiyorsa ${VOID_SET}. `,
};

/** Caller: ClientStatementMonthlyDeliveryService.recordRenewalTrace() → görev yazımı. */
export function buildMonthlyStatementRenewalTask(input: { tenantId: string; clientId: string; clientName: string; periodKey: string; renewalBlock?: StatementRenewalBlock }) {
  return {
    tenantId: input.tenantId,
    clientId: input.clientId,
    title: `Aylık ekstre gönderilmedi, yenilenmesi gerekiyor: ${input.clientName} (${input.periodKey})`,
    description:
      `Müvekkil: ${input.clientName}\n` +
      `Dönem: ${input.periodKey}\n` +
      'Neden: hazır ekstre eski kuralla üretilmiş ve birden çok müvekkilli bir dosyanın toplam faizini ya da doğrulanmamış oranla hesaplanmış faiz tutarını gösteriyor.\n\n' +
      'Bu ekstre GÖNDERİLMEDİ ve değiştirilmedi. ' +
      NEXT_STEP[input.renewalBlock ?? 'DELIVERY_BOUND'] +
      'Aynı müvekkil ve dönem için yeniden koşu bu görevi tekrarlamaz.',
    status: 'PENDING' as const,
    priority: 'MEDIUM' as const,
    dedupeKey: buildMonthlyStatementSkipDedupeKey(input.tenantId, input.clientId, input.periodKey, MONTHLY_STATEMENT_RENEWAL_REASON),
    createdById: null,
  };
}
