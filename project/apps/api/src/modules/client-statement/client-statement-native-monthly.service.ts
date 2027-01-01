import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type ClientStatementNativeDelivery } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { NotificationDispatcherService } from '../client-notification/notification-dispatcher.service';
import { assertFinanceMessageLawyer } from '../work-scope-permission/notification-finance-scope';
import { ACTIVE_TENANT_WHERE } from '../tenant/tenant-lifecycle';
import { ClientStatementNativeService, SET_NOT_FOUND, type NativeStatementActor } from './client-statement-native.service';
import { isCollectionSplitRefusal, STATEMENT_SPLIT_UNVERIFIED } from './client-statement-collection-split';
import { ClientStatementService } from './client-statement.service';
import { carriesUnverifiedInterest, sharedInterestCheck, STATEMENT_RENEWAL_REQUIRED } from './client-statement-shared-interest';
import { isEmptyPeriodRefusal, nativeMonthlyDedupeKey, nativeMonthlyLockKey } from './client-statement-native.contract';
import { buildStatementAttachmentFilename, buildStatementDeliveryTokens } from './client-statement-delivery.contract';
import { formatClosingBalanceLine, formatTrAmount } from './client-statement-pdf.document';
import { isOutboundMessagingDisabled, OUTBOUND_DISABLED_REASON, OUTBOUND_MESSAGING_DISABLED } from '../notification/outbound-messaging-switch';
import { assertStatementApprovalConfirmed, AWAITING_LAWYER_APPROVAL, computeNextRetryAt, decideDeliveryClaim, heldDeliveryData, isDeliveryClosed, isHeldDelivery, STATEMENT_LAWYER_REASON } from './client-statement-delivery-ledger.contract';
import { maskEmail } from '../../common/pii-mask.util';
import { identifyMonthlyStatementPeriod, type MonthlyStatementPeriod } from './client-statement-monthly-period';
import type { MonthlyDeliveryTargetResult } from './client-statement-monthly-delivery.service';

/** Existing H6 recipient priority, shared verbatim by legacy and E2; no caller-selected address. */
export function resolveStatementRecipient(client: { email: string | null; contacts?: { type: string | null; value: string | null; isPrimary: boolean | null }[] | null }): string | null {
  const contacts = client.contacts || [];
  const raw = contacts.find(c => c.type === 'EMAIL' && c.isPrimary === true)?.value ||
    contacts.find(c => c.type === 'EMAIL')?.value || client.email || '';
  const normalized = raw.trim().toLowerCase();
  return normalized.includes('@') ? normalized : null;
}

/** E2 participates in the existing H6 run only. It adds neither a cron nor an activation. */
@Injectable()
export class ClientStatementNativeMonthlyService {
  constructor(private readonly prisma: PrismaService, private readonly native: ClientStatementNativeService,
    private readonly dispatcher: NotificationDispatcherService, private readonly approval: OfficeApprovalService,
    private readonly audit: AuditService, private readonly statements: ClientStatementService) {}

  /** Callers: existingTarget/process/recover and the existing H6 currency-refusal branch. */
  isEnabled(): boolean {
    return process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY === 'true' && process.env.CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY === 'true';
  }

  /** Caller: existing monthly processClient, before selecting a legacy member. Default-off data must not cause a legacy resend. */
  async existingTarget(tenantId: string, clientId: string, period: MonthlyStatementPeriod, now: Date): Promise<MonthlyDeliveryTargetResult | null> {
    const set = await this.prisma.clientStatementNativeSet.findFirst({ where: { tenantId, clientId, periodStart: period.periodStart, periodEnd: period.periodEnd, status: 'ACTIVE' }, select: { id: true } });
    if (!set) return null;
    if (!this.isEnabled()) {
      // A manually generated E2 snapshot is not monthly activation or a reservation.
      // Preserve accepted legacy TRY delivery unless this period has an actual native delivery claim.
      const claimed = await this.prisma.clientStatementNativeDelivery.count({ where: { tenantId, clientId, periodKey: period.periodKey } });
      return claimed ? { tenantId, clientId, outcome: 'RECONCILIATION_REQUIRED', statementSource: 'NONE', reason: 'native-period-disabled' } : null;
    }
    return this.process(tenantId, clientId, period, now);
  }

