import type { ClaimItem } from '@prisma/client';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import type { ClaimItemInput } from '../assembler/claim-bucket-assembler';
import { parseClaimRateSchedule, parsePaymentConversions, toBucketRateSchedule } from '../calc-prep/claim-rate-records';
import { parseInterestChoice } from '../calc-prep/interest-choice';
import { parseTtk1530Terms } from '../calc-prep/ttk1530-terms';
import { mapPersistedInterestTypeCode } from '../mapping/interest-type-bridge';

/** Decimal|number|string|null → number|null. */
export function toNum(v: unknown): number | null {
  if (v == null) return null;
  return Number(typeof v === 'object' && v !== null ? (v as { toString(): string }).toString() : v);
}

/**
 * Kayıtlı tarih → Türkiye takvimindeki günü (YYYY-MM-DD) | null. Gün olarak yazılan tarih (UTC gece yarısı) aynı gün kalır;
 * saatli yazılan (TSİ 00:00–02:59) bir önceki güne düşmez.
 */
export function toISO(d: Date | null | undefined): string | null {
  return d ? turkeyCalendarDate(d instanceof Date ? d : new Date(d)) : null;
}

/**
 * Dosyanın takip günü. Açılışta tarih verilmezse `Case.caseDate` o AN yazılır (saatli); gün Türkiye takviminden okunur:
 * TSİ 00:00–02:59 arasında açılan dosya bir önceki günün (yılbaşında önceki yılın) oranına düşmez. Hesap motoru ve takip
 * belgeleri aynı günü kullanır.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance(); TemplateEngineService.getCaseData(); CaseService.getCalculationSummary().</remarks>
 */
export function filingDayOf(date: Date | null | undefined): string | null {
  return date ? turkeyCalendarDate(new Date(date)) : null;
}

/**
 * Kayıtlı alacak kalemi → faiz çözüm girdisi. Hesap motoru ve belge üretimi AYNI eşlemeyi kullanır; faiz türü / oran
 * alanları ikinci bir yerde yorumlanmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseBalanceService.computeCaseBalance() → dosya bakiyesi
 * - filingInterestOf() → takip belgelerindeki faiz
 * </remarks>
 */
export function toClaimItemInput(ci: ClaimItem, policyHoldClaimItemIds: ReadonlySet<string>): ClaimItemInput {
  return {
    id: ci.id,
    itemType: ci.itemType,
    sortOrder: ci.sortOrder ?? null,
    demandedAmount: toNum(ci.demandedAmount),
    amount: toNum(ci.amount) ?? 0,
    currency: ci.currency,
    interestType: ci.interestType ?? null,
    interestTypeCode: ci.interestTypeCode == null ? null : mapPersistedInterestTypeCode(ci.interestTypeCode),
    interestRate: toNum(ci.interestRate),
    interestStartDate: toISO(ci.interestStartDate),
    interestEndDate: toISO(ci.interestEndDate),
    dueDate: toISO(ci.dueDate),
    issueDate: toISO(ci.issueDate),
    recordedOn: toISO(ci.createdAt),
    ...(ci.interestRateSchedule == null ? {} : { rateSchedule: toBucketRateSchedule(parseClaimRateSchedule(ci.interestRateSchedule, ci.currency)) }),
    ...(ci.paymentConversions == null ? {} : { paymentConversions: parsePaymentConversions(ci.paymentConversions, ci.currency) }),
    ...(ci.ttk1530Terms == null ? {} : { ttk1530: parseTtk1530Terms(ci.ttk1530Terms) ?? undefined }),
    ...(ci.interestChoice == null ? {} : { interestChoice: parseInterestChoice(ci.interestChoice) ?? undefined }),
    judgmentInterestSource: ci.judgmentInterestSource ?? null,
    isVirtual: ci.isVirtual ?? false,
    instrumentId: ci.instrumentId ?? null,
    description: ci.description ?? null,
    attorneyFeeBasis: ci.attorneyFeeBasis ?? null,
    commissionBasis: ci.commissionBasis ?? null,
    interestAccrualStatus: ci.interestAccrualStatus ?? null,
    interestStartDateProvenance: ci.interestStartDateProvenance ?? null,
    // K3-L TK-9: faizsizlik beyanı denetim alanları (PR-A0 A2) — satır zaten okunuyor, ek sorgu yok
    noInterestReason: ci.noInterestReason ?? null,
    noInterestConfirmedById: ci.noInterestConfirmedById ?? null,
    noInterestConfirmedAt: ci.noInterestConfirmedAt ? new Date(ci.noInterestConfirmedAt).toISOString() : null,
    // K3-L TK-10
    interestPolicyHold: policyHoldClaimItemIds.has(ci.id),
    status: ci.status,
    metadata: (ci.metadata as Record<string, unknown> | null) ?? null,
  };
}
