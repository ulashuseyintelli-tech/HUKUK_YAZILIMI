import { BadRequestException } from '@nestjs/common';
import type { InterestDemandItem } from './interest-rate-gate';

/**
 * Ticari ve temerrüt faizi istenen dosyada takip talebi de UYAP dosyası da üretilmez (owner kararı 27.12.2026, soru 22-A). SAF kurallar.
 *
 * DURUM: avans (FAIZT00007) ve TTK m. 1530 (FAIZT00017) kodu resmî listede doğrulandı (bkz. config/uyap-interest-crosswalk.ts);
 * durdurmanın bu ikisi için kalkması ayrı owner iznine bağlıdır. İzin gelince yalnız o tür / kod aşağıdaki kümelerden çıkarılır ve
 * UyapCaseMapperService'teki kod eşlemesi aynı anda güncellenir.
 */
export const INTEREST_CODE_UNVERIFIED_CODE = 'FAIZ_KODU_DOGRULANMADI';

const UNVERIFIED_TYPES: Readonly<Record<string, string>> = { TICARI: 'ticari faiz', TEMERRUT: 'temerrüt faizi' };
/** Ayrıntılı faiz türü kodlarının karşılığı: ticari temerrüt / avans, TTK m. 1530 geç ödeme, sabit oranlı ticari. */
const UNVERIFIED_TYPE_CODES: Readonly<Record<string, string>> = { COMMERCIAL_AVANS_3095_2_2: 'ticari faiz', TTK_1530: 'TTK 1530 temerrüt faizi', COMMERCIAL_FIXED: 'sabit oranlı ticari faiz' };
/** Kodu resmî listede doğrulanmış, kullanılması owner iznini bekleyen türler. */
const AWAITING_APPROVAL: ReadonlySet<string> = new Set(['ticari faiz', 'TTK 1530 temerrüt faizi']);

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
  const ad = labels.join(' ve ');
  const neden = labels.every((label) => AWAITING_APPROVAL.has(label))
    ? 'Bu faizin UYAP kodu resmî listede doğrulandı; ancak kodun kullanılması henüz onaylanmadığı için'
    : 'Bu faizin UYAP kodu doğrulanmadığı için';
  return `Dosyada ${ad} isteniyor. ${neden} takip talebi de UYAP dosyası da üretilmedi. Dosyada yapılacak bir düzeltme beklenmiyor.`;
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
