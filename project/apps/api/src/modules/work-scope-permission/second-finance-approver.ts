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

interface Holder { userId: string; since: Date }

/** Hakkın büro içindeki TEK etkin sahibi ve bugünkü yetkisinin başlangıcı; yoksa, birden çoksa ya da hesabı kapalıysa null. */
async function singleHolder(db: Db, tenantId: string, permissionKey: string, now: Date): Promise<Holder | null> {
  if (!tenantId) return null;
  const rows = await db.permissionGrant.findMany({
    where: {
      tenantId, permissionKey, scope: PermissionGrantScope.GLOBAL, validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }],
    },
    select: { subjectUserId: true, effect: true, validFrom: true },
  });
  const holders = new Set(rows.filter((row) => row.effect === PermissionGrantEffect.ALLOW).map((row) => row.subjectUserId));
  if (holders.size !== 1) return null;
  const [holder] = holders;
  if (rows.some((row) => row.effect === PermissionGrantEffect.DENY && row.subjectUserId === holder)) return null;
  const account = await db.user.findFirst({ where: { id: holder, tenantId, isActive: true }, select: { id: true } });
  if (!account) return null;
  const starts = rows.filter((row) => row.effect === PermissionGrantEffect.ALLOW).map((row) => row.validFrom.getTime());
  return { userId: account.id, since: new Date(Math.min(...starts)) };
}

/** Müvekkil mali iznini verebilen tek hesap; yoksa null (kimse veremez). */
export const financeManagerId = async (db: Db, tenantId: string, now = new Date()): Promise<string | null> =>
  (await singleHolder(db, tenantId, CLIENT_FINANCE_MANAGE_KEY, now))?.userId ?? null;

/** İki hesabın kart ve TCKN ile kanıtlı AYRI kişiler olup olmadığı; kanıt yoksa false (kapalı). */
export async function areProvenDistinctPeople(db: Db, tenantId: string, a: string, b: string): Promise<boolean> {
  if (await isSameApprovalIdentity(db, a, b, tenantId)) return false;
  return (await findUnresolvedApprovalParties(db, tenantId, [{ party: 'REQUESTER', userId: a }, { party: 'APPROVER', userId: b }])).length === 0;
}

/** Callers: readFinanceAuthority, financeApprovers, assertFinanceExecutionInTx, reopenSupersededFinanceApprovalsInTx. */
export async function readFinanceHolders(db: Db, tenantId: string, now = new Date()): Promise<{ manager: Holder | null; second: Holder | null }> {
  const manager = await singleHolder(db, tenantId, CLIENT_FINANCE_MANAGE_KEY, now);
  if (!manager) return { manager: null, second: null };
  const second = await singleHolder(db, tenantId, SECOND_FINANCE_APPROVER_KEY, now);
  return { manager, second: second && await areProvenDistinctPeople(db, tenantId, manager.userId, second.userId) ? second : null };
}

