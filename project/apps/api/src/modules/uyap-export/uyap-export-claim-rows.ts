/**
 * Dosya ekranındaki UYAP dışa aktarımının alacak satırları. Kaynak Due görünümüdür (alt tür ve faiz alanları orada); Due
 * satırı olmayan alacak kalemi (kalem ekranından eklenen, köprüsüz) de yazılır ki çıktı takip talebinden eksik kalmasın.
 */
import { BadRequestException } from '@nestjs/common';
import type { ClaimItem, ClaimItemType, Due, DueType } from '@prisma/client';
import { requiresFixedRate } from '@shared/types';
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
  /** Kalemde faiz bilgisi eksik olduğu için faizi bağsız eski kayıttan yazılan satır. */
  itemInterestMissing?: boolean;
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

/** Satırın kayıtlı faiz türünün kanonik kodu; tanınmayan ad ham kalır, tür yazılı değilse null. */
function interestCodeOf(row: Pick<ExportedClaimRow, 'interestType' | 'interestTypeCode'>): string | null {
  const mapped = row.interestType ? tryMapInterestTypeString(row.interestType) : null;
  return row.interestTypeCode ?? (mapped?.ok ? mapped.code : row.interestType) ?? null;
}

const isFixedRate = (code: string | null) => code !== null && requiresFixedRate(code);

/** Takip talebinin üzerine faiz istediği satırlar: asıl alacak; yoksa faiz dışı kalemler. */
function claimsInterestOn(rows: readonly { type: string }[]): (row: { type: string }) => boolean {
  const hasPrincipal = rows.some((row) => templateTotalsBucket(row.type) === 'principal');
  return (row) => (hasPrincipal ? templateTotalsBucket(row.type) === 'principal' : templateTotalsBucket(row.type) !== 'interest');
}

interface ComparedRow {
  /** Para birimi + kova (asıl alacak / faiz / fer'i). */
  group: string;
  cents: number;
  /** Üzerine faiz istenmiyor. */
  none: boolean;
  /** Kayıtlı tür (sabit oranlıysa oranıyla); null: kayıtta yazılı değil. */
  type: string | null;
  start: string | null;
}

const groupOf = (row: ExportedClaimRow) => `${row.currency}|${templateTotalsBucket(row.type)}`;

/** Faiz istenmeyen türdeki satırda yalnız çıktıya yazılacak (türü ve günü tam) faiz fark sayılır. */
function comparedRow(row: ExportedClaimRow, claimed: boolean): ComparedRow {
  const code = interestCodeOf(row);
  const start = row.interestStart ?? null;
  const base = { group: groupOf(row), cents: Math.round(Number(row.amount) * 100) };
  if (row.noInterest || (!claimed && !(code && start))) return { ...base, none: true, type: null, start: null };
  return { ...base, none: false, type: isFixedRate(code) ? `${code}/${Number(row.interestRate ?? 0)}` : code, start };
}

const isIncomplete = (row: ComparedRow) => !row.none && !(row.type && row.start);

/** Kalemin yazılı faiz bilgisi satırla uyuşuyor mu; kalemde yazılı olmayan alan fark değildir. */
const agrees = (item: ComparedRow, row: ComparedRow) =>
  item.none === row.none && (item.type === null || item.type === row.type) && (item.start === null || item.start === row.start);

/** Kalemlerin yazılı faiz bilgisi eski kayıtlarda en az aynı tutarla bulunmuyor mu? Satırlar tek tek eşlenmez. */
function contradicts(dues: readonly ComparedRow[], items: readonly ComparedRow[]): boolean {
  const sum = (rows: readonly ComparedRow[], item: ComparedRow) => rows.reduce((total, row) => total + (agrees(item, row) ? row.cents : 0), 0);
  return items.some((item) => sum(items, item) > sum(dues, item));
}

/** Para birimi + kova → kuruş toplamı. */
function totalsOf(rows: readonly ExportedClaimRow[]): string {
  const sums = new Map<string, number>();
  for (const row of rows) sums.set(groupOf(row), (sums.get(groupOf(row)) ?? 0) + Math.round(Number(row.amount) * 100));
  return [...sums].filter(([, sum]) => sum !== 0).map((entry) => entry.join('=')).sort().join(';');
}

const unmatched = (message: string) => new BadRequestException({ code: 'UYAP_EXPORT_CLAIMS_UNMATCHED', message: `UYAP dosyası üretilmedi: ${message}` });

/**
 * Bağ işareti olmayan eski kayıtta aynı alacak hem Due hem kalem olarak durabilir. Toplamlar tutmuyorsa hangisinin doğru
 * olduğu bilinemez ve çıktı durur (borç ne eksik ne iki kez yazılır). Tutuyorsa para birimi + kova bazında:
 * - kalemlerin YAZILI faiz bilgisi eski kayıtla çelişmiyorsa Due satırları yazılır (14-20.06.2026 köprüsü faizi kaleme
 *   yazmıyordu; boş alan "faiz istenmiyor" demek değildir);
 * - çelişiyorsa takip talebinin kaynağı, yani kalemler kendi tutarlarıyla yazılır;
 * - çelişirken faizi eksik kalem de varsa, eski kayıttaki faizin hangi tutara ait olduğu bilinemez ve çıktı durur.
 * Due ile kalem tek tek eşlenmez, tutar bölüştürülmez.
 *
 * <remarks>Çağrıldığı yerler: exportedClaims().</remarks>
 */
