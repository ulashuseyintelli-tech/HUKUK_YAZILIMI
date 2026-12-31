import { rateToPercent, requiresFixedRate } from '@shared/types';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { InterestTypeCode } from '../interest-engine/types/domain.types';
import type { UyapInterestLine } from './takip-talebi-interest-parity';

/** Kanonik kod ya da eski tür adı → kanonik kod; tanınmıyorsa null. */
export const interestCodeOf = (type: string): InterestTypeCode | null => {
  if ((Object.values(InterestTypeCode) as string[]).includes(type)) return type as InterestTypeCode;
  const mapped = tryMapInterestTypeString(type);
  return mapped.ok ? mapped.code : null;
};

/**
 * UYAP satırlarının değişken faiz oranı: hesap motorunun doğrulanmış oran tablosundan, takip günü için, satırın KENDİ türü ve KENDİ
 * para birimiyle okunur (owner talimatı 27.12.2026, 7. madde: aynı kaynaktan aynı sonuç).
 *
 * Takip talebinin oranı buraya verilmez: satırın türü farklıysa oranı da farklı çıkar ve karşılaştırma ikisini de görür. Satırda oran
 * YAZILIYSA o değer kalır (tablodakinden farklıysa farktır). Sözleşme / sabit oran yalnız kayıttan gelir. Doğrulanmış satır yoksa
 * oran boş kalır; tahmin edilmez.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - TakipUyapDisputeService.compare(), UyapExportService.validateCaseForExport(), UyapXmlService.assertInterestMatchesTakipTalebi()
/// </remarks>
export async function withScheduleRates(
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  filingDay: string | null,
  lines: readonly UyapInterestLine[],
): Promise<UyapInterestLine[]> {
  const read = async (line: UyapInterestLine): Promise<UyapInterestLine> => {
    const interestType = line.interestRate === null && line.interestType ? interestCodeOf(line.interestType) : null;
    if (!interestType || requiresFixedRate(interestType) || !filingDay || !line.currency) return line;
    try {
      const { annualRate } = await rates.requireRateOnDate({ tenantId, interestType, currency: line.currency, date: filingDay });
      return { ...line, interestRate: Number(rateToPercent(annualRate).toFixed(4)) };
    } catch (error) {
      if (error instanceof InterestRateUnavailableError) return line;
      throw error;
    }
  };
  return Promise.all(lines.map(read));
}
