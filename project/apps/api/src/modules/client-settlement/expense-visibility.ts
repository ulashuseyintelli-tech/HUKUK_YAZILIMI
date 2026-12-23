import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { EXPENSE_VIEW_ALL_KEY, expenseViewWhereFor, isExpenseViewScopeEnabled } from '../expense-request/expense-view-scope';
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
