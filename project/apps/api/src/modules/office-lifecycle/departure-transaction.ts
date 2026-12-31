import { ConflictException, NotFoundException } from "@nestjs/common";
import { OfficeWorkPoolOfficeMissingError } from "../office/work-pool/office-work-pool.mutation-contract";
import { lockManagerScopeInTx } from "../person-availability/manager-continuity";
import { refresh } from "./lifecycle-locks";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../../prisma/prisma.service";
import { revokeDistributionAccessInTx } from "../task/assignment-pool-lifecycle";
import { assertSecondApproverClosable } from "../work-scope-permission/finance-authority-protection";
import { lockFinanceAuthorityInTx } from "../work-scope-permission/second-finance-approver";

type Departure = Parameters<typeof revokeDistributionAccessInTx>[1];

/**
 * Çağrıldığı yerler: OfficeLifecycleService.freezeAccess, LawyerService.delete, StaffService.remove.
 * İlk kilit mali yetkidir (owner kararı 27.12.2026, soru 17-B ve 51-B): hesabın kapanması mali izni de sona erdirir. İzni okumuş para
 * yazımı bitmeden kapanış tamamlanamaz; kapanış önce sıraya girdiyse yoldaki yazım izni kapalı bulur.
 * F05 sonra büro, havuzlar, kiracı, kart ve hesapları kilitler. Kapanışa karar verilene kadar
 * iptal ve izi de aynı işlemde bekler. Tekrarda önceki yanıtı ayrı bir iz yazmadan koru.
 */
export async function runDeparture<T>(
  db: PrismaService, input: Departure,
  execute: (tx: Prisma.TransactionClient, unchanged: (result: NoInfer<T>) => never) => Promise<T>,
): Promise<T> {
  const repeated = new Error("Departure already recorded");
  let previous: T;
  const unchanged = (result: T): never => {
    previous = result;
    throw repeated;
  };
  try {
    return await db.$transaction(async tx => {
      await lockFinanceAuthorityInTx(tx, input.tenantId, "CHANGE");
      // S39 (owner 31.12.2026): ikinci mali yetkilinin hesabını yalnız mali yetki sahibi kapatır. Hesap bağını çağıran kilit altında yeniden doğrular.
      await assertSecondApproverClosable(tx, input.tenantId, input.actorUserId, input.userId);
      let missingOffice = false;
      try {
        await revokeDistributionAccessInTx(tx, input);
      } catch (error) {
        // Dondurma ön okuması ile kart kilidi arasında hesap bağı değişmiş olabilir.
        if (input.reason === "FREEZE" && error instanceof ConflictException) refresh();
        // Eski DELETE, bu kiracıdaki karta bağlı olmayan hesabı veri tutarsızlığı olarak bildirir.
        if (input.reason === "OFFBOARDING" && error instanceof NotFoundException && input.userId &&
            !await tx.user.findUnique({ where: { id: input.userId, tenantId: input.tenantId }, select: { id: true } })) {
          throw new ConflictException("Kartın hesap bağlantısı doğrulanamadı. İşlem iptal edildi.");
        }
        if (!(error instanceof OfficeWorkPoolOfficeMissingError) || error.tenantId !== input.tenantId) throw error;
        // Bürosuz eski kuruluşlarda havuz ve devir tabloları Office FK'si nedeniyle boş.
        // Kapanışı engellemeden, aynı anda ilk büro kurulursa eski kararı geçersiz kıl.
        await lockManagerScopeInTx(tx, input.tenantId);
        missingOffice = true;
      }
      const result = await execute(tx, unchanged);
      if (missingOffice) {
        // Office.tenantId FK kontrolü bu kilitle çakışır. Başka bir FK yazıcısını bekleme.
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Tenant" WHERE "id" = ${input.tenantId}
          FOR UPDATE SKIP LOCKED`;
        if (locked.length !== 1 || await tx.office.findUnique({
          where: { tenantId: input.tenantId }, select: { id: true },
        })) refresh();
      }
      return result;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 });
  } catch (error) {
    if (error === repeated) return previous!;
    throw error;
  }
}
