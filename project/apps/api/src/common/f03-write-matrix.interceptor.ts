import { CallHandler, ExecutionContext, Injectable, Module, NestInterceptor } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { APP_INTERCEPTOR } from '@nestjs/core';
import type { Observable } from 'rxjs';
import { limited } from './f03-boundary';
import { isReadOnlyRequest, readOnlyRefusal } from './f03-read.guard';
import { F03_WRITE_ROUTES } from './f03-write-matrix';

const segments = (path: unknown) => String(path ?? '').split('/').filter(Boolean);
const paths = (target: object): unknown[] => [Reflect.getMetadata(PATH_METADATA, target)].flat();

/**
 * İsteğin matris anahtarları. İstek adresinden değil dekoratörlerdeki yoldan kurulur: adresteki kimlik, büyük / küçük harf ya da
 * sondaki eğik çizgi kararı değiştiremez. Birden çok yol taşıyan işleyicide her yol ayrı anahtardır.
 */
function routeKeys(method: string | undefined, context: ExecutionContext): string[] {
  return paths(context.getClass()).flatMap((prefix) =>
    paths(context.getHandler()).map((path) => `${method} /${[...segments(prefix), ...segments(path)].join('/')}`));
}

/**
 * K-EK-12 — kısıtlı profilde varsayılan ret: belgeli matriste (`F03_WRITE_ROUTES`) olmayan her yazma ucu 403 F03_READ_ONLY
 * döner. Profil kapalıyken hiçbir şey yapmaz.
 *
 * Koruma (guard) değil ara katman olmasının nedeni sıradır: ara katman bütün korumalardan SONRA çalışır. Kimliksiz istek önce
 * 401 alır, kapsam ve rol korumaları aynen işler; doğrulama, dosya yükleme ve işleyici ise ret verildiğinde hiç çalışmaz.
 * Veritabanı rolü ayrı ve asıl sınırdır; bu katman onun yerine geçmez.
 */
@Injectable()
export class F03WriteMatrixInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (limited && context.getType() === 'http') {
      const method = context.switchToHttp().getRequest<{ method?: string }>().method;
      const allowed = isReadOnlyRequest(method, context.getHandler())
        || routeKeys(method, context).every((key) => key in F03_WRITE_ROUTES);
      if (!allowed) throw readOnlyRefusal();
    }
    return next.handle();
  }
}

@Module({ providers: [{ provide: APP_INTERCEPTOR, useClass: F03WriteMatrixInterceptor }] })
export class F03ProfileModule {}
