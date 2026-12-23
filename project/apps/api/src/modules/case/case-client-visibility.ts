import { Prisma } from "@prisma/client";
import { lockCaseStatus } from "../case-status/pending-financial-close";

/**
 * F09 K16 (owner kararı: A) — dosyayı müvekkil portalında gösterme / gizleme (`Case.showToClient`) yetkisi.
 *
 * Etkin hesap (USER / ADMIN) ve AYNI büroda etkin avukat kartı şarttır; ayrıca:
 *  - kart büronun ortağı / yöneticisidir (PARTNER / MANAGER) ya da
 *  - kart bu dosyanın ekibindedir (stajyer kartı ve stajyer ataması avukat yetkisi sayılmaz).
 * ADMIN hesabı tek başına yetki üretmez. Dosyayı GÖRME şartı ayrı denetlenir (çağıran dosya kapsamını uygular).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.findOneVisible() → GET /cases/:id (`canChangeClientVisibility`: ekran düğmesi)
 * - CaseService.patchFlags() → PATCH /cases/:id, yazma işleminin içinde (lockCaseClientVisibilityActor ile)
 * </remarks>
 */
export async function canChangeCaseClientVisibility(
  db: Pick<Prisma.TransactionClient, "user">,
  tenantId: string,
  caseId: string,
  actorUserId: string | undefined,
): Promise<boolean> {
  if (!actorUserId) return false;
  const actor = await db.user.findFirst({
    where: {
      id: actorUserId,
      tenantId,
      isActive: true,
      role: { in: ["USER", "ADMIN"] },
      lawyer: {
        tenantId,
        isActive: true,
        OR: [
          { lawyerRank: { in: ["PARTNER", "MANAGER"] } },
          { lawyerRank: { in: ["AUTHORIZED", "LAWYER"] }, caseLawyers: { some: { caseId, role: { not: "INTERN" } } } },
        ],
      },
    },
    select: { id: true },
  });
  return actor !== null;
}

/**
 * Yetkiyi taşıyan satırları ve dosyayı işlem boyunca sabitler: eşzamanlı yetki kaldırma ya önce tamamlanır ve görülür ya da
 * bu yazımı bekler. Sıra Lawyer → User → Case → CaseLawyer: hukuki sorumlu değişikliği de dosyayı ekip satırlarından önce
 * kilitler, ters sıra iki işlemi karşılıklı kilitlerdi. Dosya bu büroda yoksa 404.
 */
export async function lockCaseClientVisibilityActor(
  tx: Prisma.TransactionClient,
  tenantId: string,
  caseId: string,
  actorUserId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND "userId" = ${actorUserId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${actorUserId} FOR SHARE`;
  await lockCaseStatus(tx, tenantId, caseId);
  await tx.$queryRaw`
    SELECT cl."id" FROM "CaseLawyer" cl
    JOIN "Lawyer" l ON l."id" = cl."lawyerId"
    WHERE cl."caseId" = ${caseId} AND l."userId" = ${actorUserId}
    FOR SHARE OF cl
  `;
}
