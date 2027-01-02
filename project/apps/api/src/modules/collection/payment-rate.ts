import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FX_RATE_TYPES, type FxRateType } from '../case/fx-claim/fx-claim';
import { ClaimRateRecordError, convertPayment, parsePaymentConversions } from '../interest-engine/calc-prep/claim-rate-records';
import { PAYMENT_RATE_PENDING_HOLD_CODE } from './collection-allocation-hold';

/**
 * S7-A: döviz alacağına Türk Lirasıyla, S52-A: Türk Lirasına çevrilmiş alacağa dövizle yapılan ödemenin ödeme günü kuru. Kur tahmin edilmez ve dışarıdan okunmaz; kullanıcı kaynağıyla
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
  /** S52-A: kurun dayanağı (sözleşme, ödeme kabulü, hukuki dayanak). Borç TL'ye çevrilmişse zorunlu. */
  readonly basis: string | null;
}

const refuse = (message: string, code = 'PAYMENT_RATE_INVALID') => new BadRequestException({ code, message });
const MAX_RATE = 1_000_000;
const MAX_BASIS = 500;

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
  if (raw.basis !== undefined && raw.basis !== null && typeof raw.basis !== 'string') throw refuse('Kurun dayanağı okunamadı.');
  const basis = typeof raw.basis === 'string' ? raw.basis.trim() : '';
  if (basis.length > MAX_BASIS) throw refuse(`Kurun dayanağı en çok ${MAX_BASIS} karakter olabilir.`);
  let row: { rateDate: string; sourceReference: string };
  try {
    [row] = parsePaymentConversions([{ paymentId: 'x', paymentCurrency: 'TRY', rate: raw.rate, rateDate: raw.rateDate, sourceReference: raw.source }], 'USD');
  } catch (error) {
    if (error instanceof ClaimRateRecordError) throw refuse(error.message);
    throw error;
  }
  return { rate: raw.rate, rateDate: row.rateDate, rateType: raw.rateType as FxRateType, source: row.sourceReference, noRateOnPaymentDay: raw.noRateOnPaymentDay === true, basis: basis || null };
}

/**
 * Ödemenin alacağın para birimindeki karşılığı. Hesap motorunun ödeme çevrimiyle aynı işlev ve yuvarlama kullanılır.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.completeHeldAllocation()</remarks>
 */
