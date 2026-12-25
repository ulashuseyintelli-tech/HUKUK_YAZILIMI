/**
 * Dosya ekranındaki UYAP dışa aktarımının alacak satırları. Kaynak Due görünümüdür (alt tür ve faiz alanları orada); Due
 * satırı olmayan alacak kalemi (kalem ekranından eklenen, köprüsüz) de yazılır ki çıktı takip talebinden eksik kalmasın.
 */
import { BadRequestException } from '@nestjs/common';
import type { ClaimItem, ClaimItemType, Due, DueType } from '@prisma/client';
import { dueSyncSourceDueId, overlayDuesWithCanonicalItems, type DueCanonicalView } from '../case/due-canonical-overlay';
import { mapDueTypeToClaimItemType } from '../case/due-to-claim-item.mapper';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import { INTEREST_TYPE_NAMES } from '../interest-engine/rates/interest-rate-unavailable';
import { filingInterestStartOf, type FilingInterestStart } from '../template-engine/filing-claims';
import { getClaimItemTypeLabel, isTemplateEligibleClaimItem, templateTotalsBucket } from '../template-engine/template-case-classification';

export type ExportedClaimRow = Pick<Due, 'type' | 'description' | 'amount' | 'currency' | 'interestType' | 'interestTypeCode' | 'interestStartDate' | 'interestRate'> & {
  dueDate: Date | null;
  interestStartDateProvenance?: ClaimItem['interestStartDateProvenance'];
  /** Üzerinde faiz istenmeyen satır. */
  noInterest?: boolean;
  /** Talep edilen faiz başlangıcı (YYYY-AA-GG). */
  interestStart?: string | null;
  /** Bağsız eski kaydın faiz bilgisi farklı olduğu için onun yerine yazılan kalem. */
  replacesDue?: boolean;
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
  interestTypeCode: item.interestTypeCode,
  interestStartDate: item.interestStartDate,
  interestRate: item.interestRate,
  ...interestStateOf(item),
});

/** Due satırında bulunmayan faiz bilgisi. */
const interestStateOf = (item: ClaimItem) => ({
  interestStartDateProvenance: item.interestStartDateProvenance,
  noInterest: item.interestAccrualStatus === 'NO_INTEREST',
});

type ComparedRow = Omit<ExportedClaimRow, 'type'> & { type: string };

/** Satırın faiz isteği (tür, oran, başlangıç). Asıl alacak dışında yalnız çıktıya yazılacak faiz fark sayılır. */
function interestKeyOf(row: ComparedRow): string {
  const mapped = row.interestType ? tryMapInterestTypeString(row.interestType) : null;
  const type = row.interestTypeCode ?? (mapped?.ok ? mapped.code : row.interestType);
  if (row.noInterest || (templateTotalsBucket(row.type) !== 'principal' && !(type && row.interestStart))) return '';
  return [type ?? '', Number(row.interestRate ?? 0), row.interestStart ?? ''].join('/');
}

