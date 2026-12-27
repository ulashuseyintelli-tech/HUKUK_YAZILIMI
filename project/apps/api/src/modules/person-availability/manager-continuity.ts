import { ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { assertNotFinanceManagerAccount } from "../work-scope-permission/second-finance-approver";

type Loss = "CLOSE_ACCOUNT" | "DEMOTE_PARTNER" | "STAFF_LINK";

/**
 * Çağrıldığı yerler: LawyerService.update/delete, StaffService.remove, AccountCardLinkService.link.
 * Birleşik sayaç için azaltan yollar aynı tenant satırında, kişi kilitlerinden önce sıralanır.
 * NO KEY UPDATE başka tablolardaki olağan FK kontrollerini (KEY SHARE) bekletmez.
 * Sayım ayrı sorgudadır. READ COMMITTED, beklenen önceki işlemin sonucunu böyle görür.
 */
export async function lockManagerScopeInTx(tx: Prisma.TransactionClient, tenantId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId} FOR NO KEY UPDATE`;
}

/**
 * Çağrıldığı yerler: LawyerService.update/delete, StaffService.remove, AccountCardLinkService.link.
 * Çağıran kapsamı ve hedefi kilitler, geçerli hesap bağını doğrular. ADMIN için hesap yönetimi
 * ve F01 büro yazımı ayrı korunur. Personel kartı F01 yazımını düşürür. H2 ve B3 yetkisi
 * taşıyan bağlı PARTNER'ı ADMIN rolü, MANAGER veya onay delegesi ikame edemez.
 */
export async function assertManagerContinuityInTx(
  tx: Prisma.TransactionClient, tenantId: string, userId: string, loss: Loss,
): Promise<void> {
  // Owner kararı 27.12.2026, soru 51 (B): hesabı kapatmak mali yetki sahibinin hakkını düşürürdü; bütün kapatma yolları buradan geçer.
  if (loss === "CLOSE_ACCOUNT") await assertNotFinanceManagerAccount(tx, tenantId, userId);
  // Eski bir pasif karta bağlı aktif hesabın ADMIN veya PARTNER yetkisi sürebilir.
  // Hedefi koru. Başkasının yerine geçecek kartın ise etkin olması zorunlu.
  const managers = await tx.$queryRaw<Array<{
    id: string; admin: boolean; officeAdmin: boolean; partner: boolean; officePartner: boolean;
  }>>`
    SELECT u."id", u."role" = 'ADMIN' AS admin,
      (u."role" = 'ADMIN' AND s."id" IS NULL) AS "officeAdmin",
      (l."lawyerRank" = 'PARTNER' AND s."id" IS NULL AND u."role" <> 'VIEWER') IS TRUE AS partner,
      (l."lawyerRank" = 'PARTNER' AND s."id" IS NULL AND u."role" <> 'VIEWER'
        AND (l."officeId" IS NOT NULL OR u."role" = 'ADMIN')) IS TRUE AS "officePartner"
    FROM "User" u
    LEFT JOIN "Lawyer" l ON l."userId" = u."id"
    LEFT JOIN "StaffMember" s ON s."userId" = u."id"
    LEFT JOIN "Office" o ON o."tenantId" = u."tenantId"
    WHERE u."tenantId" = ${tenantId} AND u."isActive" AND NULLIF(u."passwordHash", '') IS NOT NULL
      AND (u."role" = 'ADMIN' OR l."lawyerRank" = 'PARTNER')
      AND (l."id" IS NULL OR ((l."isActive" OR u."id" = ${userId}) AND l."tenantId" = u."tenantId"
        AND (l."officeId" IS NULL OR l."officeId" = o."id")))
      AND (s."id" IS NULL OR ((s."isActive" OR u."id" = ${userId}) AND s."tenantId" = u."tenantId"
        AND (s."officeId" IS NULL OR s."officeId" = o."id")))`;
  const last = (kind: "admin" | "officeAdmin" | "partner" | "officePartner") =>
    managers.some(row => row.id === userId && row[kind]) &&
    !managers.some(row => row.id !== userId && row[kind]);
  if ((loss === "CLOSE_ACCOUNT" && last("admin")) || (loss !== "DEMOTE_PARTNER" && last("officeAdmin"))) {
    throw new ConflictException({
      code: "LAST_ACTIVE_ADMIN",
      message: "Büronun son etkin yöneticisi korunmalıdır. Önce başka bir yönetici hesabını etkinleştirin.",
    });
  }
  if (loss !== "STAFF_LINK" && (last("partner") || last("officePartner"))) {
    throw new ConflictException({
      code: "LAST_ACTIVE_PARTNER",
      message: "Büronun son etkin ortak avukatı korunmalıdır. Önce başka bir ortak avukatın erişimini sağlayın.",
    });
  }
}

/** Çağrıldığı yerler: LawyerService.update/delete, StaffService.remove. */
export async function assertCardOfficeInTx(
  tx: Prisma.TransactionClient, tenantId: string, officeId: string | null,
) {
  if (officeId == null) return;
  const office = await tx.office.findUnique({ where: { tenantId }, select: { id: true } });
  if (office?.id !== officeId) throw new NotFoundException("Kart bulunamadı.");
}
