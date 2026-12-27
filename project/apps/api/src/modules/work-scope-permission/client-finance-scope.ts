import { ForbiddenException } from '@nestjs/common';
import { PermissionGrantEffect, PermissionGrantScope, Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';

/**
 * Owner kararı 27.12.2026, soru 17 (B) — KİŞİ × MÜVEKKİL bazında mali görme izni. Kuralın TEK yeri burasıdır.
 *
 * - Taşıyıcı `PermissionGrant` (GLOBAL); anahtar müvekkil kimliğini taşır: her müvekkilin izni ayrı satır, ayrı denetim kaydıdır.
 * - Yalnız açık izin geçer: izin yoksa, süresi dolduysa ya da açık ret varsa kapalıdır. Rol (yönetici dahil), rütbe, dosya bağı,
 *   büro geneli masraf görünümü ve talebi kendisinin açmış olması izin yerine GEÇMEZ; hepsi ayrıca aranır.
 * - Dosya toplamı, dosyayla ilgisi olan bütün müvekkillerin iznini ister: biri eksikse toplam ve ondan bulunabilecek fark gösterilmez.
 * - Kapatma anahtarı yoktur. Yalnız otomatik testte (`NODE_ENV=test`) kapatılabilir; canlıda ayar dosyası kuralı gevşetemez.
 * - Müvekkil portalı ve zamanlanmış işler bu dosyayı çağırmaz: portal kişisi büro kullanıcısı değildir, sistem işinin görüntüleyeni yoktur.
 */
export const CLIENT_FINANCE_KEY_PREFIX = 'office.client_finance.view:';
/** `ClientFinanceScoped` dekoratörünün uca yazdığı işaret; kapsam kapısı da okur. */
export const CLIENT_FINANCE_SCOPE_META = 'r06c:clientFinanceScope';
export const CLIENT_FINANCE_TEST_SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';

type Db = Prisma.TransactionClient;

export const clientFinanceKey = (clientId: string): string => `${CLIENT_FINANCE_KEY_PREFIX}${clientId}`;

/** Anahtarın müvekkili; bu ailenin anahtarı değilse ya da kimlik boşsa null. */
export function clientIdOfFinanceKey(key: unknown): string | null {
  if (typeof key !== 'string' || !key.startsWith(CLIENT_FINANCE_KEY_PREFIX)) return null;
  const clientId = key.slice(CLIENT_FINANCE_KEY_PREFIX.length);
  return /^[\w-]{1,64}$/.test(clientId) ? clientId : null;
}

export function isClientFinanceScopeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !(env.NODE_ENV === 'test' && env[CLIENT_FINANCE_TEST_SWITCH] === 'off');
}

/** Kişinin mali bilgisini görebildiği müvekkiller. null = kural kapalı (yalnız test). Aktör ya da veritabanı yoksa boş liste (kapalı). */
export async function financeClientIds(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, now = new Date(),
): Promise<string[] | null> {
  if (!isClientFinanceScopeEnabled()) return null;
  if (!db || !tenantId || !userId) return [];
  const rows = await db.permissionGrant.findMany({
    where: {
      tenantId, subjectUserId: userId, permissionKey: { startsWith: CLIENT_FINANCE_KEY_PREFIX }, scope: PermissionGrantScope.GLOBAL,
      validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
    },
    select: { permissionKey: true, effect: true },
  });
  const allowed = new Set<string>();
  const denied = new Set<string>();
  for (const { permissionKey, effect } of rows) {
    const clientId = clientIdOfFinanceKey(permissionKey);
    if (clientId) (effect === PermissionGrantEffect.ALLOW ? allowed : denied).add(clientId);
  }
  return [...allowed].filter((clientId) => !denied.has(clientId));
}

/**
 * Bütün mali ilgilileri verilen müvekkillerden olan dosyalar: dosyanın müvekkilleri, masraf talebi olanlar ve avans hareketi olanlar.
 * Müvekkili bilinmeyen dosya eşleşmez (kapalı). Kısıtlı profil hareket sahibini okuyamaz; orada öteki üç iz aranır
 * ve sahibi okunamayan avansın tutarı ile hareketleri dosyayı görene de verilmez (`shared-case-advance.ts`).
 */
export function financeCaseWhere(ids: string[]): Prisma.CaseWhereInput {
  const known = { clientId: { in: ids } };
  return {
    AND: [
      { OR: [known, { clientId: null, caseClients: { some: {} } }] },
      { caseClients: { every: known } },
      { expenseRequests: { every: known } },
      ...(limited ? [] : [{ OR: [{ caseBalance: { is: null } }, { caseBalance: { is: { ledger: { every: { owners: { every: known } } } } } }] }]),
    ],
  };
}

/** Gösterilecek ya da işlenecek mali verinin ilgilileri. `office` = büronun bütün müvekkilleri (mizan gibi büro toplamları). */
export type FinanceSubject = { clientIds?: readonly (string | null | undefined)[]; cases?: Prisma.CaseWhereInput; office?: boolean };

