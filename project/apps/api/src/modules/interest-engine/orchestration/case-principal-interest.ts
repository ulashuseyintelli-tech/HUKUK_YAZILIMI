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
 * Dosya düzeyi faiz türü — kalem kendi türünü taşımıyorsa kullanılır.
 * K3-L KP-2 / TK-13: açıkça seçilmiş tür (YASAL dahil) EZİLMEZ. Kaynağı bilinmeyen eski YASAL'da (şema varsayılanı
 * olabilir) çek / senet / fatura takibi ticari sayılır; uyarı hesap özetinde gösterilir.
 *
 * <remarks>Çağrıldığı yerler: casePrincipalInterest().</remarks>
 */
export function caseInterestTypeOf(source: CaseInterestSource): string {
  if (source.interestType && (source.interestType !== 'YASAL' || isExplicitCaseInterestType(source.metadata))) {
    return source.interestType;
  }
  const isTicari =
    ['CHECK', 'BOND', 'KAMBIYO'].includes(source.type || '') ||
    ['FATURA', 'CEK', 'SENET', 'KAMBIYO_CEK', 'KAMBIYO_SENET', 'CARI_HESAP', 'TICARI'].includes(source.subCategory || '');
  return isTicari ? 'TICARI' : 'YASAL';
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
    interestType: caseInterestTypeOf(source),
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
