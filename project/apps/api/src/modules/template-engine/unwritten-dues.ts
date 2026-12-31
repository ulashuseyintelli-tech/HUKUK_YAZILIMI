import { BadRequestException } from '@nestjs/common';
import { dueSyncSourceDueId, DUE_OVERLAY_EXCLUDED_ITEM_STATUSES } from '../case/due-canonical-overlay';
import { mapDueTypeToClaimItemType } from '../case/due-to-claim-item.mapper';
import type { DueType } from '../case/dto/case.dto';
import { CARD_CLAIM_CONFLICT_CODE, cardClaimConflict, type CaseCard } from './card-claim-conflict';
import { interestDay } from './takip-talebi-interest-parity';
import { getClaimItemTypeLabel, isPrincipalClaimType, isTemplateEligibleClaimItem } from './template-case-classification';

/**
 * Kalem kaydı olan dosyanın belgesi yalnız kalemlerden kurulur. Dosyadaki bir alacak satırı (Due) hiçbir kalemle belgeye girmiyorsa
 * belge eksik tutarla çıkmaz, durur; tahmin yürütülmez, satır kendiliğinden eklenmez. SAF.
 *
 * Satır belgeye girmiş sayılır: bağlı kalemi belgeye giriyorsa; bağlı kalemi onayla iptal / feragat edilmişse (düşmesi kayıtlı
 * karardır); bağı yoksa aynı tür, tutar, para birimi VE vade gününde başka satıra ait olmayan bir kalem varsa. Yalnız tutarı tutan
 * kalem (vadesi farklı ya da yazılmamış) başka bir alacak olabilir: eşleşme belirsizdir, belge durur. Nafaka satırı kendiliğinden
 * kalem üretmez; elle açılan asıl alacak kalemiyle, satır satır eşleşir.
 */
export const UNWRITTEN_DUES_CODE = 'ALACAK_SATIRI_BELGEYE_GIRMIYOR';
/** Dosya kartında asıl alacak tutarı var, ama hiçbir satır ya da kalem asıl alacak taşımıyor. */
export const UNWRITTEN_CARD_PRINCIPAL_CODE = 'KART_ASIL_ALACAK_BELGEYE_GIRMIYOR';

interface DueRow {
  readonly id: string;
  readonly type: string;
  readonly amount: unknown;
  readonly currency?: string | null;
  readonly dueDate?: Date | null;
}
interface ItemRow {
  readonly itemType: string;
  readonly status?: string | null;
  readonly isVirtual?: boolean | null;
  readonly amount?: unknown;
  readonly demandedAmount?: unknown;
  readonly currency?: string | null;
  readonly dueDate?: Date | null;
  readonly metadata?: unknown;
}

const keyOf = (type: string, amount: unknown, currency?: string | null) => `${type}|${Number(amount).toFixed(2)}|${currency || 'TRY'}`;

/** Belgeye girmeyen alacak; hiçbir şey dışarıda kalmıyorsa nesne hiç oluşmaz. */
export interface UnwrittenClaim {
  /** Satırların tür adı ve sayısı ("Nafaka (3 satır)"). */
  readonly rows: readonly string[];
  /** Satırlardan biriyle aynı tutarda ama aynı alacak olduğu kesin olmayan bir kalem var. */
  readonly uncertain: boolean;
  /** Dosya kartındaki asıl alacak tutarı hiçbir satırda ve kalemde yok; tutar güncel olmayabileceğinden belgeye yazılmaz. */
  readonly cardPrincipal: boolean;
  /** Dosya kartı ile alacak kayıtlarının çelişkisi (soru 28-A). */
  readonly cardConflict?: string;
}

/**
 * Kart tutarı yalnız dosyada hiç satır ve kalem yokken belgeye girer; satırlardan ya da kalemlerden kurulan belgede asıl alacak
 * hiç kayıtlı değilse söylenmeden düşerdi. Onayla iptal / feragat edilmiş asıl alacak kayıtlı karardır, eksik sayılmaz.
 */
function omitsCardPrincipal(dues: readonly DueRow[], claimItems: readonly ItemRow[], cardAmount: unknown): boolean {
  if (!(Number(cardAmount) > 0) || (dues.length === 0 && claimItems.length === 0)) return false;
  return (
    !dues.some((due) => isPrincipalClaimType(due.type) && Number(due.amount) > 0) &&
    !claimItems.some(
      (item) =>
        isPrincipalClaimType(item.itemType) && Number(item.demandedAmount ?? item.amount) > 0 &&
        (isTemplateEligibleClaimItem(item) || (DUE_OVERLAY_EXCLUDED_ITEM_STATUSES as readonly string[]).includes(String(item.status))),
    )
  );
}

