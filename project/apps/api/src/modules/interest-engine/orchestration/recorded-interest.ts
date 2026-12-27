/**
 * Takip öncesi kayıtlı işlemiş faiz ile motorun hesapladığı faizin sınırı. SAF.
 *
 * - Kayıt varsa tutarı ayrı kalem olarak bakiyeye ve mahsuba girer; motor o para birimindeki asıl alacağın faizini takip
 *   gününden başlatır. Aynı dönem iki kez sayılmaz.
 * - Kayıt iptal ya da feragat edilmişse tutar eklenmez ama takip öncesi dönem motordan geri de alınmaz (belgelerdeki
 *   `hasRecordedInterestBeforeFiling` ile aynı kural).
 * - Sınır kayıttan anlaşılamıyorsa (takip günü yok, dönem takipten sonraya taşıyor, dönemler çakışıyor, takipten önce ödeme
 *   var) hesap durur; tahmin yapılmaz.
 * - Kayıt yoksa asıl alacağın yazılı başlangıcı geçerlidir. Takipten önceki başlangıcın dayanağı seçilmemişse hesap sürer,
 *   avukat incelemesi için uyarı verilir.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
import type { ClaimItemInput, PrincipalCarryItem } from '../assembler/claim-bucket-assembler';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { INTEREST_DAY_RULE } from '../calc-prep/day-rule';
import { InterestTypeCode, type ClaimBucket, type Payment } from '../types/domain.types';
import type { ComponentWarning } from './fee-buckets';

const NOT_CLAIMED: ReadonlySet<string> = new Set(['CANCELLED', 'WAIVED']);
const amountOf = (item: ClaimItemInput): number => item.demandedAmount ?? item.amount;
const trDate = (iso: string): string => iso.split('-').reverse().join('.');

const STOPS = {
  RECORDED_INTEREST_FILING_DATE_MISSING: 'Kayıtlı takip öncesi faiz var ama takip günü kayıtlı değil; faizin hangi günden devam edeceği bilinmiyor.',
  RECORDED_INTEREST_PERIOD_AFTER_FILING: 'Takip öncesi faiz kaydının dönemi takip gününden sonraya taşıyor; aynı dönem iki kez sayılabilir. Kaydın dönemini düzeltin.',
  RECORDED_INTEREST_PERIODS_OVERLAP: 'Takip öncesi faiz kayıtlarının dönemleri çakışıyor; aynı dönem iki kez istenmiş olabilir. Kayıtları düzeltin.',
  PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST: 'Takipten önce ödeme ve kayıtlı takip öncesi faiz birlikte var; ödemenin kayıtlı faizden düşülüp düşülmediği bilinmiyor.',
} as const;

export interface RecordedInterestSplit {
  /** Başlangıcı gerekiyorsa takip gününe alınmış asıl alacak kovaları (duranlar hariç). */
  principals: ClaimBucket[];
  recorded: ClaimBucket[];
  carry: PrincipalCarryItem[];
  warnings: ComponentWarning[];
}

export function splitRecordedInterest(input: {
  items: readonly ClaimItemInput[];
  principals: readonly ClaimBucket[];
  payments: readonly Payment[];
  filingDay: string | null;
}): RecordedInterestSplit {
  const { filingDay } = input;
  const out: RecordedInterestSplit = { principals: [], recorded: [], carry: [], warnings: [] };
  const inputById = new Map(input.items.map((item) => [item.id, item] as [string, ClaimItemInput]));
  const allRecords = input.items.filter(
    (item) => (item.itemType === 'INTEREST' || item.itemType === 'PRE_INTEREST') && !item.isVirtual && amountOf(item) > 0,
  );

  for (const currency of new Set(input.principals.map((bucket) => bucket.currency))) {
    const principals = input.principals.filter((bucket) => bucket.currency === currency);
    const records = allRecords.filter((item) => classifyCurrency(item.currency).currency === currency);
    const claimed = records.filter((item) => !NOT_CLAIMED.has(item.status));

    if (records.length === 0) {
      out.principals.push(...principals);
      for (const bucket of principals) {
        if (bucket.nonAccruing || !filingDay || bucket.startDate >= filingDay || inputById.get(bucket.id)?.interestStartDateProvenance) continue;
        out.warnings.push({
          claimItemId: bucket.id,
          currency,
          code: 'PRE_FILING_START_UNCONFIRMED',
          message: `Faiz takip gününden önce, ${trDate(bucket.startDate)} gününden işletildi; bu başlangıcın dayanağı kayıtlı değil. Avukat incelemesi gerekir.`,
        });
      }
      continue;
    }

    const stop = stopCodeOf(claimed, principals.length, currency, input.payments, filingDay);
    if (stop) {
      for (const bucket of principals) {
        out.carry.push({ claimItemId: bucket.id, amount: bucket.amount, currency, kind: 'UNRESOLVED', reasonCode: stop });
      }
      out.warnings.push({ claimItemId: claimed[0]?.id ?? records[0].id, currency, code: stop, message: STOPS[stop] });
      continue;
    }

    const from = filingDay as string;
    out.principals.push(...principals.map((bucket) => (bucket.nonAccruing || bucket.startDate >= from ? bucket : { ...bucket, startDate: from, ibrazTarihi: undefined })));
    for (const item of claimed) {
      const period = item.interestStartDate && item.interestStartDate < from ? ` (${trDate(item.interestStartDate)} – ${trDate(item.interestEndDate ?? from)})` : '';
      out.recorded.push({
        id: item.id,
        amount: amountOf(item),
        currency,
        startDate: from,
        interestType: InterestTypeCode.LEGAL_3095,
        dayCountBasis: INTEREST_DAY_RULE.dayCountBasis,
        component: 'RECORDED_INTEREST',
        nonAccruing: 'RECORDED_INTEREST',
        metadata: { source: `Kayıtlı takip öncesi işlemiş faiz${period}` },
      });
      if (item.interestEndDate && item.interestEndDate < from) {
        out.warnings.push({
          claimItemId: item.id,
          currency,
          code: 'RECORDED_INTEREST_GAP',
          message: `Kayıtlı takip öncesi faiz ${trDate(item.interestEndDate)} gününde bitiyor; bu gün ile takip günü (${trDate(from)}) arası için faiz hesaplanmadı.`,
        });
      }
    }
  }
  return out;
}

function stopCodeOf(
  claimed: readonly ClaimItemInput[],
  principalCount: number,
  currency: string,
  payments: readonly Payment[],
  filingDay: string | null,
): keyof typeof STOPS | null {
  if (!filingDay) return 'RECORDED_INTEREST_FILING_DATE_MISSING';
  if (claimed.some((item) => (item.interestStartDate ?? '') > filingDay || (item.interestEndDate ?? '') > filingDay)) {
    return 'RECORDED_INTEREST_PERIOD_AFTER_FILING';
  }
  // Birden çok asıl alacakta hangi kaydın hangi alacağa ait olduğu yazılı değildir; aynı dönem iki ayrı alacağın olabilir
  if (principalCount === 1) {
    const periods = claimed
      .filter((item) => item.interestStartDate && item.interestStartDate < filingDay)
      .map((item) => ({ start: item.interestStartDate as string, end: item.interestEndDate ?? filingDay }))
      .sort((a, b) => a.start.localeCompare(b.start));
    if (periods.some((period, i) => i > 0 && period.start < periods[i - 1].end)) return 'RECORDED_INTEREST_PERIODS_OVERLAP';
  }
  if (claimed.length > 0 && payments.some((payment) => payment.currency === currency && payment.date < filingDay)) {
    return 'PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST';
  }
  return null;
}
