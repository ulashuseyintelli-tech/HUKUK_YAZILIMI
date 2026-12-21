import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Lawyer, Prisma } from '@prisma/client';
import type { AuditService } from '../audit/audit.service';
import type { OfficeApprovalService } from '../office-approval/office-approval.service';
import { revokePersonAccessInTx } from '../person-availability/revoke-person-access';
import type { ReactivateLawyerDto } from './dto/reactivate-lawyer.dto';

const denied = () => new ForbiddenException('Bu işlem için yetkiniz yok.');
const changed = () => new ConflictException({
  code: 'LAWYER_REVIEW_STALE', message: 'Kart veya hesap durumu değişti. Bilgileri yenileyin.',
});

// Callers: duplicate review (standalone/inline), explicit reactivation. An attribution is never an actor.
export async function assertLawyerReviewAuthority(
  db: Prisma.TransactionClient, approval: OfficeApprovalService, tenantId: string,
  actorUserId: string | undefined, target: Lawyer, request: ReactivateLawyerDto = {},
) {
  if (!actorUserId || !(await approval.isF01ActorAuthorized(actorUserId, tenantId, undefined, { write: true, db }))) {
    throw denied();
  }
  const actor = await db.user.findFirst({
    where: { id: actorUserId, tenantId, isActive: true },
    select: { role: true, lawyer: { select: { isActive: true, tenantId: true, lawyerRank: true } } },
  });
  if (!actor || actor.role === 'VIEWER'
    || (actor.lawyer && (!actor.lawyer.isActive || actor.lawyer.tenantId !== tenantId))) throw denied();
  // AK-2 does not classify role or the ordinary create template as a privilege.
  const previousH2 = target.lawyerRank === 'PARTNER' || target.lawyerRank === 'MANAGER'
    || target.canModifyOtherPermissions || target.permissionsLocked || target.canApproveOfficeActions;
  const requestedH2 = request.canApproveOfficeActions || request.canModifyOtherPermissions
    || request.canBeResponsible || (request.lawyerRank && !['LAWYER', 'INTERN'].includes(request.lawyerRank));
  if (!previousH2 && !(await approval.isApproverEligible(actorUserId, tenantId, db))) throw denied();
  if ((previousH2 || requestedH2) && actor.role !== 'ADMIN' && actor.lawyer?.lawyerRank !== 'PARTNER') throw denied();
  return {
    actorRole: actor.role,
    authoritySource: previousH2 ? 'F01_H2' : requestedH2 ? 'F01_B3_H2' : 'F01_B3',
  };
}

