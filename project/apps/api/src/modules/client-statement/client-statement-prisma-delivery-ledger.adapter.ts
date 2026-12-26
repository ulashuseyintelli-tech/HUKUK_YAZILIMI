import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import {
  ClientStatementDeliveryStatus,
  Prisma,
  type ClientStatementDeliveryLedger,
} from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { assertClientObjectScope } from '../client/client-object-scope';
import { ACTIVE_TENANT_WHERE } from '../tenant/tenant-lifecycle';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { nativeMonthlyLockKey } from './client-statement-native.contract';
import { clientEmailRecipient } from '../client-notification/client-email-recipient';
import { maskEmail } from '../../common/pii-mask.util';
import { buildMonthlyStatementDedupeKey, identifyMonthlyStatementPeriod } from './client-statement-monthly-period';
import {
  CLIENT_STATEMENT_DELIVERY_LOCK_TIMEOUT_MINUTES,
  CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS,
  computeNextRetryAt,
  decideDeliveryClaim,
  canClaimStatementDelivery,
  canReopenStatementDelivery,
  hasOtherPeriodDelivery,
  heldDeliveryData,
  isHeldDelivery,
  HELD_DELIVERY,
  HELD_DELIVERY_BATCH,
  truncateLedgerError,
  type ClientStatementDeliveryLedgerPort,
  type ClientStatementDeliveryLedgerRecord,
  type ClientStatementDeliveryLedgerReservation,
} from './client-statement-delivery-ledger.contract';

export class ClientStatementDeliveryLedgerInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientStatementDeliveryLedgerInvariantError';
  }
}

/**
 * X3-B03 — C3 teslim defteri portunun Prisma adaptörü.
 *
 * Çağrıldığı yerler:
 * - ClientStatementMonthlyDeliveryService.processTarget() → claim/markSent/markFailed
 *
 * Yalnız claim/retry metadata'sı yazar. PDF Buffer, render/body içeriği veya log payload'ı
 * bu adaptörün girdi modeline alınmaz ve kalıcılaştırılmaz.
 */
@Injectable()
export class ClientStatementPrismaDeliveryLedgerAdapter implements ClientStatementDeliveryLedgerPort {
  constructor(private readonly prisma: PrismaService, @Optional() private readonly audit?: AuditService,
    @Optional() private readonly approval?: OfficeApprovalService) {}

  async claim(
    input: ClientStatementDeliveryLedgerReservation,
  ): Promise<ClientStatementDeliveryLedgerRecord | null> {
    return this.claimUsing(this.prisma, input);
  }

  private async claimUsing(db: Pick<Prisma.TransactionClient, 'clientStatementDeliveryLedger'>,
    input: ClientStatementDeliveryLedgerReservation): Promise<ClientStatementDeliveryLedgerRecord | null> {
    try {
      const created = await db.clientStatementDeliveryLedger.create({
        data: {
          tenantId: input.tenantId,
          clientId: input.clientId,
          statementId: input.statementId,
          periodKey: input.periodKey,
          recipientEmail: input.recipientEmail,
          dedupeKey: input.dedupeKey,
          status: ClientStatementDeliveryStatus.PENDING,
          attempts: 1,
          reservedAt: input.now,
          lastAttemptAt: input.now,
          nextRetryAt: null,
          sentAt: null,
          lastError: null,
        },
      });
      return this.toRecord(created);
    } catch (error) {
      if (!this.isUniqueConflict(error)) throw error;
      return this.claimExisting(input, db);
    }
  }

  async markSent(dedupeKey: string, now: Date): Promise<void> {
    const updated = await this.prisma.clientStatementDeliveryLedger.updateMany({
      where: { dedupeKey, status: ClientStatementDeliveryStatus.PENDING },
      data: {
        status: ClientStatementDeliveryStatus.SENT,
        reservedAt: null,
        nextRetryAt: null,
        sentAt: now,
        lastError: null,
      },
    });
    if (updated.count === 1) return;

    const existing = await this.prisma.clientStatementDeliveryLedger.findUnique({ where: { dedupeKey } });
    if (existing?.status === ClientStatementDeliveryStatus.SENT) return;
    throw new ClientStatementDeliveryLedgerInvariantError('SENT geçişi için aktif PENDING teslim claim’i bulunamadı');
  }

