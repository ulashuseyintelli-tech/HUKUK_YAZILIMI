import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import { map, Observable } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service';
import { findIlamRecordWarning, ILAMSIZ_WITH_ILAM_RECORD } from './case-output-boundary';

/** Takip yolu uyarısının yanıt başlığı: yalnız ASCII kodlar. */
export const PATH_WARNING_HEADER = 'X-Takip-Yolu-Uyari';

/**
 * Dosyadan (`:caseId`) takip talebi, ödeme emri ya da UYAP XML'i üreten uçlar: ilamsız yol açıkça seçilmiş ama dosyada ilam
 * kaydı varsa her yanıta kod başlığı, JSON yanıta `pathWarnings` eklenir. İcra emri ilam bilgisini zaten basar; uyarılmaz.
 */
@Injectable()
export class PathWarningInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const request = context.switchToHttp().getRequest<Request & { user?: { tenantId?: string } }>();
    const warning = request.query.type === 'icra-emri' ? null : await findIlamRecordWarning(this.prisma, request.params.caseId, request.user?.tenantId);
    if (!warning) return next.handle();

    // Belge uçları yanıtı kendileri gönderir; başlık işleyiciden önce konur.
    context.switchToHttp().getResponse<Response>().setHeader(PATH_WARNING_HEADER, ILAMSIZ_WITH_ILAM_RECORD);
    return next.handle().pipe(map((body) => (body && typeof body === 'object' && !Array.isArray(body) ? { ...body, pathWarnings: [warning] } : body)));
  }
}
