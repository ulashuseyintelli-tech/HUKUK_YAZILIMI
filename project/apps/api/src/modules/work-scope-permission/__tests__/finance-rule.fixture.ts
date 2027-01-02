import type { PrismaClient } from '@prisma/client';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * Soru 51 (B) — verilen testi izinleri tam büroda koşar: büronun bütün hesaplarına bütün müvekkillerin görme izni, `manager`'a mali yetki
 * hakkı yazılır. İkinci mali yetkili `appointSecond` / `dropSecond` ile değişir. Sonunda yazılan izinler silinir.
 * Kural her zaman açıktır; tek kişiye / tek müvekkile izin gerekiyorsa doğrudan `test/finance-access.ts` kullanılır.
 */
export async function withFinanceRule(
  db: PrismaClient, tenantId: string, manager: string,
  run: (rule: { appointSecond(userId: string): Promise<void>; dropSecond(): Promise<void> }) => Promise<void>,
): Promise<void> {
  const [users, clients, before] = await Promise.all([
    db.user.findMany({ where: { tenantId }, select: { id: true } }), db.client.findMany({ where: { tenantId }, select: { id: true } }),
    db.permissionGrant.findMany({ where: { tenantId } }),
  ]);
  try {
    if (clients.length) for (const user of users) await grantClientFinance(db, tenantId, user.id, ...clients.map((client) => client.id));
    await appointFinanceManager(db, tenantId, manager);
    await run({ dropSecond: () => appointSecondFinanceApprover(db, tenantId, null), appointSecond: (userId) => appointSecondFinanceApprover(db, tenantId, userId) });
  } finally {
    // Önceki izinler (testin kendi kurduğu sahip / ikinci yetkili dahil) aynen geri gelir.
    await db.permissionGrant.deleteMany({ where: { tenantId, reason: 'test-mali-izin', id: { notIn: before.map((grant) => grant.id) } } });
    await db.permissionGrant.createMany({ data: before, skipDuplicates: true });
  }
}
