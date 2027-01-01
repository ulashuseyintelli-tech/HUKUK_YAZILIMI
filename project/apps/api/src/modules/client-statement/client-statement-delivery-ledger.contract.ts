import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { OUTBOUND_MESSAGING_DISABLED } from '../notification/outbound-messaging-switch';

/**
 * CAD C3-B05 — KALICI TESLİM DEFTERİ (OUTBOX) SÖZLEŞMESİ.
 *
 * NEDEN PORT: kalıcı defter dedupeKey üzerinde UNIQUE +
 * attempts/reservedAt/lastAttemptAt/nextRetryAt/sentAt/lastError taşır. C3-B05 bu
 * davranışı sözleşme + saf karar fonksiyonları olarak sabitledi; X3-B02 şemayı,
 * X3-B03 Prisma adaptörünü ekleyip bu porta bağladı. Sözleşme in-memory bir defteri
 * "kalıcı" saymaz: port bağlı değilse koşu bunu `persistentDeliveryLedger: false`
 * ile açıkça raporlar.
 *
 * SEÇİM KANITI: repoda hazır ve sertifikalı emsal `PoaExpiryNotificationDelivery`
 * + `PoaExpiryDeliveryService` (dedupeKey @unique üzerinden rezervasyon, stale-lock
 * devralma, sınırlı deneme, gecikmeli retry). Aynı durum makinesi ve aynı sınırlar
 * burada YENİDEN TÜRETİLMEZ, doğrudan devralınır — yeni bir retry/eşik politikası
 * İCAT EDİLMEZ. Genel amaçlı `IcrabotOutboxAction` kuyruğu ise v28 engine'in
 * action-handler sözleşmesine bağlıdır (aksiyon tipi + handler kaydı); ekstre
 * teslimi onun handler modeline ait değildir, bu yüzden domain defteri seçilmiştir.
 */

/** Emsal: POA_DELIVERY_MAX_ATTEMPTS (poa-expiry-delivery.service.ts). */
export const CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS = 3;
/** Emsal: POA_DELIVERY_RETRY_MINUTES. */
export const CLIENT_STATEMENT_DELIVERY_RETRY_MINUTES = 60;
/** Emsal: POA_DELIVERY_LOCK_TIMEOUT_MINUTES (asılı kalan PENDING rezervasyonun devralınması). */
export const CLIENT_STATEMENT_DELIVERY_LOCK_TIMEOUT_MINUTES = 15;

export type ClientStatementDeliveryLedgerStatus = 'PENDING' | 'SENT' | 'FAILED';

/** Runs inside the notification claim transaction and again before SMTP. */
export type StatementDeliveryGuard = (tx: Prisma.TransactionClient, pendingNotificationId?: string) => Promise<void>;

export interface ClientStatementDeliveryLedgerRecord {
  dedupeKey: string;
  status: ClientStatementDeliveryLedgerStatus;
  attempts: number;
  reservedAt: Date | null;
  lastAttemptAt: Date | null;
  nextRetryAt: Date | null;
  sentAt: Date | null;
  lastError: string | null;
  /** Derived under the notification lock, not persisted or caller selectable. */
  retryFailed?: boolean;
  readonly retryNotificationId?: string;
  readonly assertStatementDelivery?: StatementDeliveryGuard;
}

export type ClientStatementDeliveryClaimSkipReason =
  | 'already-sent'
  | 'max-attempts'
  | 'fresh-pending'
  | 'retry-not-due'
  | 'retry-closed'
  | 'unknown-status';

export type ClientStatementDeliveryClaimDecision =
  | { action: 'CLAIM'; kind: 'NEW' | 'TAKEOVER_STALE_PENDING' | 'RETRY_FAILED' }
  | { action: 'SKIP'; reason: ClientStatementDeliveryClaimSkipReason };

/**
 * Bir teslim denemesinin YAPILIP yapılmayacağına karar veren SAF çekirdek
 * (PoaExpiryDeliveryService.claimExistingReservation mantığının test edilebilir hâli).
 *
 * "Tekrar gönder" düğmesi DEĞİLDİR: retry yalnız aynı dedupeKey üzerinde, deneme
 * sınırı ve gecikme kuralına uyarak yapılır; SENT bir kayıt asla yeniden gönderilmez.
 */
export function decideDeliveryClaim(
  existing: ClientStatementDeliveryLedgerRecord | null,
  now: Date,
): ClientStatementDeliveryClaimDecision {
  if (!existing) return { action: 'CLAIM', kind: 'NEW' };
  if (existing.status === 'SENT') return { action: 'SKIP', reason: 'already-sent' };
  if (existing.attempts >= CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS) {
    return { action: 'SKIP', reason: 'max-attempts' };
  }

  if (existing.status === 'PENDING') {
    const staleCutoff = new Date(now.getTime() - CLIENT_STATEMENT_DELIVERY_LOCK_TIMEOUT_MINUTES * 60 * 1000);
    if (existing.reservedAt && existing.reservedAt >= staleCutoff) {
      return { action: 'SKIP', reason: 'fresh-pending' };
    }
    return { action: 'CLAIM', kind: 'TAKEOVER_STALE_PENDING' };
  }

  if (existing.status === 'FAILED') {
    // F07 K14: sıradaki denemesi planlanmamış kayıt kapalıdır (başarısız kalan elle yeniden açma); kendiliğinden tekrarlanmaz.
    if (!existing.nextRetryAt) return { action: 'SKIP', reason: 'retry-closed' };
    if (existing.nextRetryAt > now) {
      return { action: 'SKIP', reason: 'retry-not-due' };
    }
    return { action: 'CLAIM', kind: 'RETRY_FAILED' };
  }

  return { action: 'SKIP', reason: 'unknown-status' };
}

