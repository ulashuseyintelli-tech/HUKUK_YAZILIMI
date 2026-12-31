import { BadRequestException } from '@nestjs/common';
import type { CaseDocumentType } from './case-document-requirements';
import { getClaimItemTypeLabel, isInterestClaimType, isPrincipalClaimType } from './template-case-classification';

/**
 * Faiz oranı basan takip belgesi, oran doğrulanana kadar üretilmez; faiz istenmeyen dosyanın belgesi faiz cümlesi olmadan çıkar
 * (owner kararı 27.12.2026, soru 6-A). SAF kurallar; oranın tek kaynağı hesap
 * motorunun doğrulanmış oran satırlarıdır (RateProviderService).
 */
export const INTEREST_RATE_UNVERIFIED_CODE = 'FAIZ_ORANI_DOGRULANMADI';
export const INTEREST_RATE_UNVERIFIED_MESSAGE =
  'Bu belgeye yazılacak faiz oranı henüz doğrulanmadığı için belge üretilmedi. Doğrulanmış oranlar yüklendiğinde belge yeniden alınabilir. Faiz istenmeyen dosyaların belgesi alınabilir.';

export type DocumentFormat = 'TEXT' | 'PDF' | 'DOCX' | 'UDF' | 'XML';

export function interestRateUnverifiedError(): BadRequestException {
  return new BadRequestException({ code: INTEREST_RATE_UNVERIFIED_CODE, message: INTEREST_RATE_UNVERIFIED_MESSAGE });
}

/** "Faiz işler" beyanı ikinci kişinin onayını beklerken belge sessizce faizsiz çıkmaz. */
export const INTEREST_DECLARATION_PENDING_CODE = 'FAIZ_BEYANI_ONAY_BEKLIYOR';
export const INTEREST_DECLARATION_PENDING_MESSAGE =
  'Dosyada bir alacak kalemi için verilen "faiz işler" beyanı ya da seçilen faiz türü onay bekliyor. Onay sonuçlanmadan üretilecek belge faizsiz çıkacağı için belge üretilmedi.';

export function interestDeclarationPendingError(): BadRequestException {
  return new BadRequestException({ code: INTEREST_DECLARATION_PENDING_CODE, message: INTEREST_DECLARATION_PENDING_MESSAGE });
}

/** Kalemin HAM kaydı: varsayılan faiz türü konmuş belge verisi buraya verilmez. */
export interface InterestDemandItem {
  readonly type: string;
  readonly interestAccrualStatus?: string | null;
  readonly interestType?: string | null;
  readonly interestTypeCode?: string | null;
  /** Yalnız eski alacak satırı (Due): false = faiz işlemez kaydı. */
  readonly accruesInterest?: boolean | null;
  readonly interestRate?: unknown;
  readonly interestStartDate?: unknown;
  readonly interestStartDateProvenance?: string | null;
  readonly interestRateSchedule?: unknown;
}

/** Satır "faiz işlemez" kayıtlı ve faiz bilgisi taşımıyor. Tür, oran ya da başlangıç yazılıysa kayıt çelişiktir: faiz istenmemiş sayılmaz. */
function rowDeclinesInterest(item: InterestDemandItem): boolean {
  return item.accruesInterest === false && !item.interestType && !item.interestTypeCode && item.interestRate == null && !item.interestStartDate;
}

export function declinesInterest(item: InterestDemandItem): boolean {
  return item.interestAccrualStatus === 'NO_INTEREST' || rowDeclinesInterest(item);
}

/**
 * Kalem faiz istiyor mu? "Faiz işlemez" kayıtlı kalem istemez. Ötekilerde "faiz işler" kaydı, seçilmiş faiz türü ya da kalemin
 * asıl alacak olması faiz isteğidir: "belirlenmedi" istenmiyor sayılmaz. Türü de seçilmemiş belirsiz yan kalem istemez.
 */
export function itemDemandsInterest(item: InterestDemandItem): boolean {
  if (declinesInterest(item)) return false;
  return item.interestAccrualStatus === 'ACCRUES' || Boolean(item.interestType || item.interestTypeCode) || isPrincipalClaimType(item.type);
}

/**
 * İşlemiş faiz satırında yazılı gün, tutarın ait olduğu dönemdir; o tutara yeniden faiz istendiği anlamına gelmez. Tür, oran, oran
 * çizelgesi, takip gününden başlangıç ya da "faiz işler" kaydı varsa ne istendiği belirsizdir: satır faizsiz sayılmaz.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - exportedClaims() satırları (UYAP dışa aktarımı)
///  - claimItemLines(), dueLines() (takip talebi karşılaştırması)
///  - UyapXmlService.projectClaimItemInterest()
/// </remarks>
export const isAccruedInterestPeriod = (item: InterestDemandItem): boolean =>
  isInterestClaimType(item.type) && item.interestRate == null && !(Array.isArray(item.interestRateSchedule) && item.interestRateSchedule.length > 0) &&
  item.interestStartDateProvenance !== 'ENFORCEMENT_PROCEEDING_DATE' && !itemDemandsInterest(item);

export function isInterestDemanded(items: readonly InterestDemandItem[]): boolean {
  return items.some(itemDemandsInterest);
}

/** Faiz istenip istenmediği hiç yazılmamış yan alacak varken belge sessizce faizsiz çıkmaz (owner kararı 27.12.2026, soru 69-A). */
export const INTEREST_UNDECIDED_CODE = 'FAIZ_DURUMU_BELIRSIZ';

