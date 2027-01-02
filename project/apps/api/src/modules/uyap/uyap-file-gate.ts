import { BadRequestException } from '@nestjs/common';

/**
 * UYAP'a yüklenecek dosya hiçbir uçtan verilmez. UYAP'ın yayımladığı e-takip paketinde (11.12.2026) zorunlu `dosyaTipi`
 * değeri, `faizSureTip` ve `ref/@to` açıklanmıyor; tahmini değerle hazırlanan dosya talebi yanlış iletebilir.
 *
 * YOLU AÇMAK: UYAP teknik desteğin yazılı yanıtı ve owner izni gerekir. Takip talebi ve ödeme emri belgeleri (PDF, Word)
 * bu kapıya bağlı DEĞİLDİR; `.udf` indirme ucu bağlıdır (program geçerli UDF dosyası üretmiyor).
 */
export const UYAP_FILE_NOT_AVAILABLE_CODE = 'UYAP_DOSYASI_VERILMIYOR';

export const UYAP_FILE_NOT_AVAILABLE_MESSAGE =
  "UYAP'a yüklenecek dosya şu an verilmiyor. UYAP'ın yayımladığı teknik belgede dosya tipinin, faiz süresinin ve alacak " +
  'kalemi ile taraf bağının nasıl yazılacağı açıklanmamış; yanlış değerle hazırlanan dosya talebinizi hatalı ya da eksik ' +
  "iletebilir. Takip talebini ve ödeme emrini bu programdan alıp UYAP'a elle girebilirsiniz.";

/// <remarks>
/// Çağrıldığı yerler:
///  - UyapXmlService.generateFromCase(), DocumentService.generateUyapXml()
///  - TemplateEngineService.refuseUdfFile() → GET /template-engine/case/:caseId/udf/download
///  - UyapExportService aynı kod ve iletiyi yanıtına yazar
/// </remarks>
export function uyapFileNotAvailableError(): BadRequestException {
  return new BadRequestException({ code: UYAP_FILE_NOT_AVAILABLE_CODE, message: UYAP_FILE_NOT_AVAILABLE_MESSAGE });
}
