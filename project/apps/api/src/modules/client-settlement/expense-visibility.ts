import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { embeddedExpenseScope, type CaseViewScopeService } from '../case/case-view-scope.service';
import { EXPENSE_VIEW_ALL_KEY, expenseViewWhereFor, isExpenseViewScopeEnabled } from '../expense-request/expense-view-scope';
import { ELIGIBLE_ROLES } from './client-settlement-read.service';
import type { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';

/**
 * Masrafa yazan mahsup ve iade önerisinde aktörün masraf görünüm kapsamı; ödeme ve iptal ile AYNI kural
 * (ExpenseRequestService.viewScopeWhere). null = süzme yok: bayrak kapalı (ek sorgu yok) ya da büro geneli
 * `office.expenses.view_all`. Bayrak açık + aktör / çözücü yok → 403.
 * Callers: ClientOffsetService, DispositionPostingService.recommend.
 */
export async function actorExpenseScopeWhere(
  prisma: PrismaService,
  workScope: WorkScopePermissionService | undefined,
  tenantId: string,
  actorUserId?: string,
): Promise<Prisma.ExpenseRequestWhereInput | null> {
  if (!isExpenseViewScopeEnabled()) return null;
  if (!actorUserId || !workScope) {
    throw new ForbiddenException({ code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED', message: 'Masraf görünüm kapsamı çözümlenemedi' });
  }
  return expenseViewWhereFor(await workScope.resolve(prisma, tenantId, actorUserId, EXPENSE_VIEW_ALL_KEY), tenantId, actorUserId);
}

/** Y-40: tek gövde (hangi masrafın gizli olduğu, sayısı ve tutarı verilmez); dosya kapsamındaki reddin masraf karşılığı. */
export const CLIENT_EXPENSE_TOTAL_SCOPE_DENIED = {
  code: 'EXPENSE_VIEW_SCOPE_CLIENT_TOTAL',
  message: 'Bu müvekkilin ve dosyalarının tüm masraflarını görme yetkiniz olmadığı için müvekkil carisi gösterilemiyor',
} as const;

/**
 * Y-40 — müvekkil carisi (toplam ve hareket) masraf tutarı taşır: aktör müvekkilin BÜTÜN masraf taleplerini (tek dosya istenmişse
 * o dosyadakileri) göremiyorsa 403; eksik toplam üretilmez. İptal edilmiş talep de sayılır (ödemesi hareketlerde görünür).
 * Cari, müvekkilin alacaklı olduğu dosyaların DOSYA GENELİ avans bakiyesini ve hareketlerini de taşır; bunlara öteki alacaklıların masraf
 * ödemeleri de yazılır. Bu yüzden o dosyaların bütün talepleri sayılır. `clientOnly`: yanıt dosya geneli satır taşımıyorsa
 * (movements?group=CLIENT_SPECIFIC) yalnız müvekkilin kendi talepleri.
 * Bayrak kapalı → sorgu yok. "Gizli var mı" sorusu iki sayımın farkıdır: `NOT` süzgeci onaylayanı boş satırı düşürürdü.
 * Callers: ClientAccountingController.{movements,summary,summaryByCurrency}.
 */
export async function assertClientExpensesVisible(
  prisma: PrismaService | undefined,
  viewScope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  clientId: string,
  caseId?: string,
  clientOnly = false,
): Promise<void> {
  const scope = await embeddedExpenseScope(viewScope, tenantId, actorUserId);
  if (!scope) return;
  if (!prisma) throw new ForbiddenException(CLIENT_EXPENSE_TOTAL_SCOPE_DENIED);
  const where: Prisma.ExpenseRequestWhereInput = {
    tenantId,
    ...(caseId ? { caseId } : {}),
    ...(clientOnly
      ? { clientId }
      : { OR: [{ clientId }, { case: { caseClients: { some: { clientId, role: { in: ELIGIBLE_ROLES } } } } }] }),
  };
  const total = await prisma.expenseRequest.count({ where });
  if (total && (await prisma.expenseRequest.count({ where: { AND: [where, scope] } })) !== total) {
    throw new ForbiddenException(CLIENT_EXPENSE_TOTAL_SCOPE_DENIED);
  }
}
