import type { Due } from '@prisma/client';
import { EXPECTED_LEGACY_MIRROR } from '../uyap/numeric-interest-projection.adapter';
import { toISO } from '../interest-engine/orchestration/claim-item-input';
import { dueSyncSourceDueId } from '../case/due-canonical-overlay';
import { isUyapCodeUnverified } from './interest-code-gate';
import { isAccruedInterestPeriod, itemDemandsInterest } from './interest-rate-gate';
import { splitInterestDemand } from './split-interest-sentence';
import { getClaimItemTypeLabel, isPrincipalClaimType, isTemplateEligibleClaimItem } from './template-case-classification';
import type { UnwrittenClaim } from './unwritten-dues';

/**
 * Takip talebi ile UYAP'a verilecek dosyanın faiz isteğini alan alan karşılaştırır (S19). SAF: hiçbir kaynağa üstünlük
 * vermez, eksik değeri tahmin etmez, düzeltme yapmaz; yalnız farkları listeler. Fark varsa takip talebi de UYAP dosyası da
 * durur (owner kararı 27.12.2026, soru 23-A; bkz. TakipUyapDisputeService).
 */

/** Takip talebine giren bir alacak kalemi. */
export interface TakipTalebiClaimLine {
  /** Kalemin doğduğu dosya satırı, yoksa kalemin kendisi; UYAP satırındaki `ref` ile aynıysa iki satır aynı alacaktır. */
  readonly ref: string;
  readonly label: string;
  readonly principal: boolean;
  readonly amount: number;
  readonly currency: string;
  readonly interest: boolean;
  /** Yalnız kalemlerin faizi birbirinden farklıyken: bu kaleme istenen tür, oran ve başlangıç. */
  readonly demand?: ItemDemand;
}

export interface ItemDemand {
  readonly type: string;
  readonly rate: number;
  readonly startDate: string | null;
}

/** Takip talebinin istediği faiz: dosya düzeyinde tek tür, asıl alacağa, takip tarihinden itibaren. */
export interface TakipTalebiInterestClaim {
  /** Takip talebi faiz istiyor mu; false iken tür ve oran anlamsızdır. */
  readonly demanded: boolean;
  /** Faiz istenip istenmediği yazılmamış yan alacakların tür adları; doluysa karşılaştırma yapılmaz, çıktı durur. */
  readonly undecided?: readonly string[];
  /** Faizi yazılı nafaka satırı takip talebine girmiyor; UYAP dosyası da durur. */
  readonly outsideItems?: boolean;
  /** Kayıtlı olduğu hâlde takip talebine girmeyen alacak; UYAP dosyası da durur. */
  readonly unwrittenClaim?: UnwrittenClaim;
  /** Karma dosyada UYAP çıktısının durma nedeni: cümlenin onayı bekleniyor ya da UYAP biçimi ayrımı taşımıyor (soru 53-A). */
  readonly awaitsSplitSentence?: { readonly code: string; readonly message: string };
  /** Oran bulunamadığı için duran belgenin iletisi; ekran ve UYAP denetimi aynı metni yazar. */
  readonly rateStop?: string;
  /** Faizli ve faizsiz kalem birlikte: kalemler toplamla değil tek tek karşılaştırılır; faizsiz kalem fark sayılmaz. */
  readonly itemized?: boolean;
  /** Takip kuruyla çevrilen alacak: belge Türk Lirası faizini yazar, UYAP satırı döviz kalemini taşır; oranı Türk Lirası tablosundan okunur. */
  readonly onTlEquivalent?: true;
  /** Takip talebine giren kalemler, kendi para birimiyle. */
  readonly items?: readonly TakipTalebiClaimLine[];
  readonly type: string;
  readonly rate: number | null;
  /** Takip tarihi (YYYY-AA-GG); kayıtlı değilse null. */
  readonly startDate: string | null;
  readonly currency: string;
  readonly principal: number;
  /** Asıl alacak dışındaki kalemlerin toplamı; verilirse UYAP satırlarıyla karşılaştırılır. */
  readonly sideTotal?: number;
  /** UYAP kodu doğrulanmamış istenen faizlerin adı (soru 22-A); doluysa iki çıktı da durur. */
  readonly unverifiedCodes?: readonly string[];
  /** Takip talebi başka bir nedenle üretilemiyor (hesap motoru duruyor, döviz bilgisi eksik ...); UYAP çıktısı da aynı nedenle durur. */
  readonly belgeEngeli?: { readonly code: string; readonly message: string };
}