  async markFailed(dedupeKey: string, attempts: number, error: string, now: Date): Promise<void> {
    const updated = await this.prisma.clientStatementDeliveryLedger.updateMany({
      where: {
        dedupeKey,
        status: ClientStatementDeliveryStatus.PENDING,
        attempts,
      },
      data: {
        status: ClientStatementDeliveryStatus.FAILED,
        reservedAt: null,
        nextRetryAt: computeNextRetryAt(attempts, now),
        sentAt: null,
        lastError: truncateLedgerError(error),
      },
    });
    if (updated.count === 1) return;

    const existing = await this.prisma.clientStatementDeliveryLedger.findUnique({ where: { dedupeKey } });
    if (existing?.status === ClientStatementDeliveryStatus.SENT) return;
    if (existing?.status === ClientStatementDeliveryStatus.FAILED && existing.attempts === attempts) return;
    throw new ClientStatementDeliveryLedgerInvariantError('FAILED geçişi claim attempt ile eşleşmedi');
  }

  private async claimExisting(
    input: ClientStatementDeliveryLedgerReservation,
    db: Pick<Prisma.TransactionClient, 'clientStatementDeliveryLedger'> = this.prisma,
  ): Promise<ClientStatementDeliveryLedgerRecord | null> {
    const existing = await db.clientStatementDeliveryLedger.findUnique({
      where: { dedupeKey: input.dedupeKey },
    });
    if (!existing) {
      throw new ClientStatementDeliveryLedgerInvariantError('Unique yarışından sonra teslim kaydı bulunamadı');
    }
    this.assertSameReservationScope(existing, input);

    const decision = decideDeliveryClaim(this.toRecord(existing), input.now);
    if (decision.action === 'SKIP') return null;
    if (decision.kind === 'NEW') {
      throw new ClientStatementDeliveryLedgerInvariantError('Mevcut kayda NEW claim kararı verilemez');
    }

    const commonWhere = {
      id: existing.id,
      dedupeKey: input.dedupeKey,
      tenantId: input.tenantId,
      clientId: input.clientId,
      statementId: input.statementId,
      attempts: { lt: CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS },
    };
    const updated = decision.kind === 'TAKEOVER_STALE_PENDING'
      ? await db.clientStatementDeliveryLedger.updateMany({
          where: {
            ...commonWhere,
            status: ClientStatementDeliveryStatus.PENDING,
            OR: [
              { reservedAt: null },
              {
                reservedAt: {
                  lt: new Date(
                    input.now.getTime() - CLIENT_STATEMENT_DELIVERY_LOCK_TIMEOUT_MINUTES * 60 * 1000,
                  ),
                },
              },
            ],
          },
          data: {
            attempts: { increment: 1 },
            reservedAt: input.now,
            lastAttemptAt: input.now,
            nextRetryAt: null,
            lastError: null,
          },
        })
      : await db.clientStatementDeliveryLedger.updateMany({
          where: {
            ...commonWhere,
            status: ClientStatementDeliveryStatus.FAILED,
            nextRetryAt: { lte: input.now },
          },
          data: {
            status: ClientStatementDeliveryStatus.PENDING,
            attempts: { increment: 1 },
            reservedAt: input.now,
            lastAttemptAt: input.now,
            nextRetryAt: null,
            lastError: null,
          },
        });
    if (updated.count !== 1) return null;

    const claimed = await db.clientStatementDeliveryLedger.findUnique({
      where: { dedupeKey: input.dedupeKey },
    });
    if (!claimed) {
      throw new ClientStatementDeliveryLedgerInvariantError('Kazanılan teslim claim’i yeniden okunamadı');
    }
    return this.toRecord(claimed);
  }

  /** Callers: monthly run and target-bound HTTP recovery. No transport inside DB transactions. */
  async inspectDelivery(input: ClientStatementDeliveryLedgerReservation) {
    const pair = await this.pair(this.prisma, input, input.reopen);
    return { ledger: pair.row ? this.toRecord(pair.row) : null, notificationStatus: pair.status,
      ...(input.reopen ? { recipientChanged: pair.row?.recipientEmail !== input.recipientEmail,
        otherPeriodDelivery: await hasOtherPeriodDelivery(this.prisma, input) } : {}) };
  }

  /** Caller: ClientStatementMonthlyDeliveryService.deliverStatement() — gönderim anahtarı kapalıyken otomatik koşu. */
  async holdDelivery(input: ClientStatementDeliveryLedgerReservation): Promise<void> {
    await this.prisma.$transaction(async tx => {
      await this.lockAndAuthorize(tx, input);
      const pair = await this.pair(tx, input);
      if (pair.row || pair.status !== 'NONE') return;
      await tx.clientStatementDeliveryLedger.create({ data: {
        tenantId: input.tenantId, clientId: input.clientId, statementId: input.statementId, periodKey: input.periodKey,
        recipientEmail: input.recipientEmail, dedupeKey: input.dedupeKey, ...heldDeliveryData(input.now),
      } });
      await this.auditTransition(tx, input, 'HELD_OUTBOUND_DISABLED', HELD_DELIVERY.attempts);
    });
  }

