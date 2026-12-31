/**
 * İlama dayanan kalemlerin uyarıları ve durma nedeni. SAF; tutar değiştirmez.
 *
 * - İlam vekâlet ücreti ve yargılama gideri kimse onaylamadan "faizsiz" kaydedilmişse: ilamda yazmasa da karar tarihinden
 *   faiz istenebilir.
 * - Bu kalemlerde yasal faizden başka tür seçilmişse: asıl alacak avansa tabi olsa bile ilam fer'isine yasal faiz uygulanır;
 *   ilam açıkça başka tür yazmışsa ilam geçerlidir. Hükümdeki yeri kaleme yazılmamışsa hesap durur (ILAM_FERI-02).
 * - Faiz karar tarihinden başlıyor ve kesinleşme bilgisi yoksa: bazı ilamlar kesinleşmeden icraya konamaz.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
import type { ClaimItemInput } from '../assembler/claim-bucket-assembler';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { InterestTypeCode } from '../types/domain.types';
import { feeLabel, type ComponentWarning } from './fee-buckets';
import { finalizationDaysOf } from './principal-free-interest';

const NOT_CLAIMED: ReadonlySet<string> = new Set(['CANCELLED', 'WAIVED']);
const isJudgmentFee = (item: ClaimItemInput): boolean => item.itemType === 'YARGILAMA_GIDERI' || (item.itemType === 'ATTORNEY_FEE' && item.attorneyFeeBasis === 'JUDGMENT_AWARDED');

/** İlam fer'isine yasal faizden başka tür seçilmiş ama ilamın bunu yazdığı yer kayıtlı değil. */
export const judgmentFeeTypeUnconfirmed = (item: ClaimItemInput | undefined): boolean =>
  item != null && isJudgmentFee(item) && item.interestAccrualStatus === 'ACCRUES' && item.currency === 'TRY' &&
  item.interestTypeCode != null && item.interestTypeCode !== InterestTypeCode.LEGAL_3095 && !item.judgmentInterestSource;

/** Dosyadaki kesinleşmiş ilam kayıtlarının okunması gerekiyor mu? */
export const needsFinality = (item: ClaimItemInput): boolean =>
  item.interestStartDateProvenance === 'JUDGMENT_FINALIZATION_DATE' || (item.interestAccrualStatus === 'ACCRUES' && item.interestStartDateProvenance === 'JUDGMENT_DATE');

export function judgmentItemWarnings(items: readonly ClaimItemInput[], finalizationDays: readonly string[]): ComponentWarning[] {
  const warnings: ComponentWarning[] = [];
  for (const item of items) {
    if (NOT_CLAIMED.has(item.status) || item.isVirtual) continue;
    const add = (code: string, message: string): void => {
      warnings.push({ claimItemId: item.id, currency: classifyCurrency(item.currency).currency, code, message: `${feeLabel(item)}: ${message}` });
    };
    if (isJudgmentFee(item) && item.interestAccrualStatus === 'NO_INTEREST' && !item.noInterestConfirmedById) {
      add('JUDGMENT_FEE_NO_INTEREST_UNCONFIRMED', 'faizsiz kayıtlı ama faiz istenmediğini kimse onaylamamış. İlamda yazmasa da karar tarihinden faiz istenebilir; faiz isteyip istemediğinizi seçin.');
    }
    if (item.interestAccrualStatus !== 'ACCRUES') continue;
    if (judgmentFeeTypeUnconfirmed(item)) {
      add('JUDGMENT_FEE_TYPE_UNCONFIRMED', "yasal faizden başka bir faiz türü seçilmiş. Asıl alacağın faizi farklı olsa bile ilam fer'isine yasal faiz uygulanır. Yasal faizi seçin; ilam bu kaleme açıkça başka tür yazıyorsa hükümdeki yerini İlam faizi alanına yazın.");
    }
    if (item.interestStartDateProvenance === 'JUDGMENT_DATE' && finalizationDaysOf(item.metadata, finalizationDays).length === 0) {
      add('JUDGMENT_FINALITY_UNKNOWN', 'faiz karar tarihinden işliyor, ilamın kesinleşme bilgisi ise kayıtlı değil. Bu ilam kesinleşmeden icra edilebilir mi? Kontrol edin.');
    }
  }
  return warnings;
}