/** Kalem kaydı hiç yoksa belge satırlardan kurulur ve dışarıda kalan satır olmaz. */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (takip belgeleri, dilekçeler ve UYAP karşılaştırması), resolveDocumentAmounts() (eski belge uçları)
/// </remarks>
export function findUnwrittenClaim(dues: readonly DueRow[], claimItems: readonly ItemRow[], card: CaseCard): UnwrittenClaim | undefined {
  const unwritten = unwrittenRecords(dues, claimItems, card.principalAmount);
  const cardConflict = cardClaimConflict(card, dues, claimItems);
  if (!cardConflict) return unwritten;
  return { ...(unwritten ?? { rows: [], uncertain: false, cardPrincipal: false }), cardConflict };
}

function unwrittenRecords(dues: readonly DueRow[], claimItems: readonly ItemRow[], cardAmount: unknown): UnwrittenClaim | undefined {
  const cardPrincipal = omitsCardPrincipal(dues, claimItems, cardAmount);
  if (claimItems.length === 0) return cardPrincipal ? { rows: [], uncertain: false, cardPrincipal } : undefined;
  const settled = new Set<string>();
  const free: Array<{ key: string; day: string | null }> = [];
  for (const item of claimItems) {
    const dueId = dueSyncSourceDueId(item.metadata);
    const written = isTemplateEligibleClaimItem(item);
    if (dueId) {
      if (written || (DUE_OVERLAY_EXCLUDED_ITEM_STATUSES as readonly string[]).includes(String(item.status))) settled.add(dueId);
    } else if (written) {
      free.push({ key: keyOf(item.itemType, item.demandedAmount ?? item.amount, item.currency), day: interestDay(item.dueDate) });
    }
  }
  const open: Array<{ label: string; key: string }> = [];
  for (const due of dues) {
    if (!(Number(due.amount) > 0) || settled.has(due.id)) continue;
    const key = keyOf(mapDueTypeToClaimItemType(due.type as DueType) ?? 'PRINCIPAL', due.amount, due.currency);
    const day = interestDay(due.dueDate);
    const match = day === null ? -1 : free.findIndex((item) => item.key === key && item.day === day);
    if (match >= 0) free.splice(match, 1);
    else open.push({ label: getClaimItemTypeLabel(due.type), key });
  }
  if (open.length === 0 && !cardPrincipal) return undefined;
  const counts = new Map<string, number>();
  for (const { label } of open) counts.set(label, (counts.get(label) ?? 0) + 1);
  return {
    rows: [...counts].map(([label, count]) => `${label} (${count} satır)`),
    uncertain: open.some(({ key }) => free.some((item) => item.key === key)),
    cardPrincipal,
  };
}

const UNCERTAIN_NOTE =
  ' Dosyada aynı tutarda bir kalem var, ama vadesi satırın vadesiyle aynı olmadığı için aynı alacak olduğu anlaşılamıyor. Aynı alacaksa ikinci kez eklemeyin, kalemin vade tarihini satırınkiyle aynı yapın; ayrı bir alacaksa satır için kendi vadesiyle yeni kalem ekleyin.';

const CARD_PRINCIPAL_MESSAGE =
  'Dosya kartında asıl alacak tutarı yazılı, ama dosyanın alacak satırlarında ve kalemlerinde asıl alacak yok. Kart tutarı güncel olmayabileceği için belgeye kendiliğinden yazılmadı; asıl alacaksız belge de üretilmedi. Asıl alacağı tutarı ve vadesiyle alacak kalemi olarak ekleyin.';

export function unwrittenClaimMessage(claim: UnwrittenClaim): string {
  return [...(claim.cardPrincipal ? [CARD_PRINCIPAL_MESSAGE] : []), ...(claim.rows.length > 0 ? [unwrittenRowsMessage(claim)] : []), ...(claim.cardConflict ? [`${claim.cardConflict} Hangisinin doğru olduğu bilinmediğinden belge üretilmedi.`] : [])].join(' ');
}

function unwrittenRowsMessage({ rows, uncertain }: UnwrittenClaim): string {
  return `Dosyada alacak kalemi olarak kayıtlı olmayan alacak satırı var: ${rows.join(', ')}. Belge yalnız alacak kalemlerinden kurulduğu için eksik tutarla çıkacaktı; üretilmedi. Her satırı kendi tutarı ve vade tarihiyle ayrı bir alacak kalemi olarak ekleyin ya da istenmiyorsa satırı silin.${uncertain ? UNCERTAIN_NOTE : ''}`;
}

export function assertClaimFullyWritten(claim: UnwrittenClaim | undefined): void {
  if (!claim) return;
  const code = claim.cardPrincipal ? UNWRITTEN_CARD_PRINCIPAL_CODE : claim.rows.length > 0 ? UNWRITTEN_DUES_CODE : CARD_CLAIM_CONFLICT_CODE;
  throw new BadRequestException({ code, message: unwrittenClaimMessage(claim), kalemler: [...claim.rows] });
}
