/**
 * Dosya ekranındaki UYAP dışa aktarımının alacak satırları. Kaynak Due görünümüdür (alt tür ve faiz alanları orada); Due
 * satırı olmayan alacak kalemi (kalem ekranından eklenen, köprüsüz) de yazılır ki çıktı takip talebinden eksik kalmasın.
 */
import { BadRequestException } from '@nestjs/common';
import type { ClaimItem, ClaimItemType, Due, DueType } from '@prisma/client';
import { dueSyncSourceDueId, overlayDuesWithCanonicalItems, type DueCanonicalView } from '../case/due-canonical-overlay';
import { mapDueTypeToClaimItemType } from '../case/due-to-claim-item.mapper';
import { filingInterestStartOf } from '../template-engine/filing-claims';
import { getClaimItemTypeLabel, isTemplateEligibleClaimItem, templateTotalsBucket } from '../template-engine/template-case-classification';

export type ExportedClaimRow = Pick<Due, 'type' | 'description' | 'amount' | 'currency' | 'interestType' | 'interestStartDate' | 'interestRate'> & {
  dueDate: Date | null;
  interestStartDateProvenance?: ClaimItem['interestStartDateProvenance'];
  /** Üzerinde faiz istenmeyen satır. */
  noInterest?: boolean;
  /** Talep edilen faiz başlangıcı (YYYY-AA-GG); exportedClaims() doldurur. */
  interestStart?: string | null;
};

const DUE_TYPE_OF_ITEM: Readonly<Record<ClaimItemType, DueType>> = {
  PRINCIPAL: 'PRINCIPAL',
  INTEREST: 'INTEREST',
  PRE_INTEREST: 'INTEREST',
  POST_INTEREST: 'INTEREST',
  EXPENSE: 'EXPENSE',
  FEE: 'HARC',
  ATTORNEY_FEE: 'VEKALET_UCRETI',
  PENALTY: 'TAZMINAT',
  CHECK_PENALTY: 'TAZMINAT',
  CONTRACTUAL_PENALTY: 'CEZAI_SART',
  TAX_KDV: 'OTHER',
  TAX_BSMV: 'OTHER',
  TAX_KKDF: 'OTHER',
  OTHER: 'OTHER',
  YARGILAMA_GIDERI: 'YARGILAMA_GIDERI',
};

const rowOfItem = (item: ClaimItem): ExportedClaimRow => ({
  type: DUE_TYPE_OF_ITEM[item.itemType],
  description: item.description || getClaimItemTypeLabel(item.itemType),
  amount: item.demandedAmount ?? item.amount,
  currency: item.currency,
  dueDate: item.dueDate,
  interestType: item.interestType,
  interestStartDate: item.interestStartDate,
  interestRate: item.interestRate,
  ...interestStateOf(item),
});

/** Due satırında bulunmayan faiz bilgisi. */
const interestStateOf = (item: ClaimItem) => ({
  interestStartDateProvenance: item.interestStartDateProvenance,
  noInterest: item.interestAccrualStatus === 'NO_INTEREST',
});

/** Para birimi + kova (asıl alacak / faiz / fer'i) → kuruş toplamı. */
function totalsOf(rows: ReadonlyArray<{ type: string; amount: unknown; currency: string }>): string {
  const sums = new Map<string, number>();
  for (const { type, amount, currency } of rows) {
    const key = `${currency}|${templateTotalsBucket(type)}`;
    sums.set(key, (sums.get(key) ?? 0) + Math.round(Number(amount) * 100));
  }
  return [...sums].filter(([, sum]) => sum !== 0).map((entry) => entry.join('=')).sort().join(';');
}

/**
 * Bağ işareti olmayan eski kayıtta aynı alacak hem Due hem kalem olarak durabilir. Toplamlar tutuyorsa Due satırları tek
 * başına yazılır; tutmuyorsa hangisinin doğru olduğu bilinemez ve çıktı durur (borç ne eksik ne iki kez yazılır).
 *
 * <remarks>Çağrıldığı yerler: exportedClaims().</remarks>
 */