export function exportedClaimRows<T extends Due>(view: DueCanonicalView<T>, claimItems: readonly ClaimItem[], startOf: FilingInterestStart): ExportedClaimRow[] {
  const withStart = <R extends ExportedClaimRow>(row: R) => ({ ...row, interestStart: startOf(row) });
  const items = claimItems.filter((item) => isTemplateEligibleClaimItem(item));
  const itemRows = items.map((item) => withStart(rowOfItem(item)));
  const unlinkedItems = itemRows.filter((_row, index) => !view.sources.has(dueSyncSourceDueId(items[index].metadata) ?? ''));
  const dues: (ExportedClaimRow & { id: string })[] = view.dues.map((due) => {
    const bound = claimItems.find((item) => item.id === view.sources.get(due.id)?.claimItemId);
    return withStart({ ...due, ...(bound ? interestStateOf(bound) : { noInterest: due.accruesInterest === false }) });
  });
  // Kanonik kalemi olmayan tür (nafaka) karşılaştırmaya girmez
  const canonical = dues.filter((due) => mapDueTypeToClaimItemType(due.type as never));
  const unbound = canonical.filter((due) => view.sources.get(due.id)?.source !== 'CLAIM_ITEM');
  if (claimItems.length === 0 || unbound.length === 0) return [...dues, ...unlinkedItems];
  if (totalsOf(canonical) !== totalsOf(itemRows) || totalsOf(unbound) !== totalsOf(unlinkedItems)) {
    throw unmatched('dosyanın eski alacak kayıtları ile alacak kalemlerinin toplamı uyuşmuyor. Çıktı takip talebinden farklı olurdu; alacak kalemlerini kontrol edin.');
  }
  const claimed = claimsInterestOn(itemRows);
  const compared = (rows: readonly ExportedClaimRow[], group: string) => rows.filter((row) => groupOf(row) === group).map((row) => comparedRow(row, claimed(row)));
  const replaced = new Set<string>();
  for (const group of new Set(unbound.map(groupOf))) {
    const [old, own] = [compared(unbound, group), compared(unlinkedItems, group)];
    const incomplete = own.some(isIncomplete);
    if (contradicts(old, own)) {
      if (incomplete && old.some((row) => !row.none && !isIncomplete(row))) {
        throw unmatched('eski alacak kayıtlarındaki faiz bilgisi alacak kalemlerinden farklı ve en az bir kalemde faiz türü ya da başlangıç günü yazılı değil. Hangi faizin hangi tutara istendiği belirlenemedi; kalemlerin faiz bilgisini tamamlayın.');
      }
      replaced.add(group);
    } else if (incomplete) {
      for (const due of unbound) if (groupOf(due) === group) due.itemInterestMissing = true;
    }
  }
  return [
    ...dues.filter((due) => !(unbound.includes(due) && replaced.has(groupOf(due)))),
    ...unlinkedItems.filter((row) => replaced.has(groupOf(row))).map((row) => ({ ...row, replacesDue: true })),
  ];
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
 * Takip talebinin üzerine faiz istediği ama UYAP dosyasına faizi yazılamayan ya da eksik yazılan satırlar; ayrıca eski
 * kayıtla kalemin faizi ayrıştığında hangisinin yazıldığı. Türü kayıtlı ama bu çıktının yazamadığı faiz eksik bilgi sayılmaz.
 *
 * <remarks>Çağrıldığı yerler: UyapExportService.validateCaseForExport() → ön doğrulama ve dışa aktarım uyarıları.</remarks>
 */
export function missingInterestWarnings(rows: readonly ExportedClaimRow[]): string[] {
  const warnings: string[] = [];
  if (rows.some((row) => row.replacesDue)) {
    warnings.push('Dosyanın eski alacak kayıtlarındaki faiz bilgisi alacak kalemlerinden farklı. UYAP dosyasına alacak kalemleri yazıldı; tutar ve faiz bilgisini takip talebiyle karşılaştırın.');
  }
  if (rows.some((row) => row.itemInterestMissing && !row.noInterest && row.interestType && row.interestStart)) {
    warnings.push('Alacak kaleminde faiz türü ya da başlangıç günü yazılı değil; UYAP dosyasına eski alacak kaydındaki faiz yazıldı. Takip talebiyle karşılaştırın ve kalemin faiz bilgisini tamamlayın.');
  }
  for (const row of rows.filter(claimsInterestOn(rows))) {
    if (row.noInterest) continue;
    const name = `Alacak kalemi "${row.description || getClaimItemTypeLabel(row.type)}"`;
    const code = interestCodeOf(row);
    if (row.interestType && row.interestStart) {
      if (isFixedRate(code)) {
        warnings.push(`${name}: ${INTEREST_TYPE_NAMES[code as keyof typeof INTEREST_TYPE_NAMES]} UYAP dosyasına "Diğer" olarak, oranı belirtilmeden yazılıyor. Bu kalemin faiz türünü ve oranını UYAP'ta elle girin.`);
      }
    } else if (!row.interestType && row.interestTypeCode) {
      const day = row.interestStart ? '' : ' Ayrıca faiz başlangıç günü kayıtlı değil; kalemde tamamlayın.';
      warnings.push(`${name}: ${INTEREST_TYPE_NAMES[row.interestTypeCode]} kayıtlı, ancak bu faiz türü UYAP dosyasına yazılamıyor. Bu kalemin faizini UYAP'ta elle girin.${day}`);
    } else {
      const missing = [row.interestType ? '' : 'faiz türü', row.interestStart ? '' : 'faiz başlangıç günü'].filter(Boolean).join(' ve ');
      warnings.push(`${name}: ${missing} kayıtlı değil; UYAP dosyasına bu kalemin faizi yazılmaz. Kalemin faiz bilgisini tamamlayın.`);
    }
  }
  return warnings;
}
