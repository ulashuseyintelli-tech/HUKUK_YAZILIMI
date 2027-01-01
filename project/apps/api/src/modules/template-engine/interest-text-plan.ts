/**
 * Tek cümlenin anlatamadığı faiz isteğinin metni (owner kararları 31.12.2026, sorular 6-B, 11, 19-A, 43). SAF.
 *
 * Faiz hesaplamaz, tür ya da gün seçmez: hesap motorundan ve kayıttan okunmuş kalemleri yazar. Hangi onay metinlerine dayandığını da
 * söyler; onaysız metinle belge çıkıp çıkmayacağına çağıran karar verir.
 */
import { BadRequestException } from '@nestjs/common';
import { documentText, DOCUMENT_TEXTS, fillText, isOfficialTextKey, type DocumentTextKey } from './document-text-registry';
import { describeInterest, interestTypeLabel, printAmount, printPercent, type TemplateInterestInfo } from './template-interest-info';
import type { InterestTypeCode } from '../interest-engine/types/domain.types';
import type { SplitInterestDemand } from './split-interest-sentence';

export const TEXT_PENDING_CODE = 'FAIZ_METNI_ONAY_BEKLIYOR';
export const OFFICIAL_TEXT_PENDING_CODE = 'RESMI_METIN_ONAY_BEKLIYOR';

/** Bir günden itibaren geçerli yıllık yüzde. */
export interface RatePeriod {
  readonly from: string;
  readonly rate: number;
}

/** Faizi istenen tek kalem; gün takipten önceyse işlemiş faiz satırına taşınmış ve takip gününe çekilmiştir. */
export interface InterestLine {
  readonly claimItemId: string;
  readonly label: string;
  readonly amount: number;
  readonly currency: string;
  readonly interestTypeCode: InterestTypeCode;
  readonly rate: number;
  readonly variableRate: boolean;
  /** null: gün yazılmamış, vadeden istenir. */
  readonly startDate: string | null;
  /** Faizin bittiği gün (hariç). */
  readonly endDate?: string | null;
  /** Takipten sonra değişen sözleşme oranı; ilk satır takip gününün oranıdır. */
  readonly agreedPeriods?: readonly RatePeriod[];
}

export interface AccruedPeriods {
  readonly claimItemId: string;
  /** `accrued`: faizin işlediği tutar; `fxAccrued`: işlemiş döviz faizinin tutarı. */
  readonly amount: number;
  /** Yalnız `fxAccrued`: o faizin işlediği asıl alacak. */
  readonly principal?: number;
  readonly currency: string;
  readonly label: string;
  /** Oran doğrulanmış oran kaydından geliyor; sözleşmede ya da banka yazısında yazılı oran değil. */
  readonly fromRateTable?: boolean;
  /** Faiz takip gününden önce bitmişse bittiği gün (hariç); "takip gününe kadar" ve "itibaren" sözleri bu kalem için yazılmaz. */
  readonly endDate?: string;
  readonly periods: readonly RatePeriod[];
}

export interface InterestTextInput {
  readonly info: TemplateInterestInfo;
  readonly lines: readonly InterestLine[];
  readonly filingDate: string;
  readonly split: SplitInterestDemand | null;
  /** Faiz istenmeyen kalemler (işlemiş faiz satırları dahil), belgedeki sırayla. */
  readonly withoutInterest: ReadonlyArray<{ amount: number; currency: string; label: string }>;
  /** Takip gününe kadar işlemiş faizin dönemleri; yalnız işlemiş faiz satırı eklenen kalemler. */
  readonly accrued: readonly AccruedPeriods[];
  /** Takip kuruyla çevrilen alacağın takipten önceki döviz faizi. */
  readonly fxAccrued: readonly AccruedPeriods[];
}

export interface InterestTextPlan {
  readonly info: TemplateInterestInfo;
  /** Belgenin doğru çıkması için onaylı olması gereken metinler. */
  readonly required: readonly DocumentTextKey[];
  /** Basılabilecek açıklama; onaysızsa yalnız o yazılmaz. */
  readonly explanations: readonly DocumentTextKey[];
}

const trDate = (iso: string): string => iso.split('-').reverse().join('.');
const distinct = (values: readonly unknown[]): number => new Set(values).size;
const periodText = (parts: { period: string; separator: string }, periods: readonly RatePeriod[]): string =>
  periods.map(({ from, rate }) => fillText(parts.period, { gun: trDate(from), oran: printPercent(rate) })).join(parts.separator);

