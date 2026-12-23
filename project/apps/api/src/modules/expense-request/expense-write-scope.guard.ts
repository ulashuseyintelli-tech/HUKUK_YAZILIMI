import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ExpenseRequestService } from './expense-request.service';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

type WriteRequest = {
  method?: string;
  user?: { id?: unknown; tenantId?: unknown };
  params?: Record<string, string | undefined>;
};
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * FINAL R03 K-EK-08 — masraf talebine yazan uçların HEDEF kapısı: rol, dosya politikası (CpeRequiredGuard) ve işlem
 * kurallarından ÖNCE talebin bu büroda ve aktörün masraf görünüm kapsamında bulunduğunu doğrular.
 *
 * Var olmayan, başka büroya ait ve kapsam dışı talep AYNI 404'ü alır; hiçbir satır (politika karar kaydı dahil) yazılmaz.
 * Önceden politika kapısı var olmayan talebe 403, ödeme komutu kapsam dışı talebe 404 dönüyordu: iki yanıtın farkı görünmeyen
 * talebin varlığını açığa vuruyordu. Kapsam kuralı burada TANIMLANMAZ: `ExpenseRequestService` okuma uçlarıyla aynı süzgeci uygular.
 *
 * <remarks>
 * Kullanıldığı yer: ExpenseRequestController (sınıf düzeyi; ViewerWriteDenyGuard'dan sonra, CpeRequiredGuard'dan önce).
 * </remarks>
 */
@Injectable()
export class ExpenseWriteScopeGuard implements CanActivate {
  constructor(private readonly expenses: ExpenseRequestService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<WriteRequest>();
    if (READ_METHODS.has(String(request.method ?? '').toUpperCase())) return true;
    const requestId = request.params?.id;
    if (requestId === undefined) return true;
    const tenantId = request.user?.tenantId;
    const actorUserId = request.user?.id;
    // Büro ya da aktör çözümlenemezse süzgeç eksik kalır (Prisma `undefined` koşulu yok sayar) → kapalı-hata.
    if (!text(tenantId) || !text(actorUserId)) {
      throw new ForbiddenException({ code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED', message: 'Masraf görünüm kapsamı çözümlenemedi' });
    }
    await this.expenses.assertRequestInWriteScope(tenantId, requestId, actorUserId);
    return true;
  }
}
