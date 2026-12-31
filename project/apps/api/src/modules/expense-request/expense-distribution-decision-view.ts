/**
 * F06 R03 PR-5 — masraf DAĞITIM kararının SALT OKUNUR görünürlüğü: kararı verebilecek bağımsız kişi SAYISI, kararı veren,
 * karar zamanı ve ret gerekçesi. Bu dosya KARAR VERMEZ ve kayıt YAZMAZ; yetkili karar `ExpenseRequestService.decideDistribution`
 * içinde, transaction ve kilit altında verilir. Buradaki sayım bilgi amaçlıdır.
 *
 * SAYIM KURALI — gerçek kararın kabul edeceği kişileri sayar, kabul etmeyeceğini saymaz
 * (`POST /expense-requests/:id/{approve,reject}` zinciri: ViewerWriteDenyGuard → ExpenseWriteScopeGuard → decideDistribution):
 *  1. Yetki: `isDirectOfficeApprover` (aktif hesap + aynı büro + personel kartı yok + bağlı avukat PARTNER ya da
 *     `canApproveOfficeActions`). Bu, `OfficeApprovalService.isApproverEligible`'ın kullandığı yüklemin KENDİSİDİR.
 *     Süreli onay devri (ApprovalDelegation) dağıtım kararını AÇMAZ → devirle yetkilenen kişi SAYILMAZ.
 *  2. VIEWER rolü yazamaz (`isOfficeWriteDeniedForRole`; uçta ViewerWriteDenyGuard reddeder) → sayılmaz.
 *  3. Öz-onay: talep edenle AYNI KİŞİ sayılmaz — aynı hesap YA DA aynı bürodaki kartlarının geçerli TCKN kümeleri kesişen
 *     hesap (`isSameApprovalIdentity` ile aynı tanım; `approvalIdentityCandidates` ortak yardımcısı). Sunucunun ürettiği
 *     talepte (talep eden kişi yok → `requesterId = null`) kimse dışlanmaz: bütün doğrudan büro onaycıları sayılır.
 *  4. Aynı kişinin iki onaycı hesabı (aynı geçerli TCKN) TEK kişi sayılır. R06 / S34, B2: kişi kimliği kanıtsız (kartında
 *     geçerli TCKN olmayan) onaycı karar veremez → SAYILMAZ. Talep edenin kimliği kanıtsızsa o talep karara kapalıdır:
 *     sayı `null` ("sayılamadı", 0 değil), `requesterIdentityUnproven` doğru, `canDecide` herkes için `false`.
 *  5. Masraf ya da dosya görünüm kapsamı açıkken talebe yazamayan onaycı karar ucunda 404 alır (FINAL R03 K-EK-01) → o talepte SAYILMAZ.
 *     Kapsam kuralı burada tanımlanmaz; çağıran, yazma kapısının kullandığı süzgeci `visibleTo` ile verir.
 *
 * F05 toplu okumasından (`readApprovalPeople().independent()`) farkı: orada talep edeni olmayan `'system'` talebi yoktur ve
 * görünüm kapsamı (kural 5) uygulanmaz. Kanıt kuralı ikisinde aynıdır (`provenApprovalPersonKey`).
 *  6. Owner kararı 27.12.2026, soru 51 (B): yalnız mali yetki sahibi ve ikinci mali yetkili sayılır; ikinci yetkili yoksa sayı 0'dır.
 *  7. Owner kararı 31.12.2026, S2: ikinci mali yetkili personel ise (`staffApproverId`) kural 1'e bakılmadan onaycıdır.
 *
 * KİŞİSEL VERİ: sayım yalnız SAYI üretir; aday hesapların kimliği, adı ya da TCKN'si bu dosyadan dışarı çıkmaz.
 */
import type { Prisma } from '@prisma/client';
import * as f03 from '../../common/f03-read-fields';
import { approvalIdentityCandidates, provenApprovalPersonKey } from '../../common/approval-identity';
import { isDirectOfficeApprover } from '../office-approval/office-approval-availability';
import { isOfficeWriteDeniedForRole } from '../office-approval/office-write-role.policy';

