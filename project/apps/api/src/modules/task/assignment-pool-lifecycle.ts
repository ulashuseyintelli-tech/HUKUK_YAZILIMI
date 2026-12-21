import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OfficeWorkPoolMutationService } from '../office/work-pool/office-work-pool.mutation.service';
import { revokeApprovalDelegationsInTx } from '../office-approval/approval-delegation-policy';

type Departure = {
  tenantId: string;
  actorUserId: string;
  cardType: 'LAWYER' | 'STAFF';
  cardId: string;
  userId: string | null;
  reason: 'OFFBOARDING' | 'FREEZE';
};

/**
 * Çağıran: F04 açık ayrılış / erişim dondurma işlemi, kişi ve görev kilitlerinden önce.
 * İşlemi başlatma yetkisi ve kartın pasifleştirilmesi F04'e aittir. Normal izinde çağrılmaz.
 * Başarısızlık dış işlemi de iptal etmelidir. Yeni transaction veya otomatik tekrar yoktur.
 */
export async function revokeDistributionAccessInTx(tx: Prisma.TransactionClient, input: Departure): Promise<void> {
  const { tenantId, actorUserId, cardType, cardId, userId, reason } = input;
  if (!['OFFBOARDING', 'FREEZE'].includes(reason) || !['LAWYER', 'STAFF'].includes(cardType) ||
      !tenantId?.trim() || !cardId?.trim() || !actorUserId?.trim() || (userId !== null && !userId?.trim())) {
    throw new BadRequestException('Geçersiz ayrılış işlemi.');
  }
  const departure = await OfficeWorkPoolMutationService.beginDepartureInTx(tx, tenantId);
  const { effectiveAt, officeId } = departure;
  // Office kilidi yeni havuzları da dışlar. Yalnız ilk okumada üyesi olduğu havuzları
  // kilitlemek, aynı anda eklenen yeni bir üyeliği gözden kaçırır.
  await tx.$queryRaw`SELECT id FROM "AssignmentPool" WHERE "tenantId" = ${tenantId} ORDER BY id FOR UPDATE`;
  // F04 son yönetici denetimiyle aynı sırada, kart kilitlerinden önce.
  await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR NO KEY UPDATE`;
  const ids = Prisma.join(userId ? [actorUserId, userId] : [actorUserId]);
  type Card = { id: string; officeId: string | null; userId: string | null };
  const lawyers = await tx.$queryRaw<Card[]>`
    SELECT id, "officeId", "userId" FROM "Lawyer" WHERE "tenantId" = ${tenantId}
      AND ("userId" IN (${ids}) OR id = ${cardType === 'LAWYER' ? cardId : null}) ORDER BY id FOR UPDATE`;
  const staff = await tx.$queryRaw<Card[]>`
    SELECT id, "officeId", "userId" FROM "StaffMember" WHERE "tenantId" = ${tenantId}
      AND ("userId" IN (${ids}) OR id = ${cardType === 'STAFF' ? cardId : null}) ORDER BY id FOR UPDATE`;
  const users = await tx.$queryRaw<{ id: string; isActive: boolean; role: string }[]>`
    SELECT id, "isActive", role FROM "User" WHERE "tenantId" = ${tenantId} AND id IN (${ids}) ORDER BY id FOR UPDATE`;
  const actor = users.find(u => u.id === actorUserId);
  if (!actor?.isActive || actor.role === 'VIEWER') throw new ForbiddenException();
  const card = (cardType === 'LAWYER' ? lawyers : staff).find(row => row.id === cardId);
  if (!card || (card.officeId !== null && card.officeId !== officeId)) throw new NotFoundException('Kart bulunamadı.');
  if (card.userId !== userId) throw new ConflictException('Kart bağlantısı değişti.');

  let delegations = 0;
  let poolIds: string[] = [];
  if (userId) {
    if (!users.some(u => u.id === userId)) throw new NotFoundException('Hesap bulunamadı.');
    // Kart sorgularıyla User kilidi arasında kurulmuş veya yabancı ikinci bağı da denetle.
    const links = await tx.user.findFirstOrThrow({
      where: { tenantId, id: userId }, select: { lawyer: { select: { id: true } }, staffMember: { select: { id: true } } },
    });
    if (links.lawyer && links.staffMember) throw new ConflictException('Kart bağlantısı belirsiz.');
    const where = { tenantId, userId, isActive: true };
    const memberships = await tx.assignmentPoolMember.findMany({ where, select: { poolId: true }, orderBy: { poolId: 'asc' } });
    poolIds = memberships.map(m => m.poolId);
    if (poolIds.length) {
      await tx.assignmentPoolMember.updateMany({ where, data: { isActive: false } });
      await tx.assignmentPool.updateMany({ where: { tenantId, id: { in: poolIds } }, data: { version: { increment: 1 } } });
    }
    delegations = (await revokeApprovalDelegationsInTx(tx, tenantId, userId, actorUserId, effectiveAt)).count;
  }
  const personal = cardType === 'LAWYER' ? await departure.revokeLawyer(cardId, actorUserId) : { revoked: [], removedFrom: [] };
  await tx.auditLog.create({
    data: {
      tenantId, action: 'DISTRIBUTION_ACCESS_REVOKED', entityType: cardType, entityId: cardId,
      userId: actorUserId, createdAt: effectiveAt, actorType: 'HUMAN',
      metadata: { reason, effectiveAt: effectiveAt.toISOString(), poolIds, delegations, ...personal },
    },
  });
}
