import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import type { Request, Response } from "express";
import { map, Observable } from "rxjs";
import { PrismaService } from "@/prisma/prisma.service";
import { addressRows } from "@/common/f03-read-fields";
import { AddressSelectionWarningCode, effectiveDebtorAddress } from "./address-verification-basis";

/** İndirilen belgenin yanıt başlığı: yalnız uyarı kodları (ad ya da adres taşımaz). */
export const ADDRESS_WARNING_HEADER = "X-Adres-Uyari";

/** Dosyanın etkin borçlularından adres uyarısı olanlar; kural effectiveDebtorAddress'tedir. */
export async function caseAddressWarnings(
  prisma: Pick<PrismaService, "caseDebtor">,
  caseId: string,
  tenantId: string,
): Promise<{ code: AddressSelectionWarningCode; message: string }[]> {
  const rows = await prisma.caseDebtor.findMany({
    where: { caseId, case: { tenantId }, lifecycleStatus: "ACTIVE" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { debtor: { include: { debtorAddresses: addressRows(true) } }, selectedAddress: addressRows(true) },
  });
  return rows.flatMap((row) => {
    const { warning } = effectiveDebtorAddress(row, row.debtor.debtorAddresses);
    return warning ? [{ code: warning.code, message: `${row.debtor.name}: ${warning.message}` }] : [];
  });
}

/**
 * Dosyadan (`:caseId`) belge ya da UYAP XML'i üreten uçlar: elverişsiz ya da borçlununki sayılmayan adres sessizce kullanılmaz
 * (FINAL R04 ADR-3). JSON yanıta `addressWarnings`, her yanıta kod başlığı eklenir; uyarı yoksa yanıt değişmez.
 */
@Injectable()
export class AddressWarningInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const request = context.switchToHttp().getRequest<Request & { user?: { tenantId?: string } }>();
    const { caseId } = request.params;
    const tenantId = request.user?.tenantId;
    const warnings = caseId && tenantId ? await caseAddressWarnings(this.prisma, caseId, tenantId) : [];
    if (!warnings.length) return next.handle();

    // Belge uçları yanıtı kendileri gönderir; başlık işleyiciden önce konur.
    context.switchToHttp().getResponse<Response>().setHeader(ADDRESS_WARNING_HEADER, [...new Set(warnings.map((warning) => warning.code))].join(","));
    const addressWarnings = warnings.map((warning) => warning.message);
    return next.handle().pipe(map((body) => (body && typeof body === "object" && !Array.isArray(body) ? { ...body, addressWarnings } : body)));
  }
}
