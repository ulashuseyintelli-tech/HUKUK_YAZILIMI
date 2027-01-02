import { BadRequestException } from '@nestjs/common';
import type { ClaimItem } from '@prisma/client';

export const INSTRUMENT_DATA_MESSAGE =
  'Bu dosyada çek / senet var; bu çıktı çek / senet bilgilerini yazamadığı için UYAP dosyası oluşturulmadı. Takip talebini dosya sayfasından alın.';

/** Kambiyo senedi verisi gerektiren dosya: UYAP çıktıları o veriyi yazamadığından dosyada üretilmez. */
export function instrumentDataUnavailableError(): BadRequestException {
  return new BadRequestException({ code: 'LEGACY_UYAP_INSTRUMENT_DATA_UNAVAILABLE', message: INSTRUMENT_DATA_MESSAGE });
}

/**
 * UYAP çıktısının çek / senet verisi yazması gereken dosya. Senet kaydı girilmemiş kambiyo takibi de böyledir: genel haciz diye yazılmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - UyapXmlService.getCaseDataForExchange() (önizleme, indirme, gönderim)
 * - UyapCaseMapperService.mapCaseToTakipTalebi(), UyapExportService.validateCaseForExport() (dışa aktarım)
 * - TakipUyapDisputeService (karşılaştırılacak çıktı var mı)
 * </remarks>
 */
export function exportNeedsInstrumentData(caseData: {
  type: string; subType: string | null; proceedingType: string | null;
  caseInstruments: readonly unknown[]; claimItems: ReadonlyArray<Pick<ClaimItem, 'instrumentId' | 'sourceDocumentType'>>;
}): boolean {
  return (
    caseData.proceedingType === 'CAMBIO' ||
    [caseData.type, caseData.subType].some((label) => label?.includes('KAMBIYO')) ||
    caseData.caseInstruments.length > 0 ||
    caseData.claimItems.some((item) => Boolean(item.instrumentId) || item.sourceDocumentType === 'CEK' || item.sourceDocumentType === 'SENET')
  );
}
