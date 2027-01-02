import { BadRequestException } from '@nestjs/common';
import { DOCUMENT_TEXTS, fillText } from './document-text-registry';
import { itemDemandsInterest, type InterestDemandItem } from './interest-rate-gate';
import { getClaimItemTypeLabel, isInterestClaimType, isPrincipalClaimType } from './template-case-classification';

/**
 * Faizli ve faizsiz kalemin ayrı hesabı ve ayrı cümlesi (owner kararı 27.12.2026, soru 53-A). SAF.
 *
 * Cümlenin metni kayıtlıdır (`document-text-registry`, FAIZ_KARMA) ve onaylanana kadar karma dosyanın takip talebi üretilmez. Program
 * XML'i, UDF ve UYAP çıktısı tek faiz bölümü taşıdığından karma dosyada onaydan sonra da kapalı kalır.
 */

export const MIXED_INTEREST_PENDING_CODE = 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR';
export const MIXED_INTEREST_PENDING_MESSAGE =
  'Dosyada faiz istenen ve istenmeyen alacak kalemleri birlikte var. Bunları ayrı yazan talep cümlesi henüz onaylanmadığı için belge üretilmedi; faizsiz kaleme faiz istenmiş ya da faiz isteği düşmüş olmasın diye belge bekletilir.';

/** Faizsiz istenen kalem yok; engel, cümlenin yalnız asıl alacağa faiz isteyebilmesidir. */
export const SIDE_INTEREST_PENDING_MESSAGE =
  'Dosyada asıl alacak dışındaki kalemlere de faiz isteniyor; talep cümlesi ise yalnız asıl alacağa faiz isteyebiliyor. Bu kalemlere de faiz isteyen cümle henüz onaylanmadığı için belge üretilmedi; faiz isteği düşmesin diye belge bekletilir.';

/** Karma dosyanın bekleme nedeni; faizsiz kalem yoksa varmış gibi söylenmez. */
/// <remarks>
/// Çağrıldığı yerler:
/// - TemplateEngineService.getCaseData(), mixedInterestUyapStop()
/// </remarks>
export function mixedInterestPendingMessage(items: readonly InterestDemandItem[]): string {
  return items.some((item) => !itemDemandsInterest(item) && !isInterestClaimType(item.type)) ? MIXED_INTEREST_PENDING_MESSAGE : SIDE_INTEREST_PENDING_MESSAGE;
}

export function mixedInterestPendingError(message: string = MIXED_INTEREST_PENDING_MESSAGE, extra: object = {}): BadRequestException {
  return new BadRequestException({ code: MIXED_INTEREST_PENDING_CODE, message, ...extra });
}

/** Ayrı cümlenin metni onaylı; UYAP biçimi yine de iki isteği ayrı yazamaz. */
export const MIXED_INTEREST_UYAP_CODE = 'KARMA_FAIZ_UYAP_BICIMI';
export const MIXED_INTEREST_UYAP_MESSAGE =
  'Bu dosyada alacak kalemlerinin faiz isteği birbirinden ayrı yazılmalı; UYAP biçimi (XML ve UDF) tek faiz bölümü taşıdığından bu ayrımı yazamıyor. Dosya, faiz isteği yanlış yazılmasın diye üretilmedi. Takip talebini ve ödeme emrini metin, Word ya da PDF olarak alabilirsiniz.';

/**
 * Karma dosyanın UYAP biçimlerindeki durma nedeni: iki metin de onaysızsa onay, değilse biçimin kendisi. Dosyanın hangi metni kullanacağı
 * burada bilinmez: çağıran, o metnin onayını (FAIZ_METNI_ONAY_BEKLIYOR) bundan ÖNCE arar.
 */
/// <remarks>
/// Çağrıldığı yerler:
/// - TemplateEngineService.getCaseData() → XML ve UDF; getTakipTalebiInterestClaim() → UYAP çıktıları
/// </remarks>
export function mixedInterestUyapStop(items: readonly InterestDemandItem[], approved: ReadonlySet<string>): { code: string; message: string } {
  return approved.has('FAIZ_KARMA') || approved.has('FAIZ_KALEM_KALEM')
    ? { code: MIXED_INTEREST_UYAP_CODE, message: MIXED_INTEREST_UYAP_MESSAGE }
    : { code: MIXED_INTEREST_PENDING_CODE, message: mixedInterestPendingMessage(items) };
}

