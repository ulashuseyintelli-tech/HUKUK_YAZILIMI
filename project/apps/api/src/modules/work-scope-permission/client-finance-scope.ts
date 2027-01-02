import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PermissionGrantEffect, PermissionGrantScope, Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';

/**
 * Owner kararı 27.12.2026, soru 17 (B) — KİŞİ × MÜVEKKİL bazında mali görme izni. Kuralın TEK yeri burasıdır.
 *
 * - Taşıyıcı `PermissionGrant` (GLOBAL); anahtar müvekkil kimliğini taşır: her müvekkilin izni ayrı satır, ayrı denetim kaydıdır.
 * - Yalnız açık izin geçer: izin yoksa, süresi dolduysa ya da açık ret varsa kapalıdır. Rol (yönetici dahil), rütbe, dosya bağı,
 *   büro geneli masraf görünümü ve talebi kendisinin açmış olması izin yerine GEÇMEZ; hepsi ayrıca aranır.
 * - Dosya toplamı, dosyayla ilgisi olan bütün müvekkillerin iznini ister: biri eksikse toplam ve ondan bulunabilecek fark gösterilmez.
 * - Kapatma anahtarı YOKTUR; otomatik testte de kural açıktır (owner kararı 27.12.2026, 6. başlık). Sabitleyen test: `client-finance-rule-always-on.spec.ts`.
 * - Müvekkil portalı ve zamanlanmış işler bu dosyayı çağırmaz: portal kişisi büro kullanıcısı değildir, sistem işinin görüntüleyeni yoktur.
 */
export const CLIENT_FINANCE_KEY_PREFIX = 'office.client_finance.view:';
/** `ClientFinanceScoped` dekoratörünün uca yazdığı işaret; kapsam kapısı da okur. */
export const CLIENT_FINANCE_SCOPE_META = 'r06c:clientFinanceScope';

type Db = Prisma.TransactionClient;

export const clientFinanceKey = (clientId: string): string => `${CLIENT_FINANCE_KEY_PREFIX}${clientId}`;

/** Anahtarın müvekkili; bu ailenin anahtarı değilse ya da kimlik boşsa null. */
export function clientIdOfFinanceKey(key: unknown): string | null {
  if (typeof key !== 'string' || !key.startsWith(CLIENT_FINANCE_KEY_PREFIX)) return null;
  const clientId = key.slice(CLIENT_FINANCE_KEY_PREFIX.length);
  return /^[\w-]{1,64}$/.test(clientId) ? clientId : null;
}

