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
import { assertAllDuesWritten, unwrittenDueLabels } from '../template-engine/unwritten-dues';
import {
  buildTemplateTotalsCurrencyStatus,
  formatTemplateTotalsCurrencyRejection,
  TEMPLATE_TOTALS_CURRENCY_REJECTION_CODE,
} from '../template-engine/template-totals-currency';

type DueRow = DueOverlayRow & { readonly type: string; readonly amount: unknown; readonly currency?: string | null };
type ClaimItemRow = DueOverlayClaimItem & { readonly itemType: string; readonly isVirtual?: boolean | null; readonly interestAccrualStatus?: string | null };

interface AmountSource {
  readonly id: string;
  readonly currency?: string | null;
  readonly principalAmount?: unknown;
  readonly dues?: readonly DueRow[] | null;
}

export interface DocumentAmounts {
  readonly principal: number;
  readonly interest: number;
  readonly expenses: number;
  readonly total: number;
  readonly currency: string;
}

const LEGACY_EXPENSE_TYPES = new Set(['EXPENSE', 'OTHER', 'YARGILAMA_GIDERI']);

/**
 * Eski belge uçlarının tutarları. Kaynak takip talebiyle aynıdır: kalem kaydı varsa yalnız etkin kalemler (hepsi elenmiş olsa bile
 * eski Due'ya ya da dosyadaki tutara DÜŞÜLMEZ); kalem kaydı hiç yoksa Due satırları ve dosyadaki tutar. Faiz HESAPLANMAZ.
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

  let principal: number;
  let interest: number;
  let expenses: number;
  if (hasClaimItemRecords) {
    ({ principal, interest, fees: expenses } = computeTemplateTotals(rows, currency));
  } else {
    // Kalem kaydı olmayan eski dosya: tür sınıfları değişmedi
    const sum = (counts: (type: string) => boolean) => rows.filter((row) => counts(row.type)).reduce((total, row) => total + row.amount, 0);
    principal = sum((type) => type === 'PRINCIPAL') || Number(source.principalAmount || 0);
    interest = sum((type) => type === 'INTEREST');
    expenses = sum((type) => LEGACY_EXPENSE_TYPES.has(type));
  }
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
    /** Kalem kaydı olmadığından tutara girmeyen satırların tür adları. */
    unwrittenDues: unwrittenDueLabels(source.dues ?? [], claimItems),
  };
}

export type ResolvedDocumentAmounts = ReturnType<typeof resolveDocumentAmounts>;

/** Karma ya da dosya para birimiyle uyuşmayan kalemler tek toplamda basılmaz (takip talebiyle aynı kural ve neden). */
export function assertSingleCurrency({ rows, amounts }: ResolvedDocumentAmounts): void {
  const status = buildTemplateTotalsCurrencyStatus(rows, { paraBirimi: amounts.currency, kaynak: 'DOSYA_PARA_BIRIMI' });
  if (status.toplamGosterilebilir) return;
  throw new BadRequestException({ code: TEMPLATE_TOTALS_CURRENCY_REJECTION_CODE, message: formatTemplateTotalsCurrencyRejection(status), paraBirimiDurumu: status });
}

/** Etkin alacağı olmayan, hiç alacak girilmemiş (owner kararı 27.12.2026, soru 69-A) ya da bir alacak satırı tutara girmeyen dosyadan belge çıkmaz. */
export function assertActiveClaim({ noActiveClaim, amounts, unwrittenDues }: ResolvedDocumentAmounts): void {
  if (noActiveClaim) throw new BadRequestException({ code: NO_ACTIVE_CLAIM_CODE, message: NO_ACTIVE_CLAIM_DOCUMENT_MESSAGE });
  if (!(amounts.total > 0)) throw new BadRequestException({ code: NO_CLAIM_CODE, message: NO_CLAIM_DOCUMENT_MESSAGE });
  assertAllDuesWritten(unwrittenDues);
}

/** Kalemden belge tutarı ve faiz isteği için okunan ek alanlar (`DUE_OVERLAY_CLAIM_ITEM_SELECT` üstüne). */
export const DOCUMENT_CLAIM_ITEM_EXTRA_SELECT = { itemType: true, isVirtual: true, interestAccrualStatus: true } as const;
