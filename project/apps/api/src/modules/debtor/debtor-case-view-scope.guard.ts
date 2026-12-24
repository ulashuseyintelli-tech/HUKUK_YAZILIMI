import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException, Optional, SetMetadata, UseGuards } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { isCaseViewScopeEnabled } from "../case/case-view-scope";
import { CaseViewScopeService } from "../case/case-view-scope.service";

/** Kapının baktığı kayıt: borçlu ana kaydı ya da borçlunun adresi. */
export type DebtorScopedRecord = "debtor" | "address";
export type DebtorCaseViewScopeMeta = { record: DebtorScopedRecord; param: string };
export const DEBTOR_CASE_VIEW_SCOPE = "kek09:debtorCaseViewScope";

/** Kapsam dışı kayıt, var olmayan kayıtla aynı yanıtı alır: DebtorService / AddressService "bulunamadı" iletileri. */
export const DEBTOR_RECORD_NOT_FOUND: Readonly<Record<DebtorScopedRecord, string>> = {
  debtor: "Borçlu bulunamadı",
  address: "Adres bulunamadı",
};

/** Aktörün görebildiği ve yazabildiği borçlu ana kaydı (kural aşağıda; FINAL R04 8-A ile okuma da aynı kuraldadır). `visibleCase` = CaseViewScopeService.caseRowFilter sonucu. */
export function writableDebtorWhere(tenantId: string, visibleCase: Prisma.CaseWhereInput | undefined): Prisma.DebtorWhereInput {
  return { tenantId, OR: [{ caseDebtors: { none: {} } }, { caseDebtors: { some: { case: visibleCase } } }] };
}

/**
 * K-EK-09 (owner 23.12.2026: "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı") — borçlu ana kaydı ve adresine YAZAN uçların kapısı.
 * Borçlunun tek bir dosyası yoktur; kural: borçlu aktörün bürosunda VE
 *  - dosyalarından en az biri aktöre görünür (görünürlük kuralı CaseViewScopeService'tedir; burada yeni kural yoktur), YA DA
 *  - hiçbir dosyaya bağlı değildir (büro ana kaydı: dosya açma sihirbazı borçluyu dosyadan önce açar ve düzeltir).
 * Yalnız görünmeyen dosyalara bağlı borçlu = var olmayan borçlu = aynı 404. FINAL R04 8-A (owner 24.12.2026): borçlu / adres kimliğiyle
 * OKUYAN uçlar da bu kapıyı taşır; liste, sayaç ve dışa aktarma aynı kuralı satır süzgeci olarak kullanır (`writableDebtorWhere`).
 *
 * Yöntem düzeyinde kullanılır; sınıf düzeyindeki kimlik / VIEWER kapılarından SONRA, handler'dan ÖNCE çalışır; işlem yetkileri ayrıca sürer.
 * Bayrak kapalı → sorgu yok, geçer. Bayrak açık + servis ya da kayıt türü yok → 403 (fail-closed).
 */
@Injectable()
export class DebtorCaseViewScopeGuard implements CanActivate {
  constructor(
    @Optional() private readonly scope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!isCaseViewScopeEnabled()) return true;
    const meta = this.reflector?.get<DebtorCaseViewScopeMeta>(DEBTOR_CASE_VIEW_SCOPE, context.getHandler());
    if (!this.scope || !this.prisma || !meta || !DEBTOR_RECORD_NOT_FOUND[meta.record]) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const req = context.switchToHttp().getRequest();
    const tenantId = req.user?.tenantId;
    const id = req.params?.[meta.param];
    const visibleCase = await this.scope.caseRowFilter(tenantId, req.user?.id); // aktör / kiracı yoksa 403
    const writable = writableDebtorWhere(tenantId, visibleCase);
    const found =
      typeof id !== "string" || !id
        ? 0
        : meta.record === "address"
          ? await this.prisma.debtorAddress.count({ where: { id, debtor: writable } })
          : await this.prisma.debtor.count({ where: { id, ...writable } });
    if (found === 0) throw new NotFoundException(DEBTOR_RECORD_NOT_FOUND[meta.record]);
    return true;
  }
}

/** Ör. `@DebtorCaseViewScoped("id")`, `@DebtorCaseViewScoped("addressId", "address")`. Yöntemdeki öbür kapıların ALTINA yazılır (önce çalışır). */
export function DebtorCaseViewScoped(param: string, record: DebtorScopedRecord = "debtor") {
  const meta: DebtorCaseViewScopeMeta = { record, param };
  return applyDecorators(SetMetadata(DEBTOR_CASE_VIEW_SCOPE, meta), UseGuards(DebtorCaseViewScopeGuard));
}