  /** Caller: ClientStatementMonthlyDeliveryService.runMonthlyDelivery() — anahtar açıkken bekleyen önceki dönemler. */
  async findHeldDeliveries(scope: { tenantId?: string; clientId?: string }, exceptPeriodKey: string) {
    return this.prisma.clientStatementDeliveryLedger.findMany({
      where: {
        ...HELD_DELIVERY, periodKey: { not: exceptPeriodKey },
        ...(scope.tenantId ? { tenantId: scope.tenantId } : { tenant: ACTIVE_TENANT_WHERE }),
        ...(scope.clientId ? { clientId: scope.clientId } : {}),
        statement: { status: 'ACTIVE' }, client: { isActive: true },
      },
      select: { tenantId: true, clientId: true, statementId: true },
      orderBy: [{ periodKey: 'asc' }, { id: 'asc' }], take: HELD_DELIVERY_BATCH,
    });
  }

  async claimDelivery(input: ClientStatementDeliveryLedgerReservation) {
    return this.prisma.$transaction(async tx => {
      await this.lockAndAuthorize(tx, input);
      const pair = await this.pair(tx, input, input.reopen);
      let claim: ClientStatementDeliveryLedgerRecord | null;
      if (input.reopen) claim = await this.reopenClosed(tx, input, pair);
      else {
        if (!canClaimStatementDelivery(pair.row?.status, pair.status, input.actorUserId, isHeldDelivery(pair.row))) return null;
        claim = pair.row ? await this.claimExisting(input, tx) : await this.claimUsing(tx, input);
        if (claim) await this.auditTransition(tx, input, 'CLAIMED', claim.attempts);
      }
      if (!claim) return null;
      const retryNotificationId = pair.notification?.id;
      return {
        ...claim, retryFailed: pair.status === 'FAILED', retryNotificationId,
        // ClientNotificationService calls this under the same lock order before claim/reclaim and SMTP.
        assertStatementDelivery: async (current: Prisma.TransactionClient, pendingNotificationId?: string) => {
          await this.lockAndAuthorize(current, input);
          const evidence = await this.pair(current, input);
          const expectedStatus = pendingNotificationId ? 'PENDING' : retryNotificationId ? 'FAILED' : 'NONE';
          if (evidence.row?.status !== 'PENDING' || evidence.row.attempts !== claim.attempts ||
            evidence.row.reservedAt?.getTime() !== claim.reservedAt?.getTime() ||
            evidence.status !== expectedStatus || evidence.notification?.id !== (retryNotificationId ?? pendingNotificationId)) {
            throw new ClientStatementDeliveryLedgerInvariantError('Aylık teslim rezervasyonu değişmiş');
          }
        },
      };
    });
  }

  /**
   * F07 K14 — yetkilinin kapalı teslimi elle açması: aynı satır, aynı dönem anahtarı, TEK deneme, tek denetim kaydı.
   * Dönem kilidi altında çalışır; yeni teslim satırı oluşturmaz ve belirsiz / gönderilmiş kayda dokunmaz.
   */
  private async reopenClosed(tx: Prisma.TransactionClient, input: ClientStatementDeliveryLedgerReservation,
    pair: Awaited<ReturnType<ClientStatementPrismaDeliveryLedgerAdapter['pair']>>) {
    if (!input.actorUserId) throw new ForbiddenException('MONTHLY_DELIVERY_AUTHORITY_REQUIRED');
    const row = pair.row;
    const recipientChanged = row?.recipientEmail !== input.recipientEmail;
    if (!row || !canReopenStatementDelivery(this.toRecord(row), pair.status, recipientChanged) || await hasOtherPeriodDelivery(tx, input)) return null;
    const changed = await tx.clientStatementDeliveryLedger.updateMany({
      where: { id: row.id, status: 'FAILED', attempts: row.attempts, recipientEmail: row.recipientEmail },
      data: { status: 'PENDING', attempts: { increment: 1 }, recipientEmail: input.recipientEmail,
        reservedAt: input.now, lastAttemptAt: input.now, nextRetryAt: null, lastError: null },
    });
    if (changed.count !== 1) return null;
    const claim = await tx.clientStatementDeliveryLedger.findUniqueOrThrow({ where: { id: row.id } });
    await this.auditTransition(tx, input, 'REOPENED', claim.attempts, { recipientChanged, recipient: maskEmail(input.recipientEmail) },
      { attempts: row.attempts, recipient: maskEmail(row.recipientEmail) });
    return this.toRecord(claim);
  }