/** UYAP çıktısına giren bir alacak satırı. */
export interface UyapInterestLine {
  readonly ref?: string;
  readonly principal: boolean;
  readonly amount: number;
  readonly currency: string | null;
  readonly interestType: string | null;
  readonly interestRate: number | null;
  readonly interestStartDate: string | null;
}

export interface InterestDifference {
  readonly alan: string;
  readonly takipTalebi: string;
  readonly uyap: string;
}

/** Kayıtlı gün (YYYY-AA-GG, Türkiye takvimi); kayıt yoksa null, vade / açılış gününe düşülmez. */
export const interestDay = (value: Date | null | undefined): string | null => toISO(value);
/** Kayıtlı oran; kayıt yoksa null (0 oranla karışmaz). */
export const interestRateOf = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

const TYPE_LABELS: Readonly<Record<string, string>> = {
  YASAL: 'yasal', TICARI: 'ticari', AVANS: 'avans', TEMERRUT: 'temerrüt', SABIT: 'sabit oranlı', YOKSUN: 'yoksun kalınan', REESKONT: 'reeskont', OZEL: 'özel',
};
const NOT_RECORDED = 'kayıtlı değil';
const CODE_FIELD = 'faiz türü kodu';
/** Yalnız UYAP kodunun eksikliğini söyleyen satır: iki belge arasında tür, oran, gün, kalem ya da tutar farkı değildir (soru 10-B). */
export const isMissingCodeOnly = (d: InterestDifference): boolean => d.alan === CODE_FIELD;
const OWNER_PENDING =
  'Bu fark alacak kaydı düzeltilerek ya da avukat kararı yazılarak giderilemez: bu faizin oranı doğrulanmış oran tablosunda ya da kodu UYAP listesinde karşılık bulmuyor. Bu faizle belgelerin nasıl açılacağı ayrıca kararlaştırılacak; o zamana kadar ikisi de oluşturulmaz.';
