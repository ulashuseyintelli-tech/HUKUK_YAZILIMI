/**
 * Dövizli alacağın talep biçimine göre hesap para birimi (K-20, H-01). SAF.
 *
 * - Fiilî ödeme günündeki kur ve aynen ödeme: alacak dövizde kalır, 3095 s.K. m.4/a faizi sürer.
 * - Takip tarihindeki kur: takip gününe kadar işleyen döviz faizi (ya da kayıtlı takip öncesi faiz) ile asıl alacak o günün
 *   kuruyla Türk Lirasına çevrilir; takipten sonra yalnız çevrilen asıl alacağa TL faizi işler.
 * - Vade günündeki kur: asıl alacak vade kuruyla çevrilir, faiz baştan TL faizidir.
 * - Belirlenen Türk Lirası karşılığı: tutarın ne kadarının asıl alacak olduğu yazılı değildir, hesap durur.
 *
 * TL'ye uygulanacak faiz türü tahmin edilmez: kalemin kendi TL türü, yoksa dosyada açıkça seçilmiş tür kullanılır; ikisi de
 * yoksa hesap durur. Kur, kur günü, kur türü ya da kaynağı eksikse de durur.
 *
 * Talep biçimi seçilmemişse hesap durur. Dosyanın para birimi Türk Lirası iken biçim kaydedilemez; o dosyadaki döviz kalemi
 * dövizde hesaplanır ve uyarı taşır.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
import { Prisma } from '@prisma/client';
import { isExplicitCaseInterestType } from '../../../common/case-interest-type-source';
import type { FxClaimForm } from '../../case/fx-claim/fx-claim';
import type { ClaimItemInput, PrincipalCarryItem, PrincipalStopCode } from '../assembler/claim-bucket-assembler';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { tryMapInterestTypeString } from '../mapping/interest-type-bridge';
import { InterestTypeCode, type ClaimBucket, type Payment } from '../types/domain.types';
import type { ComponentWarning } from './fee-buckets';

/** Dosya kaydının döviz talep alanları (günler ISO). */
export interface FxClaimRecord {
  currency: string | null;
  form: FxClaimForm | null;
  rateDay: string | null;
  rate: number | null;
  rateType: string | null;
  rateSource: string | null;
}

export type FxStopCode = Exclude<Extract<PrincipalStopCode, `FX_${string}`>, 'FX_COMPONENT_NOT_CONVERTED'>;

export interface FxConversionPlan {
  form: 'TAKIP_TARIHI_KURU' | 'VADE_KURU';
  currency: string;
  rate: number;
  rateDay: string;
  rateText: string;
  rateSource: string;
  /** Türk Lirasına çevrilecek kalemler ve TL'ye uygulanacak tür. */
  tlTypes: ReadonlyMap<string, InterestTypeCode | null>;
}

export interface FxClaimDecision {
  plan: FxConversionPlan | null;
  stops: ReadonlyMap<string, FxStopCode>;
  warnings: ComponentWarning[];
}

const TL_TYPES: ReadonlySet<InterestTypeCode> = new Set([InterestTypeCode.LEGAL_3095, InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.TTK_1530]);
const RATE_TYPES: Record<string, string> = { EFEKTIF_SATIS: 'efektif satış', DOVIZ_SATIS: 'döviz satış' };
const trDate = (iso: string): string => iso.split('-').reverse().join('.');

const STOPS: Record<FxStopCode, string> = {
  FX_CLAIM_FORM_MISSING: 'Döviz alacağın talep biçimi seçilmemiş (fiilî ödeme günü, takip günü ya da vade kuru). Kur günü kendiliğinden seçilmez; dosyanın döviz talep bilgisini doldurun.',
  FX_TL_EQUIVALENT_NOT_SPLIT: 'Alacak, yazılan Türk Lirası karşılığıyla istenmiş; bu tutarın ne kadarının asıl alacak, ne kadarının faiz ve yan alacak olduğu yazılı değil. Takip ya da vade günündeki kuru seçip kuru yazın.',
  FX_RATE_MISSING: 'Alacağın Türk Lirasına çevrileceği kur, kur günü, kur türü ya da kurun kaynağı yazılmamış.',
  FX_RATE_DAY_MISMATCH: 'Kur günü seçilen talep biçimine uymuyor: takip kurunda takip günü, vade kurunda alacağın vade günü olmalıdır.',
  FX_RATE_CURRENCY_MISMATCH: 'Kayıtlı kur dosyanın para birimine ait; bu alacak başka bir dövizde. Bu alacak için kur yazılamadığından çevrilmedi.',
  FX_RATE_DAY_AFTER_AS_OF: 'Hesap günü kur gününden önce; alacak o gün henüz Türk Lirasına çevrilmemişti. Daha ileri bir hesap günü seçin.',
  FX_TL_INTEREST_TYPE_MISSING: 'Alacak Türk Lirasına çevriliyor; Türk Lirasına uygulanacak faiz türü seçilmemiş. Kalemin faiz türünü seçin; takipten önceki döviz faizini ayrı işlemiş faiz kalemi olarak yazın.',
  FX_START_BEFORE_MATURITY: 'Vade günündeki kur seçili ama faiz vadeden önce başlatılmış; o dönemin hangi para biriminde ve hangi türle hesaplanacağı belli değil.',
  FX_RECORDED_INTEREST_CONVERSION: 'Vade günündeki kur seçili ve işlemiş faiz döviz olarak kayıtlı; bu faizin hangi kurla çevrileceği belli değil. İşlemiş faizi Türk Lirası olarak yazın.',
  FX_PAYMENT_BEFORE_CONVERSION: 'Takip günündeki kur seçili ve takipten önce ödeme var; ödemenin çevrimden önce hangi tutara sayılacağı belli değil. Avukat incelemesi gerekir.',
};

