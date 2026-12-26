import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { limited } from './f03-boundary';

// Case-level access does not include office-wide trial balances or readiness reports.
@Injectable()
export class F03JournalReportGuard implements CanActivate {
  canActivate(): boolean {
    if (limited) {
      throw new ForbiddenException({
        code: 'F03_CASE_STATEMENT_ONLY',
        message: 'Bu profilde yalnızca dosyaya ait mali tablo görüntülenebilir.',
      });
    }
    return true;
  }
}

export const isReadMethod = (method: string | undefined) => method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

export function isReadOnlyRequest(method: string | undefined, handler: object): boolean {
  if (isReadMethod(method)) return true;
  // Same metadata as AllowViewerReadOnlyPost on the template and offset previews.
  return method === 'POST' && Reflect.getMetadata('allowViewerReadOnlyPost', handler) === true;
}

export const readOnlyRefusal = () => new ForbiddenException({
  code: 'F03_READ_ONLY',
  message: 'Bu profilde bu bölüm yalnızca okunabilir.',
});

/**
 * R06b S26 — talimat tercihi (26.12.2026), kesin onay ayrıca alınacak: kurumun yazılı izin kapsamı netleşene kadar kısıtlı profilde
 * müvekkil portalı ve borçlu adres listeleri kapalıdır. Kapı yalnız uygulama ayarına bakar: veritabanı rolü fazla yetkiliyken de, önceden
 * açılmış oturumla da kapalı kalır. Kayda bakmadan döner; aranan kaydın var olup olmadığını söylemez. Tam profilde hiçbir şey değişmez.
 */
@Injectable()
export class F03ClosedSectionGuard implements CanActivate {
  canActivate(): boolean {
    refuseClosedSection();
    return true;
  }
}

/**
 * Çağrıldığı yerler: F03ClosedSectionGuard; borçlu listesi ile dışa aktarmasının şehir süzgeci (toplu çıktı adres taşımaz, süzgeç de
 * kimin hangi şehirde olduğunu söylemez).
 */
export function refuseClosedSection(): void {
  if (limited) throw new ForbiddenException({ code: 'F03_SECTION_CLOSED', message: 'Bu profilde bu bölüm kapalı.' });
}

// Attach only to controllers backed by SELECT-only relations.
// Existing authentication, office, case and role guards still run independently.
@Injectable()
export class F03ReadGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (!limited) return true;
    const method = context.switchToHttp().getRequest<{ method?: string }>().method;
    if (isReadOnlyRequest(method, context.getHandler())) return true;
    throw readOnlyRefusal();
  }
}
