import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CASE_TASK_CREATE_KEY } from './work-scope-permission.constants';
import { WorkScopePermissionService } from './work-scope-permission.service';

/**
 * Owner kararı 27.12.2026, soru 5 (B) — bir insanın dosyaya bağlı görev açması kişi bazında verilen AYRI izin ister.
 * Yalnız açık izin geçer: izin yoksa, açık ret varsa ya da izin okunamıyorsa 403. Yönetici rolü izin yerine geçmez.
 * Dosyayı görme koşulunun yerine geçmez; çağıran önce onu arar (görülmeyen dosya kendi yanıtını alır).
 * Sistemin kendi ürettiği görevler (zamanaşımı, gönderim takibi, aylık ekstre, azil…) bu denetimden geçmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TaskService.assertCaseBindable / recheckCaseBinding → POST /tasks, PUT /tasks/:id (yalnız yeni dosya bağı)
 * - ExpenseNotificationService.createOverdueTask → POST /expense-requests/:id/create-overdue-task (yeni görev açılacaksa)
 * - CaseTaskCreateGuard → POST /address-tasks/create, POST /address-tasks/case/:caseId/trigger-address-workflow
 * </remarks>
 */
export async function assertCaseTaskCreateAllowed(
  workScope: Pick<WorkScopePermissionService, 'resolve'> | undefined,
  db: Prisma.TransactionClient | PrismaService,
  tenantId: string,
  userId: string,
): Promise<void> {
  if (workScope && (await workScope.resolve(db, tenantId, userId, CASE_TASK_CREATE_KEY)) === 'ALLOW') return;
  throw new ForbiddenException({
    code: 'CASE_TASK_CREATE_NOT_ALLOWED',
    message: 'Dosyaya bağlı görev açma izniniz yok. Bu izni büro yöneticisi kişi kartınızdan verir.',
  });
}

/** Gövdesinde kendi işlemi olmayan uçlar için aynı denetim. Dosya kapsamı dekoratörünün ÜSTÜNE yazılır: önce kapsam, sonra izin. */
@Injectable()
export class CaseTaskCreateGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService, @Optional() private readonly workScope?: WorkScopePermissionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context.switchToHttp().getRequest<{ user?: { id: string; tenantId: string } }>();
    if (!user) throw new UnauthorizedException();
    await assertCaseTaskCreateAllowed(this.workScope, this.prisma, user.tenantId, user.id);
    return true;
  }
}