  async reconcileSent(input: ClientStatementDeliveryLedgerReservation): Promise<boolean> {
    return this.prisma.$transaction(async tx => {
      await this.lockAndAuthorize(tx, input);
      const pair = await this.pair(tx, input, input.reopen);
      if (!pair.row || pair.status !== 'SENT') return false;
      if (pair.row.status === 'SENT') return true;
      const changed = await tx.clientStatementDeliveryLedger.updateMany({
        where: { id: pair.row.id, status: pair.row.status, attempts: pair.row.attempts, reservedAt: pair.row.reservedAt },
        data: { status: 'SENT', sentAt: pair.notification!.sentAt, reservedAt: null, nextRetryAt: null, lastError: null },
      });
      if (changed.count !== 1) return false;
      await this.auditTransition(tx, input, 'RECONCILED', pair.row.attempts);
      return true;
    });
  }

  async finishDelivery(input: ClientStatementDeliveryLedgerReservation, claim: ClientStatementDeliveryLedgerRecord,
    sent: boolean, error?: string): Promise<'SENT' | 'FAILED' | 'UNCERTAIN'> {
    return this.prisma.$transaction(async tx => {
      await this.lockAndAuthorize(tx, input, true);
      const pair = await this.pair(tx, input);
      if ((claim.retryNotificationId && pair.notification?.id !== claim.retryNotificationId) ||
        !pair.row || pair.row.status !== 'PENDING' || pair.row.attempts !== claim.attempts ||
        pair.row.reservedAt?.getTime() !== claim.reservedAt?.getTime()) return 'UNCERTAIN';
      // A timeout or an uncommitted SENT stamp is never evidence of non-delivery.
      if (pair.status === 'PENDING' || pair.status === 'CONFLICT' || (sent && pair.status !== 'SENT')) return 'UNCERTAIN';
      const delivered = pair.status === 'SENT';
      await tx.clientStatementDeliveryLedger.update({ where: { id: pair.row.id }, data: delivered
        ? { status: 'SENT', sentAt: pair.notification!.sentAt, reservedAt: null, nextRetryAt: null, lastError: null }
        // F07 K14: elle açılan deneme başarısızsa teslim yine kapanır; kendiliğinden tekrar planlanmaz.
        : { status: 'FAILED', sentAt: null, reservedAt: null, nextRetryAt: input.reopen ? null : computeNextRetryAt(claim.attempts, input.now), lastError: truncateLedgerError(error) },
      });
      await this.auditTransition(tx, input, delivered ? 'SENT' : 'FAILED', claim.attempts);
      return delivered ? 'SENT' : 'FAILED';
    });
  }

