/**
 * Masraf ve fer'i kalemler → kendi kovaları. Her kalem kendi türü, başlangıcı ve dayanağıyla bakiyeye ve mahsuba girer;
 * asıl alacağın faizi ona taşınmaz. SAF.
 *
 * Faiz yalnız kalemin kendi kaydında açıkça belirlenmişse işler (`resolvePrincipalFreeInterestBucket`: anaparasız dosyayla
 * aynı kural). Belirlenmemişse kalem yine bakiyededir ama faiz işlemez ve "faiz dayanağı belirlenmedi" uyarısı taşır; bu,
 * hukuken faizsiz olduğu anlamına GELMEZ.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance() → asıl alacağı olan dosya.</remarks>
 */
import type { ClaimItemInput, ClaimItemProjectionSource } from '../assembler/claim-bucket-assembler';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { INTEREST_DAY_RULE } from '../calc-prep/day-rule';
import { InterestTypeCode, type ClaimBucket } from '../types/domain.types';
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
  FINALITY_RECORD_MISSING: 'faiz kesinleşmeden başlatılmış ama başlangıç gününe kadar kesinleşmiş ilam kaydı yok',
  INTEREST_END_BEFORE_START: 'faiz bitiş günü başlangıçtan sonra değil',
  FIXED_RATE_REQUIRED: 'sözleşme oranı yazılmamış',
};

const isInterestBearing = (item: ClaimItemInput): boolean => item.interestAccrualStatus !== 'NO_INTEREST';

export function buildFeeBuckets(
  items: readonly ClaimItemProjectionSource[],
  inputById: ReadonlyMap<string, ClaimItemInput>,
  ctx: { filingDay: string | null; asOfDate: string; finalizationDays: readonly string[] },
): { buckets: ClaimBucket[]; warnings: ComponentWarning[] } {
  const buckets: ClaimBucket[] = [];
  const warnings: ComponentWarning[] = [];
  for (const source of items) {
    const input = inputById.get(source.sourceItemId);
    const { currency, blockedReason } = classifyCurrency(source.currency);
    // Tutarı ya da para birimi geçersiz kalem ücret projeksiyonunda kendi engeliyle görünür
    if (!input || source.sourceStatus !== 'AVAILABLE' || blockedReason) continue;
    const label = input.description?.trim() || source.itemType;
    const bornOn = input.issueDate ?? input.dueDate ?? input.recordedOn ?? undefined;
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
      startDate: startDate ?? bornOn ?? ctx.filingDay ?? ctx.asOfDate,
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
  return { buckets, warnings };
}
