import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type ClientScopeDb = Pick<Prisma.TransactionClient, 'user' | 'client'>;

/** Existing K16 relationship, shared by actor-facing reads and 1b mutations.
 * This is an additional object boundary, never an action/approval permission.
 * Pass the transaction client when checking a write in an existing transaction.
 */
export async function clientObjectScope(
  db: ClientScopeDb,
  tenantId: string,
  actorUserId: string | null | undefined,
  caseId?: string,
): Promise<Prisma.ClientWhereInput> {
  return { caseClients: { some: { case: await clientCaseObjectScope(db, tenantId, actorUserId, caseId) } } };
}

/** The same K16 case predicate for bounded case-link lists; grants no mutation permission. */
export async function clientCaseObjectScope(
  db: ClientScopeDb,
  tenantId: string,
  actorUserId: string | null | undefined,
  caseId?: string,
): Promise<Prisma.CaseWhereInput> {
  if (typeof tenantId !== 'string' || !tenantId || typeof actorUserId !== 'string' || !actorUserId) {
    throw new ForbiddenException({ code: 'CLIENT_READ_DENIED' });
  }
  if (caseId !== undefined && (typeof caseId !== 'string' || !caseId)) {
    throw new NotFoundException('Dosya bulunamadı');
  }
  const actor = await db.user.findFirst({
    where: { id: actorUserId, tenantId, isActive: true, role: { in: ['USER', 'ADMIN'] } },
    select: { id: true },
  });
  if (!actor) throw new ForbiddenException({ code: 'CLIENT_READ_DENIED' });
  // No title/ADMIN, ReportingLine, legacy Case.clientId or creator exception.
  return {
      tenantId,
      ...(caseId !== undefined ? { id: caseId } : {}),
      OR: [
        { lawyers: { some: { lawyer: {
          tenantId, isActive: true, user: { id: actorUserId, tenantId, isActive: true, role: { in: ['USER', 'ADMIN'] } },
        } } } },
        { staff: { some: { canView: true, staffMember: {
          tenantId, isActive: true, user: { id: actorUserId, tenantId, isActive: true, role: { in: ['USER', 'ADMIN'] } },
        } } } },
      ],
  };
}

/**
 * Kişi dosyanın ekibinde mi (etkin avukat ya da görüntüleme yetkili personel)? Gönderim onayı kapısının yüklemiyle aynıdır; izin vermez.
 *
 * <remarks>Çağrıldığı yerler: CaseService.openerOutsideCaseTeam()</remarks>
 */
export async function isActorOnCaseTeam(
  db: Pick<Prisma.TransactionClient, 'user' | 'case'>,
  tenantId: string,
  actorUserId: string,
  caseId: string,
): Promise<boolean> {
  const scope = await clientCaseObjectScope(db as unknown as ClientScopeDb, tenantId, actorUserId, caseId);
  return (await db.case.findFirst({ where: scope, select: { id: true } })) !== null;
}

export async function assertClientObjectScope(
  db: ClientScopeDb,
  tenantId: string,
  actorUserId: string | null | undefined,
  clientId: string,
  caseId?: string,
): Promise<void> {
  // Prisma omits undefined filters; an absent parent must never match any scoped Client.
  if (typeof clientId !== 'string' || !clientId) throw new NotFoundException('Müvekkil bulunamadı');
  const scope = await clientObjectScope(db, tenantId, actorUserId, caseId);
  const client = await db.client.findFirst({ where: { id: clientId, tenantId, AND: [scope] }, select: { id: true } });
  if (!client) throw new NotFoundException('Müvekkil bulunamadı');
}

/** Duplicate errors may reveal no profile/id unless the other client is in scope. */
export async function isClientObjectInScope(
  db: ClientScopeDb,
  tenantId: string,
  actorUserId: string | null | undefined,
  clientId: string,
  caseId?: string,
): Promise<boolean> {
  try {
    await assertClientObjectScope(db, tenantId, actorUserId, clientId, caseId);
    return true;
  } catch (error) {
    if (error instanceof ForbiddenException || error instanceof NotFoundException) return false;
    throw error;
  }
}