  private async lockAndAuthorize(tx: Prisma.TransactionClient, input: ClientStatementDeliveryLedgerReservation, finishing = false) {
    const periodKey = nativeMonthlyLockKey(input.tenantId, input.clientId, input.periodKey);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${periodKey}, 0))`;
    if (await tx.clientStatementNativeDelivery.count({ where: { tenantId: input.tenantId, clientId: input.clientId, periodKey: input.periodKey } })) {
      throw new ClientStatementDeliveryLedgerInvariantError('Native monthly period already reserved; reconciliation required');
    }
    const key = `client-notification-dispatch|${input.tenantId}|${input.dedupeKey}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const statement = await tx.clientStatement.findFirst({ where: { id: input.statementId, tenantId: input.tenantId,
      clientId: input.clientId, caseId: null, ...(finishing ? {} : { status: 'ACTIVE' as const }) },
      select: { periodStart: true, periodEnd: true } });
    if (!statement || identifyMonthlyStatementPeriod(statement.periodStart, statement.periodEnd)?.periodKey !== input.periodKey) {
      throw new ClientStatementDeliveryLedgerInvariantError('Aylık teslim belge kapsamı değişmiş');
    }
    // A refusal after reservation must still be stamped against the original recipient.
    // Müvekkil bu arada pasifleşmiş, ekstre geçersiz kılınmış ya da yenilenmiş olabilir: sonuç yine yazılır, yoksa rezervasyon kimsenin açamadığı PENDING'de kalır.
    if (!finishing) {
      const client = await tx.client.findFirst({ where: { id: input.clientId, tenantId: input.tenantId, isActive: true },
        select: { email: true, contacts: { select: { type: true, value: true, isPrimary: true } } } });
      if (!client || clientEmailRecipient(client)?.trim().toLowerCase() !== input.recipientEmail) {
        throw new ClientStatementDeliveryLedgerInvariantError('Aylık teslim alıcısı değişmiş');
      }
    }
    if (input.actorUserId) {
      const actor = await tx.user.findFirst({ where: { id: input.actorUserId, tenantId: input.tenantId, isActive: true }, select: { role: true } });
      if (!actor || actor.role === 'VIEWER' || !this.approval || !await this.approval.isApproverEligibleInTx(tx, input.actorUserId, input.tenantId)) {
        throw new ForbiddenException('MONTHLY_DELIVERY_AUTHORITY_REQUIRED');
      }
      await assertClientObjectScope(tx, input.tenantId, input.actorUserId, input.clientId);
    }
  }

  private async pair(db: Pick<Prisma.TransactionClient, 'clientStatementDeliveryLedger' | 'clientNotification'>,
    input: ClientStatementDeliveryLedgerReservation, recipientMayDiffer = false) {
    const row = await db.clientStatementDeliveryLedger.findUnique({ where: { dedupeKey: input.dedupeKey } });
    if (row) this.assertSameReservationScope(row, recipientMayDiffer ? { ...input, recipientEmail: row.recipientEmail } : input);
    if ((input.actorUserId && !row) || input.dedupeKey !== buildMonthlyStatementDedupeKey(input.statementId, input.periodKey) ||
      (row && (row.status === 'SENT') !== !!row.sentAt) ||
      await db.clientStatementDeliveryLedger.count({ where: { tenantId: input.tenantId, statementId: input.statementId } }) !== (row ? 1 : 0)) {
      return { row, notification: null, status: 'CONFLICT' as const };
    }
    const notifications = await db.clientNotification.findMany({
      where: { tenantId: input.tenantId, dedupeKey: input.dedupeKey }, take: 2,
      select: { id: true, clientId: true, caseId: true, channel: true, type: true, status: true, sentAt: true, deliveredAt: true },
    });
    const notification = notifications.length === 1 ? notifications[0] : null;
    const valid = notification && notification.caseId === null && (notification.status === 'SENT' || notification.deliveredAt === null) && notification.clientId === input.clientId && notification.channel === 'EMAIL' &&
      notification.type === 'STATEMENT_READY' && ['SENT', 'FAILED', 'PENDING'].includes(notification.status) &&
      ((notification.status === 'SENT') === (notification.sentAt !== null));
    const status: 'NONE' | 'CONFLICT' | 'SENT' | 'FAILED' | 'PENDING' = notifications.length === 0 ? 'NONE'
      : !valid ? 'CONFLICT' : notification!.status as 'SENT' | 'FAILED' | 'PENDING';
    return { row, notification, status };
  }

  private async auditTransition(tx: Prisma.TransactionClient, input: ClientStatementDeliveryLedgerReservation,
    outcome: string, attempts: number, details: Record<string, string | boolean> = {}, oldValues?: Record<string, string | number>) {
    if (!this.audit || !input.auditActorId) throw new ClientStatementDeliveryLedgerInvariantError('Teslim audit bağı eksik');
    await this.audit.logInTransaction(tx, {
      tenantId: input.tenantId, userId: input.auditActorId, action: 'UPDATE', entityType: 'ClientStatement', entityId: input.statementId,
      ...(oldValues ? { oldValues } : {}),
      newValues: { deliveryOutcome: outcome, attempts, periodKey: input.periodKey, ...details },
      description: 'Monthly statement delivery state transition',
    });
  }

  private assertSameReservationScope(
    existing: ClientStatementDeliveryLedger,
    input: ClientStatementDeliveryLedgerReservation,
  ): void {
    if (
      existing.tenantId !== input.tenantId
      || existing.clientId !== input.clientId
      || existing.statementId !== input.statementId
      || existing.periodKey !== input.periodKey
      || existing.recipientEmail !== input.recipientEmail
    ) {
      throw new ClientStatementDeliveryLedgerInvariantError('Dedupe anahtarı başka bir teslim kapsamına ait');
    }
  }

  private toRecord(row: ClientStatementDeliveryLedger): ClientStatementDeliveryLedgerRecord {
    return {
      dedupeKey: row.dedupeKey,
      status: row.status,
      attempts: row.attempts,
      reservedAt: row.reservedAt,
      lastAttemptAt: row.lastAttemptAt,
      nextRetryAt: row.nextRetryAt,
      sentAt: row.sentAt,
      lastError: row.lastError,
    };
  }

  private isUniqueConflict(error: unknown): boolean {
    return (
      (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002')
      || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
    );
  }
}
