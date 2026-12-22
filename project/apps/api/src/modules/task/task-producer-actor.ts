import { ForbiddenException } from "@nestjs/common";
import type { Prisma, UserRole } from "@prisma/client";
import { assertOfficeWriteRole } from "../office-approval/office-write-role.policy";

/**
 * Çağıranlar: DebtorService.createIntelligence ve ExpenseNotificationService.createOverdueTask.
 * Kullanıcı komutunda görev kilidinden önce güncel yazma rolünü sabitle.
 * Bu denetim nesne kapsamı veya mali karar yetkisi vermez.
 */
export async function lockTaskProducerActor(tx: Prisma.TransactionClient, tenantId: string, userId: string) {
  const [actor] = await tx.$queryRaw<{ id: string; role: UserRole }[]>`
    SELECT id, role::text AS role FROM "User"
    WHERE "tenantId" = ${tenantId} AND id = ${userId} AND "isActive" = true FOR SHARE`;
  if (!actor) throw new ForbiddenException("Görev aktörü doğrulanamadı.");
  assertOfficeWriteRole(actor.role);
  return actor;
}
