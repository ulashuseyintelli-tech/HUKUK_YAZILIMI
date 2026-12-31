/**
 * Oran tablosu izinleri: okuma ve değiştirme AYRIDIR.
 *
 * - okuma: büronun oturum açmış her kullanıcısı (oranlar resmî ve kişisel veri içermez); yalnız açık RET kaydı kapatır.
 * - değiştirme: yalnız büronun tek mali yetki sahibi (`office.client_finance.manage`; owner kararı S3-B, S29). Yönetici rolü yetmez,
 *   başka izin kaydıyla da verilemez: eski `interest.rates.change` kaydı artık hiçbir hak sağlamaz.
 *
 * <remarks>Çağrıldığı yerler: RateListController; RateProposalController (belge indirme).</remarks>
 */
import { PermissionGrantEffect, PermissionGrantScope, type Prisma } from '@prisma/client';
import { financeManagerId } from '../../work-scope-permission/second-finance-approver';

export const RATE_READ_KEY = 'interest.rates.read';

export async function resolveRateTablePermissions(
  db: Pick<Prisma.TransactionClient, 'permissionGrant' | 'user'>, tenantId: string, userId: string, now = new Date(),
): Promise<{ read: boolean; change: boolean }> {
  const denied = await db.permissionGrant.findMany({
    where: {
      tenantId, subjectUserId: userId, permissionKey: RATE_READ_KEY, effect: PermissionGrantEffect.DENY, scope: PermissionGrantScope.GLOBAL,
      validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
    },
    select: { id: true },
  });
  const read = denied.length === 0;
  return { read, change: read && (await financeManagerId(db as Prisma.TransactionClient, tenantId, now)) === userId };
}
