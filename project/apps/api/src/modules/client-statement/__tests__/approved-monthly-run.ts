import type { PrismaClient } from '@prisma/client';
import type { ClientStatementMonthlyDeliveryService, MonthlyDeliveryTargetResult } from '../client-statement-monthly-delivery.service';
import type { ClientStatementNativeMonthlyService } from '../client-statement-native-monthly.service';
import { resolvePreviousMonthPeriod } from '../client-statement-monthly-period';

/**
 * S34 (A): aylık koşu artık göndermez. Saf (sahte depolu) testlerde gönderim mekaniğini ölçmek için koşunun ürettiği her teslimi,
 * yetkili avukat onaylamış gibi işler. Onayın kendisi (yetki, beyan, denetim izi) gerçek HTTP ile
 * `client-statement-lawyer-approval.http.db-gated.integration.spec.ts` dosyasında ölçülür.
 */
export function runApprovedMonthlyDelivery(service: ClientStatementMonthlyDeliveryService, now: Date) {
  const target = service as unknown as { deliverStatement: (...args: unknown[]) => Promise<unknown> };
  const original = target.deliverStatement.bind(service);
  const spy = jest.spyOn(target, 'deliverStatement').mockImplementation((...args) => original(...args.slice(0, 8), 'approving-lawyer'));
  return service.runMonthlyDelivery(now).finally(() => spy.mockRestore());
}

interface ApproverContext {
  db: PrismaClient;
  monthly: ClientStatementMonthlyDeliveryService;
  native?: ClientStatementNativeMonthlyService;
  tenantId: string;
  userId: string;
}

/**
 * S34 (A): gerçek veritabanı testlerinde "koş, onaya bırakılan teslimi yetkili avukat onaylasın". Yalnız `SKIPPED_AWAITING_APPROVAL` sonucu
 * onaylanır; koşunun öteki sonuçları aynen döner. Onay, uçların çağırdığı servis yolundan geçer (yetki, kapsam ve beyan denetimi gerçektir).
 */
export async function approveAwaiting<T extends { outcome: MonthlyDeliveryTargetResult['outcome'] }>(ctx: ApproverContext, target: T, clientId: string, runAt: Date, now = runAt) {
  if (target.outcome !== 'SKIPPED_AWAITING_APPROVAL') return target as T & Partial<MonthlyDeliveryTargetResult>;
  const { db, monthly, native, tenantId, userId } = ctx;
  const where = { tenantId, clientId, periodKey: resolvePreviousMonthPeriod(runAt).periodKey };
  const set = native && await db.clientStatementNativeDelivery.findFirst({ where });
  const approved = set ? await native!.retry(tenantId, set.setId, { userId, role: 'ADMIN' }, true, now)
    : await monthly.retryDeliveryForActor(tenantId, userId, (await db.clientStatementDeliveryLedger.findFirstOrThrow({ where, orderBy: { createdAt: 'desc' } })).statementId, true, now);
  return { ...target, ...approved.target } as T & Partial<MonthlyDeliveryTargetResult>;
}

export async function runAndApprove(ctx: ApproverContext, clientId: string, now: Date) {
  const { targets } = await ctx.monthly.runMonthlyDelivery(now, { tenantId: ctx.tenantId, clientId });
  const results: Awaited<ReturnType<typeof approveAwaiting<MonthlyDeliveryTargetResult>>>[] = [];
  for (const target of targets) {
    const approved = await approveAwaiting(ctx, target, clientId, now);
    results.push({ ...approved, statementSource: target.statementSource });
  }
  return results;
}
