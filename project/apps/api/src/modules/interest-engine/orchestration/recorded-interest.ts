/**
 * Takip öncesi kayıtlı işlemiş faiz ile motorun hesapladığı faizin sınırı. SAF.
 *
 * - Kayıt varsa tutarı ayrı kalem olarak bakiyeye ve mahsuba girer; motor o para birimindeki asıl alacağın faizini takip
 *   gününden başlatır. Aynı dönem iki kez sayılmaz.
 * - Kayıt iptal ya da feragat edilmişse tutar eklenmez ama takip öncesi dönem motordan geri de alınmaz (belgelerdeki
 *   `hasRecordedInterestBeforeFiling` ile aynı kural); hesaplanmayan dönem uyarıyla söylenir.
 * - Kayıt hangi asıl alacağa ait olduğunu taşımaz. Kayıtların ait olabileceği birden çok alacak varsa ya da kayıtların
 *   dönemi alacağın başlangıcından takip gününe kadar boşluk bırakıyorsa hesap sürer, uyarı verilir.
 * - Sınır kayıttan anlaşılamıyorsa (takip günü yok, dönem takipten sonraya taşıyor, dönemler çakışıyor ya da birden çok
 *   kaydın birinde dönem yok, yazılı başlangıç kayıtlı dönemin içinde, takipten önce ödeme var, hesap günü takipten önce ve
 *   kayıt o güne kadar bitmiyor) hesap durur; tahmin yapılmaz.
 * - İşlemiş faize ayrıca faiz istenmişse istem yok sayılmaz, hesap durur (TBK m.121).
 * - Başlangıcı takip gününe alınan alacağın mahsup sırası asıl başlangıcına göre kalır (`priorityDate`).
 * - Kayıt yoksa asıl alacağın yazılı başlangıcı geçerlidir. Takipten önceki başlangıcın dayanağı seçilmemişse gün tahmin
 *   edilmiş olur; hesap durur (faiz talimatı §3B, TAKIP_ONCESI-09). Takip belgeleri de aynı nedenle durur
 *   (`assertEarlyStartConfirmed`). Başlangıcı senet ya da çek kaydından gelen alacakta dayanak o kayıttır.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance(); recordedInterestStart() ayrıca ClaimInterestChoiceService.plan().</remarks>
 */
import type { ClaimItemInput, PrincipalCarryItem } from '../assembler/claim-bucket-assembler';
import { classifyClaimItemType } from '../classification/claim-item-classifier';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { INTEREST_DAY_RULE } from '../calc-prep/day-rule';
import { InterestTypeCode, type ClaimBucket, type Payment } from '../types/domain.types';
import type { ComponentWarning } from './fee-buckets';

const NOT_CLAIMED: ReadonlySet<string> = new Set(['CANCELLED', 'WAIVED']);
const amountOf = (item: ClaimItemInput): number => item.demandedAmount ?? item.amount;
const startOf = (bucket: ClaimBucket): string => bucket.ibrazTarihi || bucket.startDate;
const trDate = (iso: string): string => iso.split('-').reverse().join('.');

const STOPS = {
  RECORDED_INTEREST_FILING_DATE_MISSING: 'Kayıtlı takip öncesi faiz var ama takip günü kayıtlı değil; faizin hangi günden devam edeceği bilinmiyor.',
  RECORDED_INTEREST_PERIOD_AFTER_FILING: 'Takip öncesi faiz kaydının dönemi takip gününden sonraya taşıyor; aynı dönem iki kez sayılabilir. Kaydın dönemini düzeltin.',
  RECORDED_INTEREST_PERIODS_OVERLAP: 'Takip öncesi faiz kayıtlarının dönemleri çakışıyor; aynı dönem iki kez istenmiş olabilir. Kayıtları düzeltin.',
  RECORDED_INTEREST_PERIOD_UNKNOWN: 'Birden çok takip öncesi faiz kaydı var ve en az birinin dönemi yazılmamış; aynı dönem iki kez istenmiş olabilir. Kayıtların başlangıç ve bitiş günlerini yazın.',
  RECORDED_INTEREST_START_INSIDE_PERIOD: 'Alacağın yazılı faiz başlangıcı, takip öncesi faiz kaydının döneminin içinde; aynı dönemin faizi iki kez istenmiş olabilir. Başlangıcı ya da kaydın dönemini düzeltin.',
  RECORDED_INTEREST_BEARS_INTEREST: 'İşlemiş faiz kaydına ayrıca faiz istenmiş. Temerrüt faizine faiz işletilmez; işlemiş akdi faize de ancak avukatın dayanak seçimiyle işletilir (TBK m.121) ve bu seçim için kayıt alanı yok. Kaydın faiz durumunu kaldırın.',
  RECORDED_INTEREST_CURRENCY_WITHOUT_PRINCIPAL: 'Takip öncesi faiz kaydının para biriminde asıl alacak yok; kayıt hesaba katılmadı. Kaydın para birimini düzeltin ya da asıl alacağı ekleyin.',
  RECORDED_INTEREST_AFTER_AS_OF: 'Hesap günü takip gününden önce; kayıtlı takip öncesi faizin ne kadarının o güne ait olduğu bilinmiyor. Takip gününü ya da sonrasını seçin.',
  PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST: 'Takipten önce ödeme ve kayıtlı takip öncesi faiz birlikte var; ödemenin kayıtlı faizden düşülüp düşülmediği bilinmiyor.',
} as const;

