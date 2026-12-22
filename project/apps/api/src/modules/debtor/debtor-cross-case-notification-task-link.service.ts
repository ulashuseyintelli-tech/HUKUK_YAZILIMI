import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { DebtorCrossCaseNotification } from "@prisma/client";
import { isOfficeWriteDeniedForRole } from "../office-approval/office-write-role.policy";
import { PersonAvailabilityService } from "../person-availability/person-availability.service";
import { assertAssignmentDay } from "../task/manual-leave-confirmation";
import { PrismaService } from "@/prisma/prisma.service";

/**
 * DBND-D6-TASK-LINK (owner-locked, bkz `docs/design/d6-legal-semantics-triage.md` Q6):
 * Bir D6A-2 bildirimine bağlı, KULLANICI-TETİKLİ, idempotent bir Task oluşturur. Bu servis
 * D6A-2 çekirdeğine (`DebtorCrossCaseNotificationService`) HİÇBİR YAZMA yapmaz — yalnız
 * salt-okuma olarak notification'ı doğrular, sonra `Task` tablosuna yazar. `acknowledge`
 * semantiği DEĞİŞMEZ ("yalnız gördüm"); bu servis "gördüm"den SONRA isteğe bağlı bir
 * "işlem takip et" adımıdır — otomatik değildir, D6A-2'nin üretim/lifecycle akışına
 * BAĞLANMAZ.
 *
 * Dedupe: `Task.dedupeKey = "D6-TASK-LINK:" + notification.id` — aynı bildirim için ikinci
 * kez çağrılırsa (veya eşzamanlı çift-tık) YENİ bir Task OLUŞMAZ, mevcut olan döner.
 *
 * Kapsam dışı (owner-locked): dueDate/eskalasyon (ilk fazda dueDate=NULL, mevcut
 * CaseTaskEscalationService zincirine bu fazda GİRMEZ — ayrı owner kararı gerekir),
 * taskSubType (NULL, yeni enum değeri YOK, migration YOK), D6A-2 DTO genişletmesi
 * (`hasLinkedTask` gibi bir alan D6A-2-SURFACE listesine EKLENMEDİ).
 */
@Injectable()
export class DebtorCrossCaseNotificationTaskLinkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: PersonAvailabilityService,
  ) {}

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.createTaskForCrossCaseNotification() → POST /debtors/cross-case-notifications/:id/create-task
  /// </remarks>
  async createTaskForNotification(tenantId: string, notificationId: string, recipientUserId: string) {
    if (!tenantId || !notificationId || !recipientUserId) throw new NotFoundException("Bildirim bulunamadı");
    const notification = await this.prisma.debtorCrossCaseNotification.findFirst({
      where: { id: notificationId, tenantId, recipientUserId },
      select: { id: true, debtorId: true },
    });
    if (!notification) {
      throw new NotFoundException("Bildirim bulunamadı");
    }

    const dedupeKey = `D6-TASK-LINK:${notification.id}`;
    const where = { dedupeKey, tenantId, debtorId: notification.debtorId };
    const existing = await this.prisma.task.findUnique({ where });
    if (existing) {
      return existing;
    }

    try {
      return await this.prisma.$transaction(async tx => {
        const checkedAt = new Date();
        const people = await this.availability.getAvailability(tx, tenantId, [recipientUserId], checkedAt);

        // Kullanıcı kilidini beklerken bildirim veya borçlu bağı değişmiş olabilir.
        // D6A-2 durumuna dokunmadan aynı alıcıyı ve büroyu yazıma kadar koru.
        const [locked] = await tx.$queryRaw<Pick<DebtorCrossCaseNotification, "changeSummary" | "severity">[]>`
          SELECT n."changeSummary", n."severity"
          FROM "Debtor" d JOIN "DebtorCrossCaseNotification" n ON n."debtorId" = d."id" AND n."tenantId" = d."tenantId"
          WHERE n."id" = ${notificationId} AND n."tenantId" = ${tenantId}
            AND n."recipientUserId" = ${recipientUserId} AND n."debtorId" = ${notification.debtorId}
          FOR SHARE OF d, n`;
        if (!locked) throw new NotFoundException("Bildirim bulunamadı");

        const winner = await tx.task.findUnique({ where });
        if (winner) return winner;
        if (!people.get(recipientUserId)?.eligible) {
          throw new BadRequestException("Geçersiz atanan: aktif ve aynı ofise ait bir kullanıcı değil.");
        }
        // D6 alıcısı aynı zamanda yazan aktördür. İstek rolü, User kilidini beklerken değişebilir.
        const actor = await tx.user.findFirst({
          where: { id: recipientUserId, tenantId, isActive: true },
          select: { role: true },
        });
        if (!actor?.role || isOfficeWriteDeniedForRole(actor.role)) {
          throw new ForbiddenException("Görev aktörü doğrulanamadı.");
        }
        // Kazanan görev yukarıda döner. Yalnız yeni atamada İstanbul günü değişmişse işlemi geri al.
        assertAssignmentDay(checkedAt);
        const created = await tx.task.create({
          data: {
            tenantId,
            debtorId: notification.debtorId,
            title: `D6 bildirimi takibi: ${locked.changeSummary}`,
            taskCategory: "LEGAL_WORKFLOW",
            status: "PENDING",
            priority: locked.severity === "CRITICAL" ? "HIGH" : "MEDIUM",
            assigneeId: recipientUserId,
            createdById: recipientUserId,
            dedupeKey,
            // Owner kararı: ilk fazda dueDate=NULL — CaseTaskEscalationService zincirine
            // (owner-first STAFF→TEAM_LEAD→MANAGER→FOUNDER) bu fazda GİRMEZ. Eskalasyon
            // ayrı bir owner kararı/backlog maddesidir.
            dueDate: null,
          },
        });
        assertAssignmentDay(checkedAt);
        return created;
      });
    } catch (e: any) {
      if (e?.code === "P2002") {
        // Eşzamanlı çift-tık / retry — dedupeKey unique constraint'i ikinci create'i reddetti.
        const created = await this.prisma.task.findUnique({ where });
        if (created) return created;
      }
      throw e;
    }
  }
}
