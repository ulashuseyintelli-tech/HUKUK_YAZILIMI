import type { PrismaClient } from '@prisma/client';

/** Anahtarlar burada yazılıdır: kaynak modül kısıtlı profil bayrağını yüklenirken okur; fikstür onu erken yüklememelidir. */
const VIEW = 'office.client_finance.view:';
const MANAGE = 'office.client_finance.manage';
const SECOND = 'office.finance.second_approver';
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';

/**
 * Soru 51 (B) — verilen testi, mali kural AÇIKKEN koşar: büronun bütün hesaplarına bütün müvekkillerin görme izni, `manager`'a mali yetki
 * hakkı yazılır. İkinci mali yetkili `appointSecond` / `dropSecond` ile değişir. Sonunda yazılan izinler silinir, anahtar geri konur.
 */
export async function withFinanceRule(
  db: PrismaClient, tenantId: string, manager: string,
  run: (rule: { appointSecond(userId: string): Promise<void>; dropSecond(): Promise<void> }) => Promise<void>,
): Promise<void> {
  const saved = process.env[SWITCH];
  const grant = (subjectUserId: string, permissionKey: string) =>
    ({ tenantId, subjectUserId, permissionKey, scope: 'GLOBAL' as const, effect: 'ALLOW' as const, grantedByUserId: manager, reason: 'soru-51-testi' });
  const [users, clients] = await Promise.all([
    db.user.findMany({ where: { tenantId }, select: { id: true } }), db.client.findMany({ where: { tenantId }, select: { id: true } }),
  ]);
  const dropSecond = async () => { await db.permissionGrant.deleteMany({ where: { tenantId, permissionKey: SECOND } }); };
  try {
    await db.permissionGrant.createMany({ data: [grant(manager, MANAGE), ...users.flatMap((user) => clients.map((client) => grant(user.id, `${VIEW}${client.id}`)))] });
    delete process.env[SWITCH];
    await run({ dropSecond, appointSecond: async (userId) => { await dropSecond(); await db.permissionGrant.create({ data: grant(userId, SECOND) }); } });
  } finally {
    if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved;
    await db.permissionGrant.deleteMany({ where: { tenantId, reason: 'soru-51-testi' } });
  }
}