/** Deneme sınırına ulaşıldıysa retry planlanmaz (terminal başarısızlık). */
export function isTerminalAttempt(attempts: number): boolean {
  return attempts >= CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS;
}

/** Terminal olmayan başarısızlıkta bir sonraki denemenin en erken zamanı. */
export function computeNextRetryAt(attempts: number, now: Date): Date | null {
  if (isTerminalAttempt(attempts)) return null;
  return new Date(now.getTime() + CLIENT_STATEMENT_DELIVERY_RETRY_MINUTES * 60 * 1000);
}

export interface ClientStatementDeliveryLedgerReservation {
  tenantId: string;
  clientId: string;
  statementId: string;
  dedupeKey: string;
  periodKey: string;
  recipientEmail: string;
  now: Date;
  actorUserId?: string;
  auditActorId?: string;
  /** F07 K14: yetkilinin kapalı teslimi elle açtığı TEK deneme. Otomatik koşu ve olağan tekrar bunu hiç vermez. */
  reopen?: boolean;
}

export interface ClientStatementDeliveryEvidence {
  ledger: ClientStatementDeliveryLedgerRecord | null;
  notificationStatus: 'NONE' | 'PENDING' | 'FAILED' | 'SENT' | 'CONFLICT';
  /** Yalnız `reopen` girdisinde dolar. */
  recipientChanged?: boolean;
  otherPeriodDelivery?: boolean;
}

/** S34 (A): aylık koşunun ürettiği ekstre avukat onayı olmadan gönderilmez; teslim bu nedenle bekler. */
export const AWAITING_LAWYER_APPROVAL = 'AWAITING_LAWYER_APPROVAL';
/** Bekletme nedenleri: avukat onayı (S34-A) ya da kapalı gönderim anahtarı (`OUTBOUND_MESSAGING_DISABLED`). */
export const HELD_DELIVERY_REASONS: string[] = [AWAITING_LAWYER_APPROVAL, OUTBOUND_MESSAGING_DISABLED.code];

/**
 * BEKLETİLEN teslim: hiç denenmemiştir (`attempts` 0), hak tüketmez ve bildirim satırı yoktur. Hiçbir otomatik koşu göndermez (S34-A);
 * yetkili avukat onaylayınca bir kez denenir, deneme sayacı o anda 1 olur ve kayıt bir daha "bekleyen" sayılmaz. Belirsiz (PENDING)
 * teslim ve nedeni bilinmeyen kayıt bekleyen değildir.
 */
export const HELD_DELIVERY = { status: 'FAILED', attempts: 0 } as const;

export function isHeldDelivery(row: Pick<ClientStatementDeliveryLedgerRecord, 'status' | 'attempts' | 'lastError'> | null | undefined): boolean {
  return row?.status === HELD_DELIVERY.status && row.attempts === HELD_DELIVERY.attempts && !!row.lastError && HELD_DELIVERY_REASONS.includes(row.lastError);
}

/** Bekletilen teslim satırının yazılacak alanları (eski ve dövizli defter ortak). */
export const heldDeliveryData = (now: Date, reason: string) => ({ ...HELD_DELIVERY, lastError: reason, nextRetryAt: now });

/** Ret cümlesinin başı; ardına `assertFinanceMessageLawyer` "İletiyi büronun avukatı göndermelidir." ekler. Callers: iki aylık teslim servisi. */
export const STATEMENT_LAWYER_REASON = 'Ekstre avukat onayı olmadan gönderilmez; stajyer onaylayamaz.';

/** S34 (A): bekletilen ekstre açık onay beyanı olmadan gönderilmez. Callers: iki aylık teslim servisinin `retry` / `reopen` yolu. */
export function assertStatementApprovalConfirmed(row: Parameters<typeof isHeldDelivery>[0], confirmed: boolean): void {
  if (!isHeldDelivery(row) || confirmed) return;
  throw new BadRequestException({
    code: 'STATEMENT_APPROVAL_CONFIRMATION_REQUIRED', message: 'Ekstre gönderilmedi. Ekstre avukat onayı bekliyor; belgeyi ve müvekkili kontrol ettiğinizi onaylayın.',
  });
}