const itemCurrency = (item: Pick<ClaimItemInput, 'currency'>): string => classifyCurrency(item.currency).currency;

export function decideFxClaims(input: {
  record: FxClaimRecord;
  caseInterest: { interestType?: unknown; metadata?: unknown; typeChoiceRequired: boolean };
  buckets: readonly ClaimBucket[];
  items: readonly ClaimItemInput[];
  payments: readonly Payment[];
  filingDay: string | null;
  asOfDate: string;
}): FxClaimDecision {
  const { record, filingDay, asOfDate } = input;
  const stops = new Map<string, FxStopCode>();
  const warnings: ComponentWarning[] = [];
  const tlTypes = new Map<string, InterestTypeCode | null>();
  const inputById = new Map(input.items.map((item) => [item.id, item] as [string, ClaimItemInput]));
  const foreign = input.buckets.filter((bucket) => bucket.currency !== 'TRY' && !classifyCurrency(bucket.currency).blockedReason);
  const recordable = !!record.currency && record.currency !== 'TRY';
  const converting = record.form === 'TAKIP_TARIHI_KURU' || record.form === 'VADE_KURU';

  const caseType = (): InterestTypeCode | null => {
    if (input.caseInterest.typeChoiceRequired || !isExplicitCaseInterestType(input.caseInterest.metadata)) return null;
    const mapped = tryMapInterestTypeString(String(input.caseInterest.interestType ?? ''));
    return mapped.ok && TL_TYPES.has(mapped.code) ? mapped.code : null;
  };
  const stopOf = (bucket: ClaimBucket): FxStopCode | null => {
    if (!record.form) return 'FX_CLAIM_FORM_MISSING';
    if (record.form === 'TL_KARSILIGI') return 'FX_TL_EQUIVALENT_NOT_SPLIT';
    if (!converting) return null;
    if (bucket.currency !== record.currency) return 'FX_RATE_CURRENCY_MISMATCH';
    if (!record.rate || !record.rateDay || !record.rateType || !record.rateSource?.trim()) return 'FX_RATE_MISSING';
    const item = inputById.get(bucket.id);
    if (record.rateDay !== (record.form === 'TAKIP_TARIHI_KURU' ? filingDay : item?.dueDate)) return 'FX_RATE_DAY_MISMATCH';
    if (asOfDate < record.rateDay) return 'FX_RATE_DAY_AFTER_AS_OF';
    if (record.form === 'TAKIP_TARIHI_KURU') {
      if (input.payments.some((payment) => payment.date < (filingDay as string))) return 'FX_PAYMENT_BEFORE_CONVERSION';
    } else {
      if (!bucket.nonAccruing && bucket.startDate < record.rateDay) return 'FX_START_BEFORE_MATURITY';
      const recorded = input.items.some((row) => (row.itemType === 'INTEREST' || row.itemType === 'PRE_INTEREST') && !row.isVirtual &&
        row.status !== 'CANCELLED' && row.status !== 'WAIVED' && (row.demandedAmount ?? row.amount) > 0 && itemCurrency(row) === bucket.currency);
      if (recorded) return 'FX_RECORDED_INTEREST_CONVERSION';
    }
    if (bucket.nonAccruing) {
      tlTypes.set(bucket.id, null);
      return null;
    }
    const own = item?.interestTypeCode || item?.interestType ? bucket.interestType : null;
    const type = own && TL_TYPES.has(own) ? own : caseType();
    if (!type) return 'FX_TL_INTEREST_TYPE_MISSING';
    tlTypes.set(bucket.id, type);
    return null;
  };

  for (const bucket of foreign) {
    if (!record.form && !recordable) {
      warnings.push({
        claimItemId: bucket.id,
        currency: bucket.currency,
        code: 'FX_CLAIM_FORM_NOT_RECORDABLE',
        message: `Dosyanın para birimi Türk Lirası olduğu için ${bucket.currency} alacağın talep biçimi kaydedilemiyor; alacak ${bucket.currency} olarak hesaplandı. Türk Lirasına çevrilmesi isteniyorsa avukat incelemesi gerekir.`,
      });
      continue;
    }
    const code = stopOf(bucket);
    if (!code) continue;
    stops.set(bucket.id, code);
    warnings.push({ claimItemId: bucket.id, currency: bucket.currency, code, message: STOPS[code] });
  }
  const plan: FxConversionPlan | null = tlTypes.size > 0
    ? {
        form: record.form as FxConversionPlan['form'],
        currency: record.currency as string,
        rate: record.rate as number,
        rateDay: record.rateDay as string,
        rateText: `${trDate(record.rateDay as string)} günlü ${record.rate} ${RATE_TYPES[record.rateType as string] ?? ''} kuru`.replace(/ {2,}/g, ' '),
        rateSource: record.rateSource as string,
        tlTypes,
      }
    : null;
  return { plan, stops, warnings };
}

