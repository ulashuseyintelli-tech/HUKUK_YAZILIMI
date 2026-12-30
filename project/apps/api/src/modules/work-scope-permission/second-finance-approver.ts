import { ConflictException, ForbiddenException } from '@nestjs/common';
import { PermissionGrantEffect, PermissionGrantScope, Prisma } from '@prisma/client';
import { findUnresolvedApprovalParties, isSameApprovalIdentity } from '../../common/approval-identity';
import { ASK, assertClientFinanceVisible, CLIENT_FINANCE_SCOPE_DENIED, isClientFinanceHidden, type FinanceSubject } from './client-finance-scope';

/**
 * Owner kararı 27.12.2026, soru 51 (B) — iki mali hak ve bunlara bağlı kurallar. Kuralın TEK yeri burasıdır.
 *
 * - `office.client_finance.manage` (mali yetki sahibi): müvekkil mali iznini verme / geri alma ve ikinci mali yetkiliyi belirleme hakkı.
 *   Yönetici rolü bu hakkı SAĞLAMAZ. Hiçbir uç bu satırı yazamaz, bitiremez, uzatamaz; yalnız kurulumda ayrı yayın adımıyla yazılır.
 * - `office.finance.second_approver` (ikinci mali yetkili): yalnız mali yetki sahibi verir, kendisine veremez.
 * - Her hakkın büroda TAM BİR etkin sahibi olabilir. Satır yoksa, birden çok sahip varsa ya da sahibin hesabı kapalıysa hak YOKTUR (kapalı).
 * - İkinci mali yetkili yokken iki kişi isteyen hiçbir mali işlem onaylanamaz ve yürütülemez. Talep açma, ret ve geri çekme açıktır.
 *
 * Yarış: hakkı değiştiren işlem ile onay / yürütme aynı danışma kilidinde sıralanır (`lockFinanceAuthorityInTx`). Kilit, işlemin hesap
 * satırı kilitlerinden ÖNCE alınır; READ COMMITTED'da kilitten sonraki okuma en son kaydı görür. Kurulum betiği de aynı kilidi alır.
 */
export const CLIENT_FINANCE_MANAGE_KEY = 'office.client_finance.manage';
export const SECOND_FINANCE_APPROVER_KEY = 'office.finance.second_approver';

type Db = Prisma.TransactionClient;

export const financeAuthorityLockKey = (tenantId: string): string => `finance-authority:${tenantId}`;

export interface FinanceAuthority {
  managerUserId: string | null;
  /** Yalnız mali yetki sahibi de belliyse ve iki hesabın AYRI kişiler olduğu kanıtlıysa dolu. */
  secondApproverUserId: string | null;
}

/** Hakkın büro içindeki TEK etkin sahibi; yoksa, birden çoksa ya da hesabı kapalıysa null. */
async function singleHolder(db: Db, tenantId: string, permissionKey: string, now: Date): Promise<string | null> {
  if (!tenantId) return null;
  const rows = await db.permissionGrant.findMany({
    where: {
      tenantId, permissionKey, scope: PermissionGrantScope.GLOBAL, validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
    },
    select: { subjectUserId: true, effect: true },
  });
  const holders = new Set(rows.filter((row) => row.effect === PermissionGrantEffect.ALLOW).map((row) => row.subjectUserId));
  if (holders.size !== 1) return null;
  const [holder] = holders;
  if (rows.some((row) => row.effect === PermissionGrantEffect.DENY && row.subjectUserId === holder)) return null;
  const account = await db.user.findFirst({ where: { id: holder, tenantId, isActive: true }, select: { id: true } });
  return account?.id ?? null;
}

/** Müvekkil mali iznini verebilen tek hesap; yoksa null (kimse veremez). */
export const financeManagerId = (db: Db, tenantId: string, now = new Date()): Promise<string | null> =>
  singleHolder(db, tenantId, CLIENT_FINANCE_MANAGE_KEY, now);

/** İki hesabın kart ve TCKN ile kanıtlı AYRI kişiler olup olmadığı; kanıt yoksa false (kapalı). */
export async function areProvenDistinctPeople(db: Db, tenantId: string, a: string, b: string): Promise<boolean> {
  if (await isSameApprovalIdentity(db, a, b, tenantId)) return false;
  return (await findUnresolvedApprovalParties(db, tenantId, [{ party: 'REQUESTER', userId: a }, { party: 'APPROVER', userId: b }])).length === 0;
}

export async function readFinanceAuthority(db: Db, tenantId: string, now = new Date()): Promise<FinanceAuthority> {
  const managerUserId = await financeManagerId(db, tenantId, now);
  if (!managerUserId) return { managerUserId: null, secondApproverUserId: null };
  const second = await singleHolder(db, tenantId, SECOND_FINANCE_APPROVER_KEY, now);
  return { managerUserId, secondApproverUserId: second && await areProvenDistinctPeople(db, tenantId, managerUserId, second) ? second : null };
}

