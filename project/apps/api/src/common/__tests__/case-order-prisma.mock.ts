import { fakeFinanceGrants } from '../../../test/finance-access';

/**
 * Dosya yazımı ortak kilitle aynı işlemde koşar (`common/case-task-order.ts`). Sahte istemciye yalnız bu işlem yüzeyini ekler:
 * dizi ve geri çağrı biçimli `$transaction`, kilit deyimi ve silmedeki satır kilidi. Testin kendi tanımladığı alanı değiştirmez;
 * kilidin gerçek davranışı gerçek veritabanında ölçülür.
 */
export function withCaseOrderTransaction<T extends object>(prisma: T, rows: Array<{ id: string }> = [{ id: 'case-1' }]): T {
  const base = {
    $executeRaw: jest.fn(async () => 0),
    $queryRaw: jest.fn(async () => rows),
    $transaction: jest.fn(async (work: unknown): Promise<unknown> => (typeof work === 'function' ? work(prisma) : Promise.all(work as unknown[]))),
  };
  for (const [name, value] of Object.entries(base)) if (!(name in prisma)) Object.assign(prisma, { [name]: value });
  return prisma;
}

type Where = { AND?: Where | Where[]; clientId?: unknown; id?: { in?: string[]; notIn?: string[] }; caseClients?: { every?: { clientId?: { in?: string[] } } } };
/** Süzgeçteki izinli müvekkiller (`financeCaseWhere`); süzgeç mali değilse undefined. */
const financeIdsIn = (where: Where = {}): string[] | undefined =>
  where.caseClients?.every?.clientId?.in ?? (where.AND ? [where.AND].flat().map(financeIdsIn).find(Boolean) : undefined);

/**
 * Müvekkil mali izni (owner kararı 27.12.2026, soru 17-B). Büronun tek müvekkili `clientId`'dir, bütün dosyalar onundur. Hiç kimseye izin
 * VERMEZ; izinli kişiler `viewers` ile tek tek yazılır. Mali süzgeç gerçekten değerlendirilir; mali olmayan sorgu testin kendi sahtesine gider.
 */
export function withCaseFinance<T extends object>(prisma: T, { tenantId, viewers = [], clientId = 'cli-mali' }: { tenantId: string; viewers?: string[]; clientId?: string }): T {
  type Fn = (args: { where: Where }) => Promise<unknown>;
  const target = prisma as T & { case?: Record<string, Fn>; client?: Record<string, Fn> };
  const { count, findMany } = target.case ?? {};
  const wrapped = {
    count: async (args: { where: Where }) => {
      const ids = financeIdsIn(args.where);
      if (!ids && args.where.clientId === null) return 0; // müvekkili yazılmamış dosya yok
      return ids ? Number(ids.includes(clientId)) : count ? count(args) : 1;
    },
    findMany: async (args: { where: Where }) => {
      const ids = financeIdsIn(args.where);
      if (!ids) return findMany ? findMany(args) : [];
      return ids.includes(clientId) ? (args.where.id?.in ?? []).map((id) => ({ id })) : [];
    },
  };
  // Bağı silinmiş pay yok; işlem istemcisinin kendi `$queryRaw` sahtesi değişmez.
  if (!('$queryRaw' in prisma)) Object.assign(prisma, { $queryRaw: jest.fn(async () => []) });
  return Object.assign(prisma, {
    permissionGrant: fakeFinanceGrants({ tenantId, views: Object.fromEntries(viewers.map((userId) => [userId, [clientId]])) }),
    case: { ...target.case, ...wrapped },
    client: { count: async ({ where }: { where: Where }) => Number(!where.id?.notIn?.includes(clientId)), ...target.client },
  });
}