/** İlgili müvekkillerden birinin bile izni eksikse true. Var olmayan dosyanın kapısı yoktur: "bulunamadı" yanıtını uç verir. */
export async function isClientFinanceHidden(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, subject: FinanceSubject,
): Promise<boolean> {
  const ids = await financeClientIds(db, tenantId, userId);
  if (!ids) return false;
  if (!db) return true;
  if (subject.clientIds?.some((clientId) => !clientId || !ids.includes(clientId))) return true;
  if (subject.cases) {
    const cases: Prisma.CaseWhereInput = { AND: [{ tenantId }, subject.cases] };
    // Sayım farkı: `NOT` süzgeci müvekkili boş dosyayı düşürürdü.
    const total = await db.case.count({ where: cases });
    if (total && (await db.case.count({ where: { AND: [cases, financeCaseWhere(ids)] } })) !== total) return true;
  }
  if (!subject.office) return false;
  // Kısıtlı profil: büroda avans hareketi varsa sahibi, hiçbir dosyada görünmeyen bir müvekkil olabilir → bütün müvekkillerin izni aranır.
  const ownerUnreadable = limited && !!(await db.balanceLedger.findFirst({ where: { tenantId }, select: { id: true } }));
  return (await db.client.count({
    where: {
      tenantId, id: { notIn: ids },
      ...(ownerUnreadable ? {} : { OR: [{ cases: { some: {} } }, { caseClients: { some: {} } }, { expenseRequests: { some: {} } }, { clientStatements: { some: {} } },
        ...(limited ? [] : [{ balanceLedgerOwners: { some: {} } }, { nativeStatementSets: { some: {} } }])] }),
    },
  })) > 0;
}

/**
 * Büronun BÜTÜN müvekkillerinin mali izni eksik mi? Sahibi yazılmamış mali kaydın (soru 14-A) varlığını yalnız bu izni tam olan görür.
 * Hiçbir müvekkile izni olmayan kişi, büroda henüz müvekkilli dosya yokken de göremez sayılır (kapalı kural).
 *
 * <remarks>Çağrıldığı yerler: closeFinanceHidden (dosya kapanışı), assertPermanentDeleteAllowedFor (kalıcı silme).</remarks>
 */
export async function isOfficeFinanceHidden(db: Db | undefined, tenantId: string, userId: string | null | undefined): Promise<boolean> {
  return (await financeClientIds(db, tenantId, userId))?.length === 0 || isClientFinanceHidden(db, tenantId, userId, { office: true });
}

const ASK = 'Bu izni büronun mali yetki sahibi kişi kartından müvekkil bazında verir.';
/** Hangi müvekkilin eksik olduğu, kaç müvekkil olduğu ve tutar yazılmaz. */
export const CLIENT_FINANCE_HIDDEN_NOTICE = `Mali bilgilerin tamamını görme izniniz olmadığı için gösterilmiyor. ${ASK}`;
export const CLIENT_FINANCE_SCOPE_DENIED = {
  code: 'CLIENT_FINANCE_SCOPE_DENIED',
  // Müvekkili yazılı olmayan dosya herkese kapalıdır; çözüm izin değil müvekkildir. Cümle herkese aynıdır, dosya hakkında bilgi vermez.
  message: `Bu kayıttaki müvekkil mali bilgilerinin tamamını görme izniniz yok. ${ASK} Dosyada müvekkil kayıtlı değilse önce müvekkil eklenmelidir.`,
} as const;

export async function assertClientFinanceVisible(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, subject: FinanceSubject,
): Promise<void> {
  if (await isClientFinanceHidden(db, tenantId, userId, subject)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
}

/** Liste süzgeci: yalnız mali bilgisi görülebilen dosyalar. null = kural kapalı (yalnız test). */
export async function financeCaseFilter(db: Db | undefined, tenantId: string, userId: string | null | undefined): Promise<Prisma.CaseWhereInput | null> {
  const ids = await financeClientIds(db, tenantId, userId);
  return ids && { tenantId, AND: [financeCaseWhere(ids)] };
}

/** Var olan bir dosya süzgecini mali izinle daraltır; ikisi de yoksa undefined (süzme yok). */
export async function withFinanceCases(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, caseFilter: Prisma.CaseWhereInput | undefined,
): Promise<Prisma.CaseWhereInput | undefined> {
  const finance = await financeCaseFilter(db, tenantId, userId);
  return finance ? { AND: [caseFilter ?? {}, finance] } : caseFilter;
}

/** Verilen dosyalardan mali bilgisi görülebilenler. null = kural kapalı (yalnız test). */
export async function financeVisibleCaseIds(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, caseIds: readonly string[],
): Promise<Set<string> | null> {
  const finance = await financeCaseFilter(db, tenantId, userId);
  if (!finance) return null;
  if (!db || !caseIds.length) return new Set();
  const rows = await db.case.findMany({ where: { id: { in: [...new Set(caseIds)] }, AND: [finance] }, select: { id: true } });
  return new Set(rows.map((row) => row.id));
}
