import { createHash } from "node:crypto";
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "@/prisma/prisma.service";
import { limited } from "../../../common/f03-boundary";
import { AuditService } from "../../audit/audit.service";
import { OfficeApprovalService } from "../../office-approval/office-approval.service";
import { lastLifecycleAction } from "../../office-lifecycle/access-state";
import { assertCardOfficeInTx } from "../../person-availability/manager-continuity";
import { revokePersonAccessInTx } from "../../person-availability/revoke-person-access";
import { UserInviteService } from "../invite/user-invite.service";
import { redactEmail } from "../invite/user-invite-token.util";
import type { ReopenLawyerAccountDto } from "./dto/reopen-lawyer-account.dto";

type Actor = { id: string; tenantId: string };
type BlockReason =
  | "LAWYER_INACTIVE" | "NO_LINKED_ACCOUNT" | "ACCOUNT_ALREADY_ACTIVE" | "ACCOUNT_PENDING_INVITE"
  | "OFFBOARDING_IN_PROGRESS" | "LINK_SENDING_DISABLED";

const missing = () => new NotFoundException("Avukat bulunamadı.");
const stale = () => new ConflictException({
  code: "LAWYER_ACCOUNT_REVIEW_STALE",
  message: "Kart veya hesap incelemeden sonra değişti; hiçbir şey yazılmadı. İncelemeyi yenileyin.",
});

/**
 * K-EK-10 — geri dönen avukatın parolası olan kapalı hesabını yönetici gerekçeyle yeniden açar.
 * Yöneticinin işlemi hesabı tek başına etkinleştirmez: eski oturumları, izinleri ve bağlantıları kapatır, hesabın e-postasına
 * tek kullanımlık bağlantı gönderir. Hesap, avukat bu bağlantıyla eskisinden farklı bir parola belirleyince açılır
 * (UserInviteService.accept). Rol değişmez; incelemede gösterilir.
 */
