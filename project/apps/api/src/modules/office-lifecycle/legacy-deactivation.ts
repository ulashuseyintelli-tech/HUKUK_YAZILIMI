import { ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { assertNotOffboardingInTx, departureCardWhere, type Person } from "./access-state";

/**
 * Çağrıldığı yerler: LawyerService.delete, StaffService.remove.
 * Kart ve bağlı hesap kilitlidir. Yeni atama aynı kişi kilitlerini bekler.
 * #3071 yalnız hukuki sorumlulukları devreder. Diğer işlerde erişim dahi kapatılmaz.
 */
export async function assertLegacyWorkClearedInTx(tx: Prisma.TransactionClient, person: Person) {
  const { tenantId, cardType, cardId, userId } = person;
  const where = departureCardWhere(person);
  const valid = cardType === "LAWYER"
    ? await tx.lawyer.findFirst({ where, select: { id: true } })
    : await tx.staffMember.findFirst({ where, select: { id: true } });
  if (!valid) throw new NotFoundException("Kişi bulunamadı.");
  const operation = await tx.case.findFirst({
    where: { tenantId, ...(cardType === "LAWYER" ? { responsibleLawyerId: cardId } : { responsibleStaffId: cardId }) },
    select: { id: true },
  });
  const task = userId && await tx.task.findFirst({
    where: { tenantId, assigneeId: userId, status: { in: ["PENDING", "IN_PROGRESS"] } },
    select: { id: true },
  });
  if (operation || task) {
    throw new ConflictException({
      code: "OPEN_WORK_REMAINS",
      message: "Açık görev veya dosya sorumluluğu var. Ayrılış ekranında açık işleri inceleyip devredin. Hiçbir değişiklik yapılmadı.",
      openWorkPath: `/office-lifecycle/people/${cardType}/${cardId}/open-work`,
    });
  }
  await assertNotOffboardingInTx(tx, tenantId, cardType, cardId);
}