export interface RecordedInterestSplit {
  /** Başlangıcı gerekiyorsa takip gününe alınmış asıl alacak kovaları (duranlar hariç). */
  principals: ClaimBucket[];
  recorded: ClaimBucket[];
  carry: PrincipalCarryItem[];
  /** Para biriminde asıl alacak bulunmayan kayıtlar: o para biriminin bakiyesi durur. */
  orphans: PrincipalCarryItem[];
  warnings: ComponentWarning[];
}

export function splitRecordedInterest(input: {
  items: readonly ClaimItemInput[];
  principals: readonly ClaimBucket[];
  payments: readonly Payment[];
  filingDay: string | null;
  asOfDate: string;
  /** Başlangıcı çek / senet kaydından doğrulanan alacaklar. */
  instrumentStarts?: ReadonlySet<string>;
}): RecordedInterestSplit {
  const { filingDay, asOfDate, instrumentStarts } = input;
  const out: RecordedInterestSplit = { principals: [], recorded: [], carry: [], orphans: [], warnings: [] };
  const inputById = new Map(input.items.map((item) => [item.id, item] as [string, ClaimItemInput]));
  const allRecords = input.items.filter(
    (item) => (item.itemType === 'INTEREST' || item.itemType === 'PRE_INTEREST') && !item.isVirtual && amountOf(item) > 0,
  );

  // Faizi çözülemediği için kovası kurulamayan alacak da para biriminde asıl alacak olduğunu gösterir
  const principalCurrencies = new Set([
    ...input.principals.map((bucket) => bucket.currency as string),
    ...input.items
      .filter((item) => !NOT_CLAIMED.has(item.status) && classifyClaimItemType(item.itemType).category === 'PRINCIPAL')
      .map((item) => classifyCurrency(item.currency).currency),
  ]);
  for (const item of allRecords) {
    const { currency } = classifyCurrency(item.currency);
    if (NOT_CLAIMED.has(item.status) || principalCurrencies.has(currency)) continue;
    const code = 'RECORDED_INTEREST_CURRENCY_WITHOUT_PRINCIPAL';
    out.orphans.push({ claimItemId: item.id, amount: amountOf(item), currency, kind: 'UNRESOLVED', reasonCode: code });
    out.warnings.push({ claimItemId: item.id, currency, code, message: STOPS[code] });
  }

  for (const currency of new Set(input.principals.map((bucket) => bucket.currency))) {
    const principals = input.principals.filter((bucket) => bucket.currency === currency);
    const records = allRecords.filter((item) => classifyCurrency(item.currency).currency === currency);
    const claimed = records.filter((item) => !NOT_CLAIMED.has(item.status));

    if (records.length === 0) {
      for (const bucket of principals) {
        if (bucket.nonAccruing || !filingDay || startOf(bucket) >= filingDay || inputById.get(bucket.id)?.interestStartDateProvenance || instrumentStarts?.has(bucket.id)) {
          out.principals.push(bucket);
          continue;
        }
        out.carry.push({ claimItemId: bucket.id, amount: bucket.amount, currency, kind: 'UNRESOLVED', reasonCode: 'PRE_FILING_START_UNCONFIRMED' });
        out.warnings.push({
          claimItemId: bucket.id,
          currency,
          code: 'PRE_FILING_START_UNCONFIRMED',
          message: `Faiz takip gününden önce, ${trDate(startOf(bucket))} gününden isteniyor ama bu başlangıcın dayanağı kayıtlı değil; avukat incelemesi gerekir. Dayanağı seçin, önceki dönem istenmiyorsa faizi takip tarihinden başlatın.`,
        });
      }
      continue;
    }

    const early = principals.filter((bucket) => !bucket.nonAccruing && !!filingDay && startOf(bucket) < filingDay);
    // Kaydın ait olabileceği alacaklar: takipten önce faizi başlayanlar; hiçbiri başlamıyorsa faiz işleyenler
    const bearing = principals.filter((bucket) => !bucket.nonAccruing);
    const owners = early.length > 0 ? early : bearing.length > 0 ? bearing : principals;
    // Türünü faiz kaydından alan alacak varsa kayıttaki faiz ayarı ona aittir; işlemiş faize faiz istemi sayılmaz
    const ownTypes = principals.every((bucket) => inputById.get(bucket.id)?.interestTypeCode || inputById.get(bucket.id)?.interestType);
    const asked = ownTypes && claimed.some((item) => item.interestAccrualStatus === 'ACCRUES' && !!(item.interestTypeCode || item.interestType));
    const stop = asked
      ? 'RECORDED_INTEREST_BEARS_INTEREST'
      : stopCodeOf(claimed, owners.map((bucket) => startOf(bucket)), currency, input.payments, filingDay, asOfDate);
    if (stop) {
      for (const bucket of principals) {
        out.carry.push({ claimItemId: bucket.id, amount: bucket.amount, currency, kind: 'UNRESOLVED', reasonCode: stop });
      }
      out.warnings.push({ claimItemId: claimed[0]?.id ?? records[0].id, currency, code: stop, message: STOPS[stop] });
      continue;
    }

    const from = filingDay as string;
    const moved = principals.filter((bucket) => !bucket.nonAccruing && startOf(bucket) < from);
    out.principals.push(...principals.map((bucket) => (moved.includes(bucket) ? { ...bucket, startDate: from, ibrazTarihi: undefined, priorityDate: bucket.priorityDate ?? startOf(bucket) } : bucket)));
    const warn = (claimItemId: string, code: string, message: string) => out.warnings.push({ claimItemId, currency, code, message });
    if (moved.length > 0) {
      const first = moved.map(startOf).sort()[0];
      if (claimed.length === 0) {
        const kinds = new Set(records.map((item) => item.status));
        const state = kinds.size > 1 ? 'iptal ya da feragat edilmiş' : kinds.has('WAIVED') ? 'feragat edilmiş' : 'iptal edilmiş';
        warn(records[0].id, 'RECORDED_INTEREST_NOT_CLAIMED',
          `Takip öncesi faiz kaydı ${state}; ${trDate(first)} ile takip günü (${trDate(from)}) arası için faiz hesaplanmadı. Bu dönemin faizi isteniyorsa kaydı yeniden girin.`);
      } else {
        if (moved.length > 1) {
          warn(claimed[0].id, 'RECORDED_INTEREST_CLAIM_UNKNOWN',
            `Takip öncesi faiz kaydının hangi alacağa ait olduğu yazılı değil; takipten önce faizi başlayan ${moved.length} asıl alacağın hiçbirine o dönem için ayrıca faiz hesaplanmadı. Kayıt hepsini kapsamıyorsa eksik faiz istenmiş olur; avukat incelemesi gerekir.`);
        }
        for (const gap of gapsOf(claimed, first, from)) {
          warn(claimed[0].id, 'RECORDED_INTEREST_GAP',
            `Kayıtlı takip öncesi faiz ${trDate(gap.from)} ile ${gap.to === from ? 'takip günü ' : ''}${trDate(gap.to)} arasını kapsamıyor; bu dönem için faiz hesaplanmadı.`);
        }
      }
    }
    if (owners.length > 1 && periodProblemOf(claimed, from)) {
      warn(claimed[0].id, 'RECORDED_INTEREST_OVERLAP_POSSIBLE',
        'Takip öncesi faiz kayıtlarının dönemleri çakışıyor ya da birinin dönemi yazılmamış; kayıtların hangi alacağa ait olduğu da yazılı değil. Aynı alacağın aynı dönemi iki kez istenmiş olabilir; avukat incelemesi gerekir.');
    }
    // Defterle aynı sıra (INTEREST, PRE_INTEREST, sonra dosyadaki sıra): kayıtların sorumlusu farklıysa hangisinin kapandığı önemlidir
    const ordered = [...claimed].sort((a, b) => Number(a.itemType !== 'INTEREST') - Number(b.itemType !== 'INTEREST') || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : 1));
    for (const [index, item] of ordered.entries()) {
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
        ...(ordered.length > 1 ? { sequence: index } : {}),
        metadata: { source: `Kayıtlı takip öncesi işlemiş faiz${period}` },
      });
    }
  }
  return out;
}

