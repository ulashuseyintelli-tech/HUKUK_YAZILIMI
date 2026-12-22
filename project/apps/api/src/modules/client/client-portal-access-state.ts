import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuditService } from '../audit/audit.service';
import { buildClientFieldDiff, PORTAL_ACCESS_FIELDS } from './client-audit.util';

/** Parent-first ordering shared by Client deactivation and portal account writes. */
export async function lockClientPortalState(tx: Prisma.TransactionClient, tenantId: string, clientId: string) {
  const rows = await tx.$queryRaw<Array<{
    id: string; isActive: boolean; hasPortalAccess: boolean; portalUserId: string | null;
  }>>`SELECT "id", "isActive", "hasPortalAccess", "portalUserId"
      FROM "Client" WHERE "id" = ${clientId} AND "tenantId" = ${tenantId} FOR UPDATE`;
  if (!rows[0]) throw new NotFoundException('Müvekkil bulunamadı');
  return rows[0];
}

/**
 * The caller retains its own action authority; no nested transaction or role inference.
 * Callers: ClientService.remove/update (actual deactivation), PortalService.disablePortalUser,
 * ClientService.update (actual reactivation — FINAL-R01 B06-d1).
 *
 * FINAL-R01 B06-d1 (CLIENT-PORTAL-DEACTIVATION-4A-SA01 / Charter §50.3): `CLIENT_REACTIVATION` yalnız HÂLÂ AÇIK
 * kalmış hesabı kapatır (4a öncesinde pasifleşmiş "tarihsel" kayıt). Zaten kapalı hesaba dokunmaz: belirteç
 * sürümü artmaz, ikinci denetim kaydı yazılmaz. Kayıt başınadır; toplu kapatma / geri doldurma değildir.
 */
export async function disableClientPortalAccessInTx(
  tx: Prisma.TransactionClient,
  audit: Pick<AuditService, 'logInTransaction'>,
  tenantId: string,
  clientId: string,
  userId: string | undefined,
  source: 'CLIENT_DEACTIVATION' | 'PORTAL_DISABLE' | 'CLIENT_REACTIVATION',
) {
  const before = await lockClientPortalState(tx, tenantId, clientId);
  const revoked = await tx.clientPortalUser.updateMany({
    where: { clientId, client: { tenantId }, ...(source === 'CLIENT_REACTIVATION' ? { isActive: true } : {}) },
    data: { isActive: false, tokenVersion: { increment: 1 }, resetToken: null, resetTokenExp: null },
  });
  if (before.hasPortalAccess || source === 'PORTAL_DISABLE') {
    await tx.client.updateMany({ where: { id: clientId, tenantId }, data: { hasPortalAccess: false, version: { increment: 1 } } });
  }
  // No account is invented for a Client without portal access. Manual disable keeps its existing audit.
  if (revoked.count > 0 || before.hasPortalAccess || source === 'PORTAL_DISABLE') {
    await audit.logInTransaction(tx, {
      tenantId,
      action: 'CLIENT_PORTAL_ACCESS_DISABLE',
      entityType: 'CLIENT',
      entityId: clientId,
      userId,
      metadata: {
        portalAction: 'DISABLE',
        source,
        accountRevoked: revoked.count > 0,
        fieldDiff: buildClientFieldDiff(before, { ...before, hasPortalAccess: false }, PORTAL_ACCESS_FIELDS),
      },
    });
  }
}