export function exportedClaimRows<T extends Due>(view: DueCanonicalView<T>, claimItems: readonly ClaimItem[]): ExportedClaimRow[] {
  const items = claimItems.filter((item) => isTemplateEligibleClaimItem(item));
  const dues = view.dues.map((due) => {
    const bound = claimItems.find((item) => item.id === view.sources.get(due.id)?.claimItemId);
    return { ...due, ...(bound ? interestStateOf(bound) : { noInterest: due.accruesInterest === false }) };
  });
  // Kanonik kalemi olmayan tür (nafaka) karşılaştırmaya girmez
  const canonical = view.dues.flatMap((due) => {
    const type = mapDueTypeToClaimItemType(due.type as never);
    return type ? [{ id: due.id, type, amount: due.amount, currency: due.currency }] : [];
  });
  if (claimItems.length > 0 && canonical.some((due) => view.sources.get(due.id)?.source !== 'CLAIM_ITEM')) {
    if (totalsOf(canonical) === totalsOf(items.map((item) => ({ type: item.itemType, amount: item.demandedAmount ?? item.amount, currency: item.currency })))) {
      return dues;
    }
    throw new BadRequestException({
      code: 'UYAP_EXPORT_CLAIMS_UNMATCHED',
      message:
        'UYAP dosyası üretilmedi: dosyanın eski alacak kayıtları ile alacak kalemlerinin toplamı uyuşmuyor. Çıktı takip talebinden farklı olurdu; alacak kalemlerini kontrol edin.',
    });
  }
  return [...dues, ...items.filter((item) => !view.sources.has(dueSyncSourceDueId(item.metadata) ?? '')).map(rowOfItem)];
}

/**
 * Dışa aktarılan satırlar ve faiz başlangıçları. Onaylı değer bağlı kanonik kalemden okunur (owner 19.11.2026): kalem
 * ekranından onaylanan tutar / faiz Due satırına geri yazılmaz. Satırlar uyuşmuyorsa ya da para birimi ayrışmışsa durur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - UyapExportService.validateCaseForExport() → ön doğrulama (dosya numaralı ileti)
 * - UyapCaseMapperService.readExportableCase() → XML satırları
 * </remarks>
 */
export function exportedClaims<T extends Due>(caseRecord: { id: string; dues: T[]; claimItems: ClaimItem[] }): ExportedClaimRow[] {
  const rows = exportedClaimRows(overlayDuesWithCanonicalItems(caseRecord.dues, caseRecord.claimItems, { caseId: caseRecord.id }), caseRecord.claimItems);
  const startOf = filingInterestStartOf(caseRecord);
  return rows.map((row) => ({ ...row, interestStart: startOf(row) }));
}

/**
 * Takip talebinin üzerine faiz istediği (asıl alacak; yoksa faiz dışı kalemler) ama UYAP dosyasına faizi yazılamayan satırlar.
 *
 * <remarks>Çağrıldığı yerler: UyapExportService.validateCaseForExport() → ön doğrulama ve dışa aktarım uyarıları.</remarks>
 */
export function missingInterestWarnings(rows: readonly ExportedClaimRow[]): string[] {
  const principal = rows.filter((row) => templateTotalsBucket(row.type) === 'principal');
  const claimed = principal.length > 0 ? principal : rows.filter((row) => templateTotalsBucket(row.type) !== 'interest');
  return claimed
    .filter((row) => !row.noInterest && !(row.interestType && row.interestStart))
    .map((row) => {
      const missing = [row.interestType ? '' : 'faiz türü', row.interestStart ? '' : 'faiz başlangıç günü'].filter(Boolean).join(' ve ');
      return `Alacak kalemi "${row.description || getClaimItemTypeLabel(row.type)}": ${missing} kayıtlı değil; UYAP dosyasına bu kalemin faizi yazılmaz. Kalemin faiz bilgisini tamamlayın.`;
    });
}
