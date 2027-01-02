import { ClientFinancialDisclosureStatus, OfficeApprovalExecutionStatus, OfficeApprovalStatus, Prisma, PrismaClient } from '@prisma/client';
import * as f03 from '../../common/f03-boundary';
import type { AuditService } from '../audit/audit.service';
import { CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE } from '../claim-item/claim-item-approval.constants';
import { CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY, holdsFinanceAuthority, isGivenUnder, lockFinanceAuthorityInTx, readFinanceHolders } from './second-finance-approver';

/**
 * Owner kararı 31.12.2026, S2 — ikinci mali yetkilinin atanması, değiştirilmesi ve görevden alınmasının iki sonucu:
 *  - geçmiş: `FinanceAuthorityChange` satırı (yalnız eklenir; gerekçe zorunlu);
 *  - yetkisi kalkan kişinin verdiği, HENÜZ YÜRÜTÜLMEMİŞ onaylar geçersizleşir: talep, nedeni yazılarak yeniden onaya döner.
 * Yetkinin kendisi `PermissionGrant` satırıdır; ikinci bir yetki modeli yoktur. Çağıranlar CHANGE kilidini alır.
 */
type Tx = Prisma.TransactionClient;
type Audit = Pick<AuditService, 'logInTransaction'>;

export const ACCOUNT_CLOSED_REASON = 'Kişinin hesabı kapatıldı.';
export const FINANCE_APPROVAL_REOPENED_NOTE = 'Önceki onay geçersiz: onayı veren kişinin mali yetkisi sona erdi. Yeniden onay gerekir.';

/** Kapalı alacak oluşturma paketinin onay hedef türü. Paket dışarıdan içe aktarılamaz (dormancy denetimi); eşitliği `finance-authority-change.spec.ts` denetler. */
export const FORMATION_APPROVAL_TARGET_TYPE = 'CLAIM_ITEM_FORMATION_INTENT';

/**
 * Onay ile yürütmesi ayrı işlemde olan türler. Öteki türler karar anında uygulanır; mali bildirim aşağıda sürümüyle birlikte ele alınır.
 * Dağıtım ve alacak kalemi oluşumu değiştirilerek onaylanamaz; değiştirilerek onaylanmış ödeme ve masraf e-postası da hiç yürütülemez:
 * `APPROVED_WITH_CHANGES` bu yüzden aranmaz.
 */
const AWAITING_EXECUTION: Prisma.OfficeApprovalRequestWhereInput[] = [
  { actionCode: 'CLIENT_PAYOUT_POST' },
  { actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'COLLECTION_DISPOSITION' },
  { actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' },
  { actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE, targetType: FORMATION_APPROVAL_TARGET_TYPE },
];

/** Ödemesi zaten kaydedilmiş mi: yürütme işareti yazılamamış olabilir; yeniden onaya dönerse ikinci kez ödenebilirdi. */
async function payoutRecorded(tx: Tx, tenantId: string, savedIntent: Prisma.JsonValue): Promise<boolean> {
  const key = (savedIntent as { idempotencyKey?: unknown } | null)?.idempotencyKey;
  if (typeof key !== 'string') return false;
  return !!(await tx.clientPayout.findUnique({ where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: key } }, select: { id: true } }));
}

type Holders = Awaited<ReturnType<typeof readFinanceHolders>>;
const isCurrent = ({ manager, second }: Holders, userId: string | null, decidedAt: Date | null): boolean =>
  isGivenUnder(manager, { userId, decidedAt }) || isGivenUnder(second, { userId, decidedAt });

/** Onayı verilmiş, gönderimi başlamamış mali bildirim aşamaları. Gönderimi başlamış sürümün çıkışı gerekçeli kapatmadır; ona dokunulmaz. */
const DISCLOSURE_AWAITING_SEND: ClientFinancialDisclosureStatus[] = ['OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED'];
const waitingDisclosures = (tx: Tx, tenantId: string) => tx.clientFinancialDisclosureVersion.findMany({
  where: { tenantId, status: { in: DISCLOSURE_AWAITING_SEND }, officeApprovalRequestId: { not: null }, supersededAt: null, cancelledAt: null, reversedAt: null },
  select: { id: true, status: true, officeApprovalRequestId: true, officeApprovedById: true, officeApprovedAt: true, contentApprovedById: true, contentApprovedAt: true },
  orderBy: { id: 'asc' },
});

/**
 * Mali bildirimin iki onayı. Ofis onayı geçersizse sürüm ofis onayına döner ve mühürlenmiş metin ile alıcı da silinir (yeniden hazırlanır);
 * yalnız içerik onayı geçersizse sürüm, aynı metinle içerik onayına döner. Caller: reopenSupersededFinanceApprovalsInTx.
 */
