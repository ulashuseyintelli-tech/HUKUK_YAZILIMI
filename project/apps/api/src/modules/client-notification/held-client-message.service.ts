import { ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { maskEmail } from '../../common/pii-mask.util';
import { PrismaService } from '../../prisma/prisma.service';
import { clientCaseObjectScope } from '../client/client-object-scope';
import { heldExpenseNotice } from '../message-template/message-template-defaults';
import { isOutboundMessagingDisabled, OUTBOUND_MESSAGING_DISABLED } from '../notification/outbound-messaging-switch';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { financeClientIds } from '../work-scope-permission/client-finance-scope';
import { clientEmailRecipient } from './client-email-recipient';
import { ClientNotificationService } from './client-notification.service';
import { CLIENT_INACTIVE } from './inactive-client';

/** Ortak dosyada hazırlanıp bekletilen bildirimin işareti (CaseBalanceService.postExpenseActual yazar). */
export const isHeldForManualSend = (metadata: unknown): boolean => (metadata as { manualSendOnly?: unknown } | null)?.manualSendOnly === true;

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
const CHANGED = { code: 'HELD_MESSAGE_CHANGED', message: 'İleti gönderilmedi. Önizlemeden sonra alıcı adresi ya da metin değişti; yeniden önizleyip onaylayın.' } as const;

type Db = Prisma.TransactionClient;

/**
 * Owner kararı 27.12.2026, soru 15 (A) — ortak dosyada hazırlanıp bekletilen mali iletiyi dosyanın sorumlu avukatı tek tek gönderir.
 *
 * - Alıcı seçilmez, değiştirilemez: masrafın yazıldığı müvekkildir. Metin sabittir; dosya numarası, tutar ve öteki müvekkil yazmaz,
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
      const row = await find();
      if (!row) throw new NotFoundException(NOT_FOUND);
      if (row.status === 'PENDING') throw new ConflictException(UNCERTAIN);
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

  private async isResponsible(db: Db, { tenantId, userId }: HeldMessageActor, caseId: string): Promise<boolean> {
    return !!(await db.caseLawyer.findFirst({
      where: { caseId, isResponsible: true, case: { tenantId }, lawyer: { tenantId, isActive: true, userId } }, select: { id: true },
    }));
  }

  /** Yalnız mali izni olunan müvekkillerin iletileri; gizlenen satırın sayısı da bildirilmez. */
  private async heldRows(db: Db, { tenantId, userId }: HeldMessageActor, caseId: string) {
    const ids = await financeClientIds(db, tenantId, userId);
    const rows = await db.clientNotification.findMany({
      where: { tenantId, caseId, channel: 'EMAIL', type: 'MASRAF_GERCEKLESEN', clientId: { in: ids } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, clientId: true, status: true, type: true, dedupeKey: true, metadata: true, createdAt: true },
    });
    return rows.filter((row) => isHeldForManualSend(row.metadata));
  }

  private async compose(db: Db, tenantId: string, caseId: string, row: { id: string; clientId: string }) {
    const client = await db.client.findFirstOrThrow({
      where: { id: row.clientId, tenantId },
      select: { displayName: true, name: true, firstName: true, lastName: true, email: true, isActive: true, contacts: { select: { type: true, isPrimary: true, value: true } } },
    });
    const office = await db.office.findFirst({ where: { tenantId }, select: { name: true } });
    const officeName = office?.name?.trim() ?? '';
    const linked = await db.caseClient.findFirst({ where: { caseId, clientId: row.clientId }, select: { id: true } });
    const recipient = clientEmailRecipient(client);
    const text = heldExpenseNotice(officeName);
    return {
      client, recipient, ...text,
      refusal: !linked ? DETACHED : client.isActive === false ? CLIENT_INACTIVE : !recipient ? NO_RECIPIENT : !officeName ? NO_OFFICE_NAME : null,
      contentHash: stableJsonHash({ id: row.id, clientId: row.clientId, recipient, ...text }),
    };
  }
}
