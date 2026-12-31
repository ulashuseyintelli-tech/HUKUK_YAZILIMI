/** XML 1.0'da yeri olmayan karakterler (sekme, satır sonu ve satır başı dışındaki kontrol karakterleri, eşsiz vekil kod birimi). */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000e-\u001f\ufffe\uffff\ud800-\udfff]/gu;

/**
 * Görünmeyen kontrol karakteri ayıklanmış metin: böyle bir karakter Word ve XML dosyasını açılamaz yapar. Word'den yapıştırılan satır
 * ve sayfa sonu (U+000B, U+000C) iki sözcüğü birleştirmesin diye boşluk olur.
 */
/// <remarks>Çağrıldığı yerler: withPrintableText(); TemplateEngineService.textToWord().</remarks>
export const printableText = (text: string): string => text.replace(/[\u000b\u000c]/g, ' ').replace(NOT_XML, '');

/** Belge verisindeki bütün metinler ayıklanmış olarak; kayıt değişmez. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), asDraft() → bütün belge biçimleri.</remarks>
export function withPrintableText<T>(value: T): T {
  if (typeof value === 'string') return printableText(value) as T;
  if (Array.isArray(value)) return value.map((item) => withPrintableText(item)) as T;
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withPrintableText(item)])) as T;
}
