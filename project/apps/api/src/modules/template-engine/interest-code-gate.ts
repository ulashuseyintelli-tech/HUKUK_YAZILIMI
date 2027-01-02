import { BadRequestException } from '@nestjs/common';
import { UYAP_INTEREST_CROSSWALK } from '../../config/uyap-interest-crosswalk';
import type { InterestTypeCode } from '../interest-engine/types/domain.types';
import type { DocumentFormat, InterestDemandItem } from './interest-rate-gate';

/**
 * UYAP kodu doğrulanmamış faiz istenen dosyada UYAP'a yüklenecek dosya (XML, UDF, dışa aktarım) üretilmez. Metin, Word ve PDF
 * faizi adıyla yazar, kod taşımaz: öteki bütün mali ve hukuki denetimlerden geçen dosyada üretilir (owner kararı 31.12.2026, soru
 * 10-B; önceki 22-A kararında bu belgeler de duruyordu). SAF kurallar.
 *
 * DURUM: owner'ın indirmeye izin verdiği resmî pakette (11.12.2026, KodluBilgilerData.xml) avans faizi FAIZT00007 "Reeskont Avans" ve
 * TTK m. 1530 faizi FAIZT00017 "TTK.1530. Madde Temerrüt Faizi" adıyla bulundu; koşul bu iki tür için gerçekleştiğinden kod
 * gerekçesiyle durmazlar. Adın birebir denetimi `config/uyap-interest-crosswalk.ts` (`verifiedOfficially`) içindedir ve
 * doğrulanmamış türler o tablodan okunur: buraya ikinci bir liste yazılmaz, kod tahmin edilmez (soru 9-A). UYAP'a yüklenecek dosyanın genel kapısı (`uyap-file-gate`) ayrıdır ve kapalıdır.
 */
export const INTEREST_CODE_UNVERIFIED_CODE = 'FAIZ_KODU_DOGRULANMADI';

const UNVERIFIED_TYPES: Readonly<Record<string, string>> = { TEMERRUT: 'temerrüt faizi' };
const typeCodeName = (code: string): string =>
  code === 'COMMERCIAL_FIXED' ? 'sabit oranlı ticari faiz' : code === 'CONTRACTUAL' ? 'sözleşme faizi' : code.startsWith('MEVDUAT') ? 'mevduat faizi' : 'bu türde faiz';

/** Türün UYAP kodu doğrulanmadı mı? */
export const isUyapCodeUnverified = (code: string | null | undefined): boolean =>
  UYAP_INTEREST_CROSSWALK[code as InterestTypeCode]?.faizt.verification === 'UNVERIFIED';

/** UYAP'a yüklenen biçim mi? Kod eksikliği yalnız bunları durdurur. */
export const isUyapFileFormat = (format: DocumentFormat | undefined): boolean => format === 'XML' || format === 'UDF';

/** Dosyada istenen faizlerden kodu doğrulanmamış olanların adı (boş dizi: kapı açık). */
export function unverifiedInterestCodes(demanded: boolean, documentInterestType: string, items: readonly InterestDemandItem[]): string[] {
  if (!demanded) return [];
  const labels: Array<string | undefined> = [UNVERIFIED_TYPES[documentInterestType]];
  for (const item of items) {
    if (item.interestAccrualStatus === 'NO_INTEREST') continue;
    labels.push(UNVERIFIED_TYPES[item.interestType ?? ''], isUyapCodeUnverified(item.interestTypeCode) ? typeCodeName(item.interestTypeCode!) : undefined);
  }
  return [...new Set(labels.filter((label): label is string => Boolean(label)))].sort((a, b) => a.localeCompare(b, 'tr'));
}

export function interestCodeUnverifiedMessage(labels: readonly string[]): string {
  return `Dosyada ${labels.join(' ve ')} isteniyor. Bu faizin UYAP kodu doğrulanmadığı için UYAP'a yüklenecek dosya (XML, UDF) üretilmez. Başka engel yoksa takip talebi ve ödeme emri Word ve PDF olarak alınabilir.`;
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (yalnız XML / UDF), resolveDraftInterest() (dosyasız taslağın XML / UDF'i)
///  - UyapXmlService.assertInterestMatchesTakipTalebi(), DocumentService.generateUyapXml()
///  - UyapExportService.validateCaseForExport() aynı iletiyi hata listesine yazar
/// </remarks>
export function assertInterestCodesVerified(labels: readonly string[]): void {
  if (labels.length > 0) throw new BadRequestException({ code: INTEREST_CODE_UNVERIFIED_CODE, message: interestCodeUnverifiedMessage(labels) });
}
