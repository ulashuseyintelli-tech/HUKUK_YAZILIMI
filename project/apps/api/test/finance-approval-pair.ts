import type { PrismaClient } from '@prisma/client';
import { ensureApprovalIdentity } from './due-create-approval-fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from './finance-access';

/**
 * İki kişi onayı isteyen mali işlemi onaylayan testler için AÇIK kurulum (owner kararı 27.12.2026, soru 51-B). Onaylayan yalnız büronun
 * mali yetki sahibi ya da ikinci mali yetkilisi olabilir; ikisi kart ve TCKN ile ayrı kişidir.
 *
 * `approverUserId` mali yetki sahibi olur ve yalnız adı yazılan müvekkillerin mali bilgisini görür. İkinci mali yetkili bu iş için açılan
 * AYRI bir sentetik kişidir; ona görme izni VERİLMEZ. Talep edene burada hiçbir hak verilmez. İkinci mali yetkilinin kimliğini döner.
 */
export async function appointFinanceApprovers(db: PrismaClient, tenantId: string, approverUserId: string, ...clientIds: string[]): Promise<string> {
  await ensureApprovalIdentity(db, approverUserId);
  await grantClientFinance(db, tenantId, approverUserId, ...clientIds);
  await appointFinanceManager(db, tenantId, approverUserId);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const second = await db.user.create({ data: { tenantId, email: `ikinci-mali-${suffix}@example.test`, name: 'Sentetik', surname: 'İkinci', role: 'USER' } });
  await ensureApprovalIdentity(db, second.id);
  await appointSecondFinanceApprover(db, tenantId, second.id);
  return second.id;
}