  /** Trusted callers: existing monthly processClient after E1 rejection; existingTarget for an already native period. */
  async process(tenantId: string, clientId: string, period: MonthlyStatementPeriod, now: Date): Promise<MonthlyDeliveryTargetResult> {
    const base = { tenantId, clientId, statementSource: 'REUSED' as const };
    if (!this.isEnabled()) return { ...base, outcome: 'RECONCILIATION_REQUIRED', reason: 'native-period-disabled' };
    try {
      const set = await this.native.ensureMonthly(tenantId, clientId, period.periodStart, period.periodEnd);
      if ('renewalBlock' in set) {
        return { ...base, statementSource: 'NONE', outcome: 'RECONCILIATION_REQUIRED', reason: STATEMENT_RENEWAL_REQUIRED, periodKey: period.periodKey, renewalBlock: set.renewalBlock };
      }
      return { ...base, statementSource: set.generated ? 'GENERATED' : 'REUSED', ...await this.deliver(tenantId, set.id, now) };
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      if (isEmptyPeriodRefusal(error)) return { ...base, statementSource: 'NONE', outcome: 'SKIPPED_EMPTY_PERIOD' };
      if (isCollectionSplitRefusal(error)) return { ...base, statementSource: 'NONE', outcome: 'RECONCILIATION_REQUIRED', reason: STATEMENT_SPLIT_UNVERIFIED, periodKey: period.periodKey };
      return { ...base, statementSource: 'NONE', outcome: 'FAILED', reason: 'native-set-not-ready' };
    }
  }

  /** Caller: native HTTP retry. Existing approver policy plus complete canonical object scope, never title/ADMIN alone. */
  async retry(tenantId: string, setId: string, actor: NativeStatementActor, confirmed = false, now = new Date()) {
    return this.recover(tenantId, setId, actor, now, false, confirmed);
  }

  /** F07 K14 — Caller: native HTTP reopen. Kapalı teslimi aynı yetki ve kapsamla açar: bugünkü adrese TEK deneme, otomatik tekrar yok. */
  async reopen(tenantId: string, setId: string, actor: NativeStatementActor, confirmed = false, now = new Date()) {
    return this.recover(tenantId, setId, actor, now, true, confirmed);
  }

  private async recover(tenantId: string, setId: string, actor: NativeStatementActor, now: Date, reopen: boolean, confirmed: boolean) {
    const row = await this.prisma.$transaction(async tx => {
      const set = await this.native.findSet(tx, tenantId, setId);
      await this.native.assertSetScope(tx, tenantId, set.clientId, actor, true).catch(error => {
        // Kapalı müvekkilin seti de var olmayan setle aynı 404'ü alır.
        throw error instanceof NotFoundException ? new NotFoundException(SET_NOT_FOUND) : error;
      });
      if (!await this.approval.isApproverEligibleInTx(tx, actor.userId, tenantId)) throw new ForbiddenException('MONTHLY_DELIVERY_AUTHORITY_REQUIRED');
      await assertFinanceMessageLawyer(tx, tenantId, actor.userId, STATEMENT_LAWYER_REASON); // S34 (A): onay yetkisi verilmiş stajyer de geçmez
      const delivery = await tx.clientStatementNativeDelivery.findFirst({ where: { tenantId, setId } });
      if (!delivery) throw new NotFoundException('Aylık teslim bulunamadı');
      return delivery;
    });
    if (!this.isEnabled()) return { enabled: false, target: null };
    assertStatementApprovalConfirmed(row, confirmed);
    return { enabled: true, target: await this.deliver(tenantId, setId, now, actor, reopen) };
  }

