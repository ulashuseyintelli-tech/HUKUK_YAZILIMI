/**
 * Alacağa bağlı iki kayıt: oran çizelgesi ve ödeme çevrimi. SAF; yazım denetimi ile hesabın okuması aynı kuralı kullanır.
 *
 * Oran çizelgesi (`ClaimItem.interestRateSchedule`), günler [validFrom, validTo], iki uç dahil:
 * - AKDI: sözleşmedeki akdi faiz · TEMERRUT: sözleşmede ayrıca yazılı temerrüt faizi. Sabit oranda bitiş boş olabilir.
 * - DOVIZ_BANKA: devlet bankasının yazısındaki, bir yıllık vadeli döviz hesabına ödediği en yüksek oran (3095 m.4/a).
 *   Bitişi yazılmalıdır; gelecek dönemin oranı varsayılmaz.
 * Ödeme çevrimi (`ClaimItem.paymentConversions`): alacaktan farklı para biriminde alınan ödemenin, ödeme günü kuruyla bu
 * alacağın para birimine çevrilmesi. Kur, yabancı paranın bir biriminin TL karşılığıdır.
 *
 * Her satırın yazılı kaynağı zorunludur. Geçersiz kayıt sessizce atlanmaz: hata verir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClaimItemService.updateFromUser() → PUT /claim-items/:id (onay talebi)
 * - toClaimItemInput() → hesap motoru ve takip belgeleri
 * </remarks>
 */
import { Prisma } from '@prisma/client';
import { percentToRate } from '@shared/types';
import type { ClaimBucket, Payment } from '../types/domain.types';
import { isSupportedCurrency } from '../types/common.types';
import { addDays } from '../segments/day-count-calculator';

export const CLAIM_RATE_KINDS = ['AKDI', 'TEMERRUT', 'DOVIZ_BANKA'] as const;
export type ClaimRateKind = (typeof CLAIM_RATE_KINDS)[number];

export interface ClaimRateRow {
  kind: ClaimRateKind;
  currency: string;
  /** YYYY-AA-GG */
  validFrom: string;
  validTo: string | null;
  /** Yıllık yüzde: 24 = %24 */
  annualRatePercent: number;
  /** Sözleşme maddesi ya da banka yazısının tarihi / sayısı. */
  sourceReference: string;
}

export interface PaymentConversionRow {
  paymentId: string;
  paymentCurrency: string;
  rateDate: string;
  /** Yabancı paranın bir biriminin TL karşılığı. */
  rate: number;
  sourceReference: string;
  /** Yazım anında ödeme kaydından okunur; yalnız onaylayanın göreceği özet içindir, hesaba girmez. */
  paymentDate?: string;
  paymentAmount?: number;
}

/** Kayıt kurala uymuyor; ileti kullanıcıya gösterilebilir. */
export class ClaimRateRecordError extends Error {}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KIND_LABEL: Record<ClaimRateKind, string> = { AKDI: 'Akdi faiz', TEMERRUT: 'Temerrüt faizi', DOVIZ_BANKA: 'Banka yazısı' };
const MAX_ROWS = 200;

