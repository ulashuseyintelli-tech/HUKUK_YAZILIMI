import { CanActivate, ExecutionContext, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

/**
 * F08 K5 (B) = K-EK-18 — ALAN kimliğiyle (`:fieldId`) gelen beyan yazımlarının dosya görünüm kapısı.
 *
 * Alan dosya kimliği taşımaz: gönderimi sunucudaki satırdan çözülür ve görünürlük, gönderimin okuma ucuyla AYNI kuraldan
 * (`CaseViewScopeService.isCaseObjectVisible`) gelir. Kapsam dışı, başka büronun ve var olmayan alan aynı 404'ü alır; kapı
 * inceleme / aktarım yetkisi denetiminden ve her yazımdan ÖNCE çalışır. Yeni izin ya da bayrak yoktur.
 * Bayrak kapalı → sorgu yapmadan geçirir. Bayrak açık + kapsam servisi yok → 403 (fail-closed).
 *
 * @remarks Çağrıldığı yerler: ClientIntakeReviewController.reviewField; ClientIntakePromotionController.promoteAddress / promoteSoft.
 */
@Injectable()
export class ClientIntakeFieldCaseViewScopeGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const scope = requireCaseViewScope(this.caseViewScope);
    if (!scope) return true;
    const req = context.switchToHttp().getRequest();
    const tenantId = String(req.user?.tenantId ?? '');
    const field = await this.prisma.clientIntakeField.findFirst({
      where: { id: String(req.params?.fieldId ?? ''), submission: { tenantId } },
      select: { submissionId: true },
    });
    if (!(await scope.isCaseObjectVisible(tenantId, req.user?.id, 'clientIntakeSubmission', field?.submissionId))) {
      throw new NotFoundException('Alan bulunamadı');
    }
    return true;
  }
}
