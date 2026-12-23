import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type OfficeApprovalRequest, type OfficeApprovalStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { applicableDelegations, currentDelegations, decisionTime, lockApprovalPeople, lockDelegationTarget } from '../office-approval/approval-delegation-policy';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { approvalBlockedMessage } from '../office-approval/office-approval-blocked-reason';
import { lockAndAssertExecutionRole } from '../office-approval/office-approval-execution-authority';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { assertClientObjectScope } from '../client/client-object-scope';
import { approvalIdentityUnprovenMessage, isSameApprovalIdentity, resolveApprovalIdentityCandidates, type ApprovalIdentityParty } from '../../common/approval-identity';
import { maskEmail, maskIban, maskTckn } from '../../common/pii-mask.util';
import { lockExpenseRequest } from '../expense-request/expense-request-lock';
import { expenseReminderTurn } from '../expense-request/expense-reminder-limit';
import { clientEmailRecipient } from './client-email-recipient';

export const EXPENSE_SEND_ACTION = 'EXPENSE_REQUEST_SEND';
export const EXPENSE_SEND_VERSION = 'EXPENSE_SEND_V1';
/** Sonucu belirsizken gerekçeyle kapatılan gönderimin masraf denetim kaydı (F07 K2; ExpenseSendClosureService yazar). */
export const EXPENSE_SEND_CLOSED = 'SEND_CLOSED';
export interface ExpenseSendContent { clientId: string; caseId?: string; subject: string; body: string }
/** İlk gönderim ile hatırlatma ayrı onay türleridir: biri ötekinin açık onayını kapatmaz (F07 K11). */
export type ExpenseSendPurpose = 'REQUEST' | 'REMINDER';
/** Server-only call context, never accepted from the public send DTO. */
export interface ExpenseSendContext { expenseRequestId: string; approvalRequestId: string }
export interface ExpenseSendApprovalOutcome {
  success: false;
  approvalRequired: true;
  approvalRequestId: string;
  approvalStatus: string;
  independentApproverCount?: number | null;
  reasonCode: 'OFFICE_APPROVAL_REQUIRED';
  retryable: false;
  message: string;
}
export function expenseSendApprovalOutcome(id: string, status: string): ExpenseSendApprovalOutcome {
  return {
    success: false, approvalRequired: true, approvalRequestId: id, approvalStatus: status,
    reasonCode: 'OFFICE_APPROVAL_REQUIRED', retryable: false,
    message: status === 'PENDING_APPROVAL'
      ? 'Masraf kaydedildi; e-posta gönderilmedi. Gönderim için bağımsız iç onay bekleniyor.'
      : 'Masraf e-postası gönderilmedi. Gönderim onayı geçerli değil; onay kararını inceleyin.',
  };
}

/** F07 K11: karara bağlanmış ama gönderime izin vermeyen onaylar; aynı içerik yeniden onaya sunulur. */
const RESUBMITTABLE_DECISIONS: Partial<Record<OfficeApprovalStatus, string>> = {
  REJECTED: 'Önceki gönderim onayı reddedilmişti',
  REVISION_REQUESTED: 'Önceki onayda düzeltme istenmişti',
  CANCELLED: 'Önceki onay talebi kapatılmıştı',
  EXPIRED: 'Önceki onayın süresi dolmuştu',
  APPROVED_WITH_CHANGES: 'Önceki onay içerik değiştirilerek verilmişti',
};
/** F07 K2: gönderimi kapatılan onay da yeniden sunulur. Kullanıcı iletisinde ve onaycının gördüğü gerekçede aynı cümledir. */
const CLOSED_SEND_NOTE = 'Önceki gönderim sonucu belirsizken kapatılmıştı (e-posta müvekkile ulaşmış olabilir)';
/** F07 K2: sonucu belli olmayan ilk gönderim kapatılmadan içeriği, tutarı ya da ödeme hesabı değişmiş yeni e-posta da gönderilmez. */
const PREVIOUS_SEND_UNCERTAIN = {
  code: 'EXPENSE_SEND_PREVIOUS_UNCERTAIN',
  message: 'Yeni e-posta gönderilmedi. Önceki gönderimin sonucu belli değil; müvekkile ulaşmış olabilir. Yeni gönderim için önce büro ortağı ya da yöneticisi bu gönderimi gerekçe yazarak kapatmalıdır.',
};
const isSendClosed = (row: Pick<OfficeApprovalRequest, 'status' | 'executionStatus'>) => row.status === 'APPROVED' && row.executionStatus === 'STALE';