export const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ClaimRateRecordError('Kayıt biçimi geçersiz.');
  return value as Record<string, unknown>;
};
export const day = (value: unknown, label: string): string => {
  const text = typeof value === 'string' ? value.slice(0, 10) : '';
  const parsed = DAY.test(text) ? new Date(`${text}T00:00:00.000Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) throw new ClaimRateRecordError(`${label} geçerli bir gün değil.`);
  return text;
};
const positive = (value: unknown, label: string, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) throw new ClaimRateRecordError(`${label} sıfırdan büyük bir sayı olmalı.`);
  return value;
};
export const reference = (value: unknown): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 3 || text.length > 300) throw new ClaimRateRecordError('Yazılı kaynak (sözleşme maddesi, banka yazısı ya da kur kaynağı) 3–300 karakter olmalı.');
  return text;
};
const rowsOf = (value: unknown): Record<string, unknown>[] => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ROWS) throw new ClaimRateRecordError(`En çok ${MAX_ROWS} satır yazılabilir.`);
  return value.map(record);
};

/** Çizelge satırları (tür, sonra başlangıç sırasıyla); boş ya da yazılmamışsa boş dizi. */
export function parseClaimRateSchedule(value: unknown, claimCurrency: string): ClaimRateRow[] {
  const rows = rowsOf(value).map((raw): ClaimRateRow => {
    const kind = raw.kind as ClaimRateKind;
    if (!CLAIM_RATE_KINDS.includes(kind)) throw new ClaimRateRecordError('Oran türü akdi faiz, temerrüt faizi ya da banka yazısı olmalı.');
    const validFrom = day(raw.validFrom, 'Oranın başlangıcı');
    const validTo = raw.validTo == null || raw.validTo === '' ? null : day(raw.validTo, 'Oranın bitişi');
    if (validTo && validTo < validFrom) throw new ClaimRateRecordError('Oranın bitişi başlangıcından önce olamaz.');
    const currency = raw.currency ?? claimCurrency;
    if (currency !== claimCurrency) throw new ClaimRateRecordError(`Oran çizelgesi ${String(currency)}, alacak ${claimCurrency}; çizelge alacağın para biriminde olmalı.`);
    if (kind === 'DOVIZ_BANKA' && claimCurrency === 'TRY') throw new ClaimRateRecordError('Banka yazısındaki döviz oranı TL alacağa uygulanmaz.');
    if (kind === 'DOVIZ_BANKA' && !validTo) throw new ClaimRateRecordError('Banka yazısındaki oranın bitiş günü yazılmalı.');
    return {
      kind,
      currency: claimCurrency,
      validFrom,
      validTo,
      annualRatePercent: positive(raw.annualRatePercent, 'Yıllık oran', 1000),
      sourceReference: reference(raw.sourceReference),
    };
  });
  rows.sort((a, b) => a.kind.localeCompare(b.kind) || a.validFrom.localeCompare(b.validFrom));
  for (let i = 1; i < rows.length; i++) {
    const [previous, current] = [rows[i - 1], rows[i]];
    if (previous.kind === current.kind && (!previous.validTo || previous.validTo >= current.validFrom)) {
      throw new ClaimRateRecordError(`${KIND_LABEL[current.kind]} dönemleri çakışıyor; her gün için tek oran yazılmalı.`);
    }
  }
  return rows;
}

/** Çizelge → kovanın oran satırları (kesir). */
export function toBucketRateSchedule(rows: readonly ClaimRateRow[]): NonNullable<ClaimBucket['rateSchedule']> {
  return rows.map((row) => ({
    id: `${row.kind}-${row.validFrom}`,
    kind: row.kind,
    validFrom: row.validFrom,
    validTo: row.validTo,
    annualRate: percentToRate(row.annualRatePercent),
    source: `${KIND_LABEL[row.kind]}: ${row.sourceReference}`,
  }));
}

export function parsePaymentConversions(value: unknown, claimCurrency: string): PaymentConversionRow[] {
  const rows = rowsOf(value).map((raw): PaymentConversionRow => {
    const paymentId = typeof raw.paymentId === 'string' ? raw.paymentId.trim() : '';
    if (!paymentId) throw new ClaimRateRecordError('Çevrilecek ödeme seçilmeli.');
    const paymentCurrency = String(raw.paymentCurrency ?? '');
    if (!isSupportedCurrency(paymentCurrency) || paymentCurrency === claimCurrency || (paymentCurrency !== 'TRY' && claimCurrency !== 'TRY')) {
      throw new ClaimRateRecordError(`${paymentCurrency || 'Para birimi yazılmamış'} ödeme ${claimCurrency} alacağa TL kuruyla çevrilemez.`);
    }
    return {
      paymentId,
      paymentCurrency,
      rateDate: day(raw.rateDate, 'Kur günü'),
      rate: positive(raw.rate, 'Kur', 1_000_000),
      sourceReference: reference(raw.sourceReference),
    };
  });
  if (new Set(rows.map((row) => row.paymentId)).size !== rows.length) throw new ClaimRateRecordError('Aynı ödeme için birden çok kur yazılmış.');
  return rows;
}

const trDate = (iso: string): string => iso.split('-').reverse().join('.');

/**
 * Ödemeyi alacağın para birimine çevirir (kuruşa yarım yukarı yuvarlar). Kur günü ödeme gününden sonraysa null: ödeme
 * gününde bilinmeyen kur kullanılmaz.
 *
 * <remarks>Çağrıldığı yerler: applyPaymentConversions().</remarks>
 */
export function convertPayment(payment: Payment, row: PaymentConversionRow, claimCurrency: string): { payment: Payment; note: string } | null {
  if (payment.currency !== row.paymentCurrency || row.rateDate > payment.date) return null;
  // Ondalık aritmetik: kayan noktalı çarpım yarım kuruşu aşağı kaydırabilir
  const paid = new Prisma.Decimal(payment.amount);
  const amount = (claimCurrency === 'TRY' ? paid.times(row.rate) : paid.dividedBy(row.rate)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();
  if (!(amount > 0)) return null;
  const late = row.rateDate === payment.date ? '' : ` Kur ödeme gününün (${trDate(payment.date)}) değil; o gün kur yayımlanmadığını doğrulayın.`;
  return {
    payment: { ...payment, amount, currency: claimCurrency as Payment['currency'] },
    note: `${trDate(payment.date)} günlü ${payment.amount} ${payment.currency} ödeme, ${trDate(row.rateDate)} günlü ${row.rate} kuruyla ${amount} ${claimCurrency} sayıldı (kaynak: ${row.sourceReference}).${late}`,
  };
}

/** Banka yazısı oranı faiz başlangıcından itibaren birer yıllık dönemlerde sabit mi? Dönem içinde değişen gün → o gün. */
export function midYearRateChange(start: string, pieceStarts: readonly string[]): string | null {
  const anniversary = (from: string): boolean => from.slice(5) === start.slice(5) || (start.endsWith('-02-29') && addDays(from, 1).endsWith('-03-01'));
  return pieceStarts.find((from) => from !== start && !anniversary(from)) ?? null;
}
