import { CLIENT_FINANCE_MANAGE_KEY } from '../second-finance-approver';

/**
 * Taklit Prisma'ya mali yetki sahibini ekler (S39): kural gerçek `financeManagerId` ile çalışır, yalnız satırlar taklittir. Kimlik
 * verilmezse büroda mali yetki taşıyan kimse yoktur.
 *
 * <remarks>Çağrıldığı yerler: gönderim ayarı, avukat güncelleme ve kart bağlama saf testleri.</remarks>
 */
export function withFinanceManager<T extends object>(prisma: T, managerUserId: string | null = null): T {
  const db = prisma as Record<string, any>;
  db.$executeRaw ??= jest.fn(async () => 0);
  db.$transaction ??= jest.fn(async (work: (tx: unknown) => unknown) => work(db));
  db.permissionGrant = {
    ...db.permissionGrant,
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async ({ where }: { where: { permissionKey?: unknown } }) =>
      managerUserId && where.permissionKey === CLIENT_FINANCE_MANAGE_KEY ? [{ subjectUserId: managerUserId, effect: 'ALLOW', validFrom: new Date(0) }] : []),
  };
  db.user = { ...db.user, findFirst: db.user?.findFirst ?? jest.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) };
  return prisma;
}