/** Faiz durumu "belirlenmedi", faiz türü de seçilmemiş yan alacakların tür adları. İşlemiş faiz kalemine ayrıca faiz sorulmaz. */
export function undecidedInterestLabels(items: readonly InterestDemandItem[]): string[] {
  const undecided = items.filter(
    (item) => !itemDemandsInterest(item) && !declinesInterest(item) && !isInterestClaimType(item.type),
  );
  return [...new Set(undecided.map((item) => getClaimItemTypeLabel(item.type)))];
}

export function interestUndecidedMessage(labels: readonly string[]): string {
  return `Dosyadaki şu alacak kaleminde faiz istenip istenmediği yazılmamış: ${labels.join(', ')}. Belge faizsiz çıkacağı için üretilmedi. Alacak kaleminde "faiz işler" ya da "faiz işlemez" seçip yeniden deneyin.`;
}

export function interestUndecidedError(labels: readonly string[]): BadRequestException {
  return new BadRequestException({ code: INTEREST_UNDECIDED_CODE, message: interestUndecidedMessage(labels), kalemler: [...labels] });
}

/** Kalem kaydı üretmeyen alacak satırının (nafaka taksiti) faizi: belge kalem kayıtlarından kurulduğunda satır belgeye girmez. */
export const INTEREST_OUTSIDE_CODE = 'FAIZLI_SATIR_BELGEYE_GIRMIYOR';
export const INTEREST_OUTSIDE_MESSAGE =
  'Dosyada faiz bilgisi yazılı bir nafaka satırı var; bu satır alacak kalemi olmadığından belgeye girmez ve faiz isteği düşerdi. Belge üretilmedi. Nafaka alacağını faiz durumuyla birlikte alacak kalemi olarak ekleyip satırdaki faiz bilgisini kaldırın.';

export function interestOutsideError(): BadRequestException {
  return new BadRequestException({ code: INTEREST_OUTSIDE_CODE, message: INTEREST_OUTSIDE_MESSAGE });
}

/** Faiz talebi hiçbir yolda sessizce düşmez (owner talimatı 27.12.2026): satırda tür, oran ya da başlangıç günü varsa faiz istenmiştir. */
export function hasInterestOnlyInDues(
  dues: readonly { type: string; interestType?: unknown; interestTypeCode?: unknown; interestRate?: unknown; interestStartDate?: unknown }[],
): boolean {
  return dues.some((due) => due.type === 'NAFAKA' && Boolean(due.interestType || due.interestTypeCode || due.interestRate != null || due.interestStartDate));
}

/**
 * Belge faiz isteği (cümle ya da faiz bölümü) taşır mı? Takip talebi, ödeme emri (İİK m.60/2-1, m.58/2-3) ve icra emri her biçimde
 * takip talebindeki faizi yazar: istek yalnız takip talebinde kalırsa borçluya giden belge alacağı eksik bildirir. Oran
 * doğrulanana kadar belge durur; senet / çek metni ile öteki biçimler aynı davranır (owner kararı 27.12.2026, soru 54-A).
 */
export function printsInterestDemand(documentType: CaseDocumentType, _format: DocumentFormat): boolean {
  return ['takip-talebi', 'odeme-emri', 'icra-emri'].includes(documentType);
}

/** UYAP kodu ve UYAP dosyasıyla fark (soru 22-A, 23-A) ödeme ve icra emrinin metin biçimlerini durdurmaz: kararlar takip talebi ile UYAP dosyasınındır. */
export function waitsForUyapMatch(documentType: CaseDocumentType, format: DocumentFormat): boolean {
  return documentType === 'takip-talebi' || format === 'XML' || format === 'UDF';
}

/** Faiz istenmeyen dosyada takip talebi cümlesinden yalnız faiz isteği çıkar; kalan metin aynen kalır. */
export function withoutInterestDemand(text: string): string {
  return text
    .replace(
      /icra gideri, vek\.ücr\.(, %10 çek tazminatı)? ve (?:takip|vade) tarihinden itibaren asıl alacağa işleyecek .*?faizi ile tahsili/g,
      (_match, penalty?: string) => (penalty ? 'icra gideri, vek.ücr. ve %10 çek tazminatı ile tahsili' : 'icra gideri ve vek.ücr. ile tahsili'),
    )
    .replace(/\(Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır\)/g, '(Fazlaya dair talep hakkımız saklıdır)');
}
