/**
 * Oran tablosu izinleri: okuma ve değiştirme AYRI anahtardır.
 *
 * - okuma: büronun oturum açmış her kullanıcısı (oranlar resmî ve kişisel veri içermez); yalnız açık RET kaydı kapatır.
 * - değiştirme: yalnız açık, büro geneli İZİN kaydıyla. Yönetici rolü dahil kimseye kendiliğinden verilmez. Bugün hiçbir HTTP
 *   ucu bu izni kullanıp yazmaz; satır yalnız eşitleme ve sunucudaki yükleme betiğiyle eklenir.
 *
 * <remarks>Çağrıldığı yer: RateListController.</remarks>
 */
import { PermissionGrantEffect, PermissionGrantScope, type PrismaClient } from '@prisma/client';

export const RATE_READ_KEY = 'interest.rates.read';
export const RATE_CHANGE_KEY = 'interest.rates.change';

export async function resolveRateTablePermissions(
  db: Pick<PrismaClient, 'permissionGrant'>, tenantId: string, userId: string, now = new Date(),
): Promise<{ read: boolean; change: boolean }> {
  const grants = await db.permissionGrant.findMany({
    where: {
      tenantId, subjectUserId: userId, permissionKey: { in: [RATE_READ_KEY, RATE_CHANGE_KEY] }, scope: PermissionGrantScope.GLOBAL,
      validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
    },
    select: { permissionKey: true, effect: true },
  });
  const has = (key: string, effect: PermissionGrantEffect) => grants.some((grant) => grant.permissionKey === key && grant.effect === effect);
  const read = !has(RATE_READ_KEY, PermissionGrantEffect.DENY);
  return { read, change: read && has(RATE_CHANGE_KEY, PermissionGrantEffect.ALLOW) && !has(RATE_CHANGE_KEY, PermissionGrantEffect.DENY) };
}