/** Faizi takipten önce biten kalemin dönemleri; her dönem sonraki dönemin başında, sonuncusu faizin bittiği günde kapanır. */
const endedPeriodText = (periods: readonly RatePeriod[], endDate: string): string => {
  const { parts } = DOCUMENT_TEXTS.FAIZ_BITIS_GUNU;
  return periods.map(({ from, rate }, index) => fillText(parts.accruedPeriod, { gun: trDate(from), bitis: trDate(periods[index + 1]?.from ?? endDate), oran: printPercent(rate) })).join(parts.separator);
};

/**
 * `allowed`: onaylı metinler (ön izlemede hepsi). Onaysız açıklama metne girmez.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() → takip talebi, ödeme / icra emri (metin, PDF, Word).</remarks>
export function planInterestText(input: InterestTextInput, allowed: ReadonlySet<DocumentTextKey>): InterestTextPlan {
  const { info, lines, filingDate, split, accrued, fxAccrued } = input;
  const ended = (line: InterestLine) => Boolean(line.endDate && line.endDate <= (line.startDate ?? filingDate));
  const hasEnd = lines.some(({ endDate }) => endDate);
  const hasPeriods = lines.some(({ agreedPeriods }) => (agreedPeriods?.length ?? 0) > 1);
  const sameRate = distinct(lines.map((line) => `${line.interestTypeCode}|${line.rate}|${line.variableRate}`)) === 1;
  const sameStart = distinct(lines.map(({ startDate }) => startDate)) === 1;
  // Ayrı hesap cümlesi yalnız "takip" ya da "vade" başlangıcını ve tek oranı anlatır
  const oneSplitSentence = split !== null && sameRate && sameStart && !hasEnd && !hasPeriods && info.startsFrom !== 'DATES' && !info.onTlEquivalent;
  const itemized = hasEnd || hasPeriods || !sameRate || (split !== null && !oneSplitSentence);
  const required: DocumentTextKey[] = [
    ...(oneSplitSentence ? (['FAIZ_KARMA'] as const) : []),
    ...(itemized ? (['FAIZ_KALEM_KALEM'] as const) : []),
    ...(hasEnd ? (['FAIZ_BITIS_GUNU'] as const) : []),
    ...(hasPeriods ? (['FAIZ_DONEMLI_ORAN'] as const) : []),
    ...(!itemized && info.startsFrom === 'DATES' && distinct((info.startDates ?? []).map(({ date }) => date)) > 1 ? (['FAIZ_VADELERI_FARKLI'] as const) : []),
    ...(fxAccrued.length > 0 ? (['DOVIZ_TL_IKI_DONEM'] as const) : []),
  ];
  // Bitiş günü olan kalemin cümlesi FAIZ_BITIS_GUNU metnindedir; o metin yukarıda zaten zorunludur
  const endedBefore = accrued.filter(({ endDate, periods, fromRateTable }) => endDate && (periods.length > 1 || fromRateTable));
  const changed = accrued.filter(({ endDate, periods }) => !endDate && periods.length > 1);
  const unchanged = accrued.filter(({ endDate, periods, fromRateTable }) => !endDate && periods.length === 1 && fromRateTable);
  const explained = ([['FAIZ_ORAN_DONEMLERI', changed], ['FAIZ_TEK_ORAN', unchanged]] as const).filter(([, items]) => items.length > 0);
  const explanations: DocumentTextKey[] = explained.map(([key]) => key);

  if (hasEnd && lines.every(ended)) throw allEndedError();
  const notes = [
    ...(itemized ? [itemizedStatement(input, ended)] : []),
    ...(fxAccrued.length > 0 ? [fxStatement(fxAccrued)] : []),
    ...(endedBefore.length > 0 ? [endedStatement(endedBefore)] : []),
    ...explained.filter(([key]) => allowed.has(key)).map(([key, items]) => periodStatement(key, items)),
  ].join('');
  if (!itemized && !notes) return { info, required, explanations };
  return { info: { ...info, written: { ...(itemized ? { clause: DOCUMENT_TEXTS.FAIZ_KALEM_KALEM.parts.clause } : {}), notes } }, required, explanations };
}

const allEndedError = (): BadRequestException =>
  new BadRequestException({
    code: 'FAIZ_BITIS_GUNU_YAZILAMIYOR',
    message: 'Belge üretilmedi: faiz istenen bütün kalemlerin faizi takip gününden önce bitmiş; takipten sonra işleyecek faiz yok. İşlemiş faizi ayrı alacak kalemi olarak yazıp asıl alacağı "faiz işlemez" işaretleyin.',
  });

function itemizedStatement({ info, lines, filingDate, split, withoutInterest }: InterestTextInput, ended: (line: InterestLine) => boolean): string {
  const { parts } = DOCUMENT_TEXTS.FAIZ_KALEM_KALEM;
  const written = lines.map((line, index) => {
    const values = {
      sira: index + 1,
      tutar: printAmount(line.amount, line.currency),
      kalem: info.onTlEquivalent ? fillText(parts.tlLabel, { kalem: line.label }) : line.label,
      baslangic: line.startDate === null ? 'vade' : line.startDate === filingDate ? 'takip' : trDate(line.startDate),
    };
    if (line.endDate && ended(line)) return fillText(DOCUMENT_TEXTS.FAIZ_BITIS_GUNU.parts.ended, { ...values, bitis: trDate(line.endDate) });
    const oran = rateText(line);
    return line.endDate
      ? fillText(DOCUMENT_TEXTS.FAIZ_BITIS_GUNU.parts.line, { ...values, bitis: trDate(line.endDate), oran })
      : fillText(parts.line, { ...values, oran });
  });
  const rest = split && withoutInterest.length > 0
    ? fillText(parts.without, { liste: withoutInterest.map((item) => fillText(parts.withoutItem, { tutar: printAmount(item.amount, item.currency), kalem: item.label })).join(', ') })
    : '';
  return `${parts.intro}${written.join(parts.separator)}${parts.end}${rest}`;
}

function rateText(line: InterestLine): string {
  if ((line.agreedPeriods?.length ?? 0) > 1) {
    const { parts } = DOCUMENT_TEXTS.FAIZ_DONEMLI_ORAN;
    return fillText(parts.rate, { donemler: periodText(parts, line.agreedPeriods!), tur: interestTypeLabel(line.interestTypeCode) });
  }
  return describeInterest({ ...line, currency: 'TRY' });
}

function periodStatement(key: 'FAIZ_ORAN_DONEMLERI' | 'FAIZ_TEK_ORAN', items: readonly AccruedPeriods[]): string {
  const { parts } = DOCUMENT_TEXTS[key];
  const list = items.map((item) => fillText(parts.item, { tutar: printAmount(item.amount, item.currency), kalem: item.label, donemler: periodText(parts, item.periods) }));
  return fillText(parts.statement, { liste: list.join(parts.itemSeparator) });
}

function endedStatement(items: readonly AccruedPeriods[]): string {
  const { parts } = DOCUMENT_TEXTS.FAIZ_BITIS_GUNU;
  const list = items.map((item) => fillText(parts.accruedItem, { tutar: printAmount(item.amount, item.currency), kalem: item.label, donemler: endedPeriodText(item.periods, item.endDate!) }));
  return fillText(parts.accrued, { liste: list.join(parts.itemSeparator) });
}

function fxStatement(items: readonly AccruedPeriods[]): string {
  const { parts } = DOCUMENT_TEXTS.DOVIZ_TL_IKI_DONEM;
  const total = Math.round(items.reduce((sum, item) => sum + item.amount * 100, 0)) / 100;
  const list = items.map((item) => fillText(parts.item, { anapara: printAmount(item.principal ?? 0, item.currency), donemler: item.endDate ? endedPeriodText(item.periods, item.endDate) : periodText(parts, item.periods) }));
  return fillText(parts.statement, { tutar: printAmount(total, items[0].currency), liste: list.join(parts.itemSeparator) });
}

/** Onay bekleyen metin yüzünden duran belgenin yanıtına eklenir; ekran taslak düğmesini bununla açar. */
export const pendingTexts = (keys: readonly DocumentTextKey[]) => ({ onayBekleyenMetinler: keys.map((anahtar) => ({ anahtar, baslik: documentText(anahtar).title })) });

/// <remarks>Çağrıldığı yerler: TemplateEngineService (dosya belgeleri, UYAP biçimleri, taslak XML / UDF), assertTextsApproved().</remarks>
export function textPendingError(keys: readonly DocumentTextKey[]): BadRequestException {
  const names = keys.map((key) => `"${documentText(key).title}"`).join(', ');
  return new BadRequestException({
    code: keys.some(isOfficialTextKey) ? OFFICIAL_TEXT_PENDING_CODE : TEXT_PENDING_CODE,
    message: `Belge üretilmedi: bu dosyada kullanılacak belge metni henüz onaylanmadı (${names}). Metni büronun mali yetki sahibi Belge Metinleri ekranından onaylayınca belge alınabilir.`,
    ...pendingTexts(keys),
  });
}

export function noPendingTextError(): BadRequestException {
  return new BadRequestException({ code: 'ONAY_BEKLEYEN_METIN_YOK', message: 'Bu belgede onay bekleyen metin yok; belgeyi doğrudan indirebilirsiniz.' });
}
