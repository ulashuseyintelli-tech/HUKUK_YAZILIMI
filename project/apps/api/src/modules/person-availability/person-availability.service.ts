import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { PersonAvailability, PersonAvailabilityContract } from "./person-availability.contract";

type LockedCard = { userId: string; isActive: boolean; officeId: string | null };
type Account = { id: string; isActive: boolean };
type CardLinks = { id: string; hasLawyer: boolean; hasStaff: boolean };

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

    // Kartların userId FK'leri tenant içermiyor. Yeni bağ FK kilidinde bekler;
    // User kilidinden önce tamamlanmış veya yabancı bağlantıyı kartsız hesap
    // sanmamak için yalnız bağların varlığını yeni bir sorguda karşılaştır.
    const links = await tx.$queryRaw<CardLinks[]>`
      SELECT u."id",
        EXISTS (SELECT 1 FROM "Lawyer" WHERE "userId" = u."id") AS "hasLawyer",
        EXISTS (SELECT 1 FROM "StaffMember" WHERE "userId" = u."id") AS "hasStaff"
      FROM "User" u
      WHERE u."tenantId" = ${tenantId} AND u."id" IN (${candidates})`;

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
      // karta bağlıysa kişiyi tahmin etme. İzin dönemi aynı imzayla eklenecek.
      const lawyer = lawyerByUser.get(id);
      const member = staffByUser.get(id);
      const card = lawyer ?? member;
      const link = linksByUser.get(id);
      const eligible = account.isActive && link?.hasLawyer === !!lawyer && link?.hasStaff === !!member
        && !(lawyer && member) && (!card || (card.isActive && (card.officeId === null || card.officeId === office?.id)));
      result.set(id, { eligible, reason: eligible ? "OK" : "INACTIVE" });
    }
    return result;
  }
}