async function reopenDisclosures(tx: Tx, audit: Audit, tenantId: string, actorUserId: string | undefined, holders: Holders): Promise<number> {
  let reopened = 0;
  for (const row of await waitingDisclosures(tx, tenantId)) {
    const office = isCurrent(holders, row.officeApprovedById, row.officeApprovedAt);
    if (office && (row.status !== 'CONTENT_APPROVED' || isCurrent(holders, row.contentApprovedById, row.contentApprovedAt))) continue;
    const status: ClientFinancialDisclosureStatus = office ? 'CONTENT_APPROVAL_PENDING' : 'OFFICE_APPROVAL_PENDING';
    const content = { contentApprovedById: null, contentApprovedAt: null };
    const moved = await tx.clientFinancialDisclosureVersion.updateMany({
      where: { id: row.id, tenantId, status: row.status },
      data: office ? { status, ...content } : {
        status, ...content, officeApprovedById: null, officeApprovedAt: null, notificationContent: null, notificationContentHash: null,
        approvedRecipientEmail: null, approvedRecipientPortalUserId: null,
      },
    });
    const request = office ? { count: 1 } : await tx.officeApprovalRequest.updateMany({
      where: { id: row.officeApprovalRequestId!, tenantId, status: OfficeApprovalStatus.APPROVED },
      data: { status: OfficeApprovalStatus.PENDING_APPROVAL, approverUserId: null, decidedAt: null, decisionNote: FINANCE_APPROVAL_REOPENED_NOTE },
    });
    if (moved.count !== 1 || request.count !== 1) throw new Error('FINANCE_APPROVAL_REOPEN_CONFLICT'); // sürüm ile talep ayrışmasın
    reopened += 1;
    await audit.logInTransaction(tx, {
      tenantId, userId: actorUserId, action: 'CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_REOPENED', entityType: 'ClientFinancialDisclosureVersion', entityId: row.id,
      reasonCode: 'FINANCE_AUTHORITY_ENDED', oldValues: { status: row.status, officeApprovedById: row.officeApprovedById, contentApprovedById: row.contentApprovedById },
      newValues: { status }, description: FINANCE_APPROVAL_REOPENED_NOTE,
    });
  }
  return reopened;
}

const waitingApprovals = (tx: Tx, tenantId: string) => tx.officeApprovalRequest.findMany({
  where: {
    tenantId, status: OfficeApprovalStatus.APPROVED, OR: AWAITING_EXECUTION,
    executionStatus: { in: [OfficeApprovalExecutionStatus.NOT_RUN, OfficeApprovalExecutionStatus.FAILED] },
  },
  select: { id: true, actionCode: true, targetRef: true, savedIntent: true, approverUserId: true, decidedAt: true, executionStatus: true },
  orderBy: { id: 'asc' },
});

/**
 * Bugünkü yetki sahiplerinin, bugünkü yetkileri sırasında vermediği onayları yeniden onaya döndürür; dönen kayıt sayısını verir.
 * Yürütülmüş, yürütülmekte olan (RUNNING) ve kaydı oluşmuş işlemlere dokunmaz. Kısıtlı profilin rolü bu tabloları yazamaz: orada 0 döner,
 * eski onayın yürütülmesini `assertFinanceExecutionInTx` engeller.
 *
 * <remarks>Çağrıldığı yerler: WorkScopePermissionService.grant / revoke (ikinci mali yetkili), endSecondApproverOfClosedAccountInTx,
 * settleExpiredFinanceAuthority (süresi dolan yetki; işlemi yapan kişi yoktur).</remarks>
 */
