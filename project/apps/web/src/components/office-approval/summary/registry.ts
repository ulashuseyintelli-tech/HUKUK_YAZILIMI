// actionCode -> summary projector registry. Yeni actionCode eklemek için: projector yaz + PROJECTORS'a
// ekle (+ istenirse action-behavior-catalog.ts'e "onaylanırsa ne değişir" girdisi ekle). Bilinmeyen
// actionCode veya beklenmeyen payload şekli ASLA yarım/hatalı özet üretmez -> "unsafe" fallback.
import type { ApprovalSummaryContext, ApprovalSummaryProjector, ApprovalSummaryResult } from "./types";
import { UNSAFE_SUMMARY_REASON } from "./types";
import { projectCollectionDispositionPost } from "./collection-disposition-post.projector";
import { projectCollectionVoid } from "./collection-void.projector";
import { projectChangeStatus } from "./change-status.projector";
import { projectFinancialCaseClose } from "./financial-case-close.projector";
import { actionBehaviorNotes } from "./action-behavior-catalog";
import { projectExpenseSend } from './expense-send.projector';
import { projectAdvanceDifference, projectAdvanceOffsetSplit, projectBalanceLedgerOwner, projectExpensePaymentCorrection, projectJournalReversal, projectManualJournal, projectOfficeLoss, projectUnownedExpenseTransfer, projectUnownedExpense } from './ledger-correction.projector';
import { projectClaimItemLiabilitySelection } from "./claim-item-liability-selection.projector";
import { CLAIM_ITEM_UPDATE_OPERATION, projectClaimItemUpdate } from "./claim-item-update.projector";
import { CHECK_PRESENTMENT_CHANGE_INTENT_VERSION, projectCheckPresentmentChange } from "./check-presentment-change.projector";
import { CASE_DUE_CHANGE_INTENT_VERSION, projectCaseDueChange } from "./case-due-change.projector";

/**
 * Aynı eylem kodu dört niyet ailesini taşır: dosya kalemi (Due) talebi ve çek ibraz günü değişikliği (kayıtlı niyet sürümüyle ayrışır), borçlu
 * sorumluluğu seçimi ve kalem alanı değişikliği (UPDATE). Diğer işlemler (ör. kalem oluşturma / silme) özetlenmez →
 * seçim projector'ının "unsafe" dönüşü (bugünkü davranış).
 */
const projectClaimItemHighImpact: ApprovalSummaryProjector = (savedIntent, ctx) => {
  const version = savedIntent && typeof savedIntent === "object" ? (savedIntent as Record<string, unknown>).version : undefined;
  if (version === CASE_DUE_CHANGE_INTENT_VERSION) return projectCaseDueChange(savedIntent, ctx);
  if (version === CHECK_PRESENTMENT_CHANGE_INTENT_VERSION) return projectCheckPresentmentChange(savedIntent, ctx);
  const operation = savedIntent && typeof savedIntent === "object" ? (savedIntent as Record<string, unknown>).operation : undefined;
  return operation === CLAIM_ITEM_UPDATE_OPERATION ? projectClaimItemUpdate(savedIntent, ctx) : projectClaimItemLiabilitySelection(savedIntent, ctx);
};

const PROJECTORS: Record<string, ApprovalSummaryProjector> = {
  COLLECTION_DISPOSITION_POST: projectCollectionDispositionPost,
  COLLECTION_VOID: projectCollectionVoid,
  CHANGE_STATUS: projectChangeStatus,
  FINANCIAL_CASE_CLOSE: projectFinancialCaseClose,
  EXPENSE_REQUEST_SEND: projectExpenseSend,
  EXPENSE_PAYMENT_CORRECTION: projectExpensePaymentCorrection,
  BALANCE_LEDGER_OWNER_ASSIGNMENT: projectBalanceLedgerOwner,
  ADVANCE_BALANCE_DIFFERENCE: projectAdvanceDifference,
  ADVANCE_OFFSET_SPLIT: projectAdvanceOffsetSplit,
  UNOWNED_EXPENSE_RECORD: projectUnownedExpense,
  OFFICE_LOSS_RECORD: projectOfficeLoss,
  UNOWNED_EXPENSE_TRANSFER: projectUnownedExpenseTransfer,
  MANUAL_JOURNAL_ENTRY: projectManualJournal,
  JOURNAL_ENTRY_REVERSAL: projectJournalReversal,
  CLAIM_ITEM_HIGH_IMPACT_CHANGE: projectClaimItemHighImpact,
};

const unsafe = (): ApprovalSummaryResult => ({ kind: "unsafe", fields: [], reason: UNSAFE_SUMMARY_REASON });

export function getApprovalSummary(
  actionCode: string,
  savedIntent: unknown,
  ctx: ApprovalSummaryContext = {},
): ApprovalSummaryResult {
  const projector = PROJECTORS[actionCode];
  if (!projector) return unsafe();

  let result: ApprovalSummaryResult;
  try {
    result = projector(savedIntent, ctx);
  } catch {
    return unsafe();
  }

  if (result.kind !== "summary") return result;

  // İşlem türüne özgü notları projector verebilir (aynı eylem kodunda birden çok işlem); yoksa eylem kataloğu.
  if (result.impactNotes && result.impactNotes.length > 0) return result;
  const notes = actionBehaviorNotes(actionCode);
  return notes ? { ...result, impactNotes: notes } : result;
}
