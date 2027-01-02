/**
 * Hesaplanmış faiz TUTARI doğrulanmış oranla mı hesaplanıyor? (owner kararı 27.12.2026, soru 56-A)
 * false iken tutar dışarı çıkan belgeye / rapora yazılmaz, iç ekranda "doğrulanmamış" uyarısıyla görünür ve diskteki eski belge
 * uyarı başlığıyla iner. Belgeye basılan ORAN bu işaretten bağımsızdır: hesap motorunun doğrulanmış oran satırından gelir (soru 6-A).
 * Tutarı açmak ayrı owner kararıdır.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - müvekkil ekstresi belgesi (buildClientStatementRender), eski ekstre setleri (carriesUnverifiedInterest)
///  - ReportService.getCaseDebtReport() / getInterestReport(), AiDocumentService.generateFromTemplate()
///  - TemplateEngineService.downloadArtifact() / listDocumentArtifacts()
/// </remarks>
export function interestAmountsVerified(): boolean {
  return false;
}

/** İndirilen eski belgede doğrulanmamış oran / faiz tutarı bulunabileceğini söyleyen yanıt başlığı ve ASCII kodu. */
export const INTEREST_WARNING_HEADER = 'X-Faiz-Uyari';
export const UNVERIFIED_INTEREST_WARNING = 'DOGRULANMAMIS_FAIZ';
