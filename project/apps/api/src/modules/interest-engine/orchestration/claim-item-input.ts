import type { ClaimItem } from '@prisma/client';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import type { ClaimItemInput } from '../assembler/claim-bucket-assembler';
import { mapPersistedInterestTypeCode } from '../mapping/interest-type-bridge';

/** Decimal|number|string|null → number|null. */
export function toNum(v: unknown): number | null {
  if (v == null) return null;
  return Number(typeof v === 'object' && v !== null ? (v as { toString(): string }).toString() : v);
}

/** Date|null → ISO gün (YYYY-MM-DD) | null. */
export function toISO(d: Date | null | undefined): string | null {
  if (!d) return null;
  return (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);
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
 * - TemplateEngineService.resolveCaseInterest() → takip belgelerindeki faiz
 * </remarks>
 */
export function toClaimItemInput(ci: ClaimItem, policyHoldClaimItemIds: ReadonlySet<string>): ClaimItemInput {
  return {
    id: ci.id,
    itemType: ci.itemType,
    demandedAmount: toNum(ci.demandedAmount),
    amount: toNum(ci.amount) ?? 0,
    currency: ci.currency,
    interestType: ci.interestType ?? null,
    interestTypeCode: ci.interestTypeCode == null ? null : mapPersistedInterestTypeCode(ci.interestTypeCode),
    interestRate: toNum(ci.interestRate),
    interestStartDate: toISO(ci.interestStartDate),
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
