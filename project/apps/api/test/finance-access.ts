import type { PrismaClient } from '@prisma/client';

/**
 * Müvekkil mali izni için ortak test kurulumu (owner kararı 27.12.2026, soru 17-B ve 51-B; "ilgili bütün testler kural açıkken koşar").
 *
 * Kural testte de açıktır ve kapatılamaz. Mali bilgi okuyan ya da yazan test, gereken izni BURADAN ve AÇIKÇA verir: hangi kullanıcı, hangi
 * müvekkil. Bu dosya kendiliğinden hiçbir satır yazmaz; ortak kurulum (`jest-db-setup.ts`) ve dünya fikstürleri onu çağırmaz.
 *
 * Anahtarlar burada yazılıdır: kaynak modül kısıtlı profil bayrağını yüklenirken okur, fikstür onu erken yüklememelidir.
 */
const VIEW = 'office.client_finance.view:';
const MANAGE = 'office.client_finance.manage';
const SECOND = 'office.finance.second_approver';

type Db = Pick<PrismaClient, 'permissionGrant'>;
export type FinanceGrantRow = {
  tenantId: string; subjectUserId: string; permissionKey: string; effect: 'ALLOW' | 'DENY'; scope: 'GLOBAL';
  validFrom: Date; validUntil: Date | null; grantedByUserId: string | null; reason: string;
};

const REASON = 'test-mali-izin';
const row = (tenantId: string, subjectUserId: string, permissionKey: string): FinanceGrantRow => {
  if (!tenantId || !subjectUserId || permissionKey === VIEW) throw new Error('Mali izin testi: büro, kullanıcı ve müvekkil açıkça verilmelidir.');
  return { tenantId, subjectUserId, permissionKey, effect: 'ALLOW', scope: 'GLOBAL', validFrom: new Date('2020-01-01T00:00:00Z'), validUntil: null, grantedByUserId: null, reason: REASON };
};

/** Tek kullanıcıya, adı verilen müvekkillerin mali bilgisini görme izni. En az bir müvekkil ister. */
export async function grantClientFinance(db: Db, tenantId: string, userId: string, ...clientIds: string[]): Promise<void> {
  if (!clientIds.length) throw new Error('Mali izin testi: müvekkil verilmedi.');
  await db.permissionGrant.createMany({ data: clientIds.map((clientId) => row(tenantId, userId, `${VIEW}${clientId}`)) });
}

/** Kullanıcının mali görme izinlerini siler; müvekkil verilmezse hepsini. Mali yetki sahipliğine dokunmaz. */
export async function revokeClientFinance(db: Db, tenantId: string, userId: string, ...clientIds: string[]): Promise<void> {
  await db.permissionGrant.deleteMany({
    where: { tenantId, subjectUserId: userId, permissionKey: clientIds.length ? { in: clientIds.map((clientId) => `${VIEW}${clientId}`) } : { startsWith: VIEW } },
  });
}

/** Büronun mali yetki sahibi. Hak tek kişiliktir: önceki sahip düşer. Görme izni VERMEZ. */
export async function appointFinanceManager(db: Db, tenantId: string, userId: string): Promise<void> {
  await db.permissionGrant.deleteMany({ where: { tenantId, permissionKey: MANAGE } });
  await db.permissionGrant.createMany({ data: [row(tenantId, userId, MANAGE)] });
}

/**
 * İkinci mali yetkili; `null` hakkı boşaltır. Ürün, sahip ile bu kişinin kart ve TCKN ile AYRI kişi olduğu kanıtlı değilse hakkı yok sayar.
 * Görme izni VERMEZ.
 */
export async function appointSecondFinanceApprover(db: Db, tenantId: string, userId: string | null): Promise<void> {
  await db.permissionGrant.deleteMany({ where: { tenantId, permissionKey: SECOND } });
  if (userId) await db.permissionGrant.createMany({ data: [row(tenantId, userId, SECOND)] });
}

/** Bellekteki izinler: yalnız yazılan kişi ve müvekkil. */
export type FakeFinanceAccess = { tenantId: string; views?: Readonly<Record<string, readonly string[]>>; manager?: string; second?: string };

/**
 * Taklit Prisma kullanan birim testleri için `permissionGrant` karşılığı: `{ ...prisma, permissionGrant: fakeFinanceGrants({ … }) }`.
 * Yalnız verilen satırları döner; süzgeci uygular, tanımadığı süzgeçte hata verir (sessizce izin üretmez).
 */
export function fakeFinanceGrants({ tenantId, views = {}, manager, second }: FakeFinanceAccess) {
  const rows = [
    ...Object.entries(views).flatMap(([userId, clientIds]) => clientIds.map((clientId) => row(tenantId, userId, `${VIEW}${clientId}`))),
    ...(manager ? [row(tenantId, manager, MANAGE)] : []),
    ...(second ? [row(tenantId, second, SECOND)] : []),
  ];
  const text = (value: string, filter: unknown): boolean => {
    if (filter === undefined) return true;
    if (typeof filter === 'string') return value === filter;
    const { in: list, startsWith, ...rest } = filter as { in?: string[]; startsWith?: string };
    if (Object.keys(rest).length || (!list && startsWith === undefined)) throw new Error(`fakeFinanceGrants: tanınmayan süzgeç ${JSON.stringify(filter)}`);
    return (!list || list.includes(value)) && (startsWith === undefined || value.startsWith(startsWith));
  };
  const select = (where: Record<string, unknown> = {}) => {
    // Geçerlilik süzgeci (`validFrom`, `OR: validUntil`) her satırda sağlanır.
    const { tenantId: tenant, subjectUserId, permissionKey, scope, effect, validFrom: _from, OR: _until, ...rest } = where;
    if (Object.keys(rest).length) throw new Error(`fakeFinanceGrants: tanınmayan alan ${Object.keys(rest).join(', ')}`);
    return rows.filter((grant) => text(grant.tenantId, tenant) && text(grant.subjectUserId, subjectUserId) && text(grant.permissionKey, permissionKey)
      && text(grant.scope, scope) && text(grant.effect, effect));
  };
  return {
    findMany: jest.fn(async (args?: { where?: Record<string, unknown> }) => select(args?.where)),
    findFirst: jest.fn(async (args?: { where?: Record<string, unknown> }) => select(args?.where)[0] ?? null),
  };
}