  private async deliver(tenantId: string, setId: string, now: Date, actor?: NativeStatementActor, reopen = false): Promise<Pick<MonthlyDeliveryTargetResult, 'outcome' | 'reason' | 'periodKey'>> {
    const set = await this.native.findSet(this.prisma, tenantId, setId);
    const period = identifyMonthlyStatementPeriod(set.periodStart, set.periodEnd);
    if (!period) throw new ConflictException('E2_MONTH_REQUIRED');
    if (set.sourceCutAt < set.periodEnd) return { outcome: 'RECONCILIATION_REQUIRED', reason: 'native-source-cut-before-period-end' };
    // A real partial artifact failure never reaches reservation or dispatcher.
    let artifacts: Awaited<ReturnType<ClientStatementNativeService['artifacts']>>;
    try { artifacts = await this.native.artifacts(tenantId, setId); }
    catch { return { outcome: 'FAILED', reason: 'native-pdf-set-not-ready' }; }
    const claimed = await this.prisma.$transaction(async tx => {
      await this.lock(tx, tenantId, set.clientId, period.periodKey);
      const current = await this.native.findSet(tx, tenantId, setId);
      if (current.status !== 'ACTIVE' || current.memberHash !== set.memberHash) throw new ConflictException('E2_SET_CHANGED');
      await this.native.assertFrozenCases(tx, tenantId, actor, current);
      if (actor) {
        await this.native.assertActorScope(tx, tenantId, set.clientId, actor, true);
        if (!await this.approval.isApproverEligibleInTx(tx, actor.userId, tenantId)) throw new ForbiddenException('MONTHLY_DELIVERY_AUTHORITY_REQUIRED');
        await assertFinanceMessageLawyer(tx, tenantId, actor.userId, STATEMENT_LAWYER_REASON); // kilit altında yeniden
      }
      const client = await this.activeClient(tx, tenantId, set.clientId);
      if (!client) throw new NotFoundException('Müvekkil bulunamadı');
      const recipientEmail = resolveStatementRecipient(client);
      if (!recipientEmail) return { outcome: 'SKIPPED_NO_RECIPIENT' as const };
      // Protect the same logical monthly obligation across legacy and native identities.
      const legacy = await tx.clientStatementDeliveryLedger.count({ where: { tenantId, clientId: set.clientId, periodKey: period.periodKey } });
      const statements = await tx.clientStatement.findMany({ where: { tenantId, clientId: set.clientId, caseId: null, periodStart: set.periodStart, periodEnd: set.periodEnd }, select: { id: true } });
      const oldNotification = await tx.clientNotification.count({ where: { tenantId, clientId: set.clientId,
        dedupeKey: { in: statements.map(s => `STATEMENT_MONTHLY:ClientStatement:${s.id}:${period.periodKey}`) } } });
      if (legacy || oldNotification) return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: 'legacy-period-evidence-present' };
      const dedupeKey = nativeMonthlyDedupeKey(tenantId, set.clientId, period.periodKey);
      const row = await tx.clientStatementNativeDelivery.findUnique({ where: { dedupeKey } });
      const recipientChanged = !!row && row.recipientEmail !== recipientEmail;
      if (row && (row.tenantId !== tenantId || row.clientId !== set.clientId || row.setId !== setId || row.memberHash !== set.memberHash || (recipientChanged && !reopen))) {
        return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: 'native-reservation-scope-changed' };
      }
      const pair = await this.notification(tx, tenantId, set.clientId, dedupeKey);
      if (pair.status === 'SENT') {
        if (!row) return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: 'native-ledger-missing' };
        if (row.status !== 'SENT') {
          await tx.clientStatementNativeDelivery.update({ where: { id: row.id }, data: { status: 'SENT', sentAt: pair.sentAt, reservedAt: null, nextRetryAt: null, lastError: null } });
          await this.auditDelivery(tx, row, 'RECONCILED', actor?.userId);
        }
        return { outcome: 'RECONCILED' as const };
      }
      if (pair.status === 'PENDING' || pair.status === 'CONFLICT' || row?.status === 'SENT') return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: 'native-notification-unresolved' };
      const decision = decideDeliveryClaim(row, now);
      if (reopen && !isHeldDelivery(row) && !isDeliveryClosed(row, recipientChanged)) return { outcome: 'SKIPPED_LEDGER_CLAIM_LOST' as const, reason: 'delivery-not-closed' };
      if (!reopen && decision.action === 'SKIP') return { outcome: 'SKIPPED_LEDGER_CLAIM_LOST' as const, reason: decision.reason };
      // K1-B: ortak dosyanın toplam faizini ya da doğrulanmamış faiz tutarını (soru 56-A) taşıyan belge müvekkile gitmez; ne denenir ne bekletilir, kayıt değişmez.
      if (carriesUnverifiedInterest(current.documents) || await sharedInterestCheck(tx, tenantId).set(current)) return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: STATEMENT_RENEWAL_REQUIRED, periodKey: period.periodKey };
      // YR-4b: anapara / faiz ayrımı doğrulanamayan belge de gitmez; ne denenir ne bekletilir, kayıt değişmez.
      if (!await this.statements.collectionSplitVerified({ tenantId, clientId: set.clientId, caseId: null, periodStart: set.periodStart, periodEnd: set.periodEnd, documentAt: set.sourceCutAt }, tx)) {
        return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: STATEMENT_SPLIT_UNVERIFIED, periodKey: period.periodKey };
      }
      // İlk teslim kaydı seti bağlar: set satırına da yazılır ki bu kilidi bekleyen yenileme, kaydı görmeyen eski görüntüsüyle seti kapatamasın (çakışır, 409).
      if (!row) await tx.clientStatementNativeSet.update({ where: { id: setId }, data: { status: 'ACTIVE' } });
      if (isOutboundMessagingDisabled()) {
        // Hiç denenmemiş gönderim hak düşürmez: otomatik ilk teslim bekletilir, var olan kayda dokunulmaz.
        if (!row && !actor) await this.auditDelivery(tx, await tx.clientStatementNativeDelivery.create({ data: { ...heldDeliveryData(now, OUTBOUND_MESSAGING_DISABLED.code), tenantId, clientId: set.clientId, setId,
          periodKey: period.periodKey, memberHash: set.memberHash, recipientEmail, dedupeKey } }), 'HELD_OUTBOUND_DISABLED');
        return { outcome: 'SKIPPED_OUTBOUND_DISABLED' as const, reason: OUTBOUND_DISABLED_REASON };
      }
      if (!actor) {
        // S34 (A): koşu belge setini yalnız hazırlar; taşıyıcıya giden tek yol yetkili avukatın onayıdır (retry / reopen).
        if (!row) await this.auditDelivery(tx, await tx.clientStatementNativeDelivery.create({ data: { ...heldDeliveryData(now, AWAITING_LAWYER_APPROVAL), tenantId, clientId: set.clientId, setId,
          periodKey: period.periodKey, memberHash: set.memberHash, recipientEmail, dedupeKey } }), AWAITING_LAWYER_APPROVAL);
        return { outcome: 'SKIPPED_AWAITING_APPROVAL' as const };
      }
      const data = { status: 'PENDING' as const, attempts: (row?.attempts ?? 0) + 1, reservedAt: now, lastAttemptAt: now, nextRetryAt: null, lastError: null, recipientEmail };
      const claim = row ? await tx.clientStatementNativeDelivery.update({ where: { id: row.id }, data })
        : await tx.clientStatementNativeDelivery.create({ data: { ...data, tenantId, clientId: set.clientId, setId, periodKey: period.periodKey, memberHash: set.memberHash, dedupeKey } });
      await this.auditDelivery(tx, claim, reopen ? 'REOPENED' : 'CLAIMED', actor?.userId, reopen && row
        ? { recipientChanged, recipient: maskEmail(recipientEmail), previousRecipient: maskEmail(row.recipientEmail) } : {});
      return { claim, retryFailed: pair.status === 'FAILED' };
    }, { timeout: 60_000 }); // ortak faiz denetimi dosya başına sorgu yapar; süre set üretimiyle aynıdır
    if (!('claim' in claimed) || !claimed.claim) return claimed as Pick<MonthlyDeliveryTargetResult, 'outcome' | 'reason' | 'periodKey'>;
    const claim = claimed.claim;
    const renders = artifacts.map(a => a.render);
    const tokens = { ...buildStatementDeliveryTokens(renders[0]),
      currency: renders.map(r => r.currency).join(' / '),
      openingBalance: renders.map(r => `${formatTrAmount(r.openingBalance)} ${r.currency}`).join(' / '),
      closingBalance: renders.map(r => `${formatTrAmount(r.closingBalance)} ${r.currency}`).join(' / '),
      closingBalanceLine: renders.map(r => formatClosingBalanceLine(r.closingBalance, r.currency)).join('\n'),
      lineCount: String(renders.reduce((n, r) => n + r.lines.length, 0)) };
    let sent = false;
    try {
      const result = await this.dispatcher.dispatch(tenantId, actor?.userId ?? 'SYSTEM_MONTHLY_STATEMENT', {
        clientId: set.clientId, templateCode: 'STATEMENT_READY', type: 'STATEMENT_READY', tokens,
        dedupeKey: claim.dedupeKey, refType: 'ClientStatementNativeSet', refId: setId,
        expectedRecipientEmail: claim.recipientEmail, ...(claimed.retryFailed ? { force: true } : {}),
        assertStatementDelivery: (tx, pendingNotificationId) => this.assertBeforeCarrier(tx, claim, pendingNotificationId),
        attachments: artifacts.map(a => ({ content: a.content, contentType: 'application/pdf', filename: buildStatementAttachmentFilename(a.render).replace(/\.pdf$/, `-${a.currency}.pdf`) })),
      });
      sent = result.status === 'sent' || result.existingStatus === 'SENT';
    } catch { /* Resolve from durable paired evidence; an exception never proves non-delivery. */ }
    try {
      return await this.prisma.$transaction(async tx => {
        await this.lock(tx, tenantId, set.clientId, period.periodKey);
        const row = await tx.clientStatementNativeDelivery.findUnique({ where: { id: claim.id } });
        if (!row || row.status !== 'PENDING' || row.attempts !== claim.attempts || row.reservedAt?.getTime() !== claim.reservedAt?.getTime()) return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: 'native-claim-changed' };
        const pair = await this.notification(tx, tenantId, set.clientId, claim.dedupeKey);
        if (['PENDING', 'CONFLICT'].includes(pair.status) || (sent && pair.status !== 'SENT')) return { outcome: 'RECONCILIATION_REQUIRED' as const, reason: 'native-notification-unresolved' };
        const success = pair.status === 'SENT';
        await tx.clientStatementNativeDelivery.update({ where: { id: row.id }, data: success
          ? { status: 'SENT', sentAt: pair.sentAt, reservedAt: null, nextRetryAt: null, lastError: null }
          // F07 K14: elle açılan deneme başarısızsa teslim yine kapanır; kendiliğinden tekrar planlanmaz.
          : { status: 'FAILED', sentAt: null, reservedAt: null, nextRetryAt: reopen ? null : computeNextRetryAt(row.attempts, now), lastError: 'native-delivery-failed' } });
        await this.auditDelivery(tx, row, success ? 'SENT' : 'FAILED', actor?.userId);
        return { outcome: success ? 'DELIVERED' as const : 'FAILED' as const, ...(!success ? { reason: 'native-delivery-failed' } : {}) };
      });
    } catch { return { outcome: 'RECONCILIATION_REQUIRED', reason: 'native-state-write-failed' }; }
  }

  private activeClient(tx: Prisma.TransactionClient, tenantId: string, clientId: string) {
    return tx.client.findFirst({ where: { tenantId, id: clientId, isActive: true, tenant: ACTIVE_TENANT_WHERE }, include: { contacts: true } });
  }

  /**
   * Caller: ClientNotificationService.sendEmail, taşıyıcı çağrılmadan hemen önce (dispatcher üzerinden). Rezervasyondan sonra pasifleşen
   * müvekkile belge seti gitmez. Bildirim satırı açılırken denetlenmez: o andaki pasifliği sendEmail nedeniyle birlikte satıra yazar.
   */
  private async assertBeforeCarrier(tx: Prisma.TransactionClient, claim: ClientStatementNativeDelivery, pendingNotificationId?: string) {
    if (!pendingNotificationId) return;
    const client = await this.activeClient(tx, claim.tenantId, claim.clientId);
    if (!client || resolveStatementRecipient(client) !== claim.recipientEmail) throw new ConflictException('E2_DELIVERY_RECIPIENT_CHANGED');
  }

  private async lock(tx: Prisma.TransactionClient, tenantId: string, clientId: string, periodKey: string) {
    const periodLock = nativeMonthlyLockKey(tenantId, clientId, periodKey);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${periodLock}, 0))`;
    const notificationLock = `client-notification-dispatch|${tenantId}|${nativeMonthlyDedupeKey(tenantId, clientId, periodKey)}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${notificationLock}, 0))`;
  }

  private async notification(tx: Prisma.TransactionClient, tenantId: string, clientId: string, dedupeKey: string) {
    const rows = await tx.clientNotification.findMany({ where: { tenantId, dedupeKey }, take: 2 });
    const row = rows.length === 1 ? rows[0] : null;
    const valid = row && row.clientId === clientId && row.channel === 'EMAIL' && row.type === 'STATEMENT_READY' && ['SENT', 'PENDING', 'FAILED'].includes(row.status) && (row.status !== 'SENT' || row.sentAt);
    return { status: rows.length === 0 ? 'NONE' : valid ? row!.status : 'CONFLICT', sentAt: row?.sentAt ?? null };
  }

  private async auditDelivery(tx: Prisma.TransactionClient, row: ClientStatementNativeDelivery, outcome: string, actorId = 'SYSTEM_MONTHLY_STATEMENT',
    details: Record<string, string | boolean> = {}) {
    await this.audit.logInTransaction(tx, { tenantId: row.tenantId, userId: actorId, action: 'UPDATE', entityType: 'ClientStatementNativeSet', entityId: row.setId,
      description: 'Native monthly statement delivery state transition', metadata: { outcome, attempts: row.attempts, periodKey: row.periodKey, memberHash: row.memberHash, ...details } });
  }
}