/**
 * İşlemiş faiz kaydı, alacağın yazılı başlangıcından (`own`) önce başlıyorsa faiz borcunun doğduğu gün: `day`. Kaydın hangi
 * alacağa ait olduğu ya da başlangıcı belli değilse `unknown` (gösterilecek metin) ve `cause` (yalnız nedeni). Alacağın kendi
 * başlangıcı kaydın gününde ya da ondan önceyse sonuç değişmez (null). Başka alacağın daha erken başlaması kaydı açıklamaz:
 * kayıt bu alacağın da olabilir. Kayıt tam başka bir alacağın başladığı günde başlıyorsa olağan olan o alacağın kaydı olmasıdır,
 * ama kesin değildir: `sameDayClaim`. O hâlde seçim yapılmamış sınır alacağın kendi başlangıcından ölçülür; seçimde denetlenmiş
 * sınır gevşemez ve TL mevduatın yıl dönümü denetlenmiş sayılmaz (DOG-1, DOG-2). İptal edilen kayıt sayılmaz; feragat edilen
 * sayılır, çünkü o dönemde de faiz işlemiştir.
 *
 * `principals`: aynı para biriminde, faiz istenen asıl alacaklar (`own` alacağı dahil). `ownItemType`: günü yazılamayan kaleme
 * (asıl alacak, faiz) metin "kalemin gününü yazın" demez; ürün o yazımı kabul etmez (KAP-1).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseBalanceService.computeCaseBalance() → sözleşme oranı sınırının ve banka oranı yıllık döneminin ölçü günü
 * - ClaimInterestChoiceService.plan() → "Faiz karşılaştırması"ndaki sınır
 * </remarks>
 */