/**
 * `CHANGE`: hakkı yazan ya da sona erdiren işlem (tek başına). `USE`: hakka dayanan onay / yürütme (birbirini bekletmez, değişikliği bekletir).
 *
 * <remarks>`CHANGE` ile çağrıldığı yerler: izin verme / geri alma ve ikinci yetkiliyi belirleme uçları, hesap kapatma (`runDeparture`:
 * erişimi dondurma, avukat ve personel pasifleştirme).</remarks>
 */
export async function lockFinanceAuthorityInTx(tx: Db, tenantId: string, mode: 'CHANGE' | 'USE'): Promise<void> {
  const key = financeAuthorityLockKey(tenantId);
  if (mode === 'CHANGE') await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
}

/**
 * Para yazan işlemin İLK işi: müvekkil mali izni (soru 17-B) değişikliğe kapatılır ve kilit altında yeniden okunur. İstek girişindeki kapı
 * erken rettir; o kapıdan sonra tamamlanan iptal burada görülür, burada izin bulan yazım bitmeden iptal tamamlanamaz.
 * Hesap satırı, avans ve ortak kalan kilitlerinden ÖNCE çağrılır (izin uçları da bu kilidi önce alır); sonra alınırsa karşılıklı kilitlenir.
 *
 * <remarks>
 * Çağrıldığı yerler: ClientPayoutService.runPayoutCreationTransaction, ClientOffsetService.createOffset / reverseOffset,
 * CaseBalanceService.credit (doğrudan giriş) / debit / postExpenseActual, CollectionService.create (insan aktör) / completeHeldAllocation,
 * CaseService.updateCollection, BankService.matchTransaction, DispositionPostingService.recommend / post, ExpenseRequestService (yeni talep,
 * paket, açılış ve aşama seti), ClientPayoutService.requestPayout, AdvanceCorrectionService talepleri, BalanceLedgerOwnerService.assign,
 * UnownedExpenseService, AccountingJournalManualAdjustmentService. Kaydından çözülen ilgililer: `assertClientFinanceOfRecordInTx`.
 * </remarks>
 */
export async function assertClientFinanceVisibleInTx(tx: Db, tenantId: string, userId: string | null | undefined, subject: FinanceSubject): Promise<void> {
  await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
  await assertClientFinanceVisible(tx, tenantId, userId, subject);
}

/**
 * `assertClientFinanceVisibleInTx` ile aynı kilit ve okuma; yanıtı çağıran verir. Çağrıldığı yerler: ExpenseRequestService.recordPayment / cancel /
 * reversePaymentForActor (olmayan taleple aynı 404), PortalService.createPortalUser, ClientService.update (ekstrenin gideceği adres).
 */
export async function clientFinanceHiddenInTx(tx: Db, tenantId: string, userId: string | null | undefined, subject: FinanceSubject): Promise<boolean> {
  await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
  return isClientFinanceHidden(tx, tenantId, userId, subject);
}

/** Owner kararı 27.12.2026, soru 17 (B) — portal hesabı: parolayı belirleyen kişi müvekkilin portalda gördüğü mali bilgiyi okuyabilir. */
export const PORTAL_ACCESS_FINANCE_DENIED = {
  code: CLIENT_FINANCE_SCOPE_DENIED.code,
  message: `Portal hesabı müvekkilin mali bilgilerini gösterir. Hesap açmak ve parola belirlemek için bu müvekkilin mali bilgilerini görme izniniz olmalıdır. ${ASK}`,
} as const;

export const FINANCE_MANAGER_REQUIRED = {
  code: 'CLIENT_FINANCE_MANAGER_REQUIRED',
  message: 'Müvekkil mali iznini yalnız mali yetki sahibi verebilir ve geri alabilir; yönetici olmak yetmez.',
} as const;

/** Yetki yönetimi: aktör büronun tek mali yetki sahibi değilse 403. */
export async function assertFinanceManager(db: Db, tenantId: string, actorUserId: string): Promise<void> {
  if ((await financeManagerId(db, tenantId)) !== actorUserId) throw new ForbiddenException(FINANCE_MANAGER_REQUIRED);
}

/** Hesap, mali yetki sahibi ya da ikinci mali yetkili için YAZILMIŞ bir hak taşıyor mu (hak o an kapalı sayılsa bile). */
export async function holdsFinanceAuthority(
  db: Db, tenantId: string, userId: string, keys: readonly string[] = [CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY],
): Promise<boolean> {
  return !!(await db.permissionGrant.findFirst({
    where: {
      tenantId, subjectUserId: userId, permissionKey: { in: [...keys] }, scope: PermissionGrantScope.GLOBAL, effect: PermissionGrantEffect.ALLOW,
      OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
    },
    select: { id: true },
  }));
}