const typeLabel = (type: string | null) => (type ? (TYPE_LABELS[type] ?? 'diğer') : NOT_RECORDED);
const dayLabel = (day: string | null) => (day ? day.split('-').reverse().join('.') : NOT_RECORDED);
const rateLabel = (rate: number | null) => (rate === null ? NOT_RECORDED : `yıllık %${String(rate).replace('.', ',')}`);
export const amountLabel = (amount: number, currency: string) =>
  `${amount.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const sameNumber = (a: number, b: number) => Math.abs(a - b) < 0.005;
const currenciesOf = (rows: ReadonlyArray<{ readonly currency: string | null }>, fallback: string) =>
  [...new Set(rows.map((row) => row.currency ?? NOT_RECORDED))].sort().join(', ') || fallback;
/** Dosya satırından doğan kalem o satırın, elle eklenen kalem kendi kimliğini taşır. */
const itemRef = (item: { readonly id?: string; readonly metadata?: unknown }) => dueSyncSourceDueId(item.metadata) ?? item.id;

/**
 * Takip talebine giren kalemler ve karma dosya mı (owner kararı 27.12.2026, soru 23-A ve 53-A). Kaynak kuralı belgeyle aynıdır:
 * kalem kaydı varsa etkin kalemler, hiç yoksa dosya satırları.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (takip talebinin fark kapısı), getTakipTalebiInterestClaim() (UYAP yolları)
/// </remarks>
export function takipTalebiItems(
  record: { readonly claimItems?: readonly any[] | null; readonly dues?: readonly any[] | null },
  demandOf: (row: any) => ItemDemand | undefined = () => undefined,
): { items: TakipTalebiClaimLine[]; itemized: boolean } {
  const rows = record.claimItems?.length ? record.claimItems.filter((item) => isTemplateEligibleClaimItem(item)) : (record.dues ?? []);
  const items = rows.map((row) => ({ ...row, type: row.type || row.itemType || 'PRINCIPAL', amount: Number(row.demandedAmount ?? row.amount) || 0 }));
  return {
    itemized: splitInterestDemand(items) !== null,
    items: items.map((item) => ({
      ref: itemRef(item) ?? '', label: getClaimItemTypeLabel(item.type), principal: isPrincipalClaimType(item.type), amount: item.amount, currency: item.currency || 'TRY',
      interest: itemDemandsInterest(item),
      ...(demandOf(item) ? { demand: demandOf(item) } : {}),
    })),
  };
}

/** Kalemlere farklı tür, oran ya da başlangıç isteniyor mu? */
export const hasItemDemands = (claim: Pick<TakipTalebiInterestClaim, 'items'>): boolean => (claim.items ?? []).some((item) => item.demand);
const demandKey = (item: TakipTalebiClaimLine) => JSON.stringify([item.interest, item.demand ?? null]);

/** Karma dosya ya da faizi kalemden kaleme değişen dosya: aynı alacağın iki belgedeki tutarı, para birimi ve faiz isteği. Toplamlar aynı kalırken yanlış kaleme yazılan faiz de bulunur. */
function compareItems(
  items: readonly TakipTalebiClaimLine[],
  lines: readonly UyapInterestLine[],
  hasInterest: (line: UyapInterestLine) => boolean,
  add: (alan: string, takipTalebi: string, uyap: string) => void,
): void {
  const name = (item: TakipTalebiClaimLine) => `${item.label} ${amountLabel(item.amount, item.currency)}`;
  const interestField = (row: { principal: boolean }) => (row.principal ? 'faiz bilgisi' : 'yan kalem faizi');
  const rest = [...lines];
  const take = (match: (line: UyapInterestLine) => boolean) => {
    const index = rest.findIndex(match);
    return index < 0 ? undefined : rest.splice(index, 1)[0];
  };
  const pairs = items.map((item) => [item, take((line) => Boolean(line.ref) && line.ref === item.ref)] as const);
  const unlinked = pairs.filter(([, line]) => !line).map(([item]) => item);
  // Bağı yazılı olmayan satır türü ve tutarıyla eşlenir. Aynı tutarlı kalemlerin faizi farklıysa (biri faizsiz ya da türü, oranı, günü başka) hangisi olduğu bilinemez: tahmin edilmez, durur.
  const same = (a: { principal: boolean; amount: number }, b: { principal: boolean; amount: number }) => a.principal === b.principal && sameNumber(a.amount, b.amount);
  const uncertain = unlinked.find((item) => rest.some((line) => same(item, line)) && unlinked.some((other) => same(item, other) && demandKey(other) !== demandKey(item)));
  if (uncertain) {
    add('kalem eşleşmesi', name(uncertain), uncertain.demand ? 'aynı tutarlı satırların hangi kaleme ait olduğu kayıtlı değil' : 'aynı tutarlı faizli ve faizsiz satırların hangi kaleme ait olduğu kayıtlı değil');
    return;
  }
  for (const [item, linked] of pairs) {
    const line = linked ?? take((other) => same(item, other));
    if (!line) {
      if (item.interest) add(interestField(item), `${name(item)}: faiz isteniyor`, 'kalem yazılmıyor');
      else add('eksik kalem', name(item), 'yazılmıyor');
      continue;
    }
    if (!sameNumber(line.amount, item.amount)) add('kalem tutarı', name(item), amountLabel(line.amount, line.currency ?? NOT_RECORDED));
    if (!item.principal && line.currency !== item.currency) add('yan alacak para birimi', name(item), line.currency ?? NOT_RECORDED);
    if (hasInterest(line) !== item.interest) {
      add(interestField(item), `${name(item)}: ${item.interest ? 'faiz isteniyor' : 'faiz istenmiyor'}`, hasInterest(line) ? 'faiz yazılıyor' : 'faiz yazılmıyor');
    } else if (item.demand) {
      compareDemand(item.demand, line, (alan, takipTalebi, uyap) => add(alan, `${name(item)}: ${takipTalebi}`, uyap));
    }
  }
  for (const line of rest) add(hasInterest(line) ? interestField(line) : 'fazla kalem', 'yazılmıyor', amountLabel(line.amount, line.currency ?? NOT_RECORDED));
}

/** Aynı alacağın istenen türü, oranı ve başlangıcı. Bir tarafta oran yazılı, ötekinde değilse de farktır: kullanıcı oransız dosyayı fark etmeden indirmesin. */
function compareDemand(
  claim: { readonly type: string; readonly rate: number | null; readonly startDate: string | null },
  line: UyapInterestLine,
  add: (alan: string, takipTalebi: string, uyap: string) => void,
): void {
  // Bu türün eski tür listesinde adı, UYAP listesinde kodu yok: satır türü yazamaz. Yalnız kod eksiğidir; türü BAŞKA yazılmış satır farktır.
  if (line.interestType === null && isUyapCodeUnverified(claim.type)) add(CODE_FIELD, typeLabel(claim.type), 'bu faizin UYAP kodu doğrulanmadı');
  else if (line.interestType !== claim.type) add('faiz türü', typeLabel(claim.type), typeLabel(line.interestType));
  if (line.interestRate === null ? claim.rate !== null : claim.rate === null || !sameNumber(line.interestRate, claim.rate)) {
    add('faiz oranı', rateLabel(claim.rate), rateLabel(line.interestRate));
  }
  if (!line.interestStartDate || line.interestStartDate !== claim.startDate) add('faiz başlangıç günü', dayLabel(claim.startDate), dayLabel(line.interestStartDate));
}

/// <remarks>
/// Çağrıldığı yerler:
///  - UyapExportService.validateCaseForExport() (dışa aktarımın bütün uçları)
///  - UyapXmlService.getCaseDataForExchange() (UYAP XML önizleme / indirme / gönderim hazırlığı)
/// </remarks>
export function compareInterestClaims(
  claim: TakipTalebiInterestClaim,
  lines: readonly UyapInterestLine[],
  /** Verilirse: UYAP kodu doğrulanmış faiz türleri. Listede olmayan tür için kod tahmin edilmez. */
  mappedTypes?: ReadonlySet<string>,
): InterestDifference[] {
  const differences: InterestDifference[] = [];
  const add = (alan: string, takipTalebi: string, uyap: string) => {
    if (!differences.some((d) => d.alan === alan && d.takipTalebi === takipTalebi && d.uyap === uyap)) differences.push({ alan, takipTalebi, uyap });
  };
  const hasInterest = (line: UyapInterestLine) => Boolean(line.interestType || line.interestStartDate || line.interestRate !== null);
  const principalLines = lines.filter((line) => line.principal);
  const perItem = claim.demanded && hasItemDemands(claim);
  const itemized = perItem || (claim.demanded && claim.itemized === true);

  for (const line of itemized ? lines.filter(hasInterest) : principalLines) {
    if (!claim.demanded) {
      if (hasInterest(line)) add('faiz bilgisi', 'faiz istenmiyor', `${typeLabel(line.interestType)} faiz yazılıyor`);
      continue;
    }
    if (!hasInterest(line)) {
      add('faiz bilgisi', `${typeLabel(claim.type)}, ${dayLabel(claim.startDate)} tarihinden itibaren`, 'faiz yazılmıyor');
      continue;
    }
    if (line.interestType && mappedTypes && !mappedTypes.has(line.interestType)) {
      add(CODE_FIELD, typeLabel(claim.type), `${typeLabel(line.interestType)} faizin UYAP kodu doğrulanmadı`);
    }
    if (!perItem) compareDemand(claim, line, add); // faizi kalemden kaleme değişen dosyada aşağıda, eşlendiği kalemle
  }

  const otherCurrency = principalLines.find((line) => line.currency !== claim.currency);
  if (otherCurrency) {
    add('para birimi', claim.currency, otherCurrency.currency ?? NOT_RECORDED);
  } else {
    const total = principalLines.reduce((sum, line) => sum + line.amount, 0);
    if (!sameNumber(total, claim.principal)) add('faiz uygulanan tutar', amountLabel(claim.principal, claim.currency), amountLabel(total, claim.currency));
    // Yan kalem takip talebinde yazılıp UYAP dosyasında eksikse (ya da tersi) toplam da farklıdır; kur çevrilmez, etiketi farklıysa ayrıca söylenir
    const side = lines.filter((line) => !line.principal);
    const claimCurrencies = currenciesOf((claim.items ?? []).filter((item) => !item.principal), claim.currency);
    const lineCurrencies = currenciesOf(side, claim.currency);
    const sideTotal = side.reduce((sum, line) => sum + line.amount, 0);
    if (claim.items && side.length > 0 && claim.items.some((item) => !item.principal) && claimCurrencies !== lineCurrencies) {
      if (!itemized) add('yan alacak para birimi', claimCurrencies, lineCurrencies);
    } else if (claim.sideTotal !== undefined && side.every((line) => line.currency === claim.currency) && !sameNumber(sideTotal, claim.sideTotal)) {
      add('yan alacak tutarı', amountLabel(claim.sideTotal, claim.currency), amountLabel(sideTotal, claim.currency));
    }
  }

  if (itemized) {
    compareItems(claim.items ?? [], lines, hasInterest, add);
    return differences;
  }
  const sideLine = lines.find((line) => !line.principal && hasInterest(line));
  if (sideLine) add('yan kalem faizi', 'yalnız asıl alacağa istenir', `${amountLabel(sideLine.amount, sideLine.currency ?? '')} yan kaleme de yazılıyor`.replace('  ', ' '));
  return differences;
}

/** Alacak kaydına yazılarak giderilemeyen fark: oran tablosunda doğrulanmış karşılığı olmayan faiz ve UYAP kodu olmayan tür kayda girmez, karar da belgeyi açmaz. */
const beyondRecords = (d: InterestDifference): boolean =>
  isMissingCodeOnly(d) || (d.uyap === NOT_RECORDED && (d.alan === 'faiz oranı' || (d.alan === 'faiz türü' && d.takipTalebi.endsWith('diğer'))));

/** Karar yazılarak giderilemeyen fark varsa nedeni; yoksa null. */
/// <remarks>
/// Çağrıldığı yerler:
///  - interestDifferenceMessage(), TakipUyapDisputeService.view() ve decide()
/// </remarks>
export const undecidableReason = (differences: readonly InterestDifference[]): string | null => (differences.some(beyondRecords) ? OWNER_PENDING : null);

export function interestDifferenceMessage(differences: readonly InterestDifference[]): string {
  const list = differences.map((d) => `${d.alan} (takip talebi: ${d.takipTalebi}; UYAP dosyası: ${d.uyap})`).join('; ');
  return `Takip talebi ile UYAP dosyası farklı; ikisi de oluşturulmadı; aynı alacağı yazan ödeme ve icra emri de üretilmez. Farklar: ${list}. ${undecidableReason(differences) ?? 'Hangisinin doğru olduğuna avukat karar verip gerekçesini yazmalı ve alacak kaydı düzeltilmelidir; fark giderilmeden belge açılmaz.'}`;
}

/** Dışa aktarıma giren satırlar (kanonik kalem değeri bindirilmiş Due görünümü). */
export function dueLines(dues: ReadonlyArray<Pick<Due, 'id' | 'type' | 'amount' | 'currency' | 'interestType' | 'interestRate' | 'interestStartDate'>>): UyapInterestLine[] {
  return dues.map((due) => ({
    ref: due.id,
    principal: isPrincipalClaimType(due.type),
    amount: Number(due.amount),
    currency: due.currency,
    interestType: due.interestType,
    interestRate: interestRateOf(due.interestRate),
    interestStartDate: isAccruedInterestPeriod(due) ? null : interestDay(due.interestStartDate),
  }));
}

/** UYAP XML'e yazılan satırlar: faiz başlangıcı, XML'e yazılan gündür (dayanağı takip tarihi olan kalemde takip günü). */
/// <remarks>
/// Çağrıldığı yerler:
///  - UyapXmlService.assertInterestMatchesTakipTalebi(), TakipUyapDisputeService.differences()
/// </remarks>
export function writtenXmlLines(
  caseRecord: { claimItems?: any[] | null; principalAmount?: unknown; currency?: string | null },
  startOf: (item: any) => string | null,
): UyapInterestLine[] {
  const claimItems = (caseRecord.claimItems ?? []).map((item) => {
    const start = item.interestAccrualStatus === 'NO_INTEREST' ? null : startOf(item);
    return start ? { ...item, interestStartDate: new Date(start) } : item;
  });
  return claimItemLines({ ...caseRecord, claimItems });
}

/** UYAP XML'e giren satırlar: etkin alacak kalemleri; hiç kalem yoksa dosyadaki asıl alacak. */
export function claimItemLines(caseRecord: { claimItems?: any[] | null; principalAmount?: unknown; currency?: string | null }): UyapInterestLine[] {
  const items: any[] = caseRecord.claimItems?.length
    ? caseRecord.claimItems
    : caseRecord.principalAmount
      ? [{ itemType: 'PRINCIPAL', amount: caseRecord.principalAmount, currency: caseRecord.currency }]
      : [];
  return items.map((item) => ({
    ref: itemRef(item),
    principal: isPrincipalClaimType(item.itemType ?? 'PRINCIPAL'),
    amount: Number(item.amount) || 0,
    currency: item.currency ?? null,
    interestType: item.interestType ?? EXPECTED_LEGACY_MIRROR[item.interestTypeCode as keyof typeof EXPECTED_LEGACY_MIRROR] ?? item.interestTypeCode ?? null,
    interestRate: interestRateOf(item.interestRate),
    interestStartDate: isAccruedInterestPeriod({ ...item, type: item.itemType ?? 'PRINCIPAL' }) ? null : interestDay(item.interestStartDate),
  }));
}
