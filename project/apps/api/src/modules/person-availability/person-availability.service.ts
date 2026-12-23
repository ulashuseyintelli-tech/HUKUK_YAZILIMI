import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { limited } from "../../common/f03-boundary";
import { turkeyCalendarDate } from "../../common/turkey-calendar";
import type { PersonAvailability, PersonAvailabilityContract } from "./person-availability.contract";

type LockedCard = { userId: string; isActive: boolean; officeId: string | null };
type Account = { id: string; isActive: boolean };
type CardLinks = { id: string; hasLawyer: boolean; hasStaff: boolean; onLeave: boolean };

/**
 * Çağrıldığı yer: getAvailability, yalnız F03 kısıtlı profilinde. O profilde izin takibi kapalıdır ve veritabanı rolü
 * PersonAbsence tablosunu okuyamaz. Tabloya gidilmez, kimse izinli sayılmaz. Kart bağı denetimi aynıdır.
 */
const linksWithoutLeave = (tx: Prisma.TransactionClient, tenantId: string, candidates: Prisma.Sql) => tx.$queryRaw<CardLinks[]>`
  SELECT u."id", l."id" IS NOT NULL AS "hasLawyer", s."id" IS NOT NULL AS "hasStaff", false AS "onLeave"
  FROM "User" u
  LEFT JOIN "Lawyer" l ON l."userId" = u."id"
  LEFT JOIN "StaffMember" s ON s."userId" = u."id"
  WHERE u."tenantId" = ${tenantId} AND u."id" IN (${candidates})`;

@Injectable()
export class PersonAvailabilityService implements PersonAvailabilityContract {
  /**
   * Cagrildigi yerler:
   * - TaskAssignmentService.lockPeopleInTx() -> TaskService.create/update/review ve assignInTx
   * - DebtorCrossCaseNotificationTaskLinkService.createTaskForNotification() -> D6 bildirimi alıcısı
   *
   * Kart ve hesap kilitleri çağıranın işlemi boyunca tutulur. Tüm adaylar aynı
   * çağrıda kilitlenir. Dosya kapsamı ve atama yetkisi çağıranın sorumluluğudur.
   */
  async getAvailability(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userIds: string[],
    at: Date,
  ): Promise<Map<string, PersonAvailability>> {
    const result = new Map<string, PersonAvailability>();
    if (userIds.length === 0) return result;

    const day = turkeyCalendarDate(at);
    const ids = [...new Set(userIds)].sort();
    const candidates = Prisma.join(ids);
    const lawyers = await tx.$queryRaw<LockedCard[]>`
      SELECT "userId", "isActive", "officeId" FROM "Lawyer"
      WHERE "tenantId" = ${tenantId} AND "userId" IN (${candidates})
      ORDER BY "id" FOR UPDATE`;
    const staff = await tx.$queryRaw<LockedCard[]>`
      SELECT "userId", "isActive", "officeId" FROM "StaffMember"
      WHERE "tenantId" = ${tenantId} AND "userId" IN (${candidates})
      ORDER BY "id" FOR UPDATE`;
    const accounts = await tx.$queryRaw<Account[]>`
      SELECT "id", "isActive" FROM "User"
      WHERE "tenantId" = ${tenantId} AND "id" IN (${candidates})
      ORDER BY "id" FOR UPDATE`;

    // Kartın userId bağı tenant içermiyor. Yabancı ya da kilit beklerken eklenmiş
    // bağı da tespit et, izin bilgisini yalnız aynı kiracıdaki karttan al.
    // startsAt ve endsAt İstanbul takvim günleridir. Dönüş günü izne dahil değildir.
    const links = limited ? await linksWithoutLeave(tx, tenantId, candidates) : await tx.$queryRaw<CardLinks[]>`
      SELECT u."id", l."id" IS NOT NULL AS "hasLawyer", s."id" IS NOT NULL AS "hasStaff",
        EXISTS (
          SELECT 1 FROM "PersonAbsence" a
          WHERE a."tenantId" = u."tenantId" AND a."cancelledAt" IS NULL
            AND a."startsAt" <= d.day AND (a."endsAt" IS NULL OR a."endsAt" > d.day)
            AND ((l."tenantId" = u."tenantId" AND a."lawyerId" = l."id")
              OR (s."tenantId" = u."tenantId" AND a."staffMemberId" = s."id"))
        ) AS "onLeave"
      FROM (
        SELECT "id", "tenantId" FROM "User"
        WHERE "tenantId" = ${tenantId} AND "id" IN (${candidates})
      ) u
      LEFT JOIN "Lawyer" l ON l."userId" = u."id"
      LEFT JOIN "StaffMember" s ON s."userId" = u."id"
      CROSS JOIN (SELECT ${day}::date AS day) d`;

    // officeId bağı tenant ile bileşik değil. Doluysa tekil büro kaydıyla
    // eşleştir. Kart kilitlerinden sonra Office satırı kilidi alınmaz.
    const office = [...lawyers, ...staff].some(card => card.officeId !== null)
      ? await tx.office.findUnique({ where: { tenantId }, select: { id: true } })
      : null;
    const lawyerByUser = new Map(lawyers.map(card => [card.userId, card]));
    const staffByUser = new Map(staff.map(card => [card.userId, card]));
    const accountById = new Map(accounts.map(account => [account.id, account]));
    const linksByUser = new Map(links.map(link => [link.id, link]));
    for (const id of ids) {
      const account = accountById.get(id);
      if (!account) {
        result.set(id, { eligible: false, reason: "NOT_FOUND" });
        continue;
      }

      // J1: kartı olmayan aktif hesap kabul edilir. Bir hesap iki farklı
      // karta bağlıysa kişiyi tahmin etme. Geçersiz bağda izin bilgisi dönme.
      const lawyer = lawyerByUser.get(id);
      const member = staffByUser.get(id);
      const card = lawyer ?? member;
      const link = linksByUser.get(id);
      const eligible = account.isActive && link?.hasLawyer === !!lawyer && link?.hasStaff === !!member
        && !(lawyer && member) && (!card || (card.isActive && (card.officeId === null || card.officeId === office?.id)));
      if (eligible && link.onLeave) result.set(id, { eligible: false, reason: "ON_LEAVE" });
      else result.set(id, { eligible, reason: eligible ? "OK" : "INACTIVE" });
    }
    return result;
  }
}
