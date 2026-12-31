import { toTurkeyCalendarDay } from '../../common/turkey-calendar';
import { isInterestClaimType } from './template-case-classification';
import type { TemplateInterestInfo } from './template-interest-info';

/** XML 1.0'da yeri olmayan karakterler (sekme, satır sonu ve satır başı dışındaki kontrol karakterleri, eşsiz vekil kod birimi). */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000e-\u001f\ufffe\uffff\ud800-\udfff]/gu;

/**
 * Görünmeyen kontrol karakteri ayıklanmış metin: böyle bir karakter Word ve XML dosyasını açılamaz yapar. Word'den yapıştırılan satır
 * ve sayfa sonu (U+000B, U+000C) iki sözcüğü birleştirmesin diye boşluk olur.
 */
/// <remarks>Çağrıldığı yerler: withPrintableText(); TemplateEngineService.textToWord(); DocumentTemplateService.renderTemplate().</remarks>
export const printableText = (text: string): string => text.replace(/[\u000b\u000c]/g, ' ').replace(NOT_XML, '');

/**
 * Belge verisindeki bütün metinler ayıklanmış olarak; kayıt değişmez. Taslağın tarafları istek doğrulamasından sınıf örneği olarak
 * gelir, onlar da ayıklanır; tarih, tutar (Decimal) ve ikili veri olduğu gibi kalır.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), asDraft() → bütün belge biçimleri; DocumentService.generatePdf() → /documents PDF'leri.</remarks>
export function withPrintableText<T>(value: T): T {
  if (typeof value === 'string') return printableText(value) as T;
  if (Array.isArray(value)) return value.map((item) => withPrintableText(item)) as T;
  if (value === null || typeof value !== 'object' || Object.prototype.toString.call(value) !== '[object Object]') return value;
  const cleaned = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withPrintableText(item)]));
  return Object.setPrototypeOf(cleaned, Object.getPrototypeOf(value)) as T;
}

interface StructuredClaim<Item> {
  readonly filingDate: string;
  readonly claimItems: Item[];
  readonly interestInfo: TemplateInterestInfo & { demanded?: boolean };
}

/**
 * XML ve UDF'ye yazılacak kalemler ile faizin tek başlangıç günü. Cümlesi "takip tarihinden" diyen belgede takipten önceki dönem ayrı
 * satırdır (soru 13-A): kalemde kayıttaki eski gün kalırsa okuyan aynı dönemi iki kez hesaplar. İşlemiş faiz satırının kendi günü,
 * tutarın ait olduğu dönemdir; değişmez. Takipten önceki günden istenen faizde (`VADE` ya da erken gün) kalem olduğu gibi kalır.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.createXmlDocument(), createUdfDocument().</remarks>
export function structuredClaimOf<Item extends { type: string; interestStartDate?: string }>({ filingDate, claimItems, interestInfo }: StructuredClaim<Item>): { claimItems: Item[]; startDate?: string } {
  const day = toTurkeyCalendarDay(String(filingDate ?? ''));
  const { accrual, demanded, startsFrom, startDates = [] } = interestInfo;
  if (!day || demanded === false || accrual !== 'ACCRUES' || startsFrom === 'VADE' || startDates.some(({ date }) => date < day)) return { claimItems };
  return {
    claimItems: claimItems.map((item) => (item.interestStartDate && item.interestStartDate < day && !isInterestClaimType(item.type) ? { ...item, interestStartDate: day } : item)),
    ...(startsFrom ? {} : { startDate: day }),
  };
}
