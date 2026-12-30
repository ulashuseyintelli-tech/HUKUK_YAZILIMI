import { BadRequestException } from '@nestjs/common';
import type { InterestDemandItem } from './interest-rate-gate';

/**
 * UYAP kodu doğrulanmamış faiz istenen dosyada takip talebi de UYAP dosyası da üretilmez (owner kararı 27.12.2026, soru 22-A:
 * "güncel resmî kod dosyası gelene kadar"). SAF kurallar.
 *
 * DURUM: owner'ın indirmeye izin verdiği resmî pakette (11.12.2026, KodluBilgilerData.xml) avans faizi FAIZT00007 "Reeskont Avans" ve
 * TTK m. 1530 faizi FAIZT00017 "TTK.1530. Madde Temerrüt Faizi" adıyla bulundu; koşul bu iki tür için gerçekleştiğinden kod
 * gerekçesiyle durmazlar. Adın birebir denetimi `config/uyap-interest-crosswalk.ts` (`verifiedOfficially`) içindedir. Temerrüt ve sabit
 * oranlı ticari faiz burada; sözleşme, mevduat ve kredi kartı faizi karşılaştırmada (kod listesinde olmayan tür) ya da hesap
 * motorunda (tanınmayan tür) durur. UYAP'a yüklenecek dosyanın genel kapısı (`uyap-file-gate`) ayrıdır ve kapalıdır.
 */
export const INTEREST_CODE_UNVERIFIED_CODE = 'FAIZ_KODU_DOGRULANMADI';

const UNVERIFIED_TYPES: Readonly<Record<string, string>> = { TEMERRUT: 'temerrüt faizi' };
const UNVERIFIED_TYPE_CODES: Readonly<Record<string, string>> = { COMMERCIAL_FIXED: 'sabit oranlı ticari faiz' };

/** Dosyada istenen faizlerden kodu doğrulanmamış olanların adı (boş dizi: kapı açık). */
export function unverifiedInterestCodes(demanded: boolean, documentInterestType: string, items: readonly InterestDemandItem[]): string[] {
  if (!demanded) return [];
  const labels = [UNVERIFIED_TYPES[documentInterestType]];
  for (const item of items) {
    if (item.interestAccrualStatus === 'NO_INTEREST') continue;
    labels.push(UNVERIFIED_TYPES[item.interestType ?? ''], UNVERIFIED_TYPE_CODES[item.interestTypeCode ?? '']);
  }
  return [...new Set(labels.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'tr'));
}

export function interestCodeUnverifiedMessage(labels: readonly string[]): string {
  return `Dosyada ${labels.join(' ve ')} isteniyor. Bu faizin UYAP kodu doğrulanmadığı için takip talebi de UYAP dosyası da üretilmedi. Dosyada yapılacak bir düzeltme beklenmiyor.`;
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (takip talebinin her biçimi, XML / UDF), resolveDraftInterest() (dosyasız taslak)
///  - UyapXmlService.assertInterestMatchesTakipTalebi(), DocumentService.generateUyapXml()
///  - UyapExportService.validateCaseForExport() aynı iletiyi hata listesine yazar
/// </remarks>
export function assertInterestCodesVerified(labels: readonly string[]): void {
  if (labels.length > 0) throw new BadRequestException({ code: INTEREST_CODE_UNVERIFIED_CODE, message: interestCodeUnverifiedMessage(labels) });
}
