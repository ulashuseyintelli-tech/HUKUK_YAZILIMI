/**
 * TAKİP BELGELERİNE BASILACAK FAİZ ORANININ TEK KAYNAĞI (owner kararı 27.12.2026, soru 6-A).
 *
 * Bugün doğrulanmış oran yüklü değildir: işlev her zaman null döner ve oran basan takip belgesi üretilmez. Tarife dosyasındaki
 * oranlar ve ekranın gönderdiği oran KAYNAK DEĞİLDİR.
 *
 * YOLU AÇMAK (ayrı owner izni gerekir): oranlar doğrulanmış kaynaktan yüklendikten sonra yalnız bu işlev, verilen tür, para birimi
 * ve günde geçerli oranı döndürecek biçimde yazılır; kaydı olmayan tür / gün için null dönmeye devam eder, varsayılan oran konmaz.
 * Başka dosyada değişiklik gerekmez: kapı, belge metinleri ve UYAP karşılaştırması bu sonucu kullanır.
 */
export interface InterestRateQuery {
  readonly type: string;
  readonly currency: string;
  /** Takip tarihi (YYYY-AA-GG) */
  readonly date: string;
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.buildInterestInfo() (dosya belgeleri, taslak, UYAP karşılaştırması)
/// </remarks>
export async function verifiedInterestRate(_query: InterestRateQuery): Promise<number | null> {
  return null;
}

/**
 * Hesaplanmış faiz TUTARI doğrulanmış oranla mı hesaplanıyor? (owner kararı 27.12.2026, soru 56-A)
 * false iken tutar dışarı çıkan belgeye / rapora yazılmaz, iç ekranda "doğrulanmamış" uyarısıyla görünür ve diskteki eski belge
 * uyarı başlığıyla iner. `verifiedInterestRate()` gerçek oran döndürmeye başladığında bununla BİRLİKTE açılır.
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