export async function reopenSupersededFinanceApprovalsInTx(tx: Tx, audit: Audit, tenantId: string, actorUserId: string | undefined): Promise<number> {
  if (f03.limited) return 0;
  const holders = await readFinanceHolders(tx, tenantId);
  let reopened = await reopenDisclosures(tx, audit, tenantId, actorUserId, holders);
  for (const row of await waitingApprovals(tx, tenantId)) {
    if (isCurrent(holders, row.approverUserId, row.decidedAt)) continue;
    if (row.actionCode === 'CLIENT_PAYOUT_POST' && await payoutRecorded(tx, tenantId, row.savedIntent)) continue;
    if (row.actionCode === 'COLLECTION_DISPOSITION_POST') {
      const disposition = await tx.collectionDisposition.updateMany({
        where: { id: row.targetRef, tenantId, approvalRequestId: row.id, status: 'DISTRIBUTION_APPROVED' },
        data: { status: 'DISTRIBUTION_RECOMMENDED', approvedAt: null, approvedById: null },
      });
      if (disposition.count === 0) continue; // kayda alınmış ya da iptal edilmiş dağıtım
    }
    const result = await tx.officeApprovalRequest.updateMany({
      where: { id: row.id, tenantId, status: OfficeApprovalStatus.APPROVED, executionStatus: row.executionStatus, approverUserId: row.approverUserId },
      data: {
        status: OfficeApprovalStatus.PENDING_APPROVAL, executionStatus: OfficeApprovalExecutionStatus.NOT_RUN,
        approverUserId: null, decidedAt: null, decisionNote: FINANCE_APPROVAL_REOPENED_NOTE,
      },
    });
    if (result.count !== 1) throw new Error('FINANCE_APPROVAL_REOPEN_CONFLICT'); // dağıtım ile talep ayrışmasın: bütün işlem geri alınır
    reopened += 1;
    await audit.logInTransaction(tx, {
      tenantId, userId: actorUserId, action: 'OFFICE_APPROVAL_REOPENED', entityType: 'OFFICE_APPROVAL', entityId: row.id, reasonCode: 'FINANCE_AUTHORITY_ENDED',
      oldValues: { status: 'APPROVED', executionStatus: row.executionStatus, approverUserId: row.approverUserId, decidedAt: row.decidedAt?.toISOString() ?? null },
      newValues: { status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN' },
      description: FINANCE_APPROVAL_REOPENED_NOTE,
    });
  }
  return reopened;
}

export interface FinanceAuthorityChangeInput {
  tenantId: string; actorUserId: string; reason: string; at: Date; reopenedApprovals: number;
  removed: readonly string[]; assigned?: string;
}

/** Callers: WorkScopePermissionService.grant / revoke, endSecondApproverOfClosedAccountInTx. */
export async function recordSecondApproverChangeInTx(tx: Tx, { tenantId, actorUserId, reason, at, reopenedApprovals, removed, assigned }: FinanceAuthorityChangeInput): Promise<void> {
  const row = { tenantId, actorUserId, reason, createdAt: at, permissionKey: SECOND_FINANCE_APPROVER_KEY };
  for (const subjectUserId of removed) await tx.financeAuthorityChange.create({ data: { ...row, subjectUserId, action: 'REMOVED', reopenedApprovals } });
  if (assigned) await tx.financeAuthorityChange.create({ data: { ...row, subjectUserId: assigned, action: 'ASSIGNED', reopenedApprovals: removed.length ? 0 : reopenedApprovals } });
}

/**
 * Hesap kapatma, ikinci mali yetkiyi de sona erdirir: izinleri bitiren `expire` işlemini çalıştırır, hak o hesaptaysa görevden almanın iki
 * sonucunu (geçmiş, onayların yeniden değerlendirilmesi) uygular.
 *
 * <remarks>Çağrıldığı yerler: revokePersonAccessInTx, expireUnreviewedStaffAllowsInTx.</remarks>
 */
export async function endSecondApproverOfClosedAccountInTx<T>(tx: Tx, audit: Audit, tenantId: string, userId: string, actorUserId: string, expire: () => Promise<T>): Promise<T> {
  const held = await holdsFinanceAuthority(tx, tenantId, userId, [SECOND_FINANCE_APPROVER_KEY]);
  if (held) await lockFinanceAuthorityInTx(tx, tenantId, 'CHANGE'); // hesap kapatma kilidi zaten almıştır; öteki yollar için
  const result = await expire();
  if (held) {
    const reopenedApprovals = await reopenSupersededFinanceApprovalsInTx(tx, audit, tenantId, actorUserId);
    await recordSecondApproverChangeInTx(tx, { tenantId, actorUserId, reason: ACCOUNT_CLOSED_REASON, at: new Date(), reopenedApprovals, removed: [userId] });
  }
  return result;
}

export const AUTHORITY_EXPIRED_REASON = 'Yetkinin süresi doldu; bitiş tarihi atamada belirlenmişti.';

/** Süresi kendiliğinden dolmuş, bitişi geçmişe yazılmamış ikinci mali yetki. Geri alma ve hesap kapatma kendi satırını yazar. */
async function unrecordedExpiry(tx: Tx, tenantId: string, now: Date) {
  const last = await tx.financeAuthorityChange.findFirst({ where: { tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY }, orderBy: [{ createdAt: 'desc' }, { action: 'asc' }] });
  if (last?.action !== 'ASSIGNED' || await holdsFinanceAuthority(tx, tenantId, last.subjectUserId, [SECOND_FINANCE_APPROVER_KEY])) return null;
  const grant = await tx.permissionGrant.findFirst({
    where: { tenantId, subjectUserId: last.subjectUserId, permissionKey: SECOND_FINANCE_APPROVER_KEY, scope: 'GLOBAL', effect: 'ALLOW', validUntil: { lte: now } },
    orderBy: { validUntil: 'desc' }, select: { subjectUserId: true, validUntil: true },
  });
  return grant?.validUntil ? { subjectUserId: grant.subjectUserId, at: grant.validUntil, assignedBy: last.actorUserId } : null;
}

/**
 * Süresi kendiliğinden dolan mali yetki: görevden almanın iki sonucu (geçmiş, onayların yeniden onaya dönmesi) burada uygulanır. Yürütme
 * bundan bağımsız olarak süre dolduğu anda kapalıdır (`assertFinanceExecutionInTx`). Yinelenmesi sonuç değiştirmez; kısıtlı profilde çalışmaz.
 *
 * <remarks>Çağrıldığı yerler: OfficeApprovalExecutorCronService.handleCron (30 dakikada bir).</remarks>
 */
export async function settleExpiredFinanceAuthority(prisma: PrismaClient, audit: Audit): Promise<number> {
  if (f03.limited) return 0;
  const tenants = await prisma.permissionGrant.findMany({
    where: { permissionKey: { in: [CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY] }, scope: 'GLOBAL', effect: 'ALLOW', validUntil: { lte: new Date() } },
    distinct: ['tenantId'], select: { tenantId: true },
  });
  let reopened = 0;
  for (const { tenantId } of tenants) {
    // Kilit yalnız iş varken alınır.
    if (!(await waitingApprovals(prisma, tenantId)).length && !(await waitingDisclosures(prisma, tenantId)).length && !(await unrecordedExpiry(prisma, tenantId, new Date()))) continue;
    reopened += await prisma.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, tenantId, 'CHANGE');
      const count = await reopenSupersededFinanceApprovalsInTx(tx, audit, tenantId, undefined);
      const ended = await unrecordedExpiry(tx, tenantId, new Date());
      // Bitiş tarihini atayan belirlemiştir; geçmişte işlemi yapan olarak o görünür.
      if (ended) await recordSecondApproverChangeInTx(tx, { tenantId, actorUserId: ended.assignedBy, reason: AUTHORITY_EXPIRED_REASON, at: ended.at, reopenedApprovals: count, removed: [ended.subjectUserId] });
      return count;
    });
  }
  return reopened;
}

