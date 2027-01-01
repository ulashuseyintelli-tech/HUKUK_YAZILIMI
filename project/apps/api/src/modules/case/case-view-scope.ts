import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";

/**
 * F02 P3-D1 (owner kararı 07.11.2026; OFP-09 ikinci dilimi / E-2): dosya LİSTE + DETAY görünüm kapsamı
 * (GET /cases data + meta.total + sayfalama birlikte daralır; GET /cases/:id kapsam dışında 404).
 *
 * Etkinleştirme bayrağı — depodaki env-bayrak konvansiyonu; varsayılan KAPALI: liste ve detay bugünkü gibi büro genelidir.
 * Canlıda açılması ayrı yayın kararıdır (önce büro geneli erişimi gerekenlere `office.cases.view_all` izni kişi kartından
 * tanımlanır; ADMIN/PARTNER'a otomatik grant YOK). Görev ve masraf bayraklarından AYRI bayrak → kademeli etkinleştirme.
 */
export const CASE_VIEW_SCOPE_FLAG = "OFFICE_CASE_VIEW_SCOPE_ENABLED";

/** Büro geneli dosya görünümü — görev / masraf anahtarlarından AYRI (owner: "ayrı office.cases.view_all"). */
export const CASE_VIEW_ALL_KEY = "office.cases.view_all" as const;

export type CaseViewResolution = "ALLOW" | "DENY" | "NONE";

export function isCaseViewScopeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CASE_VIEW_SCOPE_FLAG]?.toLowerCase() === "true";
}

/**
 * Varsayılan kapsam (view_all ALLOW yokken; DENY de buraya düşer — DENY yalnız büro geneli genişlemeyi engeller):
 *  - aktör dosyanın AKTİF Dosya Sorumlusu (Case.responsibleLawyer / responsibleStaff; ilişki satırı aranmaz — owner kararı);
 *  - aktör dosyayı OLUŞTURAN (Case.createdBy; NULL createdById hiçbir aktörle eşleşmez);
 *  - aktör dosyada CaseLawyer ya da CaseStaff(canView) (K16 "dosya bağı"; görev kapsamıyla aynı dal).
 * Kimlik eşlemesi mevcut ortak kuraldır: aktif kart + kartın hesabı aktör + hesap aktif + aynı büro (task-view-scope).
 * Rol (ADMIN/PARTNER), rütbe, ReportingLine ve müvekkil ilişkisi kapsam ÜRETMEZ. Kapsam yalnız DARALTIR; büro sınırı
 * çağıranın `where.tenantId`'sinde ayrıca korunur.
 */
export function caseViewScopeWhere(tenantId: string, actorUserId: string): Prisma.CaseWhereInput {
  const activeAccount = { id: actorUserId, tenantId, isActive: true };
  return {
    OR: [
      { responsibleLawyer: { tenantId, isActive: true, user: activeAccount } },
      { responsibleStaff: { tenantId, isActive: true, user: activeAccount } },
      { createdBy: activeAccount },
      { lawyers: { some: { lawyer: { tenantId, isActive: true, user: activeAccount } } } },
      { staff: { some: { canView: true, staffMember: { tenantId, isActive: true, user: activeAccount } } } },
    ],
  };
}

/** ALLOW (DENY yoksa) → büro geneli (kapsam YOK → null). DENY ya da NONE → varsayılan kapsam. */
export function caseViewWhereFor(resolution: CaseViewResolution, tenantId: string, actorUserId: string): Prisma.CaseWhereInput | null {
  return resolution === "ALLOW" ? null : caseViewScopeWhere(tenantId, actorUserId);
}

/** `WorkScopePermissionService.resolve` sözleşmesinin burada kullanılan kısmı (modül bağımlılığı doğurmamak için yapısal tip). */
export interface CaseViewScopeResolver {
  resolve(db: unknown, tenantId: string, userId: string, permissionKey: string): Promise<CaseViewResolution>;
}
export const CASE_VIEW_SCOPE_UNRESOLVED = { code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" } as const;

/**
 * Dosya kimliği alan mali uçların ORTAK ilk sorusu: bu dosya kişiye görünüyor mu? Mali izinden ÖNCE sorulur; görünmeyen, başka
 * bürodaki ve olmayan dosya aynı 404'ü alır. Mali izin önce sorulsaydı "izniniz yok" yanıtı dosyanın var olduğunu söylerdi.
 * Yeni kural değildir (bkz. `caseViewScopeWhere`). Bayrak kapalı → dosya bütün büroya açıktır: sorgu yok, geçer. Bayrak açık +
 * aktör / çözücü yok → 403 (kapalı-hata).
 *
 * <remarks>Çağrıldığı yerler: CaseViewScopeService.assertCaseVisible, ClientFinanceScopeGuard (`case` türü), assertExpenseCaseKnown</remarks>
 */
export async function assertCaseInViewScope(
  db: Prisma.TransactionClient | undefined, resolver: CaseViewScopeResolver | undefined, tenantId: string, actorUserId: string | null | undefined,
  caseId: unknown, notFoundMessage = "Dosya bulunamadı",
): Promise<void> {
  if (!isCaseViewScopeEnabled()) return;
  if (!db || !resolver || typeof tenantId !== "string" || !tenantId || typeof actorUserId !== "string" || !actorUserId) throw new ForbiddenException(CASE_VIEW_SCOPE_UNRESOLVED);
  const scope = caseViewWhereFor(await resolver.resolve(db, tenantId, actorUserId, CASE_VIEW_ALL_KEY), tenantId, actorUserId);
  const found = typeof caseId === "string" && caseId
    ? await db.case.findFirst({ where: { id: caseId, tenantId, ...(scope ? { AND: [scope] } : {}) }, select: { id: true } })
    : null;
  if (!found) throw new NotFoundException(notFoundMessage);
}
