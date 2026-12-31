/**
 * S41 — çekin ibraz günü yalnız dayanağıyla birlikte geçerlidir. Eski kayıtlarda vadeden kopyalanmış, dayanağı yazılmamış gün
 * bulunabilir; böyle bir gün faizde, UYAP dosyasında ve belgede ibraz günü olarak kullanılmaz.
 */
export const PRESENTMENT_SOURCE_MIN = 3;
export const PRESENTMENT_SOURCE_MAX = 300;

/** Dayanak metni kabul edilebilir mi? Çağrıldığı yerler: caseInstrumentRejectionReason(), documentedPresentmentDate(). */
export function hasPresentmentSource(source: string | null | undefined): boolean {
  const length = source?.trim().length ?? 0;
  return length >= PRESENTMENT_SOURCE_MIN && length <= PRESENTMENT_SOURCE_MAX;
}

/**
 * Kayıttaki ibraz günü; dayanağı yoksa null.
 *
 * <remarks>
 * Çağrıldığı yerler: UyapXmlService.instrumentToBelge(), UyapCaseMapperService.mapInstrumentToCek(),
 * TemplateEngineService (çek / senet bilgisi)
 * </remarks>
 */
export function documentedPresentmentDate(row: { presentmentDate?: Date | null; presentmentDateSource?: string | null }): Date | null {
  return row.presentmentDate && hasPresentmentSource(row.presentmentDateSource) ? row.presentmentDate : null;
}