@Injectable()
export class LawyerAccountReopenService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly approval: OfficeApprovalService,
    private readonly invites: UserInviteService,
  ) {}

  /** Çağrıldığı yerler: LawyerAccountReopenController.review → GET /lawyers/:id/account-reopen-review. Yazmaz. */
  async review(actor: Actor, lawyerId: string) {
    await this.assertAdmin(this.prisma, actor);
    return (await this.read(this.prisma, actor.tenantId, lawyerId)).review;
  }

  /** Çağrıldığı yerler: LawyerAccountReopenController.reopen → POST /lawyers/:id/account-reopen. */
  async reopen(actor: Actor, lawyerId: string, { reason, reviewFingerprint }: ReopenLawyerAccountDto, requestId: string) {
    if (limited) throw new ForbiddenException("Bu profilde giriş hesabı yeniden açılamaz.");
    const { tenantId } = actor;
    const link = await this.prisma.$transaction(async tx => {
      await this.assertAdmin(tx, actor);
      const before = await tx.lawyer.findFirst({ where: { id: lawyerId, tenantId }, select: { userId: true } });
      if (!before) throw missing();
      // Pasifleştirme ve davet kabulüyle aynı sıra: avukat kartları, personel kartları, hesaplar.
      const users = Prisma.join([...new Set([actor.id, ...(before.userId ? [before.userId] : [])])]);
      await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "tenantId" = ${tenantId}
        AND ("id" = ${lawyerId} OR "userId" IN (${users})) ORDER BY "id" FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "StaffMember" WHERE "tenantId" = ${tenantId}
        AND "userId" IN (${users}) ORDER BY "id" FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId}
        AND "id" IN (${users}) ORDER BY "id" FOR UPDATE`;
      // Kilit beklenirken yetki kalkmış olabilir. Yazıma esas karar budur.
      await this.assertAdmin(tx, actor);

      const { review, user } = await this.read(tx, tenantId, lawyerId);
      if (!review.reopenable || !user) {
        throw new ConflictException({
          code: "LAWYER_ACCOUNT_REOPEN_NOT_APPLICABLE", reason: review.reason,
          message: "Bu kartın giriş hesabı şu an yeniden açılamaz; hiçbir şey yazılmadı.",
        });
      }
      if (user.id !== before.userId || review.reviewFingerprint !== reviewFingerprint) throw stale();

      const ended = await revokePersonAccessInTx(tx, {
        tenantId, userId: user.id, actorUserId: actor.id, source: "LAWYER_ACCOUNT_REOPEN",
        actorRole: "ADMIN", authoritySource: "CURRENT_ADMIN_AND_F01", requestId,
      }, this.audit);
      const issued = await this.invites.issueReopenLinkInTx(tx, { tenantId, userId: user.id, email: user.email, actorUserId: actor.id });
      await this.audit.logInTransaction(tx, {
        tenantId, userId: actor.id, actorType: "USER", action: "LAWYER_ACCOUNT_REOPEN", entityType: "USER", entityId: user.id,
        decisionResult: "SUCCESS", reasonCode: "OFFICE_F01_AND_CURRENT_ADMIN_AUTHORIZED", requestId, correlationId: requestId,
        oldValues: { isActive: false, tokenVersion: user.tokenVersion },
        newValues: { isActive: false, tokenVersion: user.tokenVersion + 1, passwordRenewalRequired: true },
        metadata: {
          lawyerId, reason, actorRole: "ADMIN", authoritySource: "CURRENT_ADMIN_AND_F01", accountRole: user.role, roleChanged: false,
          inviteId: issued.inviteId, linkExpiresAt: issued.expiresAt.toISOString(), sessionsInvalidated: true,
          endedGrantCount: ended.expiredAllowCount + ended.revokedK73Count,
        },
      });
      return { ...issued, tenantId, userId: user.id, email: user.email, actorUserId: actor.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000, maxWait: 10_000 });

    const delivery = await this.invites.sendReopenLink(link);
    return { lawyerId, email: redactEmail(link.email), expiresAt: link.expiresAt.toISOString(), delivery };
  }

  /** Belirteç iddiası değil, güncel rol: etkin ADMIN ve F01 yazma yetkisi (personel kartlı yönetici elenir). */
  private async assertAdmin(db: Prisma.TransactionClient, actor: Actor) {
    const admin = await db.user.findFirst({ where: { id: actor.id, tenantId: actor.tenantId, isActive: true, role: "ADMIN" }, select: { id: true } });
    if (!admin || !(await this.approval.isF01ActorAuthorized(actor.id, actor.tenantId, undefined, { write: true, db }))) {
      throw new ForbiddenException({
        code: "LAWYER_ACCOUNT_REOPEN_ADMIN_REQUIRED", message: "Giriş hesabını yeniden açmak için güncel yönetici yetkisi gerekir.",
      });
    }
  }

  /** İnceleme ve yazımın ortak okuması. Parmak izi yöneticinin kararına esas olan her değeri kapsar. */
  private async read(db: Prisma.TransactionClient, tenantId: string, lawyerId: string) {
    const card = await db.lawyer.findFirst({
      where: { id: lawyerId, tenantId }, select: { isActive: true, officeId: true, userId: true, email: true, updatedAt: true },
    });
    if (!card) throw missing();
    await assertCardOfficeInTx(db, tenantId, card.officeId);
    const user = card.userId ? await db.user.findFirst({
      where: { id: card.userId, tenantId, staffMember: null },
      select: { id: true, email: true, role: true, isActive: true, passwordHash: true, tokenVersion: true, updatedAt: true },
    }) : null;
    if (card.userId && !user) throw new ConflictException("Kapalı hesap bağı doğrulanamadı.");

    const now = new Date();
    const reason = await this.blockReason(db, tenantId, lawyerId, card.isActive, user);
    // Ayrılışta iptal edilen özel nitelikli veri izninin tarihleri kanıt olarak kalır; o izin zaten bitmiştir.
    // Kısıtlı profilde hesap açılamaz, bitecek izin de yoktur; rol o tabloyu okuyamadığı için sayım yapılmaz.
    const endingGrantCount = user && !limited ? await db.permissionGrant.count({ where: {
      tenantId, subjectUserId: user.id, effect: "ALLOW", OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      NOT: { specialCategoryScope: { is: { revokedAt: { not: null } } } },
    } }) : 0;
    const pending = user && !user.isActive ? await db.userInvite.findFirst({
      where: { tenantId, userId: user.id, consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: "desc" }, select: { id: true, expiresAt: true },
    }) : null;
    const cardEmail = card.email?.trim().toLowerCase();
    return {
      user,
      review: {
        lawyerId, reopenable: reason === null, reason,
        account: user && {
          role: user.role, email: redactEmail(user.email), differsFromCardEmail: !!cardEmail && cardEmail !== user.email.toLowerCase(),
        },
        endingGrantCount,
        pendingLink: pending && { inviteId: pending.id, expiresAt: pending.expiresAt.toISOString() },
        reviewFingerprint: reason === null && user ? createHash("sha256").update(JSON.stringify([
          lawyerId, card.updatedAt, user.id, user.email, user.role, user.tokenVersion, user.updatedAt, endingGrantCount,
        ])).digest("hex") : null,
      },
    };
  }

  private async blockReason(
    db: Prisma.TransactionClient, tenantId: string, lawyerId: string, cardActive: boolean,
    user: { isActive: boolean; passwordHash: string | null } | null,
  ): Promise<BlockReason | null> {
    if (!cardActive) return "LAWYER_INACTIVE";
    if (!user) return "NO_LINKED_ACCOUNT";
    if (user.isActive) return "ACCOUNT_ALREADY_ACTIVE";
    if (!user.passwordHash) return "ACCOUNT_PENDING_INVITE"; // hiç kullanılmamış hesabın yolu davettir
    const last = await lastLifecycleAction(db, { tenantId, cardType: "LAWYER", cardId: lawyerId });
    if (last?.action === "OFFICE_ACCESS_FROZEN") return "OFFBOARDING_IN_PROGRESS";
    return limited || !this.invites.enabled() ? "LINK_SENDING_DISABLED" : null;
  }
}
