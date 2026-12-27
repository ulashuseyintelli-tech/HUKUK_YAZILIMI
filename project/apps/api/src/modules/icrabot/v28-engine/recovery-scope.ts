/**
 * Owner kararı 27.12.2026, soru 61 (A) — olay kuyruğu ve dosya çizelgesindeki tahsilat / mahsup satırları müvekkil mali iznine bağlıdır.
 * İzinsiz kişi bu satırları, sayılarını ve çalıştırılmalarını hiç görmez (öteki kapsam dışı satırlarla aynı yanıt). Yalnız HTTP isteğinden
 * gelen kapsam (`actorUserId`) süzülür; platform süreçleri (cron) ve motorun kendi kapsamı değişmez. İzin kuralı `client-finance-scope.ts`'tedir.
 */
import type { PrismaService } from '../../../prisma/prisma.service';
import { financeVisibleCaseIds } from '../../work-scope-permission/client-finance-scope';
import { RECOVERY_EVENT_TYPES } from '../../work-scope-permission/case-recovery-scope';
import { OutboxScope, outboxScopeWhere } from './outbox-scope';

const RECOVERY_ACTION_TYPES = RECOVERY_EVENT_TYPES.map((type) => `EVENT_PUBLISHED:${type}`);
const RECOVERY_FACT_PREFIXES = ['actions.last.', ...RECOVERY_ACTION_TYPES.map((type) => `actions.${type}.`)];

/** Kuyruk süzgeci: kapsam + izinsiz dosyaların tahsilat satırları hariç. */
export async function outboxActorWhere(prisma: PrismaService, scope: OutboxScope): Promise<Record<string, unknown>> {
  const where = outboxScopeWhere(scope);
  if (scope.kind !== 'tenant' || scope.actorUserId === undefined) return where;
  const rows = await prisma.icrabotOutboxAction.groupBy({ by: ['caseId'], where: { tenantId: scope.tenantId, actionType: { in: RECOVERY_ACTION_TYPES } } });
  const visible = await financeVisibleCaseIds(prisma, scope.tenantId, scope.actorUserId, rows.map((row) => row.caseId));
  if (!visible) return where;
  return { ...where, AND: [...((where.AND as object[] | undefined) ?? []), { OR: [{ actionType: { notIn: RECOVERY_ACTION_TYPES } }, { caseId: { in: [...visible] } }] }] };
}

/** Tek kuyruk satırı bu kişiye tahsilat kaydı olarak kapalı mı? */
export async function isRecoveryActionHidden(prisma: PrismaService, scope: OutboxScope, action: { caseId: string; actionType: string }): Promise<boolean> {
  if (scope.kind !== 'tenant' || scope.actorUserId === undefined || !RECOVERY_ACTION_TYPES.includes(action.actionType)) return false;
  const visible = await financeVisibleCaseIds(prisma, scope.tenantId, scope.actorUserId, [action.caseId]);
  return !!visible && !visible.has(action.caseId);
}

/**
 * Olay işlenince dosyanın bilgi deposuna `actions.<tür>.*` ile "son işlem" (`actions.last.*`) yazılır; ikisi de tahsilatın işlendiğini söyler.
 * Dönen işlev, bu kişiye kapalı anahtarı tanır; kapalı anahtar hiç yazılmamış anahtarla aynı yanıtı verir.
 */
export async function hiddenFactKey(prisma: PrismaService, scope: OutboxScope, caseIds: readonly string[]): Promise<(caseId: string, key: string) => boolean> {
  if (scope.kind !== 'tenant' || scope.actorUserId === undefined) return () => false;
  const visible = await financeVisibleCaseIds(prisma, scope.tenantId, scope.actorUserId, caseIds);
  return (caseId, key) => !!visible && !visible.has(caseId) && RECOVERY_FACT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Çizelge süzgeci: olayın kendisi, kuyruk sonucu (başlıkta tür) ve geri bildirim kaydı (gövdede tür). */
export async function timelineRecoveryWhere(prisma: PrismaService, scope: OutboxScope, caseId: string): Promise<Record<string, unknown>> {
  if (scope.kind !== 'tenant' || scope.actorUserId === undefined) return {};
  const visible = await financeVisibleCaseIds(prisma, scope.tenantId, scope.actorUserId, [caseId]);
  if (!visible || visible.has(caseId)) return {};
  const hidden = await prisma.icrabotTimelineEntry.findMany({
    where: {
      caseId,
      OR: [
        { type: { in: [...RECOVERY_EVENT_TYPES] } },
        ...RECOVERY_ACTION_TYPES.flatMap((type) => [{ title: { contains: type } }, { body: { path: ['action_type'], equals: type } }]),
      ],
    },
    select: { id: true },
  });
  return hidden.length ? { id: { notIn: hidden.map((row) => row.id) } } : {};
}
