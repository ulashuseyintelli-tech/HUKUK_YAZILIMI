import type { Prisma } from '@prisma/client';
import { hiddenJournalReferences, isHiddenJournalReference, type JournalCaseReference, journalFinanceSubject } from '../accounting-journal/accounting-journal-case-scope';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import { caseExpenseTotalsHidden } from '../client-settlement/expense-visibility';
import { ASK as FINANCE_ASK, isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { isJournalCorrection, isLedgerCorrection, UNOWNED_EXPENSE_ACTION_CODE, UNOWNED_EXPENSE_TRANSFER_ACTION_CODE } from './ledger-correction-approval';
import { approvalRefusal } from './office-approval-refusal';

/**
 * R06b — avans düzeltmesinin (A1, A2, S13) niyeti müvekkillerin avans tutarını taşır. Avans hareketleri ekranının kuralı (Y-76) onayda da
 * geçerlidir: dosyanın bütün masraflarını göremeyen kişi tutarı görmez, etkisini göremediği düzeltmeye karar veremez ve onaycı sayılmaz.
 * Masraf görünüm bayrağı kapalıyken ek sorgu yoktur; kapsam ya da dosya çözülemezse gizlenir.
 * Soru 14 (A): sahibi bekleyen giderin dosyasında müvekkil yoktur; onda ve aktarımında (S33-A) büronun bütün müvekkillerinin mali izni aranır.
 * S16-A: elle yevmiye fişinde ve ters kaydında satırların BÜTÜN dosya ve müvekkilleri görünmeli ve mali izinleri tam olmalıdır.
 * Callers: OfficeApprovalService.{ledgerEffectHidden, authorizeDecisionInTx}, readApprovalAvailability.
 */
export async function ledgerEffectHiddenFrom(
  db: Prisma.TransactionClient, scope: CaseViewScopeService | undefined, req: { tenantId: string; actionCode: string; savedIntent: unknown }, userId: string,
): Promise<boolean> {
  if (!isLedgerCorrection(req)) return false;
  if ([UNOWNED_EXPENSE_ACTION_CODE, UNOWNED_EXPENSE_TRANSFER_ACTION_CODE].includes(req.actionCode)) return isClientFinanceHidden(db, req.tenantId, userId, { office: true });
  if (isJournalCorrection(req)) {
    const lines = (req.savedIntent as { lines?: JournalCaseReference[] } | null)?.lines;
    if (!Array.isArray(lines) || !lines.length) return true;
    const hidden = await hiddenJournalReferences(db, scope, req.tenantId, userId, lines);
    return (!!hidden && lines.some((line) => isHiddenJournalReference(hidden, line))) || isClientFinanceHidden(db, req.tenantId, userId, journalFinanceSubject(lines));
  }
  const caseId = (req.savedIntent as { caseId?: unknown } | null)?.caseId;
  return typeof caseId !== 'string' || caseExpenseTotalsHidden(db, scope, req.tenantId, userId, caseId);
}

const HIDDEN = 'Bu dosyadaki tüm masrafları görme yetkiniz olmadığı için düzeltmenin tutarları ve müvekkillerin avansına etkisi gösterilmiyor';
const JOURNAL_HIDDEN = 'Fişin satırlarındaki bütün dosya ve müvekkillerin mali bilgisini görme yetkiniz olmadığı için tutarlar gösterilmiyor';
const ASK = 'Gerekiyorsa büro yöneticinizden masraf görüntüleme izni isteyin.';

export const ledgerEffectHiddenNotice = (req: { actionCode: string }) => (isJournalCorrection(req) ? `${JOURNAL_HIDDEN}. ${FINANCE_ASK}` : `${HIDDEN}. ${ASK}`);
export const ledgerEffectHiddenRefusal = (req: { actionCode: string }) =>
  approvalRefusal(403, 'OFFICE_APPROVAL_EFFECT_HIDDEN', isJournalCorrection(req)
    ? `${JOURNAL_HIDDEN}; bu talep için karar veremezsiniz. ${FINANCE_ASK}` : `${HIDDEN}; bu talep için karar veremezsiniz. ${ASK}`);

/** Kısıtlı kişiye dönen niyet: izin listesi. Yeni eklenen niyet alanı kendiliğinden gizli kalır. */
export function hiddenLedgerIntent(savedIntent: unknown, notice = `${HIDDEN}. ${ASK}`): Record<string, unknown> {
  const { version = null, caseId = null } = (savedIntent ?? {}) as { version?: unknown; caseId?: unknown };
  return { version, caseId, amountsHidden: true, notice };
}
