/**
 * K-21: alacaktan farklı para biriminde alınan ödeme. SAF.
 *
 * Kaydedilmiş ödeme günü kuru varsa ödeme alacağın para birimine çevrilir. Yoksa hangi alacağa ne kadar sayılacağı
 * bilinmez: ödeme yok sayılmaz, tahmin de edilmez; dosyanın asıl alacak bakiyesi durur (`stopCode`).
 * Ödeme önce kendi para birimindeki, ödeme gününde var olan açık masraf ve fer'iyi kapatır; yalnız artan tutar çevrilir. Artan
 * yoksa çevrim gerekmez. Günü yazılmamış masraf varken artanın ne kadar olduğu bilinmez: hesap durur.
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
import { feeDayMissingMessage, type ComponentWarning } from './fee-buckets';

/** Çevrilen tutar ve kuru; ödemenin masraf ve fer'iye giden bölümü burada değildir. */
export interface ConvertedPaymentSource {
  amount: number;
  currency: string;
  rate: number;
  rateDate: string;
  source: string;
}

export interface PaymentConversionResult {
  /** Bölünen ödeme aynı kimlikle iki para biriminde birer kayıttır. */
  payments: Payment[];
  /** Çevrilen bölümün asıl tutarı ve kuru (ödeme kimliğiyle). */
  converted: Map<string, ConvertedPaymentSource>;
  warnings: ComponentWarning[];
  stopCode: 'PAYMENT_CONVERSION_REQUIRED' | 'FEE_DAY_MISSING' | null;
}

export interface ConversionScope {
  payments: Payment[];
  records: ReadonlyArray<{ row: PaymentConversionRow; claimItemId: string; currency: string }>;
  principalCurrencies: readonly string[];
  /** Alacak dövizden Türk Lirasına çevrildi: dövizle alınan ödemenin kuru alacak kalemine yazılamaz. */
  claimsConverted?: boolean;
  /** Masraf ve fer'i kalemleri. */
  components: ReadonlyArray<{ label: string; currency: string; amount: number; bornOn?: string; knownBy?: string }>;
}

const trDate = (iso: string): string => iso.split('-').reverse().join('.');

export function applyPaymentConversions({ payments, records, principalCurrencies, components, claimsConverted }: ConversionScope): PaymentConversionResult {
  const principals = [...new Set(principalCurrencies.map((raw) => classifyCurrency(raw).currency))];
  const open = components.map((row) => ({ ...row, currency: classifyCurrency(row.currency).currency, left: toCents(row.amount) }));
  /** Ödemenin kendi para birimindeki masraf ve fer'iye giden bölümü. */
  const takeFees = (currency: string, date: string, amount: bigint): bigint => {
    let left = amount;
    for (const fee of open) {
      if (fee.currency !== currency || (fee.bornOn ?? fee.knownBy ?? date) > date) continue;
      const part = fee.left < left ? fee.left : left;
      fee.left -= part;
      left -= part;
    }
    return amount - left;
  };
  const converted: PaymentConversionResult['converted'] = new Map();
  const warnings: ComponentWarning[] = [];
  let stopCode: PaymentConversionResult['stopCode'] = null;
  const stop = (code: NonNullable<typeof stopCode>, claimItemId: string, messageFor: (claimCurrency: string) => string): void => {
    stopCode ??= code;
    for (const currency of principals) warnings.push({ claimItemId, currency, code, message: messageFor(currency) });
  };
  // Motorla aynı sıra: masrafı önceki ödeme kapatır
  const ordered = [...payments].sort((a, b) => a.date.localeCompare(b.date) || (a.recordedAt ?? '').localeCompare(b.recordedAt ?? '') || a.id.localeCompare(b.id));
  const out = ordered.flatMap((payment): Payment[] => {
    const own = records.filter(({ row }) => row.paymentId === payment.id);
    const { currency, blockedReason } = classifyCurrency(payment.currency);
    if (blockedReason || (principals.length === 0 && own.length === 0)) return [payment];
    if (own.length > 0 && !(own.length === 1 && convertPayment(payment, own[0].row, own[0].currency))) {
      stop('PAYMENT_CONVERSION_REQUIRED', payment.id, () =>
        `${trDate(payment.date)} günlü ${payment.currency} ödemenin kur kaydı kullanılamıyor (birden çok kayıt, farklı para birimi ya da ödemeden sonraki kur günü). Kaydı düzeltin.`);
      return [payment];
    }
    const total = toCents(payment.amount);
    const toFees = takeFees(currency, payment.date, total);
    const rest = total - toFees;
    if (rest === 0n || (own.length === 0 && principals.includes(currency))) return [payment];
    const undated = open.find((fee) => fee.currency === currency && !fee.bornOn && fee.knownBy && fee.knownBy > payment.date && fee.left > 0n);
    if (undated) {
      stop('FEE_DAY_MISSING', payment.id, () => feeDayMissingMessage(undated.label, payment.date));
      return [payment];
    }
    if (own.length === 0) {
      stop('PAYMENT_CONVERSION_REQUIRED', payment.id, (claimCurrency) =>
        `${trDate(payment.date)} günlü ${fromCents(total)} ${payment.currency} ödeme ${claimCurrency} alacağa sayılamadı: ${claimsConverted && payment.currency !== 'TRY' ? 'alacak dövizden Türk Lirasına çevrilmiş, bu ödeme ise ödeme günü kuru yazılmadan borçtan düşülmüş. Tahsilatı iptal edip gerekçesiyle yeniden kaydedin, ardından ödeme günü kurunu yazın; bakiye o zamana kadar hesaplanmaz.' : 'ödeme günü kuru ve kaynağı kayıtlı değil. Kuru kaynağıyla alacak kalemine yazın; bakiye o zamana kadar hesaplanmaz.'}`);
      return [payment];
    }
    const [{ row, currency: claimCurrency, claimItemId }] = own;
    const target = convertPayment({ ...payment, amount: fromCents(rest) }, row, claimCurrency);
    // Artan, alacağın para biriminde bir kuruş etmiyor: uygulanmayan ödeme olarak kendi para biriminde görünür
    if (!target) return [payment];
    converted.set(payment.id, { amount: fromCents(rest), currency: payment.currency, rate: row.rate, rateDate: row.rateDate, source: row.sourceReference });
    const before = toFees > 0n ? ` Aynı ödemenin ${fromCents(toFees)} ${payment.currency} tutarı önce masraf ve fer'iye sayıldı.` : '';
    warnings.push({ claimItemId, currency: claimCurrency, code: 'PAYMENT_CONVERTED', message: target.note + before });
    return toFees > 0n ? [{ ...payment, amount: fromCents(toFees) }, target.payment] : [target.payment];
  });
  return { payments: out, converted, warnings, stopCode };
}