export async function readFinanceAuthority(db: Db, tenantId: string, now = new Date()): Promise<FinanceAuthority> {
  const { manager, second } = await readFinanceHolders(db, tenantId, now);
  return { managerUserId: manager?.userId ?? null, secondApproverUserId: second?.userId ?? null };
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
  message: 'İşlem yürütülmedi: kayıtlı onayı veren kişi şu anda mali yetki sahibi ya da ikinci mali yetkili değil ya da onay, bugünkü yetkisinden önce verilmiş. Yeni onay gerekir.',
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
 * Owner kararı 31.12.2026, S2: ikinci mali yetkili avukat kartı olmayan bir çalışan (ör. muhasebe) olabilir. Böyle bir yetkili yalnız aşağıdaki
 * para işlemlerini onaylar. Müvekkile giden mali ileti (masraf e-postası, mali bildirim) avukat onayı ister (S34-A), dosya durumu hukuki
 * karardır: ikisi de burada yoktur. Listede olmayan tür kapalıdır. Yürütme (kesinleştirme, muhasebeye kayıt) da avukatta kalır.
 */
export const STAFF_SECOND_APPROVER_ACTIONS: ReadonlySet<string> = new Set([
  'CLIENT_PAYOUT_POST', 'COLLECTION_DISPOSITION_POST', 'COLLECTION_VOID', 'FINANCIAL_CASE_CLOSE', 'CLAIM_ITEM_HIGH_IMPACT_CHANGE',
  'EXPENSE_PAYMENT_CORRECTION', 'BALANCE_LEDGER_OWNER_ASSIGNMENT', 'ADVANCE_BALANCE_DIFFERENCE', 'ADVANCE_OFFSET_SPLIT', 'UNOWNED_EXPENSE_RECORD',
  'UNOWNED_EXPENSE_TRANSFER', 'OFFICE_LOSS_RECORD', 'MANUAL_JOURNAL_ENTRY', 'JOURNAL_ENTRY_REVERSAL', // S16-A, S33-A: belgeli ve iki onaylı
]);
export const staffSecondApproverMayDecide = (req: { actionCode: string }): boolean => STAFF_SECOND_APPROVER_ACTIONS.has(req.actionCode);

/**
 * İkinci mali yetkili bir PERSONEL ise hesabı; avukat kartı varsa (personel kartı da olsa avukat kuralları geçerlidir), yetkili yoksa, kartı pasifse ya da hesap salt okunursa null.
 * Callers: OfficeApprovalService (uygunluk, onay kutusu), readApprovalAvailability, ExpenseRequestService (dağıtım kararı ve görünümü),
 * DispositionPostingService.approve.
 */
export async function staffSecondFinanceApproverId(db: Db, tenantId: string): Promise<string | null> {
  const { secondApproverUserId } = await readFinanceAuthority(db, tenantId);
  if (!secondApproverUserId) return null;
  const account = await db.user.findUnique({
    where: { id: secondApproverUserId }, select: { role: true, isActive: true, lawyer: { select: { id: true } }, staffMember: { select: { tenantId: true, isActive: true } } },
  });
  const card = account?.staffMember;
  return account?.isActive && !account.lawyer && account.role !== 'VIEWER' && card?.isActive && card.tenantId === tenantId ? secondApproverUserId : null;
}

export const isStaffSecondFinanceApprover = async (db: Db, tenantId: string, userId: string): Promise<boolean> =>
  (await staffSecondFinanceApproverId(db, tenantId)) === userId;

/** Kayıtlı onay: kim, ne zaman. */
export interface RecordedFinanceApproval { userId: string | null | undefined; decidedAt: Date | null | undefined }

/** Onay, verenin BUGÜNKÜ yetkisi sırasında mı verildi. Görevden alınıp yeniden atanan kişinin eski onayı dirilmez; zamanı bilinmeyen onay geçersizdir. */
export const isGivenUnder = (holder: Holder | null, { userId, decidedAt }: RecordedFinanceApproval): boolean =>
  !!holder && holder.userId === userId && !!decidedAt && decidedAt.getTime() >= holder.since.getTime();

/** Onay hâlâ yürütmeye yeter mi (`assertFinanceExecutionInTx` ile aynı kural; ekran bilgisi). Caller: OfficeApprovalService.payoutExecutionState. */
export async function isFinanceApprovalCurrent(db: Db, tenantId: string, approval: RecordedFinanceApproval): Promise<boolean> {
  const { manager, second } = await readFinanceHolders(db, tenantId);
  return !!second && (isGivenUnder(manager, approval) || isGivenUnder(second, approval));
}

/**
 * Onaylanmış mali işlemin YÜRÜTÜLMESİ: onayı veren kişi(ler) hâlâ sahip ya da ikinci mali yetkili olmalı ve onayı bugünkü yetkisi sırasında
 * vermiş olmalıdır; yetki arada geri alındıysa yürütme olmaz. Kilit koşulu kararla aynıdır.
 * Callers: ödeme kesinleştirme, dağıtım kaydı, masraf e-postası, mali bildirim gönderimi, alacak kalemi oluşumu.
 */
export async function assertFinanceExecutionInTx(tx: Db, tenantId: string, recorded: readonly RecordedFinanceApproval[]): Promise<void> {
  const { manager, second } = await readFinanceHolders(tx, tenantId);
  if (!second) throw new ConflictException(SECOND_FINANCE_APPROVER_MISSING);
  if (!recorded.length || recorded.some((approval) => !isGivenUnder(manager, approval) && !isGivenUnder(second, approval))) throw new ConflictException(FINANCE_APPROVAL_SUPERSEDED);
}
