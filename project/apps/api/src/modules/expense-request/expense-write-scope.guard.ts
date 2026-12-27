import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ExpenseRequestService } from './expense-request.service';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

type WriteRequest = {
  method?: string;
  user?: { id?: unknown; tenantId?: unknown };
  params?: Record<string, string | undefined>;
  body?: { caseId?: unknown; clientId?: unknown; automationTransitionId?: unknown } | null;
};
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * FINAL R03 K-EK-01 / K-EK-08 — masrafa yazan BÜTÜN uçların HEDEF kapısı: dosya politikası (CpeRequiredGuard) ve işlem
 * kurallarından ÖNCE hedefin bu büroda ve aktörün yazma kapsamında bulunduğunu doğrular. Yazma kapsamı iki mevcut kuralın BİRLİKTE
 * uygulanmasıdır, her biri kendi bayrağıyla: masraf görünüm kapsamı ve dosya görünüm kapsamı (R03 §3 K-EK-09).
 *
 *  - `:id` taşıyan rota → talep. Var olmayan, başka büroya ait ve kapsam dışı talep AYNI 404'ü alır; hiçbir satır (politika karar
 *    kaydı dahil) yazılmaz. Önceden politika kapısı var olmayan talebe 403, ödeme komutu kapsam dışı talebe 404 dönüyordu.
 *  - Talep oluşturan rota → dosya (`:caseId` ya da gövdede `caseId`). Aktör dosyanın masraflarının bütününü görmelidir (okuma
 *    uçlarındaki dosya kuralı); yalnız kendi oluşturduğu talebi gören aktör o talebe yazabilir, dosyaya yeni talep açamaz.
 *    Dosyayı AÇAN kişi ekipte olmasa da YENİ talep açar; var olan talepte yalnız gördüğüne yazar.
 *  - Yazmadığı işaretlenmiş hesap önizlemesi (`@AllowViewerReadOnlyPost()`) hedef taşımaz ve muaftır.
 *
 * Kapsam kuralı burada TANIMLANMAZ (`ExpenseRequestService.requestWriteScopeWhere` / `assertCaseInWriteScope`; iki bayrak da
 * kapalıyken büro geneli). Kapı yalnız "hedef kapsamda mı" sorusunu yanıtlar; işlem yetkisi (rol, onaycı, ortak / yönetici) ayrıca aranır.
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
    if (Reflect.getMetadata('allowViewerReadOnlyPost', context.getHandler()) === true) return true;
    const tenantId = request.user?.tenantId;
    const actorUserId = request.user?.id;
    // Büro ya da aktör çözümlenemezse süzgeç eksik kalır (Prisma `undefined` koşulu yok sayar) → kapalı-hata.
    if (!text(tenantId) || !text(actorUserId)) {
      throw new ForbiddenException({ code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED', message: 'Masraf görünüm kapsamı çözümlenemedi' });
    }
    const requestId = request.params?.id;
    if (requestId !== undefined) {
      await this.expenses.assertRequestInWriteScope(tenantId, requestId, actorUserId);
    } else {
      const clientId = this.isOneSetPerCase(request) ? undefined : request.body?.clientId;
      await this.expenses.assertCaseInWriteScope(tenantId, request.params?.caseId ?? request.body?.caseId, actorUserId, clientId);
    }
    return true;
  }

  /**
   * Soru 17 (B): açılış seti dosya başına, aşama geçişinin seti geçiş başına TEKTİR; "zaten var" yanıtı setin kimin adına olduğundan
   * bağımsızdır. Seçilen müvekkilin izni yetseydi yanıt öteki müvekkilin talebini açardı: dosyanın bütün müvekkilleri aranır.
   */
  private isOneSetPerCase({ params, body }: WriteRequest): boolean {
    if (params?.caseId === undefined) return false;
    if (params.stageCode === undefined || params.stageCode === 'OPENING') return true;
    return body?.automationTransitionId !== undefined && body.automationTransitionId !== null;
  }
}
