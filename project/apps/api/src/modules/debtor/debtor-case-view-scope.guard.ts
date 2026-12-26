import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException, Optional, SetMetadata, UseGuards } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { isAdvanceActor } from "../case-balance/balance-ledger-owner";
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

/**
 * Aktörün görebildiği ve yazabildiği borçlu ana kaydı (kural aşağıda; FINAL R04 8-A ile okuma da aynı kuraldadır).
 * `visibleCase` = CaseViewScopeService.caseRowFilter sonucu; yok = kapsam bayrağı kapalı → büronun bütün borçluları, ek sorgu yok.
 *
 * R06b S25 — talimat tercihi (26.12.2026), kesin onay ayrıca alınacak: dosyasız borçluyu yalnız kaydı açan kullanıcı ile yetkili yönetici
 * (ADMIN hesap rolü VE büroda ortak / yönetici konumu) görür. Kaydı açan, DEBTOR_CREATE denetim izinden okunur; izi olmayan eski ya da
 * aktarılmış kayıt yalnız yetkili yöneticiye açıktır. Büro geneli dosya görme izni dosyasız borçluyu AÇMAZ.
 */
export async function debtorScopeWhere(
  db: Prisma.TransactionClient, tenantId: string, actorUserId: string | null | undefined, visibleCase: Prisma.CaseWhereInput | undefined,
): Promise<Prisma.DebtorWhereInput> {
  if (!visibleCase) return { tenantId };
  const linked: Prisma.DebtorWhereInput = { caseDebtors: { some: { case: visibleCase } } };
  if (!actorUserId) return { tenantId, ...linked };
  if (await isAuthorizedManager(db, tenantId, actorUserId)) return { tenantId, OR: [linked, { caseDebtors: { none: {} } }] };
  // Yalnız hâlâ dosyasız olan kayıtlar taranır; dosyaya bağlanan borçluda dosya kuralı geçerlidir.
  const own = await db.$queryRaw<Array<{ id: string }>>`
    SELECT d."id" FROM "Debtor" d
    WHERE d."tenantId" = ${tenantId}
      AND NOT EXISTS (SELECT 1 FROM "CaseDebtor" cd WHERE cd."debtorId" = d."id")
      AND EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."tenantId" = d."tenantId" AND a."entityType" = 'DEBTOR' AND a."entityId" = d."id"
                    AND a."action" = 'DEBTOR_CREATE' AND a."userId" = ${actorUserId})`;
  return { tenantId, OR: [linked, { caseDebtors: { none: {} }, id: { in: own.map((row) => row.id) } }] };
}

/** Yetkili yönetici: ADMIN hesap rolü tek başına, ortak / yönetici konumu tek başına yetmez. */
async function isAuthorizedManager(db: Prisma.TransactionClient, tenantId: string, userId: string): Promise<boolean> {
  return (await db.user.count({ where: { id: userId, tenantId, role: "ADMIN" } })) > 0 && isAdvanceActor(db, tenantId, userId);
}

/**
 * K-EK-09 (owner 23.12.2026: "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı") — borçlu ana kaydı ve adresine YAZAN uçların kapısı.
 * Borçlunun tek bir dosyası yoktur; kural: borçlu aktörün bürosunda VE
 *  - dosyalarından en az biri aktöre görünür (görünürlük kuralı CaseViewScopeService'tedir; burada yeni kural yoktur), YA DA
 *  - hiçbir dosyaya bağlı değildir ve kaydı aktör açmıştır (dosya açma sihirbazı borçluyu dosyadan önce açar ve düzeltir) ya da aktör
 *    yetkili yöneticidir (R06b S25).
 * Yalnız görünmeyen dosyalara bağlı borçlu = var olmayan borçlu = aynı 404. FINAL R04 8-A (owner 24.12.2026): borçlu / adres kimliğiyle
 * OKUYAN uçlar da bu kapıyı taşır; liste, sayaç ve dışa aktarma aynı kuralı satır süzgeci olarak kullanır (`debtorScopeWhere`).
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
    const writable = await debtorScopeWhere(this.prisma, tenantId, req.user?.id, visibleCase);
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
