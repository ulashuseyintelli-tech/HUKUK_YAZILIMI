import { ConflictException, NotFoundException } from '@nestjs/common';
import { WORK_SCOPE_KEYS } from '../work-scope-permission/work-scope-permission.constants';
import { OFFICE_CONTACT_KEYS } from '../office/office-contact.constants';
import type { Prisma } from '@prisma/client';
import type { AuditService } from '../audit/audit.service';
import { endSecondApproverOfClosedAccountInTx } from '../work-scope-permission/finance-authority-change';
import { K73_PERMISSION_KEYS, revokeK73ForSubjectInTx } from '../client/client-special-category-access';

type RevocationInput = {
  tenantId: string;
  userId: string;
  actorUserId: string;
  requestId: string;
  actorRole: string;
  authoritySource: string;
  source: 'LAWYER_REACTIVATE' | 'LAWYER_ACCOUNT_REOPEN' | 'STAFF_REACTIVATE' | 'OFFBOARDING';
};

/**
 * Çağrıldığı yerler: OfficeLifecycleService.freezeAccess, LawyerService.delete, StaffService.remove.
 * Çağrıldığı yerler: reactivateLawyerInTx, StaffService.reactivate (bekleyen davet), LawyerAccountReopenService.reopen.
 * Çağıran kartı ve hesabı sırayla kilitler, aktörü ve güncel bağı doğrular, hesabı kapalı tutar.
 * Bekleyen davet hesabının kart bağını yalnız çağıran aynı işlemde çözebilir.
 */
export async function revokePersonAccessInTx(
  tx: Prisma.TransactionClient,
  { tenantId, userId, actorUserId, source, actorRole, authoritySource, requestId }: RevocationInput,
  audit: Pick<AuditService, 'logInTransaction'>,
) {
  if (!tenantId || !userId || !actorUserId) throw new NotFoundException('Hesap bulunamadı.');
  const account = await tx.user.findUnique({
    where: { tenantId, id: userId },
    select: { isActive: true, email: true, tokenVersion: true },
  });
  if (!account) throw new NotFoundException('Hesap bulunamadı.');
  if (account.isActive) throw new ConflictException('Erişim iptali kapalı hesap gerektirir.');
  const updated = await tx.user.updateMany({
    where: { tenantId, id: userId, isActive: false, tokenVersion: account.tokenVersion },
    data: { tokenVersion: { increment: 1 } },
  });
  if (updated.count !== 1) throw new ConflictException('Hesap durumu değişti.');

  // Bağlı K7.3 izninde tarihler kanıt olarak kalır. İleri tarihli bağ da kendi kuralıyla iptal edilir.
  const revokedK73Count = await revokeK73ForSubjectInTx(tx, tenantId, userId, actorUserId, source, audit);
  const now = new Date();
  const expired = await endSecondApproverOfClosedAccountInTx(tx, audit, tenantId, userId, actorUserId, () => tx.permissionGrant.updateMany({
    where: {
      tenantId, subjectUserId: userId, effect: 'ALLOW',
      OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      NOT: { permissionKey: { in: K73_PERMISSION_KEYS }, specialCategoryScope: { isNot: null } },
    },
    data: { validUntil: now },
  }));
  const unresolved = { tenantId, userId, consumedAt: null, revokedAt: null };
  const invites = await tx.userInvite.updateMany({ where: unresolved, data: { revokedAt: now } });
  const resets = await tx.passwordResetToken.updateMany({ where: unresolved, data: { revokedAt: now } });

  // OWN-01: parolası olan veya daveti tüketmiş hesabın kartı ayrılmaz.
  const pending = await tx.user.findFirst({
    where: {
      tenantId, id: userId, isActive: false, passwordHash: null,
      userInvites: {
        some: { tenantId, email: account.email, revokedAt: { not: null } },
        none: { tenantId, consumedAt: { not: null } },
      },
    },
    select: { id: true },
  });
  const result = {
    expiredAllowCount: expired.count, revokedK73Count, revokedInviteCount: invites.count,
    revokedResetTokenCount: resets.count, pendingInviteAccount: !!pending, sessionsInvalidated: true,
  };
  await audit.logInTransaction(tx, {
    tenantId, userId: actorUserId, actorType: 'USER', decisionResult: 'SUCCESS',
    action: 'PERSON_ACCESS_REVOKED', entityType: 'USER', entityId: userId,
    reasonCode: source, requestId, correlationId: requestId,
    oldValues: { isActive: false, tokenVersion: account.tokenVersion },
    newValues: { isActive: false, tokenVersion: account.tokenVersion + 1 },
    metadata: { actorRole, authoritySource, source, ...result },
  });
  return result;
}

/**
 * StaffService.remove / reopenAccount. The caller holds the User lock.
 * O-5b and G1/G2 review GLOBAL permissions individually. Other grants
 * must not survive a return just because the review screen cannot list them.
 */
export async function expireUnreviewedStaffAllowsInTx(
  tx: Prisma.TransactionClient, tenantId: string, subjectUserId: string,
  actor: { userId: string; role: string; requestId: string },
  reasonCode: 'STAFF_DEACTIVATED' | 'STAFF_ACCOUNT_REOPEN', audit: Pick<AuditService, 'logInTransaction'>,
) {
  const now = new Date();
  const result = await endSecondApproverOfClosedAccountInTx(tx, audit, tenantId, subjectUserId, actor.userId, () => tx.permissionGrant.updateMany({
    where: {
      tenantId, subjectUserId, effect: 'ALLOW',
      OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      NOT: [
        { scope: 'GLOBAL', permissionKey: { in: [...WORK_SCOPE_KEYS, ...OFFICE_CONTACT_KEYS] } },
        { permissionKey: { in: K73_PERMISSION_KEYS }, specialCategoryScope: { isNot: null } },
      ],
    },
    data: { validUntil: now },
  }));
  if (result.count) await audit.logInTransaction(tx, {
    tenantId, userId: actor.userId, actorType: 'USER', entityType: 'USER', entityId: subjectUserId,
    requestId: actor.requestId, correlationId: actor.requestId, reasonCode, decisionResult: 'SUCCESS',
    oldValues: { unreviewedAllowCount: result.count }, newValues: { unreviewedAllowCount: 0 },
    action: 'STAFF_UNREVIEWED_ALLOWS_EXPIRED',
    metadata: { expiredAllowCount: result.count, actorRole: actor.role,
      authoritySource: reasonCode === 'STAFF_ACCOUNT_REOPEN' ? 'F01_ADMIN' : 'F01' },
  });
  return result.count;
}