export function recordedInterestStart(
  records: readonly RecordedInterestRow[],
  principals: ReadonlyArray<{ start: string | null }>,
  filingDay: string | null,
  own: string | null,
  ownItemType: string,
): RecordedStart | null {
  const ownCovers = (from: string | null): boolean => !!own && (from ? own <= from : !!filingDay && own < filingDay);
  const starts = records
    .filter((row) => (row.itemType === 'INTEREST' || row.itemType === 'PRE_INTEREST') && !row.isVirtual && row.status !== 'CANCELLED' && (row.demandedAmount ?? row.amount) > 0)
    .map((row) => row.interestStartDate ?? null)
    .filter((from) => !ownCovers(from));
  if (starts.length === 0) return null;
  const dated = starts.filter((from): from is string => !!from).sort();
  const unknown = (cause: string) => ({ cause, unknown: `${cause} ${MEASURE_DAY_NOTE}${TYPES_WITHOUT_FEE_DAY.has(ownItemType) ? '' : ' Kayıt bu kalemin değilse kalemin gününü yazın.'}` });
  if (dated.length < starts.length) return unknown('işlemiş faiz kaydının başlangıç günü yazılı değil.');
  const ownerless = (from: string) => unknown(`${trDate(from)} gününde başlayan işlemiş faiz kaydının hangi asıl alacağa ait olduğu yazılı değil.`);
  const open = dated.filter((from) => !principals.some(({ start }) => start === from));
  if (open.length === 0) return { ...ownerless(dated[0]), sameDayClaim: true };
  return principals.length > 1 ? ownerless(open[0]) : { day: open[0] };
}