/**
 * Bu para birimindeki alacak, dosyanın talep biçimine göre Türk Lirası borca mı çevrilir?
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - hasUnledgeredForeignPayment() → deftere girmemiş ödemenin başka para biriminden sayılıp sayılmadığı
 * - ClientStatementService.hasPaymentTowards() → ödemenin hangi borcu etkilediği
 * </remarks>
 */
export const isConvertedToTry = (form: string | null | undefined, currency: string): boolean =>
  currency !== 'TRY' && (form === 'TAKIP_TARIHI_KURU' || form === 'VADE_KURU');

/** Döviz tutarın Türk Lirası karşılığı; ondalık aritmetik, kuruşa yarım yukarı. */
export const toTry = (amount: number, rate: number): number =>
  new Prisma.Decimal(amount).times(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();

/**
 * Çevrilen kova. Döviz oran çizelgesi ve sözleşme oranı TL alacağa taşınmaz. Mahsup sırası asıl başlangıca göre kalır.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
export function toTryBucket(bucket: ClaimBucket, plan: FxConversionPlan): ClaimBucket {
  const type = plan.tlTypes.get(bucket.id);
  const { rateSchedule: _schedule, fixedRate: _fixed, ...rest } = bucket;
  const start = bucket.startDate < plan.rateDay && !bucket.nonAccruing ? plan.rateDay : bucket.startDate;
  // Faizi çevrim gününde ya da daha önce biten alacağa TL faizi işlemez
  const ended = !bucket.nonAccruing && !!bucket.endDate && bucket.endDate <= start;
  return {
    ...rest,
    amount: toTry(bucket.amount, plan.rate),
    currency: 'TRY',
    interestType: type ?? bucket.interestType,
    startDate: start,
    ...(start !== bucket.startDate ? { priorityDate: bucket.priorityDate ?? bucket.startDate, ibrazTarihi: undefined } : {}),
    ...(ended ? { endDate: undefined, nonAccruing: 'NO_INTEREST_DECLARED' as const } : {}),
  };
}

/** Takip gününe kadar işleyen döviz faizinin TL karşılığı; kayıtlı takip öncesi faiz gibi ayrı ve sabit bir kalemdir. */
export function preFilingFxInterestBucket(bucket: ClaimBucket, interest: number, plan: FxConversionPlan): ClaimBucket {
  return {
    id: `${bucket.id}${PRE_FILING_SUFFIX}`,
    amount: toTry(interest, plan.rate),
    currency: 'TRY',
    startDate: plan.rateDay,
    interestType: InterestTypeCode.LEGAL_3095,
    dayCountBasis: bucket.dayCountBasis,
    component: 'RECORDED_INTEREST',
    nonAccruing: 'RECORDED_INTEREST',
    metadata: { source: `Takip gününe kadar işleyen ${interest} ${plan.currency} faizin karşılığı (${plan.rateText})` },
  };
}

/** Çevrilen alacağın takip öncesi döviz faizini taşıyan kovanın kimliği = kalem kimliği + bu ek. */
export const PRE_FILING_SUFFIX = '#takip-oncesi';

export const fxStopCarry = (bucket: ClaimBucket, reasonCode: PrincipalCarryItem['reasonCode']): PrincipalCarryItem => ({
  claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode,
});