/** Yöneticinin mali yetki sahibinin hesabını kapatarak hakkı düşürmesini engeller. Caller: `assertManagerContinuityInTx` (CLOSE_ACCOUNT). */
export async function assertNotFinanceManagerAccount(db: Db, tenantId: string, userId: string): Promise<void> {
  if (!(await holdsFinanceAuthority(db, tenantId, userId, [CLIENT_FINANCE_MANAGE_KEY]))) return;
  throw new ConflictException({
    code: 'FINANCE_MANAGER_ACCOUNT_PROTECTED',
    message: 'Bu hesap büronun mali yetki sahibidir; ekrandan kapatılamaz. Önce mali yetki kurulum adımıyla başka bir hesaba geçirilmelidir.',
  });
}

/**
 * İki kişi isteyen onay MALİ midir? Yalnız dosya durumu değişikliği (hukuki iş akışı) mali değildir; alacak kalemi, tahsilat iptali, mali
 * kapanış ve bütün müvekkil hesabı onayları malidir. Tanınmayan ya da sonradan eklenen tür mali sayılır (kapalı).
 */
export const isFinancialApproval = (req: { actionCode: string; targetType: string }): boolean =>
  !(req.actionCode === 'CHANGE_STATUS' && req.targetType === 'LegalCase');

export const SECOND_FINANCE_APPROVER_MISSING = {
  code: 'SECOND_FINANCE_APPROVER_MISSING',
  message: 'İkinci mali yetkili henüz belirlenmedi. Belirlenene kadar ikinci kişi onayı gereken mali işlemler onaylanamaz ve yürütülemez; talep bekler.',
} as const;
export const FINANCE_APPROVER_NOT_AUTHORIZED = {
  code: 'FINANCE_APPROVER_NOT_AUTHORIZED',
  message: 'Mali onayı yalnız büronun mali yetki sahibi ya da ikinci mali yetkilisi verebilir.',
} as const;
export const FINANCE_APPROVAL_SUPERSEDED = {
  code: 'FINANCE_APPROVAL_SUPERSEDED',
  message: 'İşlem yürütülmedi: kayıtlı onayı veren kişi şu anda mali yetki sahibi ya da ikinci mali yetkili değil. Yeni onay gerekir.',
} as const;

/** Onayı verebilecek hesaplar. Boş küme = ikinci mali yetkili yok, kimse veremez. */
export async function financeApprovers(db: Db, tenantId: string): Promise<ReadonlySet<string>> {
  const { managerUserId, secondApproverUserId } = await readFinanceAuthority(db, tenantId);
  return new Set(managerUserId && secondApproverUserId ? [managerUserId, secondApproverUserId] : []);
}

/**
 * Mali KARAR: ikinci mali yetkili belirli olmalı ve onaylayan, sahip ya da bu kişi olmalıdır. Talep edenden ayrı kişi olması çağıranın kendi
 * kuralıdır. `lockFinanceAuthorityInTx(tx, …, 'USE')` işlemin başında alınmış olmalıdır. Görme izni denetiminden SONRA çağrılır.
 * Callers: OfficeApprovalService.authorizeDecisionInTx (genel motor), ExpenseRequestService.decideDistribution, mali bildirim onayları.
 */
export async function assertFinanceDecisionInTx(tx: Db, tenantId: string, approverUserId: string): Promise<void> {
  const allowed = await financeApprovers(tx, tenantId);
  if (allowed.size === 0) throw new ConflictException(SECOND_FINANCE_APPROVER_MISSING);
  if (!allowed.has(approverUserId)) throw new ForbiddenException(FINANCE_APPROVER_NOT_AUTHORIZED);
}

/**
 * Onaylanmış mali işlemin YÜRÜTÜLMESİ: onayı veren kişi(ler) hâlâ sahip ya da ikinci mali yetkili olmalıdır; yetki arada geri alındıysa
 * yürütme olmaz. Kilit koşulu kararla aynıdır.
 * Callers: ödeme kesinleştirme, dağıtım kaydı, masraf e-postası, mali bildirim gönderimi, alacak kalemi oluşumu.
 */
export async function assertFinanceExecutionInTx(tx: Db, tenantId: string, recordedApprovers: ReadonlyArray<string | null | undefined>): Promise<void> {
  const allowed = await financeApprovers(tx, tenantId);
  if (allowed.size === 0) throw new ConflictException(SECOND_FINANCE_APPROVER_MISSING);
  if (!recordedApprovers.length || recordedApprovers.some((id) => !id || !allowed.has(id))) throw new ConflictException(FINANCE_APPROVAL_SUPERSEDED);
}
