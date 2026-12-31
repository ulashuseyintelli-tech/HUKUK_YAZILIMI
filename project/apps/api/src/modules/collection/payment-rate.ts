import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FX_RATE_TYPES, type FxRateType } from '../case/fx-claim/fx-claim';
import { ClaimRateRecordError, convertPayment, parsePaymentConversions } from '../interest-engine/calc-prep/claim-rate-records';
import { PAYMENT_RATE_PENDING_HOLD_CODE } from './collection-allocation-hold';

/**
 * S7-A: döviz alacağına Türk Lirasıyla yapılan ödemenin ödeme günü kuru. Kur tahmin edilmez ve dışarıdan okunmaz; kullanıcı kaynağıyla
 * yazar. Kur yazılana kadar tahsilat gerçek tutarıyla durur, hiçbir borca sayılmaz.
 */
export interface PaymentRateInput {
  /** Yabancı paranın bir biriminin TL karşılığı. */
  readonly rate: number;
  /** YYYY-AA-GG */
  readonly rateDate: string;
  readonly rateType: FxRateType;
  readonly source: string;
  readonly noRateOnPaymentDay: boolean;
}

const refuse = (message: string, code = 'PAYMENT_RATE_INVALID') => new BadRequestException({ code, message });
const MAX_RATE = 1_000_000;

/**
 * İstek gövdesindeki kur; yazılmamışsa null. Eksik ya da bozuk alan yok sayılmaz, istek durur.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.completeHeldAllocation() → POST /cases/:id/collections/:collectionId/allocation/complete</remarks>
 */
export function readPaymentRate(value: unknown): PaymentRateInput | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw refuse('Ödeme günü kuru okunamadı.');
  const raw = value as Record<string, unknown>;
  if (typeof raw.rate !== 'number' || !Number.isFinite(raw.rate) || raw.rate <= 0 || raw.rate > MAX_RATE) throw refuse('Kur sıfırdan büyük bir sayı olmalı.');
  if (new Prisma.Decimal(raw.rate).decimalPlaces() > 6) throw refuse('Kur en çok altı ondalık basamakla yazılır.');
  if (!FX_RATE_TYPES.includes(raw.rateType as FxRateType)) throw refuse('Kur türünü seçin: efektif satış ya da döviz satış.');
  let row: { rateDate: string; sourceReference: string };
  try {
    [row] = parsePaymentConversions([{ paymentId: 'x', paymentCurrency: 'TRY', rate: raw.rate, rateDate: raw.rateDate, sourceReference: raw.source }], 'USD');
  } catch (error) {
    if (error instanceof ClaimRateRecordError) throw refuse(error.message);
    throw error;
  }
  return { rate: raw.rate, rateDate: row.rateDate, rateType: raw.rateType as FxRateType, source: row.sourceReference, noRateOnPaymentDay: raw.noRateOnPaymentDay === true };
}

/**
 * Ödemenin alacağın para birimindeki karşılığı. Hesap motorunun ödeme çevrimiyle aynı işlev ve yuvarlama kullanılır.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.completeHeldAllocation()</remarks>
 */
export function convertedDebtAmount(
  payment: { id: string; amount: number; currency: string; day: string },
  debt: { currency: string; caseRateType: string | null },
  rate: PaymentRateInput,
): number {
  if (rate.rateDate > payment.day) throw refuse('Kur günü ödeme gününden sonra olamaz.');
  if (rate.rateDate < payment.day && !rate.noRateOnPaymentDay) {
    throw refuse('Kur günü ödeme gününden önce. Ödeme günü kur yayımlanmadıysa bunu işaretleyin; yayımlandıysa ödeme gününün kurunu yazın.', 'PAYMENT_RATE_DAY_NOT_CONFIRMED');
  }
  if (rate.rateDate === payment.day && rate.noRateOnPaymentDay) throw refuse('Ödeme gününün kuru yazılmış; "ödeme günü kur yayımlanmadı" işaretini kaldırın.');
  if (debt.caseRateType && debt.caseRateType !== rate.rateType) {
    throw refuse(`Dosyanın Döviz Talebi bölümünde ${debt.caseRateType === 'EFEKTIF_SATIS' ? 'efektif satış' : 'döviz satış'} kuru seçili; ödeme kuru da aynı türden olmalı.`, 'PAYMENT_RATE_TYPE_MISMATCH');
  }
  const converted = convertPayment(
    { id: payment.id, amount: payment.amount, currency: payment.currency, date: payment.day } as Parameters<typeof convertPayment>[0],
    { paymentId: payment.id, paymentCurrency: payment.currency, rateDate: rate.rateDate, rate: rate.rate, sourceReference: rate.source },
    debt.currency,
  );
  if (!converted) throw refuse(`Ödeme bu kurla bir ${debt.currency} kuruşu bile etmiyor; kuru kontrol edin.`);
  return converted.payment.amount;
}

