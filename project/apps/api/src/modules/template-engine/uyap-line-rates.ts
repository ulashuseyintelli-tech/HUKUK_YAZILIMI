import { rateToPercent, requiresFixedRate } from '@shared/types';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { InterestTypeCode } from '../interest-engine/types/domain.types';
import { buildRateLine } from '../interest-engine/calc-prep/rate-coverage';
import { toClaimItemInput } from '../interest-engine/orchestration/claim-item-input';
import { addDays } from '../interest-engine/segments/day-count-calculator';
import type { ClaimBucket } from '../interest-engine/types/domain.types';
import { EXPECTED_LEGACY_MIRROR } from '../uyap/numeric-interest-projection.adapter';
import { dueSyncSourceDueId } from '../case/due-canonical-overlay';
import { tryInterestCodeOf } from './filing-claims';
import { isUyapCodeUnverified } from './interest-code-gate';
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
///  - comparableLines(), UyapExportService.validateCaseForExport(), UyapXmlService.assertInterestMatchesTakipTalebi()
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

/**
 * Fark kapısının UYAP satırları, oranlarıyla. İki durumda oran tablodan okunamaz ve satır kaydı eksik sanılırdı:
 * - Türk Lirasına çevrilen alacak: karşılaştırma TL üzerinden kurulur (owner kararı 31.12.2026, soru 6-B). Satırın döviz türü ve
 *   oranı takip gününe kadarki faizindir; takipten sonrası için tür kaydın TL türü, oran TL tablosudur.
 * - UYAP kodu doğrulanmamış tür (döviz ya da TL mevduatı, sözleşme): oran kalemin kaynağı yazılı kendi çizelgesindedir. Eksik olan yalnız
 *   koddur; UYAP dosyasını kod kapısı durdurur (soru 10-B). Kodu doğrulanmış türde çizelgeye bakılmaz: fark görünür kalır.
 * Satırda yazılı oran ezilmez. Çizelgede de o gün yoksa oran boş kalır.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - TakipUyapDisputeService.compare(); çevrilen alacakta UyapExportService.validateCaseForExport(), UyapXmlService.assertInterestMatchesTakipTalebi()
/// </remarks>
export async function comparableLines(
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  caseRecord: any,
  filingDay: string | null,
  lines: readonly UyapInterestLine[],
  onTlEquivalent: boolean,
): Promise<UyapInterestLine[]> {
  if (!onTlEquivalent) return withScheduleRates(rates, tenantId, filingDay, lines.map((line) => withRecordedRate(line, caseRecord, filingDay)));
  const inTry = lines.map((line) => {
    const code = line.interestType ? interestCodeOf(line.interestType) : null;
    const own = code ? tryInterestCodeOf(code, caseRecord) : undefined;
    return { ...line, currency: 'TRY', ...(own && own !== code ? { interestType: EXPECTED_LEGACY_MIRROR[own] ?? own, interestRate: null } : {}) };
  });
  return (await withScheduleRates(rates, tenantId, filingDay, inTry)).map((line, index) => ({ ...line, currency: lines[index].currency }));
}

/** Kalemin çizelgesindeki takip günü oranı; gün kuralı hesap motorununkidir. */
function withRecordedRate(line: UyapInterestLine, caseRecord: any, filingDay: string | null): UyapInterestLine {
  const code = line.interestRate === null && line.interestType ? interestCodeOf(line.interestType) : null;
  if (!code || !filingDay || !line.ref || !isUyapCodeUnverified(code)) return line;
  const item = (caseRecord.claimItems ?? []).find((row: any) => (dueSyncSourceDueId(row.metadata) ?? row.id) === line.ref);
  if (!item?.interestRateSchedule || item.interestTypeCode !== code) return line;
  const { rateSchedule } = toClaimItemInput(item, new Set());
  const bucket = { currency: item.currency, interestType: code, rateSchedule } as ClaimBucket;
  const piece = buildRateLine(bucket, [], filingDay, addDays(filingDay, 1)).pieces[0];
  return piece ? { ...line, interestRate: Number(rateToPercent(piece.annualRate).toFixed(4)) } : line;
}
