/**
 * Dosyanın asıl alacağına hangi faizin işleyeceği — takip belgeleri ile açılış masraf talebinin ORTAK cevabı.
 *
 * Kalem kendi faiz ayarını taşıyorsa (tür, sözleşme oranı, faizsizlik) o geçerlidir; yalnız taşımıyorsa dosya düzeyi türe
 * düşülür. Zincir hesap motorununkidir (`resolvePrincipalInterest`); burada ikinci bir tür kuralı yazılmaz.
 */
import type { Due } from '@prisma/client';
import { isExplicitCaseInterestType, readCaseInterestTypeSource } from '../../../common/case-interest-type-source';
import { resolvePrincipalInterest, type ClaimItemInput, type PrincipalInterestResolution } from '../assembler/claim-bucket-assembler';
import { mapPersistedInterestTypeCode, tryMapInterestTypeString } from '../mapping/interest-type-bridge';
import { InterestRateUnavailableError } from '../rates/interest-rate-unavailable';
import { filingDayOf, toISO, toNum } from './claim-item-input';

export interface CaseInterestSource {
  type?: string | null;
  subCategory?: string | null;
  interestType?: string | null;
  metadata?: unknown;
  interestStartDate?: Date | null;
  caseDate?: Date | null;
}

/**
 * Dosya ticari görünüyor ama faiz türünü kimse açıkça seçmemiş mi? Kaynağı bilinmeyen YASAL, şema varsayılanı olabilir;
 * ticari iş, taraf sıfatı ve talep kayıttan anlaşılmaz. Kanuni ya da avans TAHMİN EDİLMEZ: kalem kendi türünü taşımıyorsa
 * hesap ve belge, avukat tür seçene kadar durur. Açıkça seçilmiş tür (YASAL dahil) ezilmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - casePrincipalInterest() → takip belgeleri, açılış masraf talebi
 * - CaseBalanceService.computeCaseBalance() → dosya bakiyesi
 * </remarks>
 */
export function caseInterestTypeChoiceRequired(source: CaseInterestSource): boolean {
  if (source.interestType && source.interestType !== 'YASAL') return false;
  if (source.interestType && isExplicitCaseInterestType(source.metadata)) return false;
  return (
    ['CHECK', 'BOND', 'KAMBIYO'].includes(source.type || '') ||
    ['FATURA', 'CEK', 'SENET', 'KAMBIYO_CEK', 'KAMBIYO_SENET', 'CARI_HESAP', 'TICARI'].includes(source.subCategory || '')
  );
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - filingInterestOf() → takip talebi / ödeme emri / icra emri
 * - ExpenseRequestService.createOpeningExpenseSet() → peşin harç matrahındaki takip öncesi faiz
 * </remarks>
 */
export function casePrincipalInterest(source: CaseInterestSource, items: ClaimItemInput[]): PrincipalInterestResolution[] {
  return resolvePrincipalInterest(items, {
    interestType: source.interestType || 'YASAL',
    typeChoiceRequired: caseInterestTypeChoiceRequired(source),
    interestTypeSource: readCaseInterestTypeSource(source.metadata),
    interestStartDate: toISO(source.interestStartDate),
    enforcementProceedingDate: filingDayOf(source.caseDate),
  });
}

/**
 * Kalem kaydı olmayan eski dosyanın Due satırı → faiz çözüm girdisi. Zengin kod önceliklidir; eski adlar (OZEL dahil)
 * köprüden kanonik koda çevrilir, çevrilemeyen ad ham kalır ve zincir "desteklenmeyen tür" der.
 *
 * <remarks>Çağrıldığı yerler: casePrincipalInterest() çağıranları (belge, açılış masraf talebi).</remarks>
 */
export function dueToClaimItemInput(
  due: Pick<Due, 'id' | 'amount' | 'currency' | 'interestType' | 'interestTypeCode' | 'interestRate' | 'interestStartDate' | 'accruesInterest'>,
  itemType: 'PRINCIPAL' | 'INTEREST',
): ClaimItemInput {
  const base = { id: due.id, itemType, amount: toNum(due.amount) ?? 0, currency: due.currency, status: 'ACTIVE' };
  if (itemType === 'PRINCIPAL' && due.accruesInterest === false) return { ...base, interestAccrualStatus: 'NO_INTEREST' };
  const mapped = due.interestType ? tryMapInterestTypeString(due.interestType) : null;
  const code = due.interestTypeCode ? mapPersistedInterestTypeCode(due.interestTypeCode) : mapped?.ok ? mapped.code : null;
  return {
    ...base,
    interestTypeCode: code,
    interestType: code ? null : due.interestType,
    interestRate: toNum(due.interestRate),
    interestStartDate: toISO(due.interestStartDate),
  };
}

/** Faizi çözülemeyen kalem → kullanıcıya ne yapacağını söyleyen tek hata. */
export function unresolvedInterestError(item: PrincipalInterestResolution, date?: string): InterestRateUnavailableError {
  const reason = item.reasonCode === 'UNSUPPORTED_INTEREST_TYPE' || item.reasonCode === 'FIXED_RATE_REQUIRED' ? item.reasonCode : 'INTEREST_UNRESOLVED';
  return new InterestRateUnavailableError(reason, { interestType: item.interestTypeCode, rawInterestType: item.detail, date });
}