/** Kişinin mali bilgisini görebildiği müvekkiller. Aktör ya da veritabanı yoksa boş liste (kapalı). */
export async function financeClientIds(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, now = new Date(),
): Promise<string[]> {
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
 * Dosya ekstresinin müvekkili de sayılır. Müvekkili bilinmeyen dosya eşleşmez (kapalı). `advanceOwners` kapalıysa (kısıtlı rol hareketin sahibini
 * okuyamıyor) öteki üç iz aranır ve avansın tutarı ile hareketleri dosyayı görene de verilmez (`shared-case-advance.ts`).
 */
export function financeCaseWhere(ids: string[], advanceOwners = !limited): Prisma.CaseWhereInput {
  const known = { clientId: { in: ids } };
  return {
    AND: [
      { OR: [known, { clientId: null, caseClients: { some: {} } }] },
      { caseClients: { every: known } },
      { expenseRequests: { every: known } },
      { clientStatements: { every: known } },
      ...(!advanceOwners ? [] : [{ OR: [{ caseBalance: { is: null } }, { caseBalance: { is: { ledger: { every: { owners: { every: known } } } } } }] }]),
    ],
  };
}

/**
 * Avans hareketinin sahibi aranacak mı? Tam profilde hep. Kısıtlı profilde rolün bugünkü hakkına bakılır: ek hak dosyası
 * (`scripts/f03-rights-r06-ek.sql`) sahibi ya da hareketin türünü okunur yaptıysa tam profilin koşulu uygulanır. Tür okunuyor ama sahip
 * okunamıyorsa koşulu veritabanı reddeder ve yanıt kapalı kalır; sahibi bilinmeyen tutar gösterilmez.
 *
 * <remarks>Çağrıldığı yerler: isClientFinanceHidden(), financeCaseFilter().</remarks>
 */
async function checksAdvanceOwners(db: Db): Promise<boolean> {
  if (!limited) return true;
  const [row] = await db.$queryRaw<{ open: boolean }[]>`
    SELECT has_any_column_privilege('public."BalanceLedgerOwner"', 'SELECT') OR has_column_privilege('public."BalanceLedger"', 'entryKind', 'SELECT') AS "open"`;
  return row?.open !== false;
}

/**
 * Dağıtım, müvekkile ödeme ya da mahsup payı, dosyada artık bulunmayan bir müvekkil bağını gösteren dosyalar. Pay satırları müvekkili değil
 * yalnız bağın kimliğini taşır; bağ silinmişse payın kime ait olduğu OKUNAMAZ ve tahmin edilmez. Sahibi yazılmamış mali kayıtla aynı ölçü
 * uygulanır (soru 14-A ve 17-B): bu dosyayı yalnız bütün müvekkillere mali izni olan görür.
 */
async function caseIdsWithUnlinkedShare(db: Db, tenantId: string): Promise<string[]> {
  const rows = await db.$queryRaw<{ caseId: string }[]>`
    SELECT DISTINCT share."caseId" FROM (
      SELECT d."caseId", d."caseClientId" FROM "CollectionDisposition" d WHERE d."tenantId" = ${tenantId}
      UNION ALL
      SELECT d."caseId", l."caseClientId" FROM "CollectionDisposition" d JOIN "CollectionDispositionLine" l ON l."dispositionId" = d."id" WHERE d."tenantId" = ${tenantId}
      UNION ALL
      SELECT p."caseId", p."caseClientId" FROM "ClientPayout" p WHERE p."tenantId" = ${tenantId}
      UNION ALL
      SELECT o."payableCaseId", o."payableCaseClientId" FROM "ClientOffset" o WHERE o."tenantId" = ${tenantId}
    ) share
    WHERE share."caseClientId" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "CaseClient" link WHERE link."id" = share."caseClientId" AND link."caseId" = share."caseId")`;
  return rows.map((row) => row.caseId);
}

const lacksAnyClient = async (db: Db, tenantId: string, ids: string[]): Promise<boolean> => (await db.client.count({ where: { tenantId, id: { notIn: ids } } })) > 0;

/** Gösterilecek ya da işlenecek mali verinin ilgilileri. `office` = büronun bütün müvekkilleri (mizan gibi büro toplamları). */
export type FinanceSubject = { clientIds?: readonly (string | null | undefined)[]; cases?: Prisma.CaseWhereInput; office?: boolean };

/** İlgili müvekkillerden birinin bile izni eksikse true. Var olmayan dosyanın kapısı yoktur: "bulunamadı" yanıtını uç verir. */
export async function isClientFinanceHidden(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, subject: FinanceSubject,
): Promise<boolean> {
  const ids = await financeClientIds(db, tenantId, userId);
  if (!db) return true;
  if (subject.clientIds?.some((clientId) => !clientId || !ids.includes(clientId))) return true;
  if (subject.cases) {
    const cases: Prisma.CaseWhereInput = { AND: [{ tenantId }, subject.cases] };
    // Sayım farkı: `NOT` süzgeci müvekkili boş dosyayı düşürürdü.
    const total = await db.case.count({ where: cases });
    if (total && (await db.case.count({ where: { AND: [cases, financeCaseWhere(ids, await checksAdvanceOwners(db))] } })) !== total) return true;
    const unlinked = total ? await caseIdsWithUnlinkedShare(db, tenantId) : [];
    if (unlinked.length && (await db.case.count({ where: { AND: [cases, { id: { in: unlinked } }] } })) && (await lacksAnyClient(db, tenantId, ids))) return true;
  }
  if (!subject.office) return false;
  // Kısıtlı profilde (ek hak verilmiş olsa da: hazır ekstre kümelerinin sahibi yine okunamaz) avans hareketinin, her profilde bağı silinmiş payın sahibi hiçbir dosyada görünmeyen bir müvekkil olabilir → bütün
  // müvekkillerin izni aranır.
  const ownerUnreadable = (limited && !!(await db.balanceLedger.findFirst({ where: { tenantId }, select: { id: true } })))
    || (await caseIdsWithUnlinkedShare(db, tenantId)).length > 0;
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
 * <remarks>Çağrıldığı yerler: closeFinanceHidden (dosya kapanışı), assertPermanentDeleteAllowedFor (reddin nedeni ne kadar yazılır),
 * BankController.assertOfficeFinanceVisible (eşleşmemiş banka hareketi, banka toplamları).</remarks>
 */
export async function isOfficeFinanceHidden(db: Db | undefined, tenantId: string, userId: string | null | undefined): Promise<boolean> {
  return (await financeClientIds(db, tenantId, userId)).length === 0 || isClientFinanceHidden(db, tenantId, userId, { office: true });
}

export const ASK = 'Bu izni büronun mali yetki sahibi kişi kartından müvekkil bazında verir.';
/** Hangi müvekkilin eksik olduğu, kaç müvekkil olduğu ve tutar yazılmaz. */
export const CLIENT_FINANCE_HIDDEN_NOTICE = `Mali bilgilerin tamamını görme izniniz olmadığı için gösterilmiyor. ${ASK}`;
export const CLIENT_FINANCE_SCOPE_DENIED = {
  code: 'CLIENT_FINANCE_SCOPE_DENIED',
  // Müvekkili yazılı olmayan dosya herkese kapalıdır; çözüm izin değil müvekkildir. Cümle herkese aynıdır, dosya hakkında bilgi vermez.
  message: `Bu kayıttaki müvekkil mali bilgilerinin tamamını görme izniniz yok. ${ASK} Dosyada müvekkil kayıtlı değilse önce müvekkil eklenmelidir.`,
} as const;

/** Owner kararı 27.12.2026, soru 17 (B) — ekstre müvekkilin kayıtlı e-posta adresine gider; adresi değiştiren kişi ekstreyi kendisine yönlendirebilir. */
export const STATEMENT_ADDRESS_FINANCE_DENIED = {
  code: CLIENT_FINANCE_SCOPE_DENIED.code,
  message: `Müvekkilin hesap ekstresi kayıtlı e-posta adresine gönderilir. Bu adresi değiştirmek için müvekkilin mali bilgilerini görme izniniz olmalıdır; hiçbir değişiklik kaydedilmedi. ${ASK}`,
} as const;

export async function assertClientFinanceVisible(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, subject: FinanceSubject,
): Promise<void> {
  if (await isClientFinanceHidden(db, tenantId, userId, subject)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
}

/**
 * Soru 61 (A) — müvekkilin genel ekstresi bütün dosyalarını kapsar; ortak dosyanın öteki müvekkilinde izin eksikse üretilmez. Ret dosyada
 * tahsilat aranmadan verilir: yanıt, mahsupsuz tahsilatın varlığıyla değişmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientStatementController.createClientLevel / supersede / listByClient (genel ekstre)
 * - ClientStatementNativeController.create / supersede (para birimi başına ekstre)
 * </remarks>
 */
export async function assertClientStatementCasesVisible(db: Db | undefined, tenantId: string, userId: string, clientId: string): Promise<void> {
  if (await isClientStatementHidden(db, tenantId, userId, clientId)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
}

/** Aynı ölçü, ret yerine sonuç. Callers: assertClientStatementCasesVisible; ClientStatementController.runMonthlyDeliveryNow (aylık koşunun satırları). */
export const isClientStatementHidden = (db: Db | undefined, tenantId: string, userId: string, clientId: string): Promise<boolean> =>
  isClientFinanceHidden(db, tenantId, userId, { clientIds: [clientId], cases: { OR: [{ clientId }, { caseClients: { some: { clientId } } }] } });

/**
 * Dosya / müvekkil kapsamı dışındaki mali kaydın yanıtı: var olmayan kayıtla AYNI. Uç kapısı (`ClientFinanceScopeGuard`) bulunamayan
 * kayıtta büronun bütün müvekkillerine izinli olmayana 403 verir; burada da o kişi aynı 403'ü, ötekiler "bulunamadı" yanıtını alır.
 * Caller: kapsamı serviste sorulan, kendi kimliğiyle açılan mali kayıtlar (belge seti, ekstre teslimi, müvekkil onayı).
 */
export async function refuseOutOfScopeFinanceRecord(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, notFoundMessage: string,
): Promise<never> {
  await assertClientFinanceVisible(db, tenantId, userId, { office: true });
  throw new NotFoundException(notFoundMessage);
}

/** Liste süzgeci: yalnız mali bilgisi görülebilen dosyalar. */
export async function financeCaseFilter(db: Db | undefined, tenantId: string, userId: string | null | undefined): Promise<Prisma.CaseWhereInput> {
  const ids = await financeClientIds(db, tenantId, userId);
  const unlinked = db && ids.length ? await caseIdsWithUnlinkedShare(db, tenantId) : [];
  const closed = db && unlinked.length && (await lacksAnyClient(db, tenantId, ids)) ? [{ id: { notIn: unlinked } }] : [];
  return { tenantId, AND: [financeCaseWhere(ids, db && ids.length ? await checksAdvanceOwners(db) : undefined), ...closed] };
}

/** Var olan bir dosya süzgecini mali izinle daraltır. */
export async function withFinanceCases(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, caseFilter: Prisma.CaseWhereInput | undefined,
): Promise<Prisma.CaseWhereInput> {
  return { AND: [caseFilter ?? {}, await financeCaseFilter(db, tenantId, userId)] };
}

/** Verilen dosyalardan mali bilgisi görülebilenler. */
export async function financeVisibleCaseIds(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, caseIds: readonly string[],
): Promise<Set<string>> {
  const finance = await financeCaseFilter(db, tenantId, userId);
  if (!db || !caseIds.length) return new Set();
  const rows = await db.case.findMany({ where: { id: { in: [...new Set(caseIds)] }, AND: [finance] }, select: { id: true } });
  return new Set(rows.map((row) => row.id));
}
