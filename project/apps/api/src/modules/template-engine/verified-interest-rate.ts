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