// Callers: LawyerService.reactivate. A card can return without reopening its login.
export async function reactivateLawyerInTx(
  tx: Prisma.TransactionClient, approval: OfficeApprovalService, audit: AuditService,
  input: { tenantId: string; id: string; actorUserId: string; requestId: string; data: ReactivateLawyerDto },
) {
  const { tenantId, id, actorUserId, requestId, data } = input;
  const before = await tx.lawyer.findFirst({ where: { tenantId, id }, select: { userId: true, updatedAt: true, tckn: true, barNumber: true } });
  if (!before) throw new NotFoundException('Avukat bulunamadı.');
  const users = Prisma.join([...new Set([actorUserId, ...(before.userId ? [before.userId] : [])])]);
  await tx.$queryRaw`SELECT "id" FROM "Lawyer"
    WHERE "tenantId" = ${tenantId} AND ("id" = ${id} OR "userId" IN (${users})
      OR "tckn" = ${before.tckn || null} OR "barNumber" = ${before.barNumber || null}) ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "StaffMember"
    WHERE "tenantId" = ${tenantId} AND "userId" IN (${users}) ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "User"
    WHERE "tenantId" = ${tenantId} AND "id" IN (${users}) ORDER BY "id" FOR UPDATE`;

  const row = await tx.lawyer.findFirst({ where: { tenantId, id } });
  if (!row || (row.officeId && !(await tx.office.findFirst({ where: { id: row.officeId, tenantId }, select: { id: true } })))) {
    throw new NotFoundException('Avukat bulunamadı.');
  }
  const authority = await assertLawyerReviewAuthority(tx, approval, tenantId, actorUserId, row, data);
  if (row.isActive || row.userId !== before.userId || row.updatedAt.getTime() !== before.updatedAt.getTime()) throw changed();

  const identity = [...(row.tckn ? [{ tckn: row.tckn }] : []), ...(row.barNumber ? [{ barNumber: row.barNumber }] : [])];
  if (identity.length && await tx.lawyer.findFirst({
    where: { tenantId, id: { not: id }, isActive: true, OR: identity }, select: { id: true },
  })) {
    throw new ConflictException({
      code: 'LAWYER_IDENTITY_REVIEW', message: 'Kimlik veya sicil bilgilerini yeniden kontrol edin.',
    });
  }

  // Stajyerlik, geri dönüş yoluyla mesleki statü değişikliğine dönüşemez.
  const intern = row.lawyerRank === 'INTERN' || row.role === 'INTERN';
  const lawyerRank = data.lawyerRank ?? (intern ? 'INTERN' : 'LAWYER');
  if ((lawyerRank === 'INTERN') !== intern || (intern && (data.canApproveOfficeActions
    || data.canModifyOtherPermissions || data.canBeResponsible))) {
    throw new BadRequestException('Stajyerlik durumu bu işlemle değiştirilemez.');
  }
  let detach = false;
  if (row.userId) {
    const account = await tx.user.findFirst({
      where: { id: row.userId, tenantId, isActive: false },
      select: { lawyer: { select: { id: true } }, staffMember: { select: { id: true } } },
    });
    if (!account || account.lawyer?.id !== id || account.staffMember) throw changed();
    const revoked = await revokePersonAccessInTx(tx, {
      tenantId, actorUserId, userId: row.userId, source: 'LAWYER_REACTIVATE', requestId, ...authority,
    }, audit);
    detach = revoked.pendingInviteAccount;
  }
  const next = {
    isActive: true, lawyerRank, role: intern ? 'INTERN' : 'EMPLOYEE',
    canApproveOfficeActions: data.canApproveOfficeActions ?? false,
    canModifyOtherPermissions: data.canModifyOtherPermissions ?? false,
    canBeResponsible: data.canBeResponsible ?? false,
    permissionsLocked: false, permissionsLockedBy: null, permissionsLockedAt: null,
    canSign: false, canAppearInUyap: false, isDefaultForNewCases: false,
  } as const;
  const write = await tx.lawyer.updateMany({
    where: { tenantId, id, isActive: false, userId: row.userId, updatedAt: row.updatedAt },
    data: { ...next, defaultPermissions: Prisma.DbNull, ...(detach ? { userId: null } : {}) },
  });
  if (write.count !== 1) throw changed();
  await audit.logInTransaction(tx, {
    tenantId, userId: actorUserId, actorType: 'USER', action: 'LAWYER_REACTIVATE', entityType: 'LAWYER', entityId: id,
    requestId, correlationId: requestId, reasonCode: 'LAWYER_REACTIVATION_REVIEWED', decisionResult: 'SUCCESS',
    oldValues: { isActive: false, lawyerRank: row.lawyerRank, role: row.role, permissionsLocked: row.permissionsLocked,
      canApproveOfficeActions: row.canApproveOfficeActions, canModifyOtherPermissions: row.canModifyOtherPermissions,
      canSign: row.canSign, canAppearInUyap: row.canAppearInUyap, canBeResponsible: row.canBeResponsible,
      isDefaultForNewCases: row.isDefaultForNewCases, hadDefaultPermissions: row.defaultPermissions != null },
    newValues: { ...next, hadDefaultPermissions: false },
    metadata: { ...authority, accountOpened: false, pendingInviteDetached: detach },
  });
  return { id, isActive: true, lawyerRank, accountOpened: false };
}
