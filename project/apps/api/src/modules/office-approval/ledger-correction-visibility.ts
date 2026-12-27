import type { Prisma } from '@prisma/client';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import { caseExpenseTotalsHidden } from '../client-settlement/expense-visibility';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { isLedgerCorrection, UNOWNED_EXPENSE_ACTION_CODE } from './ledger-correction-approval';
import { approvalRefusal } from './office-approval-refusal';

/**
 * R06b — avans düzeltmesinin (A1, A2, S13) niyeti müvekkillerin avans tutarını taşır. Avans hareketleri ekranının kuralı (Y-76) onayda da
 * geçerlidir: dosyanın bütün masraflarını göremeyen kişi tutarı görmez, etkisini göremediği düzeltmeye karar veremez ve onaycı sayılmaz.
 * Masraf görünüm bayrağı kapalıyken ek sorgu yoktur; kapsam ya da dosya çözülemezse gizlenir.
 * Soru 14 (A): sahibi bekleyen giderin dosyasında müvekkil yoktur; onda büronun bütün müvekkillerinin mali izni aranır.
 * Callers: OfficeApprovalService.{ledgerEffectHidden, authorizeDecisionInTx}, readApprovalAvailability.
 */
export async function ledgerEffectHiddenFrom(
  db: Prisma.TransactionClient, scope: CaseViewScopeService | undefined, req: { tenantId: string; actionCode: string; savedIntent: unknown }, userId: string,
): Promise<boolean> {
  if (!isLedgerCorrection(req)) return false;
  if (req.actionCode === UNOWNED_EXPENSE_ACTION_CODE) return isClientFinanceHidden(db, req.tenantId, userId, { office: true });
  const caseId = (req.savedIntent as { caseId?: unknown } | null)?.caseId;
  return typeof caseId !== 'string' || caseExpenseTotalsHidden(db, scope, req.tenantId, userId, caseId);
}

const HIDDEN = 'Bu dosyadaki tüm masrafları görme yetkiniz olmadığı için düzeltmenin tutarları ve müvekkillerin avansına etkisi gösterilmiyor';
const ASK = 'Gerekiyorsa büro yöneticinizden masraf görüntüleme izni isteyin.';

export const ledgerEffectHiddenRefusal = () =>
  approvalRefusal(403, 'OFFICE_APPROVAL_EFFECT_HIDDEN', `${HIDDEN}; bu talep için karar veremezsiniz. ${ASK}`);

/** Kısıtlı kişiye dönen niyet: izin listesi. Yeni eklenen niyet alanı kendiliğinden gizli kalır. */
export function hiddenLedgerIntent(savedIntent: unknown, notice = `${HIDDEN}. ${ASK}`): Record<string, unknown> {
  const { version = null, caseId = null } = (savedIntent ?? {}) as { version?: unknown; caseId?: unknown };
  return { version, caseId, amountsHidden: true, notice };
}