/** `GET /expense-requests/by-case/:caseId` satırına eklenen salt okunur alan. */
export interface ExpenseDistributionDecisionView {
  /**
   * Kararı verebilecek bağımsız kişi sayısı. YALNIZ kararı bekleyen (PENDING_APPROVAL) ve iptal edilmemiş talepte sayıdır;
   * karar verilmiş ya da iptal edilmiş talepte `null` (karar artık verilemez; sayı anlamsızdır — 0 "onaycı yok" demek olurdu).
   * Talep edenin kişi kimliği kanıtsızsa da `null`: ondan bağımsız kişi sayılamaz.
   */
  independentApproverCount: number | null;
  /** R06 / S34 — karar bekleyen talepte, talep edenin kişi kartı ya da tek geçerli TCKN'si yok; kart tamamlanana dek kimse karar veremez. Yalnız doğruyken bulunur. */
  requesterIdentityUnproven?: true;
  /** Owner kararı 27.12.2026, soru 51 (B) — karar bekleyen talepte: ikinci mali yetkili belirlenmedi; belirlenene dek kimse onaylayamaz. Yalnız doğruyken bulunur. */
  secondFinanceApproverMissing?: true;
  /**
   * FINAL R03 D06-3 — yanıtı OKUYAN kullanıcı bu kararı verebilir mi (sayımla aynı kurallar: 1, 2, 3, 5). Yalnız kararı bekleyen ve
   * iptal edilmemiş talepte `true` olabilir; doğrulanamayan her durumda `false`. Ekran düğmeyi yalnız bununla çizer; kararı yine uç
   * doğrular. Dosya durumu kapısı (kapalı / arşiv dosya) bu alana girmez: o ret uçta kendi nedeniyle döner.
   */
  canDecide: boolean;
  /** Kararı veren kullanıcının görünen adı (aynı büro). Karar yoksa ya da kullanıcı bulunamazsa `null`. */
  decidedByName: string | null;
  /** Karar zamanı (ISO 8601). Onay da ret de `approvedAt` alanına yazılır. Karar yoksa `null`. */
  decidedAt: string | null;
  /**
   * YALNIZ reddedilmiş talepte: en son dağıtım reddinin gerekçesi. FINAL R03 D06-2: metin yalnız talebi oluşturan hesaba ve dağıtım
   * kararı yetkisi olan kullanıcıya gider; öteki kullanıcıda `null`. Denetim kaydı değişmez.
   */
  rejectionNote: string | null;
  /** Reddedilmiş talepte gerekçe metni kayıtlı mı (metni göremeyen kullanıcıya da bildirilir). */
  rejectionNoteRecorded: boolean;
  /** FINAL R03 Y-38 eki — yalnız kısıtlı kurulumda, reddedilmiş talepte `true`: ret gerekçesinin kaydı bu kurulumda okunamıyor ("kayıtsız" değildir). */
  auditInfoUnavailable?: true;
}

/** Sayımın okuduğu hesap biçimi. Ad / e-posta TAŞIMAZ. */
export interface DistributionApproverAccount {
  id: string;
  tenantId: string | null;
  role: string;
  isActive: boolean;
  lawyer: { tenantId: string; isActive: boolean; tckn: string | null; lawyerRank: string; canApproveOfficeActions: boolean } | null;
  staffMember: { tenantId: string; tckn: string | null } | null;
}

export const DISTRIBUTION_APPROVER_ACCOUNT_SELECT = {
  id: true,
  tenantId: true,
  role: true,
  isActive: true,
  lawyer: { select: { tenantId: true, isActive: true, tckn: true, lawyerRank: true, canApproveOfficeActions: true } },
  staffMember: { select: { tenantId: true, tckn: true } },
} satisfies Prisma.UserSelect;

/** Kural 1 + 2 + 7: dağıtım kararını verebilen (yazma yasağı olmayan) doğrudan büro onaycısı hesaplar. */
const distributionApprovers = (accounts: readonly DistributionApproverAccount[], tenantId: string, staffApproverId?: string | null) =>
  accounts.filter((account) => !isOfficeWriteDeniedForRole(account.role) && (isDirectOfficeApprover(account, tenantId) || account.id === staffApproverId));

/** Onaycı hesabının kanıtlı kişi anahtarı; yoksa karar veremez ve sayılmaz. */
const approverIdentity = (account: DistributionApproverAccount, tenantId: string) => provenApprovalPersonKey(account, tenantId) ?? undefined;

