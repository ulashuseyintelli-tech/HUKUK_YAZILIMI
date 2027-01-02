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
import { filingDayOf } from '../interest-engine/orchestration/claim-item-input';
import { INTEREST_TYPE_NAMES } from '../interest-engine/rates/interest-rate-unavailable';
import { filingInterestStartOf, type FilingInterestStart } from '../template-engine/filing-claims';
import { isAccruedInterestPeriod } from '../template-engine/interest-rate-gate';
import { describeWithInterestPeriod } from '../template-engine/recorded-interest-period';
import { getClaimItemTypeLabel, isInterestClaimType, isTemplateEligibleClaimItem, templateTotalsBucket } from '../template-engine/template-case-classification';
import { EXPECTED_LEGACY_MIRROR } from '../uyap/numeric-interest-projection.adapter';

export type ExportedClaimRow = Pick<Due, 'type' | 'description' | 'amount' | 'currency' | 'interestType' | 'interestTypeCode' | 'interestStartDate' | 'interestRate'> & {
  /** Satırın kaynağı (dosya satırı ya da kalem); takip talebindeki kalemle eşleme bundan yapılır. */
  id?: string;
  dueDate: Date | null;
  interestEndDate?: Date | null;
  /** Satırın bağlı olduğu kalemin türü (Due'da işlemiş faizin takip öncesi / sonrası ayrımı yoktur). */
  claimItemType?: ClaimItemType;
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
  id: dueSyncSourceDueId(item.metadata) ?? item.id,
  type: DUE_TYPE_OF_ITEM[item.itemType],
  description: item.description || getClaimItemTypeLabel(item.itemType),
  amount: item.demandedAmount ?? item.amount,
  currency: item.currency,
  dueDate: item.dueDate,
  interestType: item.interestType,
  interestTypeCode: item.interestTypeCode,
  interestStartDate: item.interestStartDate,
  interestEndDate: item.interestEndDate,
  interestRate: item.interestRate,
  ...interestStateOf(item),
});

