import { BadRequestException } from '@nestjs/common';
import { amountLabel } from './takip-talebi-interest-parity';

/** İki belgeye basılacak tutarlar; bilinmeyen tutar null'dur, 0 sayılmaz. */
export interface PrintedClaimAmounts {
  readonly currency: string;
  readonly principal: number;
  readonly interest: number | null;
  readonly expenses: number;
  readonly total: number | null;
}

export const PAYMENT_ORDER_DIFFERENCE_CODE = 'TAKIP_TALEBI_ODEME_EMRI_FARKI';

const FIELDS = [['principal', 'asıl alacak'], ['interest', 'işlemiş faiz'], ['expenses', 'masraf ve yan alacak'], ['total', 'toplam']] as const;

/**
 * Takip talebi ile ödeme emrine yazılacak tutar ve para birimi farkları (owner kararı 31.12.2026, soru 12-A). SAF: hangisinin doğru
 * olduğunu seçmez. Faiz türü, oranı ve günü iki belgede aynı cümleden yazıldığından burada yalnız tutarlar karşılaştırılır.
 */
export function paymentOrderDifferences(request: PrintedClaimAmounts, order: PrintedClaimAmounts): string[] {
  if (request.currency !== order.currency) return [`para birimi (takip talebi: ${request.currency}; ödeme emri: ${order.currency})`];
  const label = (value: number | null) => (value === null ? 'hesaplanamadı' : amountLabel(value, request.currency));
  const cents = (value: number | null) => (value === null ? null : Math.round(value * 100));
  return FIELDS.filter(([field]) => cents(request[field]) !== cents(order[field]) || request[field] === null)
    .map(([field, name]) => `${name} (takip talebi: ${label(request[field])}; ödeme emri: ${label(order[field])})`);
}

/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentService.generatePaymentOrder() → GET /documents/case/:caseId/payment-order
/// </remarks>
export function assertPaymentOrderMatchesRequest(request: PrintedClaimAmounts, order: PrintedClaimAmounts): void {
  const farklar = paymentOrderDifferences(request, order);
  if (farklar.length === 0) return;
  throw new BadRequestException({
    code: PAYMENT_ORDER_DIFFERENCE_CODE,
    message: `Ödeme emrine yazılacak alacak takip talebindekiyle aynı değil; belge üretilmedi. Farklar: ${farklar.join('; ')}. Alacak kaydı belge hazırlanırken değişmiş olabilir; yeniden deneyin, fark sürerse alacak kalemlerini kontrol edin.`,
    farklar,
  });
}