/** Talep edenin kişi kimliği kanıtlı mı (`null` = sunucunun ürettiği talep: talep eden kişi yok). */
const isRequesterProven = (byId: ReadonlyMap<string, DistributionApproverAccount>, requesterId: string | null, tenantId: string) =>
  requesterId === null || provenApprovalPersonKey(byId.get(requesterId) ?? null, tenantId) !== null;

/** Kural 3: onaycı ile talep eden aynı kişi mi (aynı hesap ya da ortak geçerli kimlik). */
const isSamePerson = (approver: { id: string; identity: string | undefined }, requesterId: string | null, requesterIdentities: ReadonlySet<string>) =>
  approver.id === requesterId || (approver.identity !== undefined && requesterIdentities.has(approver.identity));

const requesterIdentitiesOf = (byId: ReadonlyMap<string, DistributionApproverAccount>, requesterId: string | null, tenantId: string): ReadonlySet<string> =>
  requesterId === null ? new Set<string>() : approvalIdentityCandidates(byId.get(requesterId) ?? null, tenantId);

/**
 * Saf sayaç. `accounts`: büronun onaycı adayı hesapları + sayılacak taleplerin talep eden hesapları (tek okuma; talepler
 * arasında paylaşılır). Dönen işlev talep başına çağrılır ve sorgu ÇALIŞTIRMAZ.
 *
 * `requesterId = null` → talep eden kişi yok (sunucunun ürettiği talep): kimse dışlanmaz. Sonuç `null` → talep edenin kimliği kanıtsız.
 * `canSee` (kural 5): talep bu onaycının yazma kapsamında mı. Verilmezse kapsam uygulanmıyordur (bayraklar kapalı).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - attachDistributionDecisionView() (bu dosya)
 * </remarks>
 */
export function independentDistributionApproverCounter(
  accounts: readonly DistributionApproverAccount[],
  tenantId: string,
  staffApproverId?: string | null,
): (requesterId: string | null, canSee?: (approverId: string) => boolean) => number | null {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const approvers = distributionApprovers(accounts, tenantId, staffApproverId).map((account) => ({ id: account.id, identity: approverIdentity(account, tenantId) }));

  return (requesterId, canSee = () => true) => {
    if (!isRequesterProven(byId, requesterId, tenantId)) return null;
    const requesterIdentities = requesterIdentitiesOf(byId, requesterId, tenantId);
    const persons = new Set<string>();
    for (const approver of approvers) {
      if (approver.identity === undefined) continue; // kişi kimliği kanıtsız: karar veremez
      if (!canSee(approver.id)) continue; // talep kapsamı dışında
      if (isSamePerson(approver, requesterId, requesterIdentities)) continue; // aynı hesap ya da aynı kişinin başka hesabı
      persons.add(approver.identity);
    }
    return persons.size;
  };
}

/**
 * FINAL R03 D06-3 — `actorUserId` bu talebin dağıtım kararını verebilir mi (sayaçla aynı kurallar ve aynı hesap okuması). Dönen işlev
 * sorgu ÇALIŞTIRMAZ. Hesap onaycı havuzunda yoksa ya da verilmemişse her talepte `false`.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - attachDistributionDecisionView() (bu dosya)
 * </remarks>
 */
export function distributionDecisionAllowance(
  accounts: readonly DistributionApproverAccount[],
  tenantId: string,
  actorUserId: string | undefined,
  staffApproverId?: string | null,
): (requesterId: string | null, canSee?: (approverId: string) => boolean) => boolean {
  const actor = distributionApprovers(accounts, tenantId, staffApproverId).find((account) => account.id === actorUserId);
  if (!actor) return () => false;
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const self = { id: actor.id, identity: approverIdentity(actor, tenantId) };
  if (self.identity === undefined) return () => false;
  return (requesterId, canSee = () => true) => isRequesterProven(byId, requesterId, tenantId) && canSee(self.id) && !isSamePerson(self, requesterId, requesterIdentitiesOf(byId, requesterId, tenantId));
}

