import { BadRequestException } from '@nestjs/common';
import { dueSyncSourceDueId, DUE_OVERLAY_EXCLUDED_ITEM_STATUSES } from '../case/due-canonical-overlay';
import { mapDueTypeToClaimItemType } from '../case/due-to-claim-item.mapper';
import type { DueType } from '../case/dto/case.dto';
import { getClaimItemTypeLabel, isTemplateEligibleClaimItem } from './template-case-classification';

/**
 * Kalem kaydı olan dosyanın belgesi yalnız kalemlerden kurulur. Dosyadaki bir alacak satırı (Due) hiçbir kalemle belgeye girmiyorsa
 * belge eksik tutarla çıkmaz, durur; tahmin yürütülmez, satır kendiliğinden eklenmez. SAF.
 *
 * Satır belgeye girmiş sayılır: bağlı kalemi belgeye giriyorsa; bağlı kalemi onayla iptal / feragat edilmişse (düşmesi kayıtlı
 * karardır); bağı yoksa aynı tür, tutar ve para biriminde başka satıra ait olmayan bir kalem varsa. Nafaka satırı kendiliğinden
 * kalem üretmez; elle açılan asıl alacak kalemiyle, satır satır eşleşir.
 */
export const UNWRITTEN_DUES_CODE = 'ALACAK_SATIRI_BELGEYE_GIRMIYOR';

interface DueRow {
  readonly id: string;
  readonly type: string;
  readonly amount: unknown;
  readonly currency?: string | null;
}
interface ItemRow {
  readonly itemType: string;
  readonly status?: string | null;
  readonly isVirtual?: boolean | null;
  readonly amount?: unknown;
  readonly demandedAmount?: unknown;
  readonly currency?: string | null;
  readonly metadata?: unknown;
}

const keyOf = (type: string, amount: unknown, currency?: string | null) => `${type}|${Number(amount).toFixed(2)}|${currency || 'TRY'}`;

/** Belgeye girmeyen satırların tür adı ve sayısı ("Nafaka (3 satır)"); kalem kaydı hiç yoksa belge satırlardan kurulur ve liste boştur. */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (takip belgeleri, dilekçeler ve UYAP karşılaştırması), resolveDocumentAmounts() (eski belge uçları)
/// </remarks>
export function unwrittenDueLabels(dues: readonly DueRow[], claimItems: readonly ItemRow[]): string[] {
  if (claimItems.length === 0) return [];
  const settled = new Set<string>();
  const free = new Map<string, number>();
  for (const item of claimItems) {
    const dueId = dueSyncSourceDueId(item.metadata);
    const written = isTemplateEligibleClaimItem(item);
    if (dueId) {
      if (written || (DUE_OVERLAY_EXCLUDED_ITEM_STATUSES as readonly string[]).includes(String(item.status))) settled.add(dueId);
    } else if (written) {
      const key = keyOf(item.itemType, item.demandedAmount ?? item.amount, item.currency);
      free.set(key, (free.get(key) ?? 0) + 1);
    }
  }
  const counts = new Map<string, number>();
  for (const due of dues) {
    if (!(Number(due.amount) > 0) || settled.has(due.id)) continue;
    const key = keyOf(mapDueTypeToClaimItemType(due.type as DueType) ?? 'PRINCIPAL', due.amount, due.currency);
    const left = free.get(key) ?? 0;
    if (left > 0) free.set(key, left - 1);
    else counts.set(getClaimItemTypeLabel(due.type), (counts.get(getClaimItemTypeLabel(due.type)) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => `${label} (${count} satır)`);
}

export function unwrittenDuesMessage(labels: readonly string[]): string {
  return `Dosyada alacak kalemi olarak kayıtlı olmayan alacak satırı var: ${labels.join(', ')}. Belge yalnız alacak kalemlerinden kurulduğu için eksik tutarla çıkacaktı; üretilmedi. Her satırı kendi tutarıyla ayrı bir alacak kalemi olarak ekleyin ya da istenmiyorsa satırı silin.`;
}

export function assertAllDuesWritten(labels: readonly string[] | undefined): void {
  if (labels?.length) throw new BadRequestException({ code: UNWRITTEN_DUES_CODE, message: unwrittenDuesMessage(labels), kalemler: [...labels] });
}