/** Borçtan artan bölümün ödeme para birimindeki tutarı. Ödemenin tamamı borca sayıldıysa yuvarlama farkı artan sayılmaz. */
export function paymentCurrencyRemainder(paymentAmount: number, debtAmount: number, allocatedAmount: number, rate: number): number {
  if (allocatedAmount >= debtAmount) return 0;
  const used = new Prisma.Decimal(allocatedAmount).times(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return Prisma.Decimal.max(0, new Prisma.Decimal(paymentAmount).minus(used)).toNumber();
}

/** Kayıtlı kur, istekteki kurla aynı mı? (tekrar isteği) */
export const samePaymentRate = (saved: { rate: Prisma.Decimal; rateDate: Date; rateType: string; rateSource: string }, rate: PaymentRateInput): boolean =>
  saved.rate.equals(rate.rate) && saved.rateDate.toISOString().slice(0, 10) === rate.rateDate && saved.rateType === rate.rateType && saved.rateSource === rate.source;

export const PAYMENT_RATE_SHARED_LIABILITY = 'PAYMENT_RATE_SHARED_LIABILITY';

/**
 * İlk sürümde paylı ya da tutarla sınırlı sorumluluk seçilmiş dosyada TL ödeme alınmaz: sınır döviz, ödeme TL'dir ve aşan bölümün
 * hangi borçluya nasıl yazılacağı kararlaştırılmamıştır. Neden cümlesi ya da null.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CollectionService.create() ve completeHeldAllocation() → dosya kilidi altında
 * - CasePaymentPreviewService.preview() → aynı neden kayıttan önce gösterilir
 * </remarks>
 */
export async function sharedLiabilityRefusal(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }): Promise<string | null> {
  const limited = await db.claimItemLiabilitySet.count({ where: { ...scope, status: 'ACTIVE', mode: { in: ['PROPORTIONAL', 'CAPPED'] }, claimItem: { status: 'ACTIVE' } } });
  return limited > 0
    ? 'Dosyada paylı ya da tutarla sınırlı borçlu sorumluluğu seçili. Bu dosyalarda döviz alacağına Türk Lirası ödeme henüz kaydedilemiyor; ödeme kaydedilmedi.'
    : null;
}

export const FX_CLAIM_LOCKED = 'FX_CLAIM_LOCKED_BY_PAYMENT';

/**
 * TL ödeme kaydedildikten sonra dosyanın talep biçimi, kur türü ve para birimi değişmez: ödemenin borca nasıl sayılacağı ona bağlıdır.
 * Mali izni olmayana tahsilatın varlığı söylenmez.
 *
 * <remarks>Çağrıldığı yerler: CaseService.update() → PUT /cases/:id (dosya mahsup kilidi altında)</remarks>
 */
export async function assertFxClaimUnlocked(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, financeHidden: boolean): Promise<void> {
  const recorded = await db.collection.count({
    where: {
      ...scope, status: 'CONFIRMED',
      currency: 'TRY',
      OR: [{ ledgerEntries: { some: { entryType: 'PAYMENT', status: 'CONFIRMED', currency: { not: 'TRY' } } } }, { allocationHold: { is: { status: 'HELD', metadata: { path: ['details', 'reasonCode'], equals: PAYMENT_RATE_PENDING_HOLD_CODE } } } }],
    },
  });
  if (recorded === 0) return;
  throw new ConflictException({
    code: FX_CLAIM_LOCKED,
    message: financeHidden
      ? 'Bu dosyanın döviz talebi şu an değiştirilemez; dosyanın mali yetkilisine danışın.'
      : 'Dosyada Türk Lirası tahsilat var; döviz talebi, kur türü ve para birimi değiştirilemez. Değişiklik gerekiyorsa önce bu tahsilat iptal edilmelidir.',
  });
}