/** Due satırında bulunmayan faiz bilgisi. */
const interestStateOf = (item: ClaimItem) => ({
  claimItemType: item.itemType,
  interestStartDateProvenance: item.interestStartDateProvenance,
  noInterest: item.interestAccrualStatus === 'NO_INTEREST' || isAccruedInterestPeriod({ ...item, type: item.itemType }),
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
    return withStart({ ...due, ...(bound ? interestStateOf(bound) : { noInterest: due.accruesInterest === false || isAccruedInterestPeriod(due) }) });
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
export function exportedClaims<T extends Due>(caseRecord: { id: string; caseDate?: Date | null; startDate?: Date | null; dues: T[]; claimItems: ClaimItem[] }): ExportedClaimRow[] {
  const view = overlayDuesWithCanonicalItems(caseRecord.dues, caseRecord.claimItems, { caseId: caseRecord.id });
  const filingDate = filingDayOf(caseRecord.caseDate ?? caseRecord.startDate);
  // İşlemiş faizin dönemi takip talebindeki satırla aynı biçimde adına yazılır
  return exportedClaimRows(view, caseRecord.claimItems, filingInterestStartOf(caseRecord)).map((row) =>
    isInterestClaimType(row.type) ? { ...row, description: describeWithInterestPeriod(row.description || getClaimItemTypeLabel('INTEREST'), row.claimItemType ?? row.type, row, filingDate) } : row);
}

/** Satırların hepsi okunur ama eski kayıtla kalemin faizi ayrışıyorsa hangisinin esas alındığı söylenir. */
/// <remarks>
/// Çağrıldığı yerler: UyapExportService.validateCaseForExport()
/// </remarks>
export function missingInterestWarnings(rows: readonly ExportedClaimRow[]): string[] {
  const warnings: string[] = [];
  if (rows.some((row) => row.replacesDue)) {
    warnings.push('Dosyanın eski alacak kayıtlarındaki faiz bilgisi alacak kalemlerinden farklı. Denetimde alacak kalemleri esas alındı; tutar ve faiz bilgisini takip talebiyle karşılaştırın.');
  }
  if (rows.some((row) => row.itemInterestMissing && !row.noInterest && row.interestType && row.interestStart)) {
    warnings.push('Alacak kaleminde faiz türü ya da başlangıç günü yazılı değil; denetimde eski alacak kaydındaki faiz esas alındı. Takip talebiyle karşılaştırın ve kalemin faiz bilgisini tamamlayın.');
  }
  return warnings;
}

export const RATE_NOT_WRITTEN_NOTE = 'Bu çıktı biçimi faiz oranını yazmaz; yalnız faizin türünü ve başlangıç gününü taşır. Oranı UYAP’a girerken takip talebinden kontrol edin.';
/**
 * Karşılaştırma eksik oranı doğrulanmış tablodan tamamlar, ama çıktıda oran alanı yoktur: aynı sayılan oranın dosyaya yazılmadığı söylenir.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - UyapExportService.validateCaseForExport()
/// </remarks>
export const rateNotWrittenWarnings = (rows: readonly ExportedClaimRow[]): string[] =>
  rows.some((row) => !row.noInterest && interestNameOf(row)) ? [RATE_NOT_WRITTEN_NOTE] : [];

/** Satırın faiz türünün adı; yalnız ayrıntılı kod yazılıysa takip talebinin kullandığı adla (`interestClaimOf` ile aynı kural). */
/// <remarks>
/// Çağrıldığı yerler: exportInterestLines(), knownInterestNameOf()
/// </remarks>
export const interestNameOf = (row: Pick<ExportedClaimRow, 'interestType' | 'interestTypeCode'>): string | null =>
  row.interestType ?? (row.interestTypeCode ? (EXPECTED_LEGACY_MIRROR[row.interestTypeCode] ?? row.interestTypeCode) : null);

/** Resmî listede karşılığı adıyla açık olan faiz türleri (karar 27.12.2026); kodları UyapCaseMapperService.mapInterestTypeToCode'da. */
export const WRITABLE_INTEREST_TYPES: ReadonlySet<string> = new Set(['YASAL', 'AVANS', 'TICARI', 'TTK_1530']);

/** Çıktıya yazılacak tür: yazılı ad ya da kodu resmî listede olan ayrıntılı tür; kodu olmayan ayrıntılı tür eksik sayılır (null). */
/// <remarks>Çağrıldığı yerler: missingInterestErrors(), UyapCaseMapperService.mapDuesToAlacakKalemleri()</remarks>
export function knownInterestNameOf(row: Pick<ExportedClaimRow, 'interestType' | 'interestTypeCode'>): string | null {
  const name = interestNameOf(row);
  return row.interestType ?? (name && WRITABLE_INTEREST_TYPES.has(name) ? name : null);
}

/** Bilgisi tam olduğu halde türünün UYAP karşılığı doğrulanmamış faizler; kalem adıyla. */
/// <remarks>
/// Çağrıldığı yerler: UyapExportService.validateCaseForExport() (dosyanın başka engeli yokken)
/// </remarks>
export function unwritableInterestErrors(rows: readonly ExportedClaimRow[]): string[] {
  return rows.filter(claimsInterestOn(rows)).flatMap((row) => {
    if (row.noInterest || !row.interestType || WRITABLE_INTEREST_TYPES.has(row.interestType)) return []; // yalnız kodu yazılı satırı missingInterestErrors söyler
    const tur = INTEREST_TYPE_NAMES[interestCodeOf(row) as keyof typeof INTEREST_TYPE_NAMES] ?? 'seçilen faiz türü';
    return [`Alacak kalemi "${row.description || getClaimItemTypeLabel(row.type)}": ${tur} kayıtlı, ancak bu faiz türünün UYAP dosyasına nasıl yazılacağı doğrulanmadı.`];
  });
}

/**
 * "Faiz işlemez" kayıtlı satırda faiz bilgisi de yazılıysa hangisinin doğru olduğu bilinemez: satır faizsiz sayılmaz, çıktı durur.
 * İşlemiş faiz satırının günleri faizin dönemidir; faiz isteği değildir.
 *
 * <remarks>Çağrıldığı yerler: missingInterestErrors(); UyapCaseMapperService.mapDuesToAlacakKalemleri() → XML satırları.</remarks>
 */
export function interestConflictError(row: ExportedClaimRow): string | null {
  if (!row.noInterest || templateTotalsBucket(row.type) === 'interest') return null;
  const written = [
    row.interestType || row.interestTypeCode ? 'faiz türü' : '',
    row.interestRate !== null && row.interestRate !== undefined ? 'faiz oranı' : '',
    row.interestStartDate || row.interestStartDateProvenance ? 'faiz başlangıç günü' : '',
  ].filter(Boolean);
  if (written.length === 0) return null;
  const fields = written.length > 1 ? `${written.slice(0, -1).join(', ')} ve ${written[written.length - 1]}` : written[0];
  return `Alacak kalemi "${row.description || getClaimItemTypeLabel(row.type)}": "faiz işlemez" kayıtlı ama ${fields} da yazılı. Faiz istenip istenmediği belirsiz; kalemin faiz durumunu ya da faiz bilgisini düzeltin.`;
}

/**
 * Takip talebinin üzerine faiz istediği ama faizi UYAP dosyasına yazılamayan satırlar: faiz isteği uyarıyla düşürülmez,
 * nedeniyle durur (owner talimatı 27.12.2026). Faiz kaydı kendi içinde çelişen her satır da bildirilir.
 *
 * <remarks>Çağrıldığı yerler: UyapExportService.validateCaseForExport().</remarks>
 */
export function missingInterestErrors(rows: readonly ExportedClaimRow[]): string[] {
  const conflicts = rows.map(interestConflictError).filter((error): error is string => error !== null);
  return [...conflicts, ...rows.filter(claimsInterestOn(rows)).flatMap((row) => {
    const known = knownInterestNameOf(row);
    if (row.noInterest || (known && row.interestStart)) return [];
    const name = `Alacak kalemi "${row.description || getClaimItemTypeLabel(row.type)}"`;
    if (!known && row.interestTypeCode) {
      const day = row.interestStart ? '' : ' Ayrıca faiz başlangıç günü kayıtlı değil; kalemde tamamlayın.';
      return [`${name}: ${INTEREST_TYPE_NAMES[row.interestTypeCode]} kayıtlı, ancak bu faiz türünün UYAP dosyasına nasıl yazılacağı doğrulanmadı.${day}`];
    }
    const missing = [known ? '' : 'faiz türü', row.interestStart ? '' : 'faiz başlangıç günü'].filter(Boolean).join(' ve ');
    return [`${name}: ${missing} kayıtlı değil. Kalemin faiz bilgisini tamamlayın.`];
  })];
}
