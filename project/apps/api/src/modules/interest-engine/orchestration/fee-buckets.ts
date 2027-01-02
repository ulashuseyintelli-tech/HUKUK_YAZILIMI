/**
 * Masraf ve fer'i kalemler → kendi kovaları. Her kalem kendi türü, başlangıcı ve dayanağıyla bakiyeye ve mahsuba girer;
 * asıl alacağın faizi ona taşınmaz. SAF.
 *
 * Faiz yalnız kalemin kendi kaydında açıkça belirlenmişse işler (`resolvePrincipalFreeInterestBucket`: anaparasız dosyayla
 * aynı kural). Belirlenmemişse kalem yine bakiyededir ama faiz işlemez ve "faiz dayanağı belirlenmedi" uyarısı taşır; bu,
 * hukuken faizsiz olduğu anlamına GELMEZ.
 *
 * Günü yazılmamış kalemden önce ödeme varsa ödemenin o kaleme sayılıp sayılmayacağı bilinmez: o para biriminin bakiyesi durur.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance() → asıl alacağı olan dosya.</remarks>
 */
import { etiket } from '../../case/case-calculation-summary.principal-legacy';
import type { ClaimItemInput, ClaimItemProjectionSource, PrincipalCarryItem } from '../assembler/claim-bucket-assembler';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { INTEREST_DAY_RULE } from '../calc-prep/day-rule';
import { InterestTypeCode, type ClaimBucket, type Payment } from '../types/domain.types';
import { finalizationDaysOf, resolvePrincipalFreeInterestBucket } from './principal-free-interest';

/** Bakiyeyle birlikte dönen, kaleme ait uyarı (sade Türkçe). */
export interface ComponentWarning {
  claimItemId: string;
  currency: string;
  code: string;
  message: string;
}

const REASONS: Record<string, string> = {
  ACCRUAL_STATUS_UNKNOWN: 'faiz işleyip işlemeyeceği seçilmemiş',
  INTEREST_POLICY_HOLD: 'kalemin faizi politika onayı bekliyor',
  INTEREST_TYPE_CODE_MISSING: 'faiz türü seçilmemiş',
  START_DATE_PROVENANCE_MISSING: 'faiz başlangıcının dayanağı seçilmemiş',
  START_DATE_MISSING: 'faiz başlangıç günü yazılmamış',
  ENFORCEMENT_DATE_MISSING: 'takip günü kayıtlı değil',
  TTK1530_TERMS_MISSING: 'TTK m.1530 koşulları kayıtlı değil',
  TTK1530_START_TOO_EARLY: 'faiz TTK m.1530’un izin verdiği ilk günden önce başlatılmış',
  FINALITY_RECORD_MISSING: 'faiz kesinleşmeden başlatılmış ama başlangıç gününe kadar kesinleşmiş ilam kaydı yok',
  INTEREST_END_BEFORE_START: 'faiz bitiş günü başlangıçtan sonra değil',
  FIXED_RATE_REQUIRED: 'sözleşme oranı yazılmamış',
};

/**
 * Kalemin borca girdiği gün. Yazılı değilse kayıt günü onun yerine geçmez; yalnız kalemin en geç hangi gün var olduğunu
 * gösterir (kayıt günü ya da daha erken başlayan kendi faizi).
 */
export function feeDayOf(input: ClaimItemInput): { bornOn?: string; knownBy?: string } {
  const bornOn = input.issueDate ?? input.dueDate;
  if (bornOn) return { bornOn };
  const accruesFrom = input.interestAccrualStatus === 'ACCRUES' ? input.interestStartDate : null;
  const [knownBy] = [input.recordedOn, accruesFrom].filter((day): day is string => day != null).sort();
  return knownBy ? { knownBy } : {};
}

/**
 * Günü yazılmamış kalem, bilinen ilk gününden önceki ödemeyle karşılaşınca verilen ileti.
 *
 * <remarks>Çağrıldığı yerler: buildFeeBuckets(); applyPaymentConversions().</remarks>
 */
export const feeDayMissingMessage = (label: string, paymentDay: string): string =>
  `${label}: kalemin günü yazılmamış, ${paymentDay.split('-').reverse().join('.')} günlü ödeme ise kalem sisteme girilmeden önce alınmış. ` +
  'Ödemenin bu kaleme mi, faize ve anaparaya mı sayılacağı bilinmiyor; kalemin gününü yazın, bakiye o zamana kadar hesaplanmaz.';

/** Uyarılarda görünen ad (ör. "Yargılama Gideri — Bilirkişi"); Hesap Özeti dökümüyle aynı kural. */
export const feeLabel = ({ itemType, description = null, attorneyFeeBasis = null }: ClaimItemInput): string =>
  etiket({ itemType, description, attorneyFeeBasis });