/** Kullanıcının görünen adı (ad + soyad; depodaki onay / devir ekranlarıyla aynı birleştirme). Boşsa `null`. */
export function decisionActorDisplayName(user: { name: string | null; surname: string | null } | null | undefined): string | null {
  if (!user) return null;
  const text = [user.name, user.surname].map((part) => (part ?? '').trim()).filter(Boolean).join(' ');
  return text || null;
}

/** Denetim kaydı `details` alanından dağıtım reddinin gerekçesi; kayıt dağıtım kapsamında değilse `undefined`. */
export function distributionRejectionNoteOf(details: unknown): string | null | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const record = details as Record<string, unknown>;
  if (record.scope !== 'DISTRIBUTION') return undefined;
  return typeof record.note === 'string' && record.note.trim() ? record.note : null;
}

type DecisionRow = {
  id: string;
  status: string;
  createdById: string;
  expenseApprovalStatus: string;
  approvedAt: Date | null;
  approvedById: string | null;
};

type DecisionViewDb = Pick<Prisma.TransactionClient, 'user' | 'expenseAuditLog'>;

/**
 * Satırlara `distributionDecision` alanını ekler. SALT OKUMA; büro (tenant) sınırı her sorguda ayrıca verilir. Satırlar
 * çağıranın masraf görünüm kapsamıyla ZATEN süzülmüş olmalıdır: bu işlev kapsam genişletmez, yalnız verilen satırları
 * zenginleştirir. Sorgu sayısı talep sayısından BAĞIMSIZDIR (en çok üç: onaycı havuzu, karar veren adları, ret gerekçeleri;
 * masraf ya da dosya görünüm kapsamı açıkken bunlara onaycı başına bir kapsam okuması eklenir).
 *
 * `systemRequesterId`: sunucunun ürettiği talebin `createdById` değeri (tam eşitlik; başka aktöre yayılmaz).
 * `approverCountAvailable = false` → onaycı yeterliliği bu kurulumda doğrulanamıyor (gerçek karar da reddeder): sayım
 * `null` kalır, "onaycı yok" DENMEZ.
 * `actorUserId`: yanıtı okuyan kullanıcı; `canDecide` ve ret gerekçesi metni ona göre belirlenir. Verilmezse ikisi de kapalıdır.
 * `visibleTo` (kural 5): verilen taleplerden onaycının yazma kapsamında olanların kimlikleri. Yalnız kapsam uygulanıyorsa verilir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.findByCaseId() → GET /expense-requests/by-case/:caseId
 * - ExpenseRequestService.findPendingDistributionDecisions() → GET /expense-requests/pending-distribution-decisions
 * </remarks>
 */
