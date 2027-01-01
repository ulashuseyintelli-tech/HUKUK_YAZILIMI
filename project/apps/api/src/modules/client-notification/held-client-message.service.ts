import { ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { maskEmail } from '../../common/pii-mask.util';
import { PrismaService } from '../../prisma/prisma.service';
import { clientCaseObjectScope } from '../client/client-object-scope';
import { heldFinanceNotice } from '../message-template/message-template-defaults';
import { isOutboundMessagingDisabled, OUTBOUND_MESSAGING_DISABLED } from '../notification/outbound-messaging-switch';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { notIntern } from '../lawyer/not-intern';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { financeClientIds } from '../work-scope-permission/client-finance-scope';
import { APPROVAL_REQUEST_TEMPLATE, CLIENT_APPROVAL_MESSAGE_TYPE, LAWYER_APPROVED_MESSAGE_TYPES } from '../work-scope-permission/notification-finance-scope';
import { clientEmailRecipient } from './client-email-recipient';
import { ClientNotificationService } from './client-notification.service';
import { heldMessageRef, isRecordCorrected } from './held-client-message-withdrawal';
import { CLIENT_INACTIVE } from './inactive-client';

export interface HeldMessageActor { userId: string; tenantId: string; role?: string }
export interface HeldClientMessage {
  id: string;
  clientId: string;
  clientName: string;
  preparedAt: Date;
  /** UNCERTAIN: önceki gönderimin sonucu belli değildir, yeniden gönderilemez. RETRY: önceki deneme kesin gönderilmedi. */
  state: 'READY' | 'RETRY' | 'UNCERTAIN';
  recipient: string | null;
  subject: string;
  body: string;
  /** Onaylanan önizlemenin özeti: alıcı ya da metin değiştiyse gönderim reddedilir. */
  contentHash: string;
  blockedReason: string | null;
}
export interface HeldClientMessages { canSend: boolean; blockedReason: string | null; messages: HeldClientMessage[] }

const NOT_FOUND = 'Gönderilmeyi bekleyen ileti bulunamadı';
/** Dosya bağı olmayan (görünümü kapatılmış dosya personeli dahil), var olmayan ve başka büronun dosyasında yanıt aynıdır; hangisi olduğu ve bekleyen ileti olup olmadığı yazılmaz. */
const CASE_NOT_OPEN = {
  code: 'HELD_MESSAGE_CASE_NOT_ASSIGNED',
  message:
    'Bekleyen müvekkil iletilerini yalnız dosyanın avukatı ve dosyayı görme izni olan dosya personeli görebilir. Sizde bu koşul sağlanmıyor ya da dosya kayıtlı değil. ' +
    'Bu uyarı, dosyada bekleyen ileti bulunduğu anlamına gelmez.',
} as const;
const NOT_RESPONSIBLE = {
  code: 'HELD_MESSAGE_NOT_RESPONSIBLE', message: 'İleti gönderilmedi. Mali iletiyi yalnız dosyanın sorumlu avukatı gönderebilir.',
} as const;
const NOT_ELIGIBLE = 'Mali iletiyi göndermek için ayrıca müvekkile ileti gönderme yetkiniz olmalıdır (büro yöneticisi, ortak, müdür ya da yetki verilen avukat).';
const DETACHED = { code: 'HELD_MESSAGE_CLIENT_DETACHED', message: 'İleti gönderilmedi. Müvekkil artık bu dosyada kayıtlı değil.' } as const;
const NO_RECIPIENT = { code: 'HELD_MESSAGE_RECIPIENT_MISSING', message: 'İleti gönderilmedi. Müvekkilin e-posta adresi kayıtlı değil; adresi ekleyip yeniden deneyin.' } as const;
const NO_OFFICE_NAME = { code: 'HELD_MESSAGE_OFFICE_NAME_MISSING', message: 'İleti gönderilmedi. Büronun kayıtlı adı boş; önce Büro Ayarları’ndan büro adını kaydedin.' } as const;
const UNCERTAIN = { code: 'HELD_MESSAGE_UNCERTAIN', message: 'İleti yeniden gönderilmedi. Önceki gönderimin sonucu belli değil; müvekkile ulaşmış olabilir. Müvekkile telefonla sorun.' } as const;
const ALREADY_SENT = { code: 'HELD_MESSAGE_ALREADY_SENT', message: 'Bu ileti daha önce gönderilmiş; ikinci kez gönderilmedi.' } as const;
const REQUEST_CLOSED = { code: 'HELD_MESSAGE_REQUEST_CLOSED', message: 'İleti gönderilmedi. Onay talebi kapanmış (karar verilmiş, iptal edilmiş ya da süresi dolmuş); müvekkilden artık onay istenmez.' } as const;
const RECORD_CORRECTED = { code: 'HELD_MESSAGE_RECORD_CORRECTED', message: 'İleti gönderilmedi. Dayandığı ödeme ya da masraf kaydı sonradan düzeltildi; ileti artık doğru değil.' } as const;
const CHANGED = { code: 'HELD_MESSAGE_CHANGED', message: 'İleti gönderilmedi. Önizlemeden sonra alıcı adresi ya da metin değişti; yeniden önizleyip onaylayın.' } as const;

type Db = Prisma.TransactionClient;
type StoredRow = { id: string; type: string; clientId: string; dedupeKey: string | null; metadata: Prisma.JsonValue };
const isApprovalRequest = (row: { metadata: Prisma.JsonValue }) => (row.metadata as { templateCode?: string } | null)?.templateCode === APPROVAL_REQUEST_TEMPLATE;

/**
 * Owner kararı 27.12.2026, soru 15 (A) ve S34 (A) — masraf ve ödeme bildirimi dosyada bir ya da birden çok müvekkil olsun kendiliğinden
 * gitmez; dosyanın sorumlu avukatı tek tek onaylayıp gönderir. Kuraldan önce yazılmış gönderilmemiş satır da aynı listededir.
 *
 * - Avukat olmayan kişinin gönderdiği müvekkil onayı iletisi (talep / sonuç) de burada bekler; avukatın kendi gönderdiği bu listeye girmez.
 * - "Onayınız Gerekiyor" iletisi yalnız talep hâlâ gönderilmiş durumdayken geçerlidir; talep kapanınca listeden düşer ve gönderilemez.
 * - Ödemesi onayla geri alınan ya da masrafı başka müvekkile düzeltilen ileti de listeden düşer ve gönderilemez.
 * - Alıcı seçilmez, değiştirilemez: masrafın yazıldığı, ödemenin alındığı ya da onayı istenen müvekkildir. Metin sabittir; dosya numarası, tutar ve öteki müvekkil yazmaz,
 *   imza büronun kayıtlı adıdır.
 * - Müvekkilin mali iznini taşımayan kişi (sorumlu avukat dahil) iletiyi listede göremez; kimliğiyle denerse var olmayanla aynı yanıtı alır.
 * - Önizlemenin özeti ve açık onay şarttır. Kapılar kilit altında yeniden okunur; aynı ileti iki kez gönderilmez.
 * - Gönderim kapalı kurulumda (`OUTBOUND_MESSAGING_DISABLED`) ileti beklemede kalır.
 *
 * @remarks Çağrıldığı yer: HeldClientMessageController.
 */
@Injectable()
export class HeldClientMessageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: ClientNotificationService,
    private readonly approval: OfficeApprovalService,
  ) {}

  async list(actor: HeldMessageActor, caseId: string): Promise<HeldClientMessages> {
    const { tenantId, userId, role } = actor;
    await this.assertCase(this.prisma, actor, caseId);
    const rows = await this.heldRows(this.prisma, actor, caseId);
    const responsible = await this.isResponsible(this.prisma, actor, caseId);
    const blockedReason = !responsible ? NOT_RESPONSIBLE.message.replace('İleti gönderilmedi. ', '')
      : isOutboundMessagingDisabled() ? OUTBOUND_MESSAGING_DISABLED.message
      : role !== 'ADMIN' && !(await this.approval.isApproverEligible(userId, tenantId)) ? NOT_ELIGIBLE : null;
    const messages: HeldClientMessage[] = [];
    for (const row of rows) {
      if (!['QUEUED', 'FAILED', 'PENDING'].includes(row.status)) continue;
      if (row.status !== 'PENDING' && (await this.isClosed(this.prisma, tenantId, row))) continue;
      const { client, recipient, refusal, subject, body, contentHash } = await this.compose(this.prisma, tenantId, caseId, row);
      messages.push({
        id: row.id, clientId: row.clientId, clientName: client.displayName || client.name || [client.firstName, client.lastName].filter(Boolean).join(' ') || 'Müvekkil',
        preparedAt: row.createdAt, state: row.status === 'QUEUED' ? 'READY' : row.status === 'FAILED' ? 'RETRY' : 'UNCERTAIN',
        recipient: recipient && maskEmail(recipient), subject, body, contentHash,
        blockedReason: (row.status === 'PENDING' ? UNCERTAIN : refusal)?.message ?? null,
      });
    }
    return { canSend: !blockedReason, blockedReason, messages };
  }

  async send(actor: HeldMessageActor, caseId: string, id: string, contentHash: string): Promise<{ status: 'SENT'; clientId: string }> {
    const { tenantId, userId } = actor;
    const claimed = await this.prisma.$transaction(async (tx) => {
      await this.assertCase(tx, actor, caseId);
      const find = async () => (await this.heldRows(tx, actor, caseId)).find((row) => row.id === id);
      const seen = await find();
      if (!seen?.dedupeKey) throw new NotFoundException(NOT_FOUND);
      if (!(await this.isResponsible(tx, actor, caseId))) throw new ForbiddenException(NOT_RESPONSIBLE);
      // Satır alınmadan önce: gönderim açılınca aynı ileti yine gönderilebilir.
      if (isOutboundMessagingDisabled()) throw new ServiceUnavailableException(OUTBOUND_MESSAGING_DISABLED);
      // Bildirim gönderiminin ortak kilidi (ClientNotificationService.claim*): eşzamanlı ikinci istek ilkinin sonucunu görür.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-notification-dispatch|${tenantId}|${seen.dedupeKey}`}, 0))`;
      // Talep satırı bildirimden ÖNCE kilitlenir: iptal / karar / düzeltme ya bu gönderimin alınmasını bekler ya da burada görülür.
      const closed = await this.isClosed(tx, tenantId, seen, true);
      const row = await find();
      if (!row) throw new NotFoundException(NOT_FOUND);
      if (row.status === 'PENDING') throw new ConflictException(UNCERTAIN);
      if (row.status === 'CANCELLED' || (closed && row.status !== 'SENT')) throw new ConflictException(isApprovalRequest(row) ? REQUEST_CLOSED : RECORD_CORRECTED);
      if (row.status !== 'QUEUED' && row.status !== 'FAILED') throw new ConflictException(ALREADY_SENT);
      const message = await this.compose(tx, tenantId, caseId, row);
      if (message.refusal) throw new ConflictException(message.refusal);
      if (message.contentHash !== contentHash) throw new ConflictException(CHANGED);
      const { subject, body } = message;
      await tx.clientNotification.update({ where: { id: row.id }, data: { status: 'PENDING', subject, body, sentById: userId, errorMessage: null } });
      return { clientId: row.clientId, type: row.type, dedupeKey: seen.dedupeKey, subject, body, expectedRecipientEmail: message.recipient! };
    });
    await this.notifications.sendEmail(tenantId, userId, { ...claimed, caseId, reuseNotificationId: id });
    return { status: 'SENT', clientId: claimed.clientId };
  }

  private async assertCase(db: Db, { tenantId, userId }: HeldMessageActor, caseId: string) {
    if (!(await db.case.findFirst({ where: await clientCaseObjectScope(db, tenantId, userId, caseId), select: { id: true } }))) {
      throw new NotFoundException(CASE_NOT_OPEN);
    }
  }

  /** Dosyanın sorumlu avukatı; stajyer, dosyada sorumlu yazılsa da mali iletiyi onaylayamaz (S34-A). Callers: list; send. */
  private async isResponsible(db: Db, { tenantId, userId }: HeldMessageActor, caseId: string): Promise<boolean> {
    return !!(await db.caseLawyer.findFirst({
      where: { caseId, isResponsible: true, case: { tenantId }, lawyer: { tenantId, isActive: true, userId, ...notIntern } }, select: { id: true },
    }));
  }

  /**
   * İleti "Onayınız Gerekiyor" ise ve talebi artık gönderilmiş durumda değilse true; talebi bulunamayan ileti de kapalı sayılır.
   * Masraf ve ödeme iletisinde dayandığı kayıt düzeltilmişse true (`isRecordCorrected`).
   * <remarks>Çağrıldığı yerler: list; send (`lock`: talep satırı, masraf ve ödemede bildirim satırı işlem bitene kadar tutulur).</remarks>
   */
  private async isClosed(db: Db, tenantId: string, row: StoredRow, lock = false): Promise<boolean> {
    if (!isApprovalRequest(row)) {
      // Düzeltme bu satırı kendi işleminde geri çeker: kilit alınınca ya düzeltme yazılmıştır ya da düzeltme bu gönderimi bekler.
      if (lock) await db.$queryRaw`SELECT "id" FROM "ClientNotification" WHERE "id" = ${row.id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      return isRecordCorrected(db, tenantId, row);
    }
    const { refId: id } = heldMessageRef(row.dedupeKey);
    if (lock) await db.$queryRaw`SELECT "id" FROM "ClientApprovalRequest" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR SHARE`;
    return !(await db.clientApprovalRequest.findFirst({ where: { id, tenantId, status: 'SENT' }, select: { id: true } }));
  }

  /** Yalnız mali izni olunan müvekkillerin iletileri; gizlenen satırın sayısı da bildirilmez. */
  private async heldRows(db: Db, { tenantId, userId }: HeldMessageActor, caseId: string) {
    const ids = await financeClientIds(db, tenantId, userId);
    return db.clientNotification.findMany({
      where: {
        tenantId, caseId, channel: 'EMAIL', clientId: { in: ids },
        OR: [{ type: { in: [...LAWYER_APPROVED_MESSAGE_TYPES] } }, { type: CLIENT_APPROVAL_MESSAGE_TYPE, metadata: { path: ['manualSendOnly'], equals: true } }],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, clientId: true, status: true, type: true, dedupeKey: true, createdAt: true, metadata: true },
    });
  }

  private async compose(db: Db, tenantId: string, caseId: string, row: { id: string; clientId: string; type: string; metadata: Prisma.JsonValue }) {
    const client = await db.client.findFirstOrThrow({
      where: { id: row.clientId, tenantId },
      select: { displayName: true, name: true, firstName: true, lastName: true, email: true, isActive: true, contacts: { select: { type: true, isPrimary: true, value: true } } },
    });
    const office = await db.office.findFirst({ where: { tenantId }, select: { name: true } });
    const officeName = office?.name?.trim() ?? '';
    const linked = await db.caseClient.findFirst({ where: { caseId, clientId: row.clientId }, select: { id: true } });
    const recipient = clientEmailRecipient(client);
    const text = heldFinanceNotice(row.type, officeName, (row.metadata as { templateCode?: string } | null)?.templateCode);
    return {
      client, recipient, ...text,
      refusal: !linked ? DETACHED : client.isActive === false ? CLIENT_INACTIVE : !recipient ? NO_RECIPIENT : !officeName ? NO_OFFICE_NAME : null,
      contentHash: stableJsonHash({ id: row.id, clientId: row.clientId, recipient, ...text }),
    };
  }
}