/** Para birimi + kova (asıl alacak / faiz / fer'i), istenirse faiz isteği → kuruş toplamı. */
function totalsOf(rows: readonly ComparedRow[], keyOf: (row: ComparedRow) => string = () => ''): string {
  const sums = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.currency}|${templateTotalsBucket(row.type)}|${keyOf(row)}`;
    sums.set(key, (sums.get(key) ?? 0) + Math.round(Number(row.amount) * 100));
  }
  return [...sums].filter(([, sum]) => sum !== 0).map((entry) => entry.join('=')).sort().join(';');
}

/**
 * Bağ işareti olmayan eski kayıtta aynı alacak hem Due hem kalem olarak durabilir. Toplamlar tutmuyorsa hangisinin doğru
 * olduğu bilinemez ve çıktı durur (borç ne eksik ne iki kez yazılır). Tutuyorsa ve her tutar aynı faizle isteniyorsa Due
 * satırları yazılır; faiz bilgisi farklıysa takip talebinin kaynağı, yani kalemler kendi tutarlarıyla yazılır. Due ile kalem
 * tek tek eşlenmez, tutar bölüştürülmez.
 *
 * <remarks>Çağrıldığı yerler: exportedClaims().</remarks>
 */
export function exportedClaimRows<T extends Due>(view: DueCanonicalView<T>, claimItems: readonly ClaimItem[], startOf: FilingInterestStart): ExportedClaimRow[] {
  const withStart = <R extends ExportedClaimRow>(row: R) => ({ ...row, interestStart: startOf(row) });
  const items = claimItems.filter((item) => isTemplateEligibleClaimItem(item));
  const dues = view.dues.map((due) => {
    const bound = claimItems.find((item) => item.id === view.sources.get(due.id)?.claimItemId);
    return withStart({ ...due, ...(bound ? interestStateOf(bound) : { noInterest: due.accruesInterest === false }) });
  });
  // Kanonik kalemi olmayan tür (nafaka) karşılaştırmaya girmez
  const canonical = dues.flatMap((due) => {
    const type = mapDueTypeToClaimItemType(due.type as never);
    return type ? [{ ...due, type }] : [];
  });
  const isBound = (due: { id: string }) => view.sources.get(due.id)?.source === 'CLAIM_ITEM';
  const unlinkedItems = items.filter((item) => !view.sources.has(dueSyncSourceDueId(item.metadata) ?? '')).map((item) => withStart(rowOfItem(item)));
  if (claimItems.length > 0 && !canonical.every(isBound)) {
    const itemRows = items.map((item) => ({ ...withStart(rowOfItem(item)), type: item.itemType }));
    if (totalsOf(canonical) === totalsOf(itemRows)) {
      if (totalsOf(canonical, interestKeyOf) === totalsOf(itemRows, interestKeyOf)) return dues;
      const replaced = new Set(canonical.filter((due) => !isBound(due)).map((due) => due.id));
      return [...dues.filter((due) => !replaced.has(due.id)), ...unlinkedItems.map((row) => ({ ...row, replacesDue: true }))];
    }
    throw new BadRequestException({
      code: 'UYAP_EXPORT_CLAIMS_UNMATCHED',
      message:
        'UYAP dosyası üretilmedi: dosyanın eski alacak kayıtları ile alacak kalemlerinin toplamı uyuşmuyor. Çıktı takip talebinden farklı olurdu; alacak kalemlerini kontrol edin.',
    });
  }
  return [...dues, ...unlinkedItems];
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
  const view = overlayDuesWithCanonicalItems(caseRecord.dues, caseRecord.claimItems, { caseId: caseRecord.id });
  return exportedClaimRows(view, caseRecord.claimItems, filingInterestStartOf(caseRecord));
}

/**
 * Takip talebinin üzerine faiz istediği (asıl alacak; yoksa faiz dışı kalemler) ama UYAP dosyasına faizi yazılamayan satırlar;
 * ayrıca eski kaydın yerine kalem yazıldıysa bunun bildirimi. Türü kayıtlı ama bu çıktının yazamadığı faiz eksik bilgi sayılmaz.
 *
 * <remarks>Çağrıldığı yerler: UyapExportService.validateCaseForExport() → ön doğrulama ve dışa aktarım uyarıları.</remarks>
 */
export function missingInterestWarnings(rows: readonly ExportedClaimRow[]): string[] {
  const principal = rows.filter((row) => templateTotalsBucket(row.type) === 'principal');
  const claimed = principal.length > 0 ? principal : rows.filter((row) => templateTotalsBucket(row.type) !== 'interest');
  const missingRows = claimed
    .filter((row) => !row.noInterest && !(row.interestType && row.interestStart))
    .map((row) => {
      const name = `Alacak kalemi "${row.description || getClaimItemTypeLabel(row.type)}"`;
      if (!row.interestType && row.interestTypeCode) {
        const day = row.interestStart ? '' : ' Ayrıca faiz başlangıç günü kayıtlı değil; kalemde tamamlayın.';
        return `${name}: ${INTEREST_TYPE_NAMES[row.interestTypeCode]} kayıtlı, ancak bu faiz türü UYAP dosyasına yazılamıyor. Bu kalemin faizini UYAP'ta elle girin.${day}`;
      }
      const missing = [row.interestType ? '' : 'faiz türü', row.interestStart ? '' : 'faiz başlangıç günü'].filter(Boolean).join(' ve ');
      return `${name}: ${missing} kayıtlı değil; UYAP dosyasına bu kalemin faizi yazılmaz. Kalemin faiz bilgisini tamamlayın.`;
    });
  if (!rows.some((row) => row.replacesDue)) return missingRows;
  return [
    'Dosyanın eski alacak kayıtlarındaki faiz bilgisi alacak kalemlerinden farklı. UYAP dosyasına, takip talebindeki gibi alacak kalemleri yazıldı; tutar ve faiz bilgisini kontrol edin.',
    ...missingRows,
  ];
}