const isInterestBearing = (item: ClaimItemInput): boolean => item.interestAccrualStatus !== 'NO_INTEREST';

export function buildFeeBuckets(
  items: readonly ClaimItemProjectionSource[],
  inputById: ReadonlyMap<string, ClaimItemInput>,
  ctx: { filingDay: string | null; asOfDate: string; finalizationDays: readonly string[]; payments: readonly Payment[] },
): { buckets: ClaimBucket[]; warnings: ComponentWarning[]; undated: PrincipalCarryItem[] } {
  const buckets: ClaimBucket[] = [];
  const warnings: ComponentWarning[] = [];
  const undated: PrincipalCarryItem[] = [];
  for (const source of items) {
    const input = inputById.get(source.sourceItemId);
    const { currency, blockedReason } = classifyCurrency(source.currency);
    // Tutarı ya da para birimi geçersiz kalem ücret projeksiyonunda kendi engeliyle görünür
    if (!input || source.sourceStatus !== 'AVAILABLE' || blockedReason) continue;
    const label = feeLabel(input);
    const { bornOn, knownBy } = feeDayOf(input);
    const earlier = knownBy && ctx.payments.find((payment) => payment.currency === currency && payment.date < knownBy);
    if (earlier) {
      undated.push({ claimItemId: input.id, amount: source.amount, currency, kind: 'UNRESOLVED', reasonCode: 'FEE_DAY_MISSING' });
      warnings.push({ claimItemId: input.id, currency, code: 'FEE_DAY_MISSING', message: feeDayMissingMessage(label, earlier.date) });
    }
    // Kalem bakiyede kalır (dışarıda bırakılması ürün kararıdır); aynı hesapta o güne kadarki ödeme yer almadığından sessiz geçilmez
    if (bornOn && bornOn > ctx.asOfDate) {
      warnings.push({
        claimItemId: input.id, currency, code: 'FEE_DAY_AFTER_AS_OF',
        message: `${label}: günü (${bornOn.split('-').reverse().join('.')}) hesap gününden sonra ama borca eklendi. Bu kalemin o gün istenip istenmeyeceğini kontrol edin.`,
      });
    }
    const base = {
      id: source.sourceItemId,
      amount: source.amount,
      currency: currency as ClaimBucket['currency'],
      dayCountBasis: INTEREST_DAY_RULE.dayCountBasis,
      component: source.category,
      componentCode: source.code,
      ...(bornOn ? { bornOn } : {}),
    };
    const resolved = resolvePrincipalFreeInterestBucket(
      {
        id: input.id,
        amount: source.amount,
        currency,
        interestAccrualStatus: input.interestAccrualStatus ?? null,
        interestTypeCode: input.interestTypeCode ?? null,
        interestRate: input.interestRate ?? null,
        interestStartDate: input.interestStartDate ?? null,
        interestEndDate: input.interestEndDate ?? null,
        interestStartDateProvenance: input.interestStartDateProvenance ?? null,
        interestPolicyHold: input.interestPolicyHold,
        rateSchedule: input.rateSchedule,
        ttk1530: input.ttk1530,
      },
      { enforcementProceedingDate: ctx.filingDay, asOfDate: ctx.asOfDate, finalizationDays: finalizationDaysOf(input.metadata, ctx.finalizationDays) },
    );
    if ('bucket' in resolved) {
      buckets.push({ ...resolved.bucket, ...base });
      continue;
    }
    const { reasonCode, startDate, interestTypeCode } = resolved.result;
    const pending = reasonCode === 'START_DATE_AFTER_AS_OF';
    buckets.push({
      ...base,
      startDate: startDate ?? bornOn ?? knownBy ?? ctx.filingDay ?? ctx.asOfDate,
      interestType: pending ? (interestTypeCode as InterestTypeCode) : InterestTypeCode.LEGAL_3095,
      nonAccruing: pending ? 'STARTS_AFTER_AS_OF' : isInterestBearing(input) ? 'NO_INTEREST_BASIS' : 'NO_INTEREST_DECLARED',
    });
    if (!pending && isInterestBearing(input)) {
      warnings.push({
        claimItemId: input.id,
        currency,
        code: 'FEE_INTEREST_BASIS_MISSING',
        message: `${label}: faiz dayanağı belirlenmedi (${REASONS[reasonCode ?? ''] ?? 'kayıt eksik'}); bu kaleme faiz işletilmedi.`,
      });
    }
  }
  return { buckets, warnings, undated };
}