/** `sameDayClaim`: kaydın gününde başlayan başka alacak var; kayıt büyük olasılıkla onundur ama yazılı değildir. */
export type RecordedStart = { day: string } | { unknown: string; cause: string; sameDayClaim?: true };
type RecordedInterestRow = Pick<ClaimItemInput, 'itemType' | 'isVirtual' | 'demandedAmount' | 'amount' | 'interestStartDate'> & { status: string };
const MEASURE_DAY_NOTE = 'Faiz borcunun doğduğu gün, dolayısıyla sınırın hangi günün kanuni oranıyla ölçüleceği bilinmiyor. Alacak kaleminde faiz başlangıcına faizin gerçekten başladığı günü yazın; işlemiş faiz kaydı durdukça o dönem yeniden hesaplanmaz.';

/** Kendi günü (`issueDate`) sonradan yazılamayan türler; yazım denetimi: claim-item-fee-day.ts. */
export const TYPES_WITHOUT_FEE_DAY: ReadonlySet<string> = new Set(['PRINCIPAL', 'INTEREST', 'PRE_INTEREST', 'POST_INTEREST']);

/** Kayıtların kapsamadığı dönemler; başı yazılmamış kayıt alacağın başlangıcından, sonu yazılmamış kayıt takip gününe kadar sayılır. */
function gapsOf(claimed: readonly ClaimItemInput[], first: string, filingDay: string): Array<{ from: string; to: string }> {
  const periods = claimed
    .map((item) => ({ from: item.interestStartDate ?? first, to: item.interestEndDate ?? filingDay }))
    .sort((a, b) => a.from.localeCompare(b.from));
  const gaps: Array<{ from: string; to: string }> = [];
  let covered = first;
  for (const period of [...periods, { from: filingDay, to: filingDay }]) {
    if (period.from > covered) gaps.push({ from: covered, to: period.from });
    if (period.to > covered) covered = period.to;
  }
  return gaps;
}

/** Birden çok kaydın dönemleri çakışıyor mu ya da birinin dönemi eksik mi? Tek kayıtta sorun yoktur. */
function periodProblemOf(
  claimed: readonly ClaimItemInput[],
  filingDay: string,
): 'RECORDED_INTEREST_PERIOD_UNKNOWN' | 'RECORDED_INTEREST_PERIODS_OVERLAP' | null {
  if (claimed.length < 2) return null;
  const periods = claimed
    .filter((item) => item.interestStartDate)
    .map((item) => ({ start: item.interestStartDate as string, end: item.interestEndDate ?? filingDay }))
    .sort((a, b) => a.start.localeCompare(b.start));
  if (periods.some((period, i) => i > 0 && period.start < periods[i - 1].end)) return 'RECORDED_INTEREST_PERIODS_OVERLAP';
  return periods.length < claimed.length ? 'RECORDED_INTEREST_PERIOD_UNKNOWN' : null;
}

function stopCodeOf(
  claimed: readonly ClaimItemInput[],
  ownerStarts: readonly string[],
  currency: string,
  payments: readonly Payment[],
  filingDay: string | null,
  asOfDate: string,
): keyof typeof STOPS | null {
  if (!filingDay) return 'RECORDED_INTEREST_FILING_DATE_MISSING';
  if (claimed.some((item) => (item.interestStartDate ?? '') >= filingDay || (item.interestEndDate ?? '') > filingDay)) {
    return 'RECORDED_INTEREST_PERIOD_AFTER_FILING';
  }
  if (asOfDate < filingDay && claimed.some((item) => !item.interestEndDate || item.interestEndDate > asOfDate)) {
    return 'RECORDED_INTEREST_AFTER_AS_OF';
  }
  // Kayıtların ait olabileceği birden çok alacak varsa aynı dönem iki ayrı alacağın olabilir: durmaz, uyarı verilir
  if (ownerStarts.length <= 1) {
    const problem = periodProblemOf(claimed, filingDay);
    if (problem) return problem;
    const [start] = ownerStarts;
    if (start && start < filingDay && claimed.some((item) => !!item.interestStartDate && item.interestStartDate < start && start < (item.interestEndDate ?? filingDay))) {
      return 'RECORDED_INTEREST_START_INSIDE_PERIOD';
    }
  }
  if (claimed.length > 0 && payments.some((payment) => payment.currency === currency && payment.date < filingDay)) {
    return 'PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST';
  }
  return null;
}