export interface SplitInterestPart {
  readonly amount: number;
  /** Kalem türü adları, dosyadaki sırayla ve yinelenmeden. */
  readonly labels: readonly string[];
}

export interface SplitInterestDemand {
  readonly withInterest: SplitInterestPart;
  readonly withoutInterest: SplitInterestPart;
}

const part = (items: ReadonlyArray<InterestDemandItem & { readonly amount: number }>): SplitInterestPart => ({
  amount: Math.round(items.reduce((sum, item) => sum + item.amount * 100, 0)) / 100,
  labels: [...new Set(items.map((item) => getClaimItemTypeLabel(item.type)))],
});

/**
 * Karma dosyanın ayrı hesabı; karma değilse null. Karma: bir kalem faiz isterken başka bir kalem istemiyor ya da faizi asıl alacak
 * dışında bir kalem istiyor ("asıl alacağa işleyecek" cümlesi ikisini de yanlış anlatır). İşlemiş faiz tutarı kendi başına karma
 * saymaz: ona yeniden faiz istenmez, ayrı hesapta faizsiz kısımda kalır.
 */
/// <remarks>
/// Çağrıldığı yerler:
/// - TemplateEngineService.getCaseData()
/// </remarks>
export function splitInterestDemand(items: ReadonlyArray<InterestDemandItem & { readonly amount: number }>): SplitInterestDemand | null {
  const demanding = items.filter(itemDemandsInterest);
  const others = items.filter((item) => !itemDemandsInterest(item));
  if (demanding.length === 0) return null;
  const mixed = others.some((item) => !isInterestClaimType(item.type)) || demanding.some((item) => !isPrincipalClaimType(item.type));
  return mixed ? { withInterest: part(demanding), withoutInterest: part(others) } : null;
}

const SENTENCE_HEAD = /icra gideri, vek\.ücr\.(, %10 çek tazminatı)? ve (takip|vade) tarihinden itibaren asıl alacağa işleyecek /g;
const COLLECTION_PHRASE = 'faizi ile tahsili';
const SENTENCE_END = ' talebidir.';

/** Takip talebinin tek cümlesini faizli ve faizsiz kısım ayrı görünecek biçimde yazar; cümlenin geri kalanı (saklı haklar, TBK 100) aynen kalır. */
export function withSplitInterestSentence(text: string, split: SplitInterestDemand, money: (amount: number) => string): string {
  // Cümle satır sınırını aşmaz; satır satır ve tek geçişte aranır (iç içe tembel arama uzun metinde çok yavaşlardı)
  return text
    .split(/([\n\r\u2028\u2029])/)
    .map((line) => splitSentencesInLine(line, split, money))
    .join('');
}

function splitSentencesInLine(line: string, split: SplitInterestDemand, money: (amount: number) => string): string {
  let out = '';
  let position = 0;
  for (const head of line.matchAll(SENTENCE_HEAD)) {
    if (head.index < position) continue;
    const rateStart = head.index + head[0].length;
    const phrase = line.indexOf(COLLECTION_PHRASE, rateStart);
    const end = phrase < 0 ? -1 : line.indexOf(SENTENCE_END, phrase + COLLECTION_PHRASE.length);
    // Bu başlangıçtan sonra cümle sonu yoksa sonraki başlangıçlardan sonra da yoktur
    if (end < 0) break;
    const rate = line.slice(rateStart, phrase).replace(/ $/, '');
    const more = line.slice(phrase + COLLECTION_PHRASE.length, end);
    out += line.slice(position, head.index) + splitSentence(head[1], head[2], rate, more, split, money);
    position = end + SENTENCE_END.length;
  }
  return out + line.slice(position);
}

function splitSentence(
  penalty: string | undefined,
  start: string,
  rate: string,
  more: string,
  split: SplitInterestDemand,
  money: (amount: number) => string,
): string {
  const { parts } = DOCUMENT_TEXTS.FAIZ_KARMA;
  const rest =
    split.withoutInterest.amount > 0
      ? fillText(parts.rest, { tutar: money(split.withoutInterest.amount), kalemler: split.withoutInterest.labels.join(', ') })
      : '';
  const demand = fillText(parts.demand, {
    giderler: penalty ? parts.costsWithPenalty : parts.costs, devam: more, tutar: money(split.withInterest.amount), kalemler: split.withInterest.labels.join(', '), baslangic: start, oran: rate,
  });
  return `${demand}${rest}`;
}
