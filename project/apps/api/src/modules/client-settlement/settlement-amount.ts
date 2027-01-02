import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/** Mali tutar kolonlarının üst sınırı: Decimal(15,2). */
const COLUMN_MAX = '9999999999999.99';

/**
 * İstekteki ödeme / mahsup tutarı. Kolona yazılamayacak tutar baştan reddedilir: yoksa talep açılıp onaylanır, ama hiç kesinleşemez.
 * Yuvarlama yapılmaz. Masraf ödemesindeki ölçüyle aynıdır (`normalizeExpensePayment`).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientPayoutService.parseAmount() → ödeme talebi ve kesinleştirme
 * - ClientOffsetService.parsePositiveAmount() → mahsup önizlemesi ve uygulaması
 * </remarks>
 */
export function parseSettlementAmount(raw: string | number, code: string): Prisma.Decimal {
  let amount: Prisma.Decimal | null = null;
  try {
    amount = new Prisma.Decimal(raw);
  } catch { /* sayı değil: aşağıda aynı neden yazılır */ }
  if (!amount || !amount.gt(0) || amount.gt(COLUMN_MAX) || amount.decimalPlaces() > 2) {
    throw new BadRequestException({
      code,
      message: 'Tutar pozitif, en fazla iki ondalık haneli ve en çok 9.999.999.999.999,99 olmalıdır. Kayıt yapılmadı.',
    });
  }
  return amount;
}
