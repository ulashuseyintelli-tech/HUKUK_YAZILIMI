/**
 * K-21: alacaktan farklı para biriminde alınan ödeme. SAF.
 *
 * Kaydedilmiş ödeme günü kuru varsa ödeme alacağın para birimine çevrilir. Yoksa hangi alacağa ne kadar sayılacağı
 * bilinmez: ödeme yok sayılmaz, tahmin de edilmez; dosyanın asıl alacak bakiyesi durur (`unconverted`).
 * Ödemenin para biriminde masraf / fer'i varsa ve ödeme onların toplamını aşmıyorsa çevrim gerekmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseBalanceService.computeCaseBalance()
 * - runGoldenScenarioUnit() (servisin DB'siz eşi)
 * </remarks>
 */
import type { Payment } from '../types/domain.types';
import { convertPayment, type PaymentConversionRow } from '../calc-prep/claim-rate-records';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { fromCents, toCents } from '../allocation/minor-unit';
import type { ComponentWarning } from './fee-buckets';

export interface ConvertedPaymentSource {
  amount: number;
  currency: string;
  rate: number;
  rateDate: string;
  source: string;
}

export interface PaymentConversionResult {
  payments: Payment[];
  /** Çevrilen ödemenin asıl tutarı ve kuru (ödeme kimliğiyle). */
  converted: Map<string, ConvertedPaymentSource>;
  warnings: ComponentWarning[];
  unconverted: boolean;
}

export interface ConversionScope {
  payments: Payment[];
  records: ReadonlyArray<{ row: PaymentConversionRow; claimItemId: string; currency: string }>;
  principalCurrencies: readonly string[];
  /** Masraf ve fer'i kalemleri. */
  components: ReadonlyArray<{ currency: string; amount: number }>;
}

const trDate = (iso: string): string => iso.split('-').reverse().join('.');

export function applyPaymentConversions({ payments, records, principalCurrencies, components }: ConversionScope): PaymentConversionResult {
  const principals = [...new Set(principalCurrencies.map((raw) => classifyCurrency(raw).currency))];
  const room = new Map<string, bigint>();
  for (const row of components) {
    const { currency } = classifyCurrency(row.currency);
    room.set(currency, (room.get(currency) ?? 0n) + toCents(row.amount));
  }
  const converted: PaymentConversionResult['converted'] = new Map();
  const warnings: ComponentWarning[] = [];
  let unconverted = false;
  const out = payments.map((payment) => {
    const own = records.filter(({ row }) => row.paymentId === payment.id);
    const target = own.length === 1 ? convertPayment(payment, own[0].row, own[0].currency) : null;
    if (target) {
      const { rate, rateDate, sourceReference } = own[0].row;
      converted.set(payment.id, { amount: payment.amount, currency: payment.currency, rate, rateDate, source: sourceReference });
      warnings.push({ claimItemId: own[0].claimItemId, currency: own[0].currency, code: 'PAYMENT_CONVERTED', message: target.note });
      return target.payment;
    }
    const { currency, blockedReason } = classifyCurrency(payment.currency);
    if (principals.length === 0 || blockedReason) return payment;
    if (own.length === 0) {
      if (principals.includes(currency)) return payment;
      const left = (room.get(currency) ?? 0n) - toCents(payment.amount);
      if (left >= 0n) {
        room.set(currency, left);
        return payment;
      }
    }
    unconverted = true;
    for (const claimCurrency of principals) {
      warnings.push({
        claimItemId: payment.id,
        currency: claimCurrency,
        code: 'PAYMENT_CONVERSION_REQUIRED',
        message: own.length > 0
          ? `${trDate(payment.date)} günlü ${payment.currency} ödemenin kur kaydı kullanılamıyor (birden çok kayıt, farklı para birimi ya da ödemeden sonraki kur günü). Kaydı düzeltin.`
          : `${trDate(payment.date)} günlü ${fromCents(toCents(payment.amount))} ${payment.currency} ödeme ${claimCurrency} alacağa sayılamadı: ödeme günü kuru ve kaynağı kayıtlı değil. Kuru kaynağıyla alacak kalemine yazın; bakiye o zamana kadar hesaplanmaz.`,
      });
    }
    return payment;
  });
  return { payments: out, converted, warnings, unconverted };
}