export function convertedDebtAmount(
  payment: { id: string; amount: number; currency: string; day: string },
  debt: { currency: string; caseRateType: string | null; converted?: boolean },
  rate: PaymentRateInput,
): number {
  // S52-A: alacak başka günün kuruyla TL'ye çevrildi; ödemenin hangi kurla sayılacağı kendiliğinden belli değildir
  if (debt.converted && (rate.basis ?? '').length < 3) {
    throw refuse('Ödeme günü kurunun dayanağını yazın: sözleşme hükmü, ödemenin kabul koşulu ya da hukuki dayanak.', 'PAYMENT_RATE_BASIS_REQUIRED');
  }
  if (rate.rateDate > payment.day) throw refuse('Kur günü ödeme gününden sonra olamaz.');
  if (rate.rateDate < payment.day && !rate.noRateOnPaymentDay) {
    throw refuse('Kur günü ödeme gününden önce. Ödeme günü kur yayımlanmadıysa bunu işaretleyin; yayımlandıysa ödeme gününün kurunu yazın.', 'PAYMENT_RATE_DAY_NOT_CONFIRMED');
  }
  if (rate.rateDate === payment.day && rate.noRateOnPaymentDay) throw refuse('Ödeme gününün kuru yazılmış; "ödeme günü kur yayımlanmadı" işaretini kaldırın.');
  if (!debt.converted && debt.caseRateType && debt.caseRateType !== rate.rateType) {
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

/**
 * Borçtan artan bölümün ödeme para birimindeki tutarı. Ödemenin tamamı borca sayıldıysa yuvarlama farkı artan sayılmaz.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.settleLedgerAllocationInTx() ve completeHeldAllocation()</remarks>
 */
export function paymentCurrencyRemainder(paymentAmount: number, debtAmount: number, allocatedAmount: number, rate: number, paymentCurrency = 'TRY'): number {
  if (allocatedAmount >= debtAmount) return 0;
  const allocated = new Prisma.Decimal(allocatedAmount);
  const used = (paymentCurrency === 'TRY' ? allocated.times(rate) : allocated.div(rate)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return Prisma.Decimal.max(0, new Prisma.Decimal(paymentAmount).minus(used)).toNumber();
}

/** Kayıtlı kur, istekteki kurla aynı mı? (tekrar isteği) */
export const samePaymentRate = (saved: { rate: Prisma.Decimal; rateDate: Date; rateType: string; rateSource: string; rateBasis?: string | null }, rate: PaymentRateInput): boolean =>
  saved.rate.equals(rate.rate) && saved.rateDate.toISOString().slice(0, 10) === rate.rateDate && saved.rateType === rate.rateType && saved.rateSource === rate.source &&
  (saved.rateBasis ?? null) === rate.basis;

/**
 * S52-A: ödeme, Türk Lirasına çevrilmiş borçtan düşebilir mi? Alacağın kuru yazılmamışsa TL borç bilinmez; çevrim gününden önceki ödemenin
 * hangi tutara sayılacağı ise avukat kararıdır. İkisinde de mahsup yapılmaz. Neden ya da null.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.create() ve completeHeldAllocation(), CasePaymentPreviewService.preview()</remarks>
 */
export function convertedDebtRefusal(debt: { rate: number | null; rateDay: string | null } | null, day: string): { code: string; message: string } | null {
  if (!debt) return null;
  if (debt.rate === null || !debt.rateDay) {
    return { code: 'FX_CLAIM_RATE_MISSING', message: 'Alacak Türk Lirasına çevriliyor ama alacağın kuru ya da kur günü yazılmamış. Önce dosyanın Döviz Talebi bölümünü tamamlayın; ödeme borca sayılmadı.' };
  }
  if (day < debt.rateDay) {
    return { code: 'PAYMENT_BEFORE_CLAIM_CONVERSION', message: 'Ödeme, alacağın Türk Lirasına çevrildiği günden önce. Çevrimden önceki ödemenin hangi tutara sayılacağı belli değil; avukat incelemesi gerekir. Ödeme borca sayılmadı.' };
  }
  return null;
}

export const PAYMENT_RATE_SHARED_LIABILITY = 'PAYMENT_RATE_SHARED_LIABILITY';

/**
 * Paylı ya da tutarla sınırlı sorumluluk seçilmiş dosyada, borçlunun sınırından farklı para biriminde borca sayılacak ödeme alınmaz: aşan bölümün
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
    ? 'Dosyada paylı ya da tutarla sınırlı borçlu sorumluluğu seçili. Bu dosyalarda döviz alacağına kurla sayılacak ödeme henüz kaydedilemiyor; ödeme kaydedilmedi.'
    : null;
}

export const FX_CLAIM_LOCKED = 'FX_CLAIM_LOCKED_BY_PAYMENT';

/**
 * Kurla sayılan (ya da kuru beklenen) ödeme veya çevrilmiş borca yapılan ödeme varken dosyanın talep biçimi, kuru ve para birimi değişmez: ödemenin borca nasıl sayılacağı ona bağlıdır.
 * Mali izni olmayana tahsilatın varlığı söylenmez.
 *
 * <remarks>Çağrıldığı yerler: CaseService.update() → PUT /cases/:id (dosya mahsup kilidi altında)</remarks>
 */
export async function assertFxClaimUnlocked(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, financeHidden: boolean): Promise<void> {
  const pendingRate: Prisma.CollectionWhereInput = { allocationHold: { is: { status: 'HELD', metadata: { path: ['details', 'reasonCode'], equals: PAYMENT_RATE_PENDING_HOLD_CODE } } } };
  const recorded = await db.collection.count({
    where: {
      ...scope, status: 'CONFIRMED',
      OR: [
        { currency: 'TRY', ledgerEntries: { some: { entryType: 'PAYMENT', status: 'CONFIRMED', currency: { not: 'TRY' } } } },
        { ledgerEntries: { some: { entryType: 'PAYMENT', status: 'CONFIRMED', allocations: { some: { debtAmount: { not: null } } } } } },
        pendingRate,
      ],
    },
  });
  if (recorded === 0) return;
  throw new ConflictException({
    code: FX_CLAIM_LOCKED,
    message: financeHidden
      ? 'Bu dosyanın döviz talebi şu an değiştirilemez; dosyanın mali yetkilisine danışın.'
      : 'Dosyada döviz talebinin kuruna göre borca sayılan ya da kuru beklenen tahsilat var; döviz talebi, kuru, kur türü ve para birimi değiştirilemez. Değişiklik gerekiyorsa önce bu tahsilat iptal edilmelidir.',
  });
}