/** Türü yazılmadan önce açılmış hatırlatma onayı, o günkü sabit konusundan tanınır. */
export function expenseSendPurpose(savedIntent: unknown): ExpenseSendPurpose {
  const intent = savedIntent as { purpose?: unknown; preview?: unknown } | null | undefined;
  return intent?.purpose === 'REMINDER' || String(intent?.preview ?? '').startsWith('⏰ Hatırlatma:') ? 'REMINDER' : 'REQUEST';
}

/** Onaylı gönderimin kalıcı bildirim satırının anahtarı (NotificationDispatcherService.dispatch aynı biçimi üretir). */
export const expenseSendNotificationKey = (id: string, approval: { id: string; savedIntent: unknown }) =>
  `EXPENSE_${expenseSendPurpose(approval.savedIntent)}:ExpenseRequest:${id}:${approval.id}`;
/** İç onaydan önceki ilk gönderimin anahtarı. */
export const legacyExpenseSendNotificationKey = (id: string) => `EXPENSE_REQUEST:ExpenseRequest:${id}:1`;

/** 3a/T-3 adapter: one action on the existing OfficeApproval substrate, not a second engine.
 * Callers: NotificationDispatcherService (prepare/reconcile); ClientNotificationService (begin).
 */
@Injectable()
export class ExpenseSendApprovalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approval: OfficeApprovalService,
    private readonly audit: AuditService,
  ) {}

  /** Masraf kilidinden sonra, gönderici dahil tüm olası karar taraflarını tek sırada kilitle. */
  private async lockSendParties(tx: Prisma.TransactionClient, tenantId: string, id: string, sender: string, creator: string) {
    const approved = await tx.officeApprovalRequest.findMany({
      where: { tenantId, targetRef: id, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', status: 'APPROVED' },
      select: { id: true, approverUserId: true, requesterUserId: true },
    });
    const users = new Set([sender]);
    if (creator !== 'system') users.add(creator);
    for (const item of approved) {
      if (item.approverUserId) users.add(item.approverUserId);
      users.add(item.requesterUserId);
    }
    const entries = approved.length ? await tx.auditLog.findMany({
      where: { tenantId, entityType: 'OFFICE_APPROVAL', entityId: { in: approved.map(item => item.id) }, action: 'OFFICE_APPROVAL_APPROVED' },
      select: { metadata: true },
    }) : [];
    for (const entry of entries) {
      const principal = (entry.metadata as { delegatorUserId?: unknown } | null)?.delegatorUserId;
      if (typeof principal === 'string') users.add(principal);
    }
    await lockApprovalPeople(tx, tenantId, [...users]);
    return users;
  }

  /** Hazırlık ve taşıyıcıdan önce aynı kararın tekil, değişmez dayanağı doğrulanır. */
  private async assertRecordedAuthority(tx: Prisma.TransactionClient, row: OfficeApprovalRequest, locked: Set<string>) {
    const tenantId = row.tenantId;
    const actor = row.approverUserId;
    const denied = () => new ForbiddenException({ code: 'EXPENSE_SEND_APPROVER_NOT_ELIGIBLE' });
    if (!actor || !locked.has(actor) || !locked.has(row.requesterUserId) || !row.decidedAt) throw denied();
    const audits = await tx.auditLog.findMany({
      where: { tenantId, entityType: 'OFFICE_APPROVAL', entityId: row.id, action: 'OFFICE_APPROVAL_APPROVED' },
      select: { metadata: true, userId: true }, take: 2,
    });
    const proof = audits[0]?.metadata as Record<string, unknown> | null;
    if (audits.length !== 1 || audits[0].userId !== actor || !proof || proof.approverUserId !== actor ||
      proof.targetRef !== row.targetRef || proof.targetType !== row.targetType || proof.actionCode !== row.actionCode ||
      proof.status !== 'APPROVED' || proof.payloadHash !== row.payloadHash || proof.requesterUserId !== row.requesterUserId) throw denied();
    if (proof.authority !== undefined && (proof.approvalRequestId !== row.id || proof.decidedAt !== row.decidedAt.toISOString())) throw denied();
    if (proof.authority === 'DELEGATED') {
      if (typeof proof.delegatorUserId !== 'string' || !locked.has(proof.delegatorUserId) || typeof proof.delegationId !== 'string') throw denied();
      const target = await tx.expenseRequest.findFirstOrThrow({ where: { tenantId, id: row.targetRef }, select: { caseId: true } });
      await lockDelegationTarget(tx, tenantId, target.caseId);
      await tx.$queryRaw`SELECT id FROM "ApprovalDelegation" WHERE "tenantId" = ${tenantId} AND id = ${proof.delegationId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "OfficeApprovalRequest" WHERE "tenantId" = ${tenantId} AND id = ${row.id} FOR UPDATE`;
      const at = await decisionTime(tx);
      const grants = await currentDelegations(tx, tenantId, actor, proof.delegationId, at);
      const grant = (await applicableDelegations(tx, [row], grants)).get(row.id)?.[0];
      if (!grant || grant.delegatorUserId !== proof.delegatorUserId || grant.startsAt > row.decidedAt ||
        grant.createdAt > row.decidedAt ||
        grant.endsAt <= row.decidedAt || (row.expiresAt && row.expiresAt <= at)) throw denied();
      return;
    }
    // Önceki doğrudan kararların da tanımlı özgün denetim izi gerekir. Eksik kayıt yeni yetkiyle tamamlanmaz.
    if ((proof.authority !== 'DIRECT' && proof.authority !== undefined) ||
      proof.delegationId !== undefined || proof.delegatorUserId !== undefined) throw denied();
    await lockAndAssertExecutionRole(tx, actor);
    if (!(await this.approval.isApproverEligibleInTx(tx, actor, tenantId))) throw denied();
  }

  private async snapshot(tx: Prisma.TransactionClient, tenantId: string, userId: string, id: string, content: ExpenseSendContent) {
    await lockExpenseRequest(tx, tenantId, id);
    const request = await tx.expenseRequest.findFirst({
      where: { id, tenantId }, include: { requestItems: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }, client: { include: { contacts: true } } },
    });
    if (!request) throw new NotFoundException('Masraf talebi bulunamadı');
    const locked = await this.lockSendParties(tx, tenantId, id, userId, request.createdById);
    await lockAndAssertExecutionRole(tx, userId);
    await assertClientObjectScope(tx, tenantId, userId, request.clientId, request.caseId);
    if (content.clientId !== request.clientId || content.caseId !== request.caseId) {
      throw new ForbiddenException({ code: 'EXPENSE_SEND_PARENT_MISMATCH' });
    }
    if (['CANCELLED', 'PAID', 'RECEIVED'].includes(request.status)) {
      throw new ConflictException({ code: 'EXPENSE_SEND_LIFECYCLE_DENIED' });
    }
    const legacy = await tx.clientNotification.findFirst({ where: {
      tenantId, dedupeKey: legacyExpenseSendNotificationKey(id), status: { in: ['SENT', 'PENDING'] },
    }, select: { id: true, status: true } });
    // F07 K2: belirsiz eski gönderim gerekçeyle kapatılmışsa engel değildir; gönderilmiş olan engel kalır.
    const legacyClosed = legacy?.status === 'PENDING' && await tx.expenseAuditLog.findFirst({ where: {
      expenseRequestId: id, action: EXPENSE_SEND_CLOSED, details: { path: ['notificationId'], equals: legacy.id },
    }, select: { id: true } });
    if (legacy && !legacyClosed) throw new ConflictException({ code: 'EXPENSE_SEND_LEGACY_UNBOUND', message: 'Önceki gönderimin içerik/onay bağı doğrulanamadı; yeniden gönderim yapılmadı.' });
    if (['SENT', 'REMINDED'].includes(request.status)) {
      const boundDelivery = await tx.officeApprovalRequest.findFirst({ where: {
        tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: id,
        status: 'APPROVED', executionStatus: 'SUCCEEDED',
      }, select: { id: true } });
      if (!boundDelivery) throw new ConflictException({ code: 'EXPENSE_SEND_LEGACY_UNBOUND', message: 'Önceki gönderimin içerik/onay bağı doğrulanamadı; yeniden gönderim yapılmadı.' });
    }
    // No fabricated person and no transfer of distribution's system-requester exception.
    if (!(await resolveApprovalIdentityCandidates(tx, userId, tenantId)).size) {
      throw new ForbiddenException({ code: 'APPROVAL_IDENTITY_UNPROVEN', message: approvalIdentityUnprovenMessage(['REQUESTER']) });
    }
    const recipient = clientEmailRecipient(request.client);
    if (!recipient) throw new ConflictException({ code: 'EXPENSE_SEND_RECIPIENT_MISSING' });
    const business = {
      id: request.id, caseId: request.caseId, clientId: request.clientId,
      amount: request.totalAmount.toFixed(2), currency: request.currency,
      dueDate: request.dueDate?.toISOString() ?? null,
      items: request.requestItems.map(i => ({ code: i.itemCode, label: i.label, description: i.description, amount: i.finalAmount.toFixed(2) })),
    };
    const contentHash = stableJsonHash({ business, recipient, subject: content.subject, body: content.body });
    // F07 K1: onay, büronun o andaki varsayılan ödeme hesabına da bağlıdır; hesap değişince yeni onay gerekir.
    const paymentAccounts = await tx.officeBankAccount.findMany({
      where: { isDefault: true, office: { tenantId } }, orderBy: { id: 'asc' }, select: { iban: true, accountName: true },
    });
    // No raw email, bank details, provider credentials or rendered body in approval/audit projections.
    const intent = {
      version: EXPENSE_SEND_VERSION, expenseRequestId: id, caseId: request.caseId, clientId: request.clientId,
      contentHash, paymentAccountHash: stableJsonHash({ contentHash, paymentAccounts }),
      totalAmount: business.amount, currency: business.currency, dueDate: business.dueDate,
      itemCount: business.items.length, recipientLabel: maskEmail(recipient),
      // Plain-text projection, rendered as text by the inbox; unmasked content remains hash-bound only.
      preview: `${content.subject}\n${content.body.replace(/<[^>]*>/g, ' ')}`
        .replace(/\bTR(?:[\s]*\d){24}(?!\d)/gi, iban => maskIban(iban))
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, email => maskEmail(email))
        .replace(/\b\d{11}\b/g, value => maskTckn(value)),
    };
    return { request, intent, recipient, locked, legacyClosed: !!legacyClosed };
  }

  private async assertDecision(tx: Prisma.TransactionClient, tenantId: string, row: OfficeApprovalRequest, current: { contentHash: string; paymentAccountHash: string }, createdById: string, locked: Set<string>) {
    const intent = row.savedIntent as Record<string, unknown>;
    if (row.actionCode !== EXPENSE_SEND_ACTION || row.targetType !== 'ExpenseRequest'
      || row.tenantId !== tenantId || intent?.version !== EXPENSE_SEND_VERSION || intent.contentHash !== current.contentHash
      || stableJsonHash(row.savedIntent) !== row.payloadHash || row.status !== 'APPROVED'
      || !row.approverUserId || (row.expiresAt && row.expiresAt <= new Date())) {
      throw new ConflictException({ code: 'EXPENSE_SEND_APPROVAL_STALE' });
    }
    // Hesap özeti taşımayan kayıt bu kuraldan öncedir: içerik özeti (şablondaki IBAN dahil) yukarıda eşleşmiştir.
    if (intent.paymentAccountHash !== undefined && intent.paymentAccountHash !== current.paymentAccountHash) {
      throw new ConflictException({
        code: 'EXPENSE_SEND_APPROVAL_STALE',
        message: 'Masraf e-postası gönderilmedi. Büronun varsayılan banka hesabı onaydan sonra değişti; güncel hesapla yeniden onay gerekir.',
      });
    }
    await this.assertRecordedAuthority(tx, row, locked);
    const unproven: ApprovalIdentityParty[] = [];
    if (!(await resolveApprovalIdentityCandidates(tx, row.requesterUserId, tenantId)).size) unproven.push('REQUESTER');
    if (!(await resolveApprovalIdentityCandidates(tx, row.approverUserId, tenantId)).size) unproven.push('APPROVER');
    if (unproven.length) throw new ForbiddenException({ code: 'APPROVAL_IDENTITY_UNPROVEN', message: approvalIdentityUnprovenMessage(unproven) });
    if (await isSameApprovalIdentity(tx, row.approverUserId, row.requesterUserId, tenantId)
      || (createdById !== 'system' && await isSameApprovalIdentity(tx, row.approverUserId, createdById, tenantId))) {
      throw new ForbiddenException({ code: 'SELF_APPROVAL_FORBIDDEN' });
    }
  }

  /**
   * F07 K10: istenen hatırlatmanın sırası ve sınırı. Talep satırının kilidi çağırandadır. Onay sisteminden önce gönderilmiş
   * hatırlatmalar talepteki sayaçtan gelir; yürütmesi açık kalan ya da kapatılan onayın sonucu kalıcı bildirim satırından okunur.
   * Kapatılan belirsiz hatırlatma (F07 K2) ulaşmış olabileceği için sayılır, ama yenisini süresiz engellemez.
   */
  private async reminderTurn(tx: Prisma.TransactionClient, tenantId: string, request: { id: string; reminderCount: number; lastReminderAt: Date | null }, exceptApprovalId?: string) {
    const executed = (await tx.officeApprovalRequest.findMany({
      where: {
        tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: request.id,
        status: 'APPROVED', executionStatus: { in: ['RUNNING', 'SUCCEEDED', 'STALE'] },
      },
      select: { id: true, savedIntent: true, executionStatus: true, runningStartedAt: true, executedAt: true },
    })).filter(row => row.id !== exceptApprovalId && expenseSendPurpose(row.savedIntent) === 'REMINDER');
    const open = executed.filter(row => row.executionStatus !== 'SUCCEEDED');
    const sends = new Map((open.length ? await tx.clientNotification.findMany({
      where: { tenantId, dedupeKey: { in: open.map(row => expenseSendNotificationKey(request.id, row)) } },
      select: { dedupeKey: true, status: true, updatedAt: true },
    }) : []).map(row => [row.dedupeKey, row]));
    const sendOf = (row: (typeof executed)[number]) => sends.get(expenseSendNotificationKey(request.id, row));
    const counted = executed.filter(row => sendOf(row)?.status !== 'FAILED');
    const uncertain = open.filter(row => !['SENT', 'FAILED'].includes(sendOf(row)?.status ?? ''));
    const times = [request.lastReminderAt, ...counted.map(row => row.executedAt ?? row.runningStartedAt ?? sendOf(row)?.updatedAt)].filter((at): at is Date => !!at);
    return expenseReminderTurn({
      count: Math.max(request.reminderCount, counted.length - uncertain.length) + uncertain.length,
      lastAt: times.length ? new Date(Math.max(...times.map(at => at.getTime()))) : null,
      unresolved: uncertain.some(row => row.executionStatus === 'RUNNING'),
    });
  }

  /**
   * F07 K2: içeriği ne olursa olsun, talebin sonucu kesinleşmemiş ilk gönderimleri. `unresolved`: süren ya da belirsiz, kapatılmamış
   * gönderim var. `closed`: belirsizken kapatılanlar. Talep satırının kilidi çağırandadır.
   */
  private async uncertainSends(tx: Prisma.TransactionClient, tenantId: string, id: string, exceptApprovalId?: string) {
    const rows = (await tx.officeApprovalRequest.findMany({
      where: {
        tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: id,
        status: 'APPROVED', executionStatus: { in: ['RUNNING', 'STALE'] },
      },
      select: { id: true, savedIntent: true, executionStatus: true, runningStartedAt: true },
    })).filter(row => row.id !== exceptApprovalId && expenseSendPurpose(row.savedIntent) === 'REQUEST');
    const settled = new Set((rows.length ? await tx.clientNotification.findMany({
      where: { tenantId, status: { in: ['SENT', 'FAILED'] }, dedupeKey: { in: rows.map(row => expenseSendNotificationKey(id, row)) } },
      select: { dedupeKey: true },
    }) : []).map(row => row.dedupeKey));
    const open = rows.filter(row => !settled.has(expenseSendNotificationKey(id, row)));
    return { unresolved: open.some(row => row.executionStatus === 'RUNNING'), closed: open.filter(row => row.executionStatus === 'STALE') };
  }

  /**
   * F07 K2: aynı içeriğin (aynı onay anahtarının) kapatılmış gönderimlerinden, kabulü kapatmadan sonra yazılmış olan. Böyle bir
   * gönderim varsa o içerik müvekkile gitmiştir ve yeni onayla bile ikinci kez gönderilmez.
   */
  private async acceptedAfterClosure(tx: Prisma.TransactionClient, tenantId: string, id: string, key: string, exceptApprovalId?: string): Promise<OfficeApprovalRequest | undefined> {
    const closed = (await tx.officeApprovalRequest.findMany({ where: {
      tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: id, status: 'APPROVED', executionStatus: { in: ['STALE', 'SUCCEEDED'] },
      OR: [{ idempotencyKey: key }, { idempotencyKey: { startsWith: `${key}::superseded:` } }],
    } })).filter(row => row.id !== exceptApprovalId);
    const sent = closed.length ? await tx.clientNotification.findFirst({
      where: { tenantId, status: 'SENT', dedupeKey: { in: closed.map(row => expenseSendNotificationKey(id, row)) } }, select: { dedupeKey: true },
    }) : null;
    return sent ? closed.find(row => expenseSendNotificationKey(id, row) === sent.dedupeKey) : undefined;
  }

  /** Kapanan onayın izi: kayıt silinmez, verilmiş karar değişmez; ham niyet ve karar notu denetime yazılmaz. */
  private auditClosed(tx: Prisma.TransactionClient, row: OfficeApprovalRequest, userId: string, status: OfficeApprovalStatus, reason: 'RESUBMITTED' | 'CONTENT_CHANGED' | 'ALREADY_DELIVERED' | 'EXPENSE_CLOSED', successorId?: string) {
    return this.audit.logInTransaction(tx, {
      tenantId: row.tenantId, userId, action: successorId ? 'OFFICE_APPROVAL_SUPERSEDED' : 'OFFICE_APPROVAL_CANCELLED', entityType: 'OFFICE_APPROVAL', entityId: row.id,
      metadata: {
        reason, ...(successorId ? { supersededByApprovalRequestId: successorId } : {}), statusBefore: row.status, status,
        actionCode: row.actionCode, targetType: row.targetType, targetRef: row.targetRef, payloadHash: row.payloadHash,
      },
    });
  }

  /**
   * F07 K11: talebin geçersizleşen açık onaylarını kapatır; Onay Kutusu'nda kalmazlar. Talep satırının kilidi çağırandadır.
   * `keep` verilirse yalnız aynı türdekiler (içeriği değişmiş ya da `delivered` ile zaten gönderilmiş olanlar) kapanır;
   * verilmezse talep kapanmıştır, hepsi kapanır.
   * Callers: prepare; ExpenseRequestService.cancel ve recordPayment (talep iptal edildi / tamamen ödendi).
   */
  async closeOpenApprovals(tx: Prisma.TransactionClient, tenantId: string, userId: string, id: string, keep?: { approvalRequestId: string; purpose: ExpenseSendPurpose; delivered?: boolean }) {
    const open = await tx.officeApprovalRequest.findMany({ where: {
      tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: id, status: 'PENDING_APPROVAL',
    } });
    for (const row of open) {
      if (keep && (row.id === keep.approvalRequestId || expenseSendPurpose(row.savedIntent) !== keep.purpose)) continue;
      const closed = await tx.officeApprovalRequest.updateMany({
        where: { id: row.id, status: 'PENDING_APPROVAL' }, data: { status: 'CANCELLED', decidedAt: new Date() },
      });
      if (closed.count) await this.auditClosed(tx, row, userId, 'CANCELLED', !keep ? 'EXPENSE_CLOSED' : keep.delivered ? 'ALREADY_DELIVERED' : 'CONTENT_CHANGED', keep?.approvalRequestId);
    }
  }

  async prepare(tenantId: string, userId: string, id: string, content: ExpenseSendContent, purpose: ExpenseSendPurpose = 'REQUEST') {
    return this.prisma.$transaction(async tx => {
      const { request, intent: snapshotIntent, locked, legacyClosed } = await this.snapshot(tx, tenantId, userId, id, content);
      // F07 K10: hatırlatma onayı o hatırlatmanın sırasına bağlıdır; öncekinin onayı yenisini göndermez.
      const turn = purpose === 'REMINDER' ? await this.reminderTurn(tx, tenantId, request) : null;
      const intent = turn ? { ...snapshotIntent, purpose, reminderSequence: turn.sequence } : snapshotIntent;
      const contentKey = `expense-send:${id}:${intent.contentHash}`;
      const key = `${contentKey}:${intent.paymentAccountHash}${turn ? `:reminder:${turn.sequence}` : ''}`;
      const byKey = (idempotencyKey: string) => tx.officeApprovalRequest.findUnique({ where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } } });
      const accepted = await this.acceptedAfterClosure(tx, tenantId, id, key);
      // Yalnız içerik anahtarı taşıyan eski kayıt geçerliliğini korur: gönderilmiş talep yeniden onaya düşmez.
      const previous = accepted ?? await byKey(key) ?? (turn ? null : await byKey(contentKey));
      // Süren, belirsiz ya da gönderilmiş hatırlatmanın yinelenmesi o kaydın sonucunu döner; sınır yeni gönderimi durdurur.
      const sends = turn ? null : await this.uncertainSends(tx, tenantId, id);
      const refusal = turn ? turn.refusal : sends?.unresolved ? PREVIOUS_SEND_UNCERTAIN : null;
      if (refusal && !accepted && !(previous && ['RUNNING', 'SUCCEEDED'].includes(previous.executionStatus))) throw new ConflictException(refusal);
      // Kapatılan gönderimden önce verilmiş karar, onaycı o gönderimi bilmeden verilmiştir: yeni onay gerekir.
      const decidedBeforeClosed = previous?.status === 'APPROVED' && ['NOT_RUN', 'FAILED'].includes(previous.executionStatus)
        && !!sends?.closed.some(send => send.runningStartedAt && previous.decidedAt && send.runningStartedAt > previous.decidedAt);
      const closedSend = !!previous && !accepted && (isSendClosed(previous) || decidedBeforeClosed);
      const resubmitted = closedSend ? CLOSED_SEND_NOTE : previous && RESUBMITTABLE_DECISIONS[previous.status];
      let row = previous;
      if (!row || resubmitted) {
        row = await this.approval.createPendingRequestInTransaction({
          tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: id,
          requesterUserId: userId, savedIntent: intent, idempotencyKey: key,
          // İçeriği değişmiş yeni gönderimde de onaycı, öncekinin ulaşmış olabileceğini görür.
          ...(closedSend || sends?.closed.length || (sends && legacyClosed) ? { reason: `${CLOSED_SEND_NOTE}.` } : {}),
        }, tx);
        if (previous) await this.auditClosed(tx, previous, userId, previous.status, 'RESUBMITTED', row.id);
      }
      await this.closeOpenApprovals(tx, tenantId, userId, id, { approvalRequestId: row.id, purpose, delivered: !!accepted });
      if (row.actionCode !== EXPENSE_SEND_ACTION || row.targetType !== 'ExpenseRequest' || row.targetRef !== id
        || stableJsonHash(row.savedIntent) !== row.payloadHash || (row.savedIntent as Record<string, unknown>)?.contentHash !== intent.contentHash) {
        throw new ConflictException({ code: 'EXPENSE_SEND_APPROVAL_STALE' });
      }
      if (row.status !== 'APPROVED') {
        const outcome = expenseSendApprovalOutcome(row.id, row.status);
        if (row.status === 'PENDING_APPROVAL') {
          const state: { independentApproverCount?: unknown } = 'independentApproverCount' in row
            ? row : (await this.approval.approvalAvailability([row], userId, tx)).get(row.id)!;
          outcome.independentApproverCount = typeof state.independentApproverCount === 'number' ? state.independentApproverCount : null;
          if (turn) outcome.message = 'Hatırlatma gönderilmedi. Her hatırlatma ayrı iç onay ister; bağımsız iç onay bekleniyor.';
          if (resubmitted) outcome.message = `${closedSend ? 'Yeni e-posta' : turn ? 'Hatırlatma' : 'Masraf e-postası'} gönderilmedi. ${resubmitted}; aynı içerik yeniden onaya sunuldu. Bağımsız iç onay bekleniyor.`;
          // K-EK-03: talep şu an karara kapalıysa (ör. tek kişilik büro) ekrana neden ve çözüm de gider.
          const blocked = approvalBlockedMessage(state);
          if (blocked) outcome.message = `${closedSend ? `${CLOSED_SEND_NOTE}. Yeni e-posta gönderilmedi` : turn ? 'Hatırlatma gönderilmedi' : 'Masraf kaydedildi. E-posta gönderilmedi'}. ${blocked}`;
        }
        return { allowed: false as const, outcome };
      }
      await this.assertDecision(tx, tenantId, row, intent, request.createdById, locked);
      return { allowed: true as const, context: { expenseRequestId: id, approvalRequestId: row.id } };
    });
  }

  /** Re-check immediately before transport, using the exact recipient and payload transport will use. */
  async begin(tenantId: string, userId: string, context: ExpenseSendContext, content: ExpenseSendContent, recipient: string) {
    return this.prisma.$transaction(async tx => {
      const snap = await this.snapshot(tx, tenantId, userId, context.expenseRequestId, content);
      const row = await tx.officeApprovalRequest.findFirst({ where: { id: context.approvalRequestId, tenantId, targetRef: context.expenseRequestId } });
      if (!row || recipient !== snap.recipient) throw new ConflictException({ code: 'EXPENSE_SEND_APPROVAL_STALE' });
      await this.assertDecision(tx, tenantId, row, snap.intent, snap.request.createdById, snap.locked);
      if (row.idempotencyKey && await this.acceptedAfterClosure(tx, tenantId, context.expenseRequestId, row.idempotencyKey, row.id)) {
        throw new ConflictException({
          code: 'EXPENSE_SEND_ALREADY_ACCEPTED',
          message: 'Yeni e-posta gönderilmedi. Aynı içeriğin kapatılan önceki gönderimini e-posta sunucusu bu arada kabul etti; müvekkile ikinci e-posta gönderilmez.',
        });
      }
      if (expenseSendPurpose(row.savedIntent) === 'REMINDER') {
        // Onaylı iki farklı hatırlatma yarışabilir: sınır taşıyıcıdan hemen önce, aynı kilit altında yeniden denetlenir.
        const { refusal } = await this.reminderTurn(tx, tenantId, snap.request, row.id);
        if (refusal) throw new ConflictException(refusal);
      } else if ((await this.uncertainSends(tx, tenantId, context.expenseRequestId, row.id)).unresolved) {
        throw new ConflictException(PREVIOUS_SEND_UNCERTAIN);
      }
      const moved = await tx.officeApprovalRequest.updateMany({
        where: { id: row.id, status: 'APPROVED', executionStatus: { in: ['NOT_RUN', 'FAILED'] } },
        data: { executionStatus: 'RUNNING', runningStartedAt: new Date() },
      });
      if (moved.count !== 1) throw new ConflictException({ code: 'EXPENSE_SEND_ALREADY_RUNNING' });
      await this.audit.logInTransaction(tx, { tenantId, userId, action: 'OFFICE_APPROVAL_EXECUTION_STARTED', entityType: 'OFFICE_APPROVAL', entityId: row.id, metadata: { payloadHash: row.payloadHash } });
    });
  }

  /** Persisted notification evidence, never the HTTP/provider response alone, determines execution status. */
  async reconcile(tenantId: string, userId: string, context: ExpenseSendContext, notificationId: string) {
    await this.prisma.$transaction(async tx => {
      const notification = await tx.clientNotification.findFirst({ where: { id: notificationId, tenantId } });
      if (!notification || !notification.dedupeKey?.endsWith(`:${context.approvalRequestId}`)) return;
      const next = notification.status === 'SENT' ? 'SUCCEEDED' : notification.status === 'FAILED' ? 'FAILED' : null;
      if (!next) return; // uncertain/PENDING is not retry permission
      const moved = await tx.officeApprovalRequest.updateMany({
        where: { id: context.approvalRequestId, tenantId, actionCode: EXPENSE_SEND_ACTION, targetRef: context.expenseRequestId, status: 'APPROVED', executionStatus: { in: next === 'FAILED' ? ['RUNNING', 'NOT_RUN'] : ['RUNNING', 'NOT_RUN', 'FAILED', 'STALE'] } },
        data: { executionStatus: next, ...(next === 'SUCCEEDED' ? { executedAt: new Date() } : {}) },
      });
      if (moved.count) await this.audit.logInTransaction(tx, { tenantId, userId, action: `OFFICE_APPROVAL_EXECUTION_${next}`, entityType: 'OFFICE_APPROVAL', entityId: context.approvalRequestId, metadata: { notificationId } });
    });
  }
}
