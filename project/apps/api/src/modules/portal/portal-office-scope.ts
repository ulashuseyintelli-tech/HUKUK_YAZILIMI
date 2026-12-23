import { ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { clientCaseObjectScope } from "../client/client-object-scope";

/**
 * F09 R03 K11 (= K-EK-19) — portalın BÜRO tarafı için tek müvekkil / dosya erişim kuralı.
 *
 * Mesaj okuma, mesaj yazma, okundu ve belge (bekleyen liste + karar) aynı kuraldan geçer:
 *
 *  1. Müvekkilin dosyası varsa kullanıcı o dosyalardan en az birinde görevli olmalıdır (K16, `clientCaseObjectScope`:
 *     dosyanın avukatı ∪ görme yetkili dosya personeli; ADMIN / unvan / dosyayı açan istisnası yoktur). Bir dosyaya
 *     bağlı mesaj ya da belge için kullanıcı O dosyada görevli olmalıdır.
 *
 *  2. Müvekkilin hiç dosyası yoksa (portal hesabı açılmış, dosya henüz açılmamış) mesajı portal erişimini yöneten yetkili
 *     okur ve okundu yapar: portal hesabı açma / kapatma ile AYNI yüklem (`OfficeApprovalService.isApproverEligible` =
 *     PARTNER ya da büro işlemi onay yetkili avukat). Böylece mesaj sahipsiz kalmaz. Yazma bu istisnaya girmez: büro
 *     mesajı ve belge kararı her zaman dosya kapsamı ister; dosya açılana kadar kimseye açık değildir ve yetkili açık
 *     neden (409 `PORTAL_CLIENT_CASE_REQUIRED`) görür. Dosya açılınca istisna kendiliğinden biter, 1. madde uygulanır.
 *     Yalnız eski `Case.clientId` alanıyla bağlı müvekkil dosyasız SAYILMAZ, istisna uygulanmaz. Eski bağ kimseye erişim de
 *     vermez (CLIENT-OBJECT-SCOPE-1B-SA01): o dosyanın görevlisi dahil herkes 404 alır; CaseClient satırı oluşunca 1. madde işler.
 *
 *  3. Kapsam dışı istek, bulunmayan kayıtla aynı yanıtı alır (404) ve hiçbir satır yazmaz. Salt okuyucu, pasif ya da
 *     başka büronun kullanıcısı hiçbir kayda bakılmadan reddedilir (403 `CLIENT_READ_DENIED`).
 *
 * Belge İÇERİĞİ (`getDocumentForOfficeReview`) 2. maddedeki istisnaya girmez: yalnız 1. madde geçerlidir.
 */
export interface PortalOfficeAccess {
  /** Müvekkilin büroda en az bir dosyası var mı; `false` ise erişim 2. maddeden gelir (yalnız okuma + okundu). */
  hasCase: boolean;
  /** Kullanıcının bu müvekkilde görevli olduğu dosyalar. */
  caseIds: string[];
}

export const PORTAL_CLIENT_CASE_REQUIRED = "PORTAL_CLIENT_CASE_REQUIRED";

type PortalScopeDb = Pick<Prisma.TransactionClient, "user" | "client">;

/**
 * Süzgece uyan müvekkillerden kullanıcının erişebildikleri. Portal yetkilisi yüklemi yalnız dosyasız müvekkil varsa sorulur.
 * Yazma denetiminde işlem istemcisi verilir (denetim ile yazım aynı işlemde kalır).
 */
export async function readPortalOfficeAccess(
  db: PortalScopeDb,
  tenantId: string,
  actorUserId: string,
  clients: Prisma.ClientWhereInput,
  isPortalAuthority: () => Promise<boolean>,
): Promise<Map<string, PortalOfficeAccess>> {
  const caseScope = await clientCaseObjectScope(db, tenantId, actorUserId);
  const rows = await db.client.findMany({
    where: { AND: [clients], tenantId, OR: [{ caseClients: { some: { case: caseScope } } }, { caseClients: { none: {} }, cases: { none: {} } }] },
    select: {
      id: true,
      _count: { select: { caseClients: true } },
      caseClients: { where: { case: caseScope }, select: { caseId: true } },
    },
  });
  const access = new Map<string, PortalOfficeAccess>();
  const withoutCase: string[] = [];
  for (const row of rows) {
    if (row._count.caseClients === 0) withoutCase.push(row.id);
    else if (row.caseClients.length > 0) access.set(row.id, { hasCase: true, caseIds: row.caseClients.map(link => link.caseId) });
  }
  if (withoutCase.length > 0 && (await isPortalAuthority())) {
    for (const id of withoutCase) access.set(id, { hasCase: false, caseIds: [] });
  }
  return access;
}

/** Tek müvekkil: erişim yoksa bulunmayan müvekkille aynı 404. */
export async function requirePortalOfficeAccess(
  db: PortalScopeDb,
  tenantId: string,
  actorUserId: string,
  clientId: string,
  isPortalAuthority: () => Promise<boolean>,
): Promise<PortalOfficeAccess> {
  // Prisma tanımsız süzgeci düşürür; boş / metin olmayan kimlik hiçbir müvekkille eşleşmemelidir.
  const id = typeof clientId === "string" ? clientId : "";
  const access = (await readPortalOfficeAccess(db, tenantId, actorUserId, { id }, isPortalAuthority)).get(id);
  if (!access) throw new NotFoundException("Müvekkil bulunamadı");
  return access;
}

/** Mesaj sorgularının satır süzgeci: dosyasız satır ∪ kullanıcının görevli olduğu dosyaların satırları. */
export function portalRowScope(access: PortalOfficeAccess): Prisma.PortalMessageWhereInput {
  return access.hasCase ? { OR: [{ caseId: null }, { caseId: { in: access.caseIds } }] } : {};
}

/** `portalRowScope` ile aynı kural, okunmuş tek satır için. */
export function isPortalRowVisible(access: PortalOfficeAccess, caseId: string | null): boolean {
  return !access.hasCase || caseId === null || access.caseIds.includes(caseId);
}

/** Yazma dosya kapsamı ister: dosyasız müvekkilde yetkili okuyabilir ama yazamaz (2. madde). */
export function assertPortalClientHasCase(access: PortalOfficeAccess, whatToDo: string): void {
  if (!access.hasCase) {
    throw new ConflictException({
      code: PORTAL_CLIENT_CASE_REQUIRED,
      message: `Müvekkilin bağlı olduğu bir dosya yok. ${whatToDo} için önce bu müvekkille dosya açılmalıdır.`,
    });
  }
}