/** Only an automatic first delivery can start without either record; a held (never attempted) one can start from its row alone. */
export function canClaimStatementDelivery(
  ledger: ClientStatementDeliveryLedgerStatus | undefined,
  notification: ClientStatementDeliveryEvidence['notificationStatus'],
  actorUserId?: string,
  held = false,
): boolean {
  return (ledger === 'FAILED' && (notification === 'FAILED' || (notification === 'NONE' && held))) ||
    (!actorUserId && ledger === undefined && notification === 'NONE');
}

/** F07 K14: kesin gönderilmemiş ve olağan tekrarın bir daha açamayacağı teslim (sınır dolmuş, tekrarı planlanmamış ya da alıcısı değişmiş). */
export function isDeliveryClosed(
  ledger: Pick<ClientStatementDeliveryLedgerRecord, 'status' | 'attempts' | 'nextRetryAt'> | null,
  recipientChanged: boolean,
): boolean {
  return ledger?.status === 'FAILED' && (recipientChanged || isTerminalAttempt(ledger.attempts) || !ledger.nextRetryAt);
}

/**
 * F07 K14: yetkili hangi teslimi elle yeniden açabilir. Belirsiz (PENDING), çelişkili ve gönderilmiş kayıt hiçbir zaman açılmaz.
 * Bildirim satırı taşıyıcıdan önce açılır; satırsız FAILED teslim hiç başlamamıştır ve olağan tekrar onu açamaz (canClaimStatementDelivery).
 */
export function canReopenStatementDelivery(
  ledger: Parameters<typeof isDeliveryClosed>[0],
  notification: ClientStatementDeliveryEvidence['notificationStatus'],
  recipientChanged: boolean,
): boolean {
  return notification === 'NONE' ? ledger?.status === 'FAILED' : notification === 'FAILED' && isDeliveryClosed(ledger, recipientChanged);
}

/** F07 K14: aynı müvekkil ve dönemin başka bir ekstresi (ör. yenilenmeden önceki) gönderilmiş ya da sonucu belirsizse ikinci teslim açılmaz. */
export async function hasOtherPeriodDelivery(
  db: Pick<Prisma.TransactionClient, 'clientStatementDeliveryLedger' | 'clientNotification'>,
  scope: Pick<ClientStatementDeliveryLedgerReservation, 'tenantId' | 'clientId' | 'periodKey' | 'dedupeKey'>,
): Promise<boolean> {
  const { tenantId, clientId, periodKey, dedupeKey } = scope;
  return await db.clientStatementDeliveryLedger.count({
    where: { tenantId, clientId, periodKey, dedupeKey: { not: dedupeKey }, status: { not: 'FAILED' } },
  }) > 0 || await db.clientNotification.count({
    where: { tenantId, clientId, status: { not: 'FAILED' },
      AND: [{ dedupeKey: { startsWith: 'STATEMENT_MONTHLY:ClientStatement:', endsWith: `:${periodKey}` } }, { dedupeKey: { not: dedupeKey } }] },
  }) > 0;
}

/**
 * Kalıcı defterin sözleşmesi. Adaptör, `dedupeKey` üzerindeki UNIQUE kısıtı ve
 * koşullu `updateMany` ile yarışları kaybeden koşunun `null` almasını GARANTİ eder
 * (emsal: PoaExpiryDeliveryService.claimDeliveryReservation).
 */
export interface ClientStatementDeliveryLedgerPort {
  /** Rezervasyonu kazandıysa kayıt, kaybettiyse `null` döner — çift gönderim yapısal olarak imkânsızdır. */
  claim(input: ClientStatementDeliveryLedgerReservation): Promise<ClientStatementDeliveryLedgerRecord | null>;
  markSent(dedupeKey: string, now: Date): Promise<void>;
  /** Başarısızlığı KALICI olarak damgalar; terminal ise `nextRetryAt` null bırakılır. */
  markFailed(dedupeKey: string, attempts: number, error: string, now: Date): Promise<void>;
  /** Paired evidence methods are mandatory on the production Prisma adapter. */
  inspectDelivery?(input: ClientStatementDeliveryLedgerReservation): Promise<ClientStatementDeliveryEvidence>;
  claimDelivery?(input: ClientStatementDeliveryLedgerReservation): Promise<ClientStatementDeliveryLedgerRecord | null>;
  reconcileSent?(input: ClientStatementDeliveryLedgerReservation): Promise<boolean>;
  /** Avukat onayı bekleyen ya da gönderimi kapalı, hiç kaydı olmayan teslimi hak tüketmeden bekletir; mevcut kayda dokunmaz. */
  holdDelivery?(input: ClientStatementDeliveryLedgerReservation, reason: string): Promise<void>;
  finishDelivery?(input: ClientStatementDeliveryLedgerReservation, claim: ClientStatementDeliveryLedgerRecord, sent: boolean, error?: string): Promise<'SENT' | 'FAILED' | 'UNCERTAIN'>;
}

/** Defter kaydına yazılacak hata metni — sınırlı uzunluk (emsal: truncateError/500). */
export function truncateLedgerError(message: string | null | undefined): string {
  return (message || 'Bilinmeyen hata').slice(0, 500);
}
