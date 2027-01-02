import { BadRequestException } from '@nestjs/common';
import { overlayDuesWithCanonicalItems, type DueOverlayClaimItem, type DueOverlayRow } from '../case/due-canonical-overlay';
import { isInterestDemanded, undecidedInterestLabels, type InterestDemandItem } from '../template-engine/interest-rate-gate';
import {
  computeTemplateTotals,
  isTemplateEligibleClaimItem,
  NO_ACTIVE_CLAIM_CODE,
  NO_ACTIVE_CLAIM_DOCUMENT_MESSAGE,
  NO_CLAIM_CODE,
  NO_CLAIM_DOCUMENT_MESSAGE,
} from '../template-engine/template-case-classification';
import { assertClaimFullyWritten, findUnwrittenClaim } from '../template-engine/unwritten-dues';
type DueRow = DueOverlayRow & { readonly type: string; readonly dueDate?: Date | null; readonly amount: unknown; readonly currency?: string | null };
type ClaimItemRow = DueOverlayClaimItem & { readonly itemType: string; readonly isVirtual?: boolean | null; readonly interestAccrualStatus?: string | null };

interface AmountSource {
  readonly id: string;
  readonly currency?: string | null;
  readonly principalAmount?: unknown;
  readonly interestType?: string | null;
  readonly metadata?: unknown;
  readonly dues?: readonly DueRow[] | null;
}

export interface DocumentAmounts {
  readonly principal: number;
  readonly interest: number;
  readonly expenses: number;
  readonly total: number;
  readonly currency: string;
}

/**
 * Eski belge uçlarının tutarları. Kaynak takip talebiyle aynıdır: kalem kaydı varsa yalnız etkin kalemler (hepsi elenmiş olsa bile
 * eski Due'ya ya da dosyadaki tutara DÜŞÜLMEZ); kalem kaydı hiç yoksa Due satırları, o da yoksa dosyadaki tutar. Faiz HESAPLANMAZ.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentService.prepareDocumentData(), DocumentTemplateService.prepareVariablesFromCase()
/// </remarks>
export function resolveDocumentAmounts(source: AmountSource, claimItems: readonly ClaimItemRow[]) {
  // Bağlı kalem güvenle okunamıyorsa çıktı burada durur (owner E4, 19.11.2026)
  const dues = overlayDuesWithCanonicalItems([...(source.dues ?? [])], [...claimItems], { caseId: source.id }).dues;
  const eligible = claimItems.filter(isTemplateEligibleClaimItem);
  const currency = source.currency || 'TRY';
  const hasClaimItemRecords = claimItems.length > 0;
  const rows = hasClaimItemRecords
    ? eligible.map((item) => ({ type: item.itemType, amount: Number(item.demandedAmount ?? item.amount), currency: item.currency }))
    : dues.map((due) => ({ type: due.type, amount: Number(due.amount), currency: due.currency }));

  // Takip belgesiyle aynı toplam: dosyadaki tutar yalnız hiç satır ve kalem yokken kullanılır, satırların üstüne eklenmez
  const totals = computeTemplateTotals(rows, currency);
  const { interest, fees: expenses } = totals;
  const principal = rows.length === 0 && !hasClaimItemRecords ? Number(source.principalAmount || 0) : totals.principal;
  const demandItems: InterestDemandItem[] = hasClaimItemRecords
    ? eligible.map((item) => ({ ...item, type: item.itemType }))
    : dues.length > 0 ? (dues as unknown as InterestDemandItem[]) : [{ type: 'PRINCIPAL' }];

  return {
    amounts: { principal, interest, expenses, total: principal + interest + expenses, currency } as DocumentAmounts,
    rows,
    interestDemanded: isInterestDemanded(demandItems),
    undecidedInterest: undecidedInterestLabels(demandItems),
    eligibleClaimItemIds: eligible.map((item) => item.id),
    /** Takip belgesine girecek alacak yok: kalem kaydı var ama hepsi elenmiş (UYAP kuralıyla aynı). */
    noActiveClaim: hasClaimItemRecords && eligible.length === 0,
    /** Kayıtlı olduğu hâlde tutara girmeyen alacak. */
    unwrittenClaim: findUnwrittenClaim(source.dues ?? [], claimItems, source),
  };
}

export type ResolvedDocumentAmounts = ReturnType<typeof resolveDocumentAmounts>;

/**
 * Haciz, satış ve 89 belgeleri ödenmemiş borç için istenir: belge gününde kalan borç yoksa (kuruşa yuvarlanınca sıfır ya da eksi) belge
 * çıkmaz. Toplamın bilinmediği dosya bu kapıya gelmeden kendi nedeniyle durur.
 */
/// <remarks>Çağrıldığı yerler: DocumentService.prepareDocumentData(), DocumentTemplateService.prepareVariablesFromCase().</remarks>
export function assertRemainingDebt({ total }: { readonly total: number | null }): void {
  if (Math.round(Number(total) * 100) > 0) return;
  throw new BadRequestException({
    code: 'KALAN_BORC_YOK',
    message: 'Belge üretilmedi: dosyada ya da seçilen borçlunun sorumlu olduğu kalemlerde kalan borç yok. Haciz müzekkeresi, haciz ihbarnamesi, satış ve alacak haczi talebi yalnız ödenmemiş borç için hazırlanır. Borç sürüyorsa tahsilat ve alacak kayıtlarını kontrol edin.',
  });
}

/** Etkin alacağı olmayan, hiç alacak girilmemiş (owner kararı 27.12.2026, soru 69-A) ya da kayıtlı bir alacağı tutara girmeyen dosyadan belge çıkmaz. */
export function assertActiveClaim({ noActiveClaim, amounts, unwrittenClaim }: ResolvedDocumentAmounts): void {
  if (noActiveClaim) throw new BadRequestException({ code: NO_ACTIVE_CLAIM_CODE, message: NO_ACTIVE_CLAIM_DOCUMENT_MESSAGE });
  if (!(amounts.total > 0)) throw new BadRequestException({ code: NO_CLAIM_CODE, message: NO_CLAIM_DOCUMENT_MESSAGE });
  assertClaimFullyWritten(unwrittenClaim);
}