export interface FinanceAuthorityHistory {
  /** İkinci mali yetkili: en yeni önce, en çok 100 satır. */
  items: Array<{ id: string; action: string; personName: string; actorName: string; reason: string; reopenedApprovals: number; at: string }>;
  /** Mali yetki sahibi: ekrandan değişmez, kurulum adımıyla yazılır; satırlar yetki kaydının kendisidir. */
  managers: Array<{ id: string; personName: string; reason: string | null; from: string; until: string | null }>;
}

/** Caller: WorkScopePermissionService.financeAuthorityHistory (yetki orada denetlenir). */
export async function readFinanceAuthorityHistory(db: Tx, tenantId: string): Promise<FinanceAuthorityHistory> {
  const changes = await db.financeAuthorityChange.findMany({ where: { tenantId }, orderBy: [{ createdAt: 'desc' }, { action: 'asc' }, { id: 'desc' }], take: 100 });
  const managers = await db.permissionGrant.findMany({
    where: { tenantId, permissionKey: CLIENT_FINANCE_MANAGE_KEY, scope: 'GLOBAL', effect: 'ALLOW' },
    orderBy: [{ validFrom: 'desc' }, { id: 'desc' }], take: 100,
    select: { id: true, subjectUserId: true, reason: true, validFrom: true, validUntil: true },
  });
  const ids = [...new Set([...changes.flatMap((row) => [row.subjectUserId, row.actorUserId]), ...managers.map((row) => row.subjectUserId)])];
  const users = ids.length ? await db.user.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, name: true, surname: true } }) : [];
  const names = new Map(users.map((user) => [user.id, [user.name, user.surname].filter(Boolean).join(' ')]));
  const nameOf = (id: string) => names.get(id) || 'Bilinmeyen hesap';
  return {
    items: changes.map((row) => ({
      id: row.id, action: row.action, personName: nameOf(row.subjectUserId), actorName: nameOf(row.actorUserId), reason: row.reason,
      reopenedApprovals: row.reopenedApprovals, at: row.createdAt.toISOString(),
    })),
    managers: managers.map((row) => ({
      id: row.id, personName: nameOf(row.subjectUserId), reason: row.reason, from: row.validFrom.toISOString(), until: row.validUntil?.toISOString() ?? null,
    })),
  };
}
