import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, type OfficeApprovalRequest, type OfficeApprovalStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { applicableDelegations, currentDelegations, decisionTime, isDbLockConflict, lockApprovalPeople, lockDelegationTarget } from '../office-approval/approval-delegation-policy';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { approvalBlockedMessage } from '../office-approval/office-approval-blocked-reason';
import { lockAndAssertExecutionRole } from '../office-approval/office-approval-execution-authority';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { assertClientObjectScope } from '../client/client-object-scope';
import { approvalIdentityUnprovenMessage, findUnresolvedApprovalParties, isSameApprovalIdentity, resolveApprovalIdentityCandidates } from '../../common/approval-identity';
import { maskEmail, maskIban, maskTckn } from '../../common/pii-mask.util';
import { lockExpenseRequest } from '../expense-request/expense-request-lock';
import { expenseReminderTurn } from '../expense-request/expense-reminder-limit';
import { ClientSettlementReadService } from '../client-settlement/client-settlement-read.service';
import { clientEmailRecipient } from './client-email-recipient';
import { assertClientStillActive } from './inactive-client';
import { assertFinanceMessageLawyer, isFinanceMessageLawyer } from '../work-scope-permission/notification-finance-scope';
import { assertFinanceExecutionInTx, lockFinanceAuthorityInTx } from '../work-scope-permission/second-finance-approver';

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
/** Prisma: işlem süresi (P2028), bağlantı havuzu (P2024). Kilit çakışması / kilitlenme `isDbLockConflict` ile tanınır. */
const TRANSIENT_DB_CODES = ['P2028', 'P2024'];
/** Taraf hesaplarının kilidi alınamadı (`lockApprovalPeople`): aynı geçici çakışma, kural reddi değil. */
const isPeopleLockConflict = (error: unknown) => error instanceof ConflictException
  && (error.getResponse() as { code?: unknown }).code === 'APPROVAL_AUTHORITY_CONFLICT';