export async function attachDistributionDecisionView<T extends DecisionRow>(
  db: DecisionViewDb,
  tenantId: string,
  rows: readonly T[],
  options: {
    systemRequesterId: string;
    approverCountAvailable: boolean;
    /** Kural 6: mali kararı verebilecek kişiler. Boş küme = ikinci mali yetkili yok; kimse karar veremez. */
    financeApprovers: ReadonlySet<string>;
    /** Kural 7. */
    staffApproverId?: string | null;
    actorUserId?: string;
    visibleTo?: (approverId: string, requestIds: readonly string[]) => Promise<ReadonlySet<string>>;
  },
): Promise<Array<T & { distributionDecision: ExpenseDistributionDecisionView }>> {
  const awaiting = rows.filter((row) => row.expenseApprovalStatus === 'PENDING_APPROVAL' && row.status !== 'CANCELLED');
  const decided = rows.filter((row) => row.expenseApprovalStatus !== 'PENDING_APPROVAL');

  const rejected = decided.filter((row) => row.expenseApprovalStatus === 'REJECTED');
  // Gerekçe metni: oluşturana doğrudan açık; ötekiler için onaycı havuzuna bakılır.
  const othersRejected = options.actorUserId ? rejected.filter((row) => row.createdById !== options.actorUserId) : [];

  let countFor: ((row: T) => number | null) | null = null;
  let canDecideFor: ((row: T) => boolean) | null = null;
  let readableNotes: ReadonlySet<string> = new Set();
  if ((awaiting.length || othersRejected.length) && options.approverCountAvailable) {
    const { staffApproverId } = options;
    const requesterIds = [...new Set(awaiting.map((row) => row.createdById).filter((id) => id !== options.systemRequesterId))];
    const accounts = await db.user.findMany({
      where: { tenantId, OR: [{ id: { in: [...requesterIds, ...(staffApproverId ? [staffApproverId] : [])] } }, { isActive: true, lawyer: { isNot: null } }] },
      select: DISTRIBUTION_APPROVER_ACCOUNT_SELECT,
    });
    const count = independentDistributionApproverCounter(accounts, tenantId, staffApproverId);
    const allowed = distributionDecisionAllowance(accounts, tenantId, options.actorUserId, staffApproverId);
    const approvers = distributionApprovers(accounts, tenantId, staffApproverId);
    const { visibleTo } = options;
    const awaitingIds = awaiting.map((row) => row.id);
    const visible = visibleTo && awaitingIds.length > 0 && new Map(
      await Promise.all(approvers.map(async ({ id }) => [id, await visibleTo(id, awaitingIds)] as const)),
    );
    const finance = options.financeApprovers;
    const requesterOf = (row: T) => (row.createdById === options.systemRequesterId ? null : row.createdById);
    const canSee = (row: T) =>
      (id: string) => (!visible || visible.get(id)?.has(row.id) === true) && finance.has(id);
    countFor = (row) => count(requesterOf(row), canSee(row));
    canDecideFor = (row) => allowed(requesterOf(row), canSee(row));
    if (othersRejected.length && approvers.some(({ id }) => id === options.actorUserId)) {
      const ids = othersRejected.map((row) => row.id);
      readableNotes = visibleTo ? await visibleTo(options.actorUserId!, ids) : new Set(ids);
    }
  }
  const canReadNote = (row: T) => (!!options.actorUserId && row.createdById === options.actorUserId) || readableNotes.has(row.id);

  const deciderIds = [...new Set(decided.map((row) => row.approvedById).filter((id): id is string => !!id))];
  const deciders = deciderIds.length
    ? await db.user.findMany({ where: { tenantId, id: { in: deciderIds } }, select: { id: true, name: true, surname: true } })
    : [];
  const deciderNames = new Map(deciders.map((user) => [user.id, decisionActorDisplayName(user)]));

  const rejectedIds = rejected.map((row) => row.id);
  const notes = new Map<string, string | null>();
  // Kısıtlı profilin rolü ExpenseAuditLog okuyamaz (Y-38 eki): tablo sorulmaz, satır bunu açıkça bildirir.
  if (rejectedIds.length && !f03.limited) {
    const logs = await db.expenseAuditLog.findMany({
      where: { expenseRequestId: { in: rejectedIds }, action: 'APPROVAL_REJECTED', expenseRequest: { tenantId } },
      select: { expenseRequestId: true, details: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    for (const log of logs) {
      if (notes.has(log.expenseRequestId)) continue; // en son dağıtım reddi zaten alındı
      const note = distributionRejectionNoteOf(log.details);
      if (note !== undefined) notes.set(log.expenseRequestId, note);
    }
  }

  return rows.map((row) => {
    const isDecided = row.expenseApprovalStatus !== 'PENDING_APPROVAL';
    const isAwaiting = !isDecided && row.status !== 'CANCELLED';
    const count = isAwaiting && countFor ? countFor(row) : null;
    const note = row.expenseApprovalStatus === 'REJECTED' ? notes.get(row.id) ?? null : null;
    return {
      ...row,
      distributionDecision: {
        independentApproverCount: count,
        ...(isAwaiting && countFor && count === null ? { requesterIdentityUnproven: true as const } : {}),
        ...(isAwaiting && options.financeApprovers.size === 0 ? { secondFinanceApproverMissing: true as const } : {}),
        canDecide: isAwaiting && canDecideFor ? canDecideFor(row) : false,
        decidedByName: isDecided && row.approvedById ? deciderNames.get(row.approvedById) ?? null : null,
        decidedAt: isDecided && row.approvedAt ? row.approvedAt.toISOString() : null,
        rejectionNote: canReadNote(row) ? note : null,
        rejectionNoteRecorded: note !== null,
        ...(f03.limited && row.expenseApprovalStatus === 'REJECTED' ? { auditInfoUnavailable: true as const } : {}),
      },
    };
  });
}