const APPROVAL_STALE_MESSAGE = 'E-posta gönderilmedi. Onaylanan içerik güncel değil ya da onay artık geçerli değil; gönderimi yeniden başlatın.';
const REMAINING_CHANGED = {
  code: 'EXPENSE_REMINDER_REMAINING_CHANGED',
  message: 'Hatırlatma gönderilmedi. Talebin kalan tutarı bu arada değişti; e-posta eski tutarı yazacaktı. Hatırlatmayı yeniden başlatın; güncel tutar için yeni iç onay istenir.',
};
const REMAINING_CHANGED_NOTE = 'Önceki onay kaydından sonra talebin kalan tutarı değişti';
const REMAINING_UNKNOWN_NOTE = 'Önceki onay kaydı hangi kalan tutara ait olduğunu taşımıyor';
/** Hatırlatma onayının bağlı olduğu kalan. Bu alan yazılmadan önce verilmiş onay hangi kalana ait olduğunu taşımaz: yeniden onay ister. */
const approvedRemaining = (row: Pick<OfficeApprovalRequest, 'savedIntent'>) => (row.savedIntent as { reminderRemaining?: unknown } | null)?.reminderRemaining;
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
  private readonly logger = new Logger(ExpenseSendApprovalService.name);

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
    const denied = () => new ForbiddenException({
      code: 'EXPENSE_SEND_APPROVER_NOT_ELIGIBLE',
      message: 'E-posta gönderilmedi. Gönderimi onaylayan kişinin yetkisi doğrulanamadı ya da artık geçerli değil; yetkili bir kişiden yeniden onay alınmalıdır.',
    });
    if (!actor || !locked.has(actor) || !locked.has(row.requesterUserId) || !row.decidedAt) throw denied();
    // S2: mali yetkisi kalkanın onayı geçersizleşip talep yeniden onaya döndüyse yalnız ondan SONRAKİ onay kanıttır; yine tam bir tane olmalıdır.
    const trail = await tx.auditLog.findMany({
      where: { tenantId, entityType: 'OFFICE_APPROVAL', entityId: row.id, action: { in: ['OFFICE_APPROVAL_APPROVED', 'OFFICE_APPROVAL_REOPENED'] } },
      select: { metadata: true, userId: true, action: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const audits = trail.slice(trail.map((entry) => entry.action).lastIndexOf('OFFICE_APPROVAL_REOPENED') + 1);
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
    await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
    await lockExpenseRequest(tx, tenantId, id);
    const request = await tx.expenseRequest.findFirst({
      where: { id, tenantId }, include: { requestItems: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }, client: { include: { contacts: true } } },
    });
    if (!request) throw new NotFoundException('Masraf talebi bulunamadı');
    const locked = await this.lockSendParties(tx, tenantId, id, userId, request.createdById);
    await lockAndAssertExecutionRole(tx, userId);
    await assertClientObjectScope(tx, tenantId, userId, request.clientId, request.caseId);
    if (content.clientId !== request.clientId || content.caseId !== request.caseId) {
      throw new ForbiddenException({
        code: 'EXPENSE_SEND_PARENT_MISMATCH',
        message: 'E-posta gönderilmedi. Gönderimin müvekkili ya da dosyası masraf talebiyle eşleşmiyor; sayfayı yenileyip gönderimi yeniden başlatın.',
      });
    }
    if (['CANCELLED', 'PAID', 'RECEIVED'].includes(request.status)) {
      throw new ConflictException({
        code: 'EXPENSE_SEND_LIFECYCLE_DENIED',
        message: `E-posta gönderilmedi. Masraf talebi ${request.status === 'CANCELLED' ? 'iptal edilmiş' : 'ödenmiş'}.`,
      });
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
    if (!recipient) throw new ConflictException({
      code: 'EXPENSE_SEND_RECIPIENT_MISSING',
      message: 'E-posta gönderilmedi. Müvekkilin e-posta adresi kayıtlı değil; adresi ekleyip yeniden deneyin.',
    });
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

  /** <remarks>Çağrıldığı yerler: prepare(); begin() (taşıyıcıdan hemen önce).</remarks> */
  private async assertDecision(tx: Prisma.TransactionClient, tenantId: string, row: OfficeApprovalRequest, current: { contentHash: string; paymentAccountHash: string }, createdById: string, locked: Set<string>, senderUserId: string) {
    const intent = row.savedIntent as Record<string, unknown>;
    if (row.actionCode !== EXPENSE_SEND_ACTION || row.targetType !== 'ExpenseRequest'
      || row.tenantId !== tenantId || intent?.version !== EXPENSE_SEND_VERSION || intent.contentHash !== current.contentHash
      || stableJsonHash(row.savedIntent) !== row.payloadHash || row.status !== 'APPROVED'
      || !row.approverUserId || (row.expiresAt && row.expiresAt <= new Date())) {
      throw new ConflictException({ code: 'EXPENSE_SEND_APPROVAL_STALE', message: APPROVAL_STALE_MESSAGE });
    }
    // Hesap özeti taşımayan kayıt bu kuraldan öncedir: içerik özeti (şablondaki IBAN dahil) yukarıda eşleşmiştir.
    if (intent.paymentAccountHash !== undefined && intent.paymentAccountHash !== current.paymentAccountHash) {
      throw new ConflictException({
        code: 'EXPENSE_SEND_APPROVAL_STALE',
        message: 'Masraf e-postası gönderilmedi. Büronun varsayılan banka hesabı onaydan sonra değişti; güncel hesapla yeniden onay gerekir.',
      });
    }
    await this.assertRecordedAuthority(tx, row, locked);
    // Soru 51 (B): onayı veren hâlâ mali yetki sahibi ya da ikinci mali yetkili olmalıdır.
    await assertFinanceExecutionInTx(tx, tenantId, [{ userId: row.approverUserId, decidedAt: row.decidedAt }]);
    // R06 / S34: masrafı oluşturan da kanıtlı kişi olmalı; iki farklı TCKN taşıyan hesap kanıtsızdır.
    const unproven = await findUnresolvedApprovalParties(tx, tenantId, [
      { party: 'REQUESTER', userId: row.requesterUserId },
      { party: 'APPROVER', userId: row.approverUserId },
      ...(createdById === 'system' ? [] : [{ party: 'EXPENSE_CREATOR' as const, userId: createdById }]),
    ]);
    if (unproven.length) throw new ForbiddenException({ code: 'APPROVAL_IDENTITY_UNPROVEN', message: approvalIdentityUnprovenMessage(unproven) });
    if (await isSameApprovalIdentity(tx, row.approverUserId, row.requesterUserId, tenantId)
      || (createdById !== 'system' && await isSameApprovalIdentity(tx, row.approverUserId, createdById, tenantId))) {
      throw new ForbiddenException({
        code: 'SELF_APPROVAL_FORBIDDEN',
        message: 'E-posta gönderilmedi. Gönderimi isteyen ya da masraf talebi oluşturan kişi ile onaylayan aynı kişi; bağımsız bir kişinin onayı gerekir.',
      });
    }
    // S34 (A): tutar yazan ileti, onaylayan ya da gönderen stajyer olmayan etkin avukat değilse çıkmaz. Onay korunur; avukat aynı onayla gönderir.
    if (!await isFinanceMessageLawyer(tx, tenantId, row.approverUserId)) {
      await assertFinanceMessageLawyer(tx, tenantId, senderUserId, 'Masraf e-postası gönderilmedi. Gönderimi onaylayan kişi avukat değil ya da stajyer avukat.');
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

  /** Ortak kalan (toplam − ödenen − net mahsup − net iade), kilitli talep satırından; son commit edilmiş mahsup / iade okunur. */
  private async remainingOf(tx: Prisma.TransactionClient, tenantId: string, request: { id: string; totalAmount: Prisma.Decimal; paidTotal: Prisma.Decimal }): Promise<string> {
    return (await new ClientSettlementReadService(this.prisma).computeExpenseRemaining(tx, tenantId, request.id, request.totalAmount, request.paidTotal)).toFixed(2);
  }

  /**
   * Taşıyıcıdan ÖNCEKİ işlem (onay hazırlığı ya da son denetim). Süre / kilit nedeniyle tamamlanamazsa e-posta sunucusuna hiç
   * bağlanılmamıştır: gönderilmediği KESİNDİR ve öyle bildirilir ("sunucu reddetti" ya da "belirsiz" denmez). Kendiliğinden yeniden
   * denenmez, süre sınırı değişmez. Kural retleri (403 / 404 / 409) olduğu gibi geçer.
   */
  private async beforeTransport<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(work);
    } catch (error) {
      const code = String((error as { code?: unknown } | null)?.code);
      if (!TRANSIENT_DB_CODES.includes(code) && !isDbLockConflict(error) && !isPeopleLockConflict(error)) throw error;
      this.logger.warn(`Masraf gönderimi öncesi denetim tamamlanamadı (${isPeopleLockConflict(error) ? 'APPROVAL_AUTHORITY_CONFLICT' : code})`);
      throw new ConflictException({
        code: 'EXPENSE_SEND_CHECK_INCOMPLETE',
        message: 'E-posta gönderilmedi. Gönderim öncesi denetim zamanında tamamlanamadı; e-posta sunucusuna hiç bağlanılmadı. Lütfen tekrar deneyin.',
      });
    }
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

  /**
   * `renderedRemaining`: hatırlatma metninin üretildiği kalan. Metin kilit alınmadan önce üretilir; kilit altındaki kalan
   * farklıysa metin bayattır ve güncel kalana bağlanıp onaya sunulmaz. Tutar METİNDE ARANMAZ: şablonun yazımı büroya aittir.
   * Yalnız sunucu içinde taşınır (ExpenseNotificationService.sendReminder → dağıtıcı); vermeyen hatırlatma çağrısı reddedilir.
   */
  async prepare(tenantId: string, userId: string, id: string, content: ExpenseSendContent, purpose: ExpenseSendPurpose = 'REQUEST', renderedRemaining?: Prisma.Decimal) {
    if (purpose === 'REMINDER' && !renderedRemaining) throw new ForbiddenException({ code: 'EXPENSE_SEND_DOMAIN_REQUIRED' });
    return this.beforeTransport(async tx => {
      const { request, intent: snapshotIntent, locked, legacyClosed } = await this.snapshot(tx, tenantId, userId, id, content);
      // F07 K10: hatırlatma onayı o hatırlatmanın sırasına bağlıdır; öncekinin onayı yenisini göndermez.
      const turn = purpose === 'REMINDER' ? await this.reminderTurn(tx, tenantId, request) : null;
      const reminderRemaining = turn ? await this.remainingOf(tx, tenantId, request) : null;
      if (turn && renderedRemaining!.toFixed(2) !== reminderRemaining) throw new ConflictException(REMAINING_CHANGED);
      const intent = turn ? { ...snapshotIntent, purpose, reminderSequence: turn.sequence, reminderRemaining } : snapshotIntent;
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
      // Onay (ya da bekleyen talep) başka bir kalana aitse aynı metin de yeniden onaya sunulur; yoksa son denetim onu hep reddederdi.
      const remainingChanged = 'reminderRemaining' in intent && !!previous && ['APPROVED', 'PENDING_APPROVAL'].includes(previous.status)
        && ['NOT_RUN', 'FAILED'].includes(previous.executionStatus) && approvedRemaining(previous) !== intent.reminderRemaining;
      const remainingNote = remainingChanged && (approvedRemaining(previous) === undefined ? REMAINING_UNKNOWN_NOTE : REMAINING_CHANGED_NOTE);
      const resubmitted = closedSend ? CLOSED_SEND_NOTE : remainingNote ? remainingNote : previous && RESUBMITTABLE_DECISIONS[previous.status];
      let row = previous;
      if (!row || resubmitted) {
        // Bekleyen kayıt önce kapanır: açık kalsa yenisi yerine o dönerdi. Bu arada karara bağlandıysa işlem durur.
        const open = previous?.status === 'PENDING_APPROVAL';
        if (open && (await tx.officeApprovalRequest.updateMany({
          where: { id: previous.id, status: 'PENDING_APPROVAL' }, data: { status: 'CANCELLED', decidedAt: new Date() },
        })).count !== 1) throw new ConflictException({ code: 'EXPENSE_SEND_APPROVAL_STALE', message: APPROVAL_STALE_MESSAGE });
        row = await this.approval.createPendingRequestInTransaction({
          tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: id,
          requesterUserId: userId, savedIntent: intent, idempotencyKey: key,
          // İçeriği değişmiş yeni gönderimde de onaycı, öncekinin ulaşmış olabileceğini görür.
          ...(closedSend || sends?.closed.length || (sends && legacyClosed) ? { reason: `${CLOSED_SEND_NOTE}.` } : {}),
        }, tx);
        if (previous) await this.auditClosed(tx, previous, userId, open ? 'CANCELLED' : previous.status, 'RESUBMITTED', row.id);
      }
      await this.closeOpenApprovals(tx, tenantId, userId, id, { approvalRequestId: row.id, purpose, delivered: !!accepted });
      if (row.actionCode !== EXPENSE_SEND_ACTION || row.targetType !== 'ExpenseRequest' || row.targetRef !== id
        || stableJsonHash(row.savedIntent) !== row.payloadHash || (row.savedIntent as Record<string, unknown>)?.contentHash !== intent.contentHash) {
        throw new ConflictException({ code: 'EXPENSE_SEND_APPROVAL_STALE', message: APPROVAL_STALE_MESSAGE });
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
      await this.assertDecision(tx, tenantId, row, intent, request.createdById, locked, userId);
      return { allowed: true as const, context: { expenseRequestId: id, approvalRequestId: row.id } };
    });
  }

  /**
   * Re-check immediately before transport, using the exact recipient and payload transport will use.
   *
   * Güvencenin sınırı: buradaki denetimler bu işlem commit edildiği ANDA geçerlidir. E-posta sunucusu işlemin DIŞINDA aranır
   * (ağ beklerken satır kilidi tutulmaz); commit ile sunucunun iletiyi kabulü arasında işlenen ödeme, ters kayıt, mahsup, iade
   * ya da iptal iletiyi geri çağırmaz. O küçük pencerede müvekkile, son denetim anında doğru olan tutar gider. Pencere ikinci
   * e-posta doğurmaz (RUNNING kaydı) ve o sırada yazılan ödeme / iptal gönderim sonucuyla ezilmez.
   */
  async begin(tenantId: string, userId: string, context: ExpenseSendContext, content: ExpenseSendContent, recipient: string) {
    return this.beforeTransport(async tx => {
      const snap = await this.snapshot(tx, tenantId, userId, context.expenseRequestId, content);
      const row = await tx.officeApprovalRequest.findFirst({ where: { id: context.approvalRequestId, tenantId, targetRef: context.expenseRequestId } });
      if (!row || recipient !== snap.recipient) throw new ConflictException({ code: 'EXPENSE_SEND_APPROVAL_STALE', message: APPROVAL_STALE_MESSAGE });
      await this.assertDecision(tx, tenantId, row, snap.intent, snap.request.createdById, snap.locked, userId);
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
        // Metinde onay anındaki kalan yazar; bu denetime kadar ödeme, ters kayıt, mahsup ya da iade işlendiyse e-posta başlatılmaz.
        if (approvedRemaining(row) !== await this.remainingOf(tx, tenantId, snap.request)) {
          throw new ConflictException(REMAINING_CHANGED);
        }
      } else if ((await this.uncertainSends(tx, tenantId, context.expenseRequestId, row.id)).unresolved) {
        throw new ConflictException(PREVIOUS_SEND_UNCERTAIN);
      }
      // Kilit beklenirken pasifleşmiş olabilir: onay yürütmeye alınmaz.
      await assertClientStillActive(tx, tenantId, snap.request.clientId);
      const moved = await tx.officeApprovalRequest.updateMany({
        where: { id: row.id, status: 'APPROVED', executionStatus: { in: ['NOT_RUN', 'FAILED'] } },
        data: { executionStatus: 'RUNNING', runningStartedAt: new Date() },
      });
      if (moved.count !== 1) throw new ConflictException({ code: 'EXPENSE_SEND_ALREADY_RUNNING', message: 'Bu e-postanın gönderimi zaten sürüyor; ikinci e-posta gönderilmedi.' });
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
