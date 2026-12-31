import { assertFieldFreeUpdate, FINANCE_TEMPLATE_CATEGORIES, fieldFreeTemplate, financeSafeTemplate, isFieldFreeTemplate, TEMPLATE_FIELDS_NOT_ALLOWED_MESSAGE } from '../message-template/message-template-defaults';
import { limited } from '../../common/f03-boundary';
import { buildMonthlyStatementDedupeKey, identifyMonthlyStatementPeriod } from '../client-statement/client-statement-monthly-period';
import { assertClientObjectScope } from '../client/client-object-scope';
import { Injectable, Logger, BadRequestException, NotFoundException, ForbiddenException, Optional, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { looseCaseIdWhere } from "../case/case-view-scope.service";
import { DEBTOR_RECORD_NOT_FOUND, debtorScopeWhere } from "../debtor/debtor-case-view-scope.guard";
import { PrismaService } from "../../prisma/prisma.service";
import { OfficeService } from "../office/office.service";
import { fetchWithTimeout } from "../../common/fetch-with-timeout.util";
import { maskEmail, maskPhone } from "../../common/pii-mask.util";
import * as nodemailer from "nodemailer";
import { isOutboundMessagingDisabled, missingEmailProviderSettings, OUTBOUND_DISABLED_REASON, OUTBOUND_MESSAGING_DISABLED } from '../notification/outbound-messaging-switch';
import { EMAIL_TEMPORARILY_UNAVAILABLE, SMTP_TEMPORARILY_UNAVAILABLE_REASON, SmtpDelivery, withBoundedAddresses } from '../notification/smtp-delivery';
import { clientEmailRecipient } from './client-email-recipient';
import { assertClientStillActive, CLIENT_INACTIVE, CLIENT_INACTIVE_REASON, isClientInactiveError, NEVER_REACHED_CARRIER_REASONS, PRE_SEND_CHECK_INCOMPLETE_REASON } from './inactive-client';
import { ExpenseSendApprovalService, type ExpenseSendContext } from './expense-send-approval.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { isClientObjectInScope } from '../client/client-object-scope';
import { CLIENT_FINANCE_HIDDEN_NOTICE, financeClientIds, isOfficeFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { assertFinanceMessageLawyer, assertFinanceTextLawyer, CLIENT_APPROVAL_MESSAGE_TYPE, isFinanceNotification, isNotificationTextVisible, notificationFinanceWhere } from '../work-scope-permission/notification-finance-scope';
import { CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS, CLIENT_STATEMENT_DELIVERY_LOCK_TIMEOUT_MINUTES, hasOtherPeriodDelivery, type StatementDeliveryGuard } from '../client-statement/client-statement-delivery-ledger.contract';

const BULK_CLIENT_STATE_UNREADABLE_MESSAGE =
  "Müvekkilin güncel durumu okunamadı; ileti gönderilmedi. Yalnız bu alıcı için yeniden deneyebilirsiniz.";
const BULK_DELIVERY_UNCERTAIN_MESSAGE =
  'E-postanın gönderildiği doğrulanamadı; iletilmiş olabilir. Yeniden göndermeden önce alıcıyla teyit edin.';

interface PoaRecentDeliveryOverviewRow {
  id: string;
  createdAt: Date;
  status: string;
  recipientEmail: string | null;
  lastError: string | null;
}

const NOTIFICATION_HTML_ALLOWED_TAGS = new Set([
  "b",
  "br",
  "em",
  "i",
  "li",
  "ol",
  "p",
  "strong",
  "u",
  "ul",
]);

/**
 * E-posta gövdesinde yalnız attributesiz temel biçimlendirme etiketlerini korur.
 * Diğer etiketler atılır; metin ve entity başlangıçları HTML-escape edilir.
 */
export function sanitizeNotificationHtml(value: string): string {
  const source = String(value ?? "");
  let output = "";
  let cursor = 0;

  while (cursor < source.length) {
    const tagStart = source.indexOf("<", cursor);
    if (tagStart === -1) {
      output += escapeNotificationHtmlText(source.slice(cursor));
      break;
    }

    output += escapeNotificationHtmlText(source.slice(cursor, tagStart));
    const tagEnd = source.indexOf(">", tagStart + 1);
    if (tagEnd === -1) {
      output += escapeNotificationHtmlText(source.slice(tagStart));
      break;
    }

    const rawTag = source.slice(tagStart + 1, tagEnd);
    const normalizedTag = normalizeNotificationHtmlTag(rawTag);
    if (normalizedTag === undefined) {
      output += escapeNotificationHtmlText(source.slice(tagStart, tagEnd + 1));
    } else if (normalizedTag !== null) {
      output += normalizedTag;
    }
    cursor = tagEnd + 1;
  }

  return output;
}

function normalizeNotificationHtmlTag(rawTag: string): string | null | undefined {
  let cursor = 0;
  while (cursor < rawTag.length && isNotificationHtmlWhitespace(rawTag[cursor])) cursor += 1;

  const closing = rawTag[cursor] === "/";
  if (closing) {
    cursor += 1;
    while (cursor < rawTag.length && isNotificationHtmlWhitespace(rawTag[cursor])) cursor += 1;
  }

  const nameStart = cursor;
  while (cursor < rawTag.length && isNotificationHtmlTagNameChar(rawTag[cursor])) cursor += 1;
  if (cursor === nameStart) return undefined;

  const tag = rawTag.slice(nameStart, cursor).toLowerCase();
  if (!NOTIFICATION_HTML_ALLOWED_TAGS.has(tag)) return null;
  if (tag === "br") return closing ? null : "<br>";
  return closing ? `</${tag}>` : `<${tag}>`;
}

function isNotificationHtmlWhitespace(value: string): boolean {
  return value === " " || value === "\t" || value === "\n" || value === "\r";
}

function isNotificationHtmlTagNameChar(value: string): boolean {
  const code = value.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function escapeNotificationHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * CAD C3 attachment threading (owner-ratified bounded write): mail EKİ yalnız
 * TAŞIMA sırasında geçirilir. İçerik (Buffer) ClientNotification kaydına veya
 * audit metnine ASLA yazılmaz; kalıcı yüzeye yalnız dosya adı/tipi düşer.
 */
export interface ClientNotificationAttachment {
  filename: string;
  content: Buffer | string;
  contentType?: string;
}

export interface SendEmailDto {
  /** Trusted statement transport context; public send/resend DTOs do not expose this field. */
  expectedRecipientEmail?: string;
  retryNotificationId?: string;
  assertStatementDelivery?: StatementDeliveryGuard;
  clientId: string;
  caseId?: string;
  type: string; // MASRAF_ISTEK, GENEL_BILGILENDIRME, RAPOR, HATIRLATMA
  subject: string;
  body: string;
  persistedSubject?: string; // Gonderilen subject farkli olabilir; DBde saklanacak safe subject.
  persistedBody?: string; // Gonderilen body farkli olabilir; DBde saklanacak safe body.
  templateId?: string;
  dedupeKey?: string; // Faz 3 idempotency anahtarı (opsiyonel; ClientNotification.dedupeKey'e yazılır)
  /** Opsiyonel mail ekleri — TAŞIMA-ONLY (içerik DB'ye yazılmaz). Verilmezse davranış birebir aynıdır. */
  attachments?: readonly ClientNotificationAttachment[];
  /**
   * G4 (C1-B05-A): önceden atomik claim edilmiş PENDING kaydın id'si. Verildiğinde sendEmail
   * YENİ kayıt OLUŞTURMAZ; kaydı tenant+client+dedupeKey+PENDING ile YENİDEN DOĞRULAYIP (Inv-2)
   * o kayıt üzerinden gönderir. Verilmezse davranış birebir eskisi gibidir (geriye-uyumlu).
   */
  reuseNotificationId?: string;
}

/**
 * G4 atomik claim sonucu (C1-B05-A, Inv-5). Yalnız `ACQUIRED` gönderim yapabilir; diğerleri
 * mevcut kaydı işaret eder. Public DispatchResult şekli DEĞİŞMEZ — dispatcher bunu map eder.
 */
export type NotificationClaimResult =
  | { kind: 'ACQUIRED'; notificationId: string }
  | { kind: 'EXISTING_PENDING'; notificationId: string }
  | { kind: 'EXISTING_SENT'; notificationId: string }
  | { kind: 'EXISTING_FAILED'; notificationId: string };

/**
 * G4 resend reclaim sonucu (C1-B05-A, owner düzeltme-2). resend/force YENİ satır oluşturamaz ve
 * kilitsiz gönderemez. Aynı advisory lock altında YALNIZ FAILED → PENDING atomik geçişiyle mevcut
 * kayıt yeniden sahiplenilir (RECLAIMED). PENDING/SENT → RED; kayıt yoksa NO_RECORD.
 */
export type NotificationReclaimResult =
  | { kind: 'RECLAIMED'; notificationId: string }
  | { kind: 'EXISTING_PENDING'; notificationId: string }
  | { kind: 'EXISTING_SENT'; notificationId: string }
  | { kind: 'NO_RECORD' };

/**
 * C1-B05-B — durable delivery-intent (QUEUED-first). Finansal posting tx'i YALNIZ QUEUED
 * intent oluşturur; provider'a hiç dokunmaz. State ayrımı (owner kararı):
 *   QUEUED   → provider henüz çağrılmadı; güvenle (yeniden) işlenebilir.
 *   PENDING  → provider çağrısı başladı veya sonuç belirsiz; OTOMATİK resend YOK.
 *   SENT     → provider kabul + kalıcı SENT damgası.
 *   FAILED   → pre-provider deterministik veya kesin red; yalnız explicit reclaim.
 */
export interface EnqueueEmailIntentParams {
  clientId: string;
  caseId?: string;
  type: string;
  dedupeKey: string; // stable — timestamp içermez
  templateCode: string;
  /** Render CLAIM anında yapılır (posting tx'i şablona bağımlı DEĞİL); token'lar intent'te taşınır. */
  tokens: Record<string, string>;
  /** Hazırlanır ama kendiliğinden gönderilmez (ortak dosya, S12): toplu kuyruk kurtarma bu satırı atlar. */
  manualSendOnly?: boolean;
}

export type QueuedNotificationClaimResult =
  | { kind: 'CLAIMED'; notificationId: string }
  | { kind: 'NOT_QUEUED'; notificationId: string; status: string }
  | { kind: 'NOT_FOUND' };

export interface SendSmsDto {
  clientId: string;
  caseId?: string;
  type: string;
  body: string;
}

/**
 * SMS bağlantı testi sonucu.
 * - "verified": sağlayıcıya gerçekten bağlanıldı ve kimlik doğrulandı (SMS gönderilmedi).
 * - "unverified": ayarlar mevcut ama bu sağlayıcı için gerçek test desteklenmiyor → YEŞİL/başarı DEĞİL.
 * - "error": sağlayıcı kimliği/bağlantıyı reddetti veya ağ hatası.
 */
export type SmsTestStatus = "verified" | "unverified" | "error";
export interface SmsTestResult {
  status: SmsTestStatus;
  message: string;
  provider?: string;
  balance?: string;
}

/**
 * NetGSM bakiye (balance/list/get) yanıtını yorumlar. SMS GÖNDERMEZ.
 * Başarı: ilk token sayısal bakiye. Bilinen hata kodları (30/40/50/60/70) → kesin hata (definite).
 * Diğer beklenmeyen yanıtlar → belirsiz (definite=false → çağıran "doğrulanamadı/uyarı" gösterir).
 */
export function parseNetGsmBalance(
  raw: string
): { ok: boolean; balance?: string; error?: string; definite?: boolean } {
  const text = (raw || "").trim();
  if (!text) return { ok: false, error: "Boş yanıt", definite: false };

  const first = text.split(/\s+/)[0];
  const errorCodes: Record<string, string> = {
    "30": "Geçersiz kullanıcı adı, şifre veya API erişim izni yok",
    "40": "Gönderici adı (başlık) sistemde tanımlı değil",
    "50": "Abone hesabı aktif değil",
    "60": "Hesap özelliği uygun değil",
    "70": "Hatalı parametre",
  };
  if (errorCodes[first]) return { ok: false, error: errorCodes[first], definite: true };

  const amount = Number(first.replace(",", "."));
  if (!Number.isNaN(amount)) return { ok: true, balance: first };

  return { ok: false, error: `Beklenmeyen yanıt: ${text.slice(0, 80)}`, definite: false };
}

/**
 * İleti Merkezi bakiye (get-balance) XML yanıtını yorumlar. SMS GÖNDERMEZ.
 * <code>200</code> → doğrulandı (varsa <amount>/<credits> bakiye). Diğer kod → kesin hata.
 * Kod bulunamazsa → belirsiz (definite=false).
 */
export function parseIletiMerkeziBalance(
  raw: string
): { ok: boolean; balance?: string; error?: string; definite?: boolean } {
  const text = (raw || "").trim();
  if (!text) return { ok: false, error: "Boş yanıt", definite: false };

  const codeMatch = text.match(/<code>\s*(\d+)\s*<\/code>/i);
  const code = codeMatch ? codeMatch[1] : undefined;

  if (code && code !== "200") {
    const msgMatch = text.match(/<message>\s*([^<]*)<\/message>/i);
    return { ok: false, error: msgMatch ? msgMatch[1].trim() : `Hata kodu ${code}`, definite: true };
  }

  if (code === "200") {
    const amtMatch =
      text.match(/<amount>\s*([^<]+?)\s*<\/amount>/i) ||
      text.match(/<credits?>\s*([^<]+?)\s*<\/credits?>/i);
    return { ok: true, balance: amtMatch ? amtMatch[1].trim() : undefined };
  }

  return { ok: false, error: "Doğrulanamadı (beklenmeyen yanıt)", definite: false };
}

/** Sayaçları mali izin süzgecinden geçen kişiye; gizli bildirimin olup olmadığını söylemez. */
const NOTIFICATION_COUNT_PARTIAL_NOTICE =
  'Bütün müvekkillerin mali bilgilerini görme izniniz olmadığından bu sayfadaki liste ve sayılar mali bildirimleri yalnız izinli olduğunuz müvekkiller için içerir.';

@Injectable()
export class ClientNotificationService {
  private readonly logger = new Logger(ClientNotificationService.name);

  constructor(
    private prisma: PrismaService,
    private officeService: OfficeService,
    @Optional() private readonly expenseApproval?: ExpenseSendApprovalService,
    @Optional() private readonly officeApproval?: OfficeApprovalService,
  ) {}

  /**
   * Bildirim Kontrol Merkezi — büro bildirim altyapısının CANLI sağlık/teşhis özeti.
   *
   * Yalnızca GERÇEKTEN gönderim yapan kaynaklardan beslenir:
   *  - ClientNotification: tebrik motoru + manuel müvekkil e-posta/SMS (son 24s sayaç, son gönderimler, hata grupları)
   *  - EscalationEvent: geciken görev eskalasyonu bildirim sonuçları (AYRI sayaç — ClientNotification yazmaz, çift sayım yok)
   *  - Office ayarları: SMTP/SMS/tebrik/eskalasyon "hazır mı" bilgisi (sırlar OKUNMAZ)
   *
   * Hukuki e-tebligat NotificationQueue (simüle statü + teslimatsız) BİLİNÇLİ olarak DIŞARIDA bırakılır;
   * dahil edilse sahte metrik üretirdi. Sırlar (smtpPass/smsApiKey/smsApiSecret) response'a KONMAZ —
   * burada yalnız host/gönderen/sağlayıcı/başlık okunur.
   *
   * /// <remarks>
   * Çağrıldığı yerler:
   * - ClientNotificationController.getOverview() → GET /client-notifications/overview (ADMIN-gate) — Bildirim Kontrol Merkezi sayfası
   * </remarks>
   */
  async getNotificationOverview(tenantId: string, caseVisibility?: (caseIds: Array<string | null>) => Promise<Set<string> | null>, actorUserId?: string) {
    // caseVisibility (F02 P3 tarama S5): verilirse "son gönderimler" listesinde dosyalı bildirimler yalnız görünen dosyalarla
    // sınırlanır (bildirim dosyaya FK'siz `caseId` ile bağlıdır); dosyasız bildirimler ve sayaçlar değişmez.
    let recentWhere: Prisma.ClientNotificationWhereInput = { tenantId };
    if (caseVisibility) {
      const candidates = await this.prisma.clientNotification.findMany({ where: { tenantId, caseId: { not: null } }, distinct: ["caseId"], select: { caseId: true } });
      const filter = looseCaseIdWhere(await caseVisibility(candidates.map((row) => row.caseId)));
      if (filter) recentWhere = { tenantId, AND: [filter] };
    }
    // Soru 17 (B) ve 61 (A): mali bildirim ve ekstre teslimi yalnız izinli müvekkilde listelenir ve sayılır; sayı farkı gizli kaydı ele verirdi.
    const financeIds = await financeClientIds(this.prisma, tenantId, actorUserId);
    recentWhere = { AND: [recentWhere, notificationFinanceWhere(financeIds)] };
    const now = new Date();
    const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const since7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    // Kanal/motor hazır-mı bilgisi (office getter'ları sırları zaten redakte eder)
    const [smtp, sms, greeting, escalation, poaSettings] = await Promise.all([
      this.officeService.getSmtpSettings(tenantId),
      this.officeService.getSmsSettings(tenantId),
      this.officeService.getGreetingSettings(tenantId),
      this.officeService.getEscalationSettings(tenantId),
      this.officeService.getPoaExpirySettings(tenantId),
    ]);

    const [cnStatusGroups, escDeliveryGroups, recentRows, failedRows] = await Promise.all([
      // Son 24 saat: gerçek müvekkil/tebrik gönderimleri, status bazında
      this.prisma.clientNotification.groupBy({
        by: ["status"],
        where: { tenantId, createdAt: { gte: since24h }, AND: [notificationFinanceWhere(financeIds)] },
        _count: { _all: true },
      }),
      // Son 24 saat: eskalasyon bildirim sonuçları (ClientNotification'dan AYRI kaynak)
      this.prisma.escalationEvent.groupBy({
        by: ["deliveryStatus"],
        where: {
          tenantId,
          createdAt: { gte: since24h },
          eventType: { in: ["NOTIFICATION_SENT", "NOTIFICATION_FAILED"] },
        },
        _count: { _all: true },
      }),
      // Son gönderimler (en yeni 20) — "gitti mi?" sorusu
      this.prisma.clientNotification.findMany({
        where: recentWhere,
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          createdAt: true,
          channel: true,
          type: true,
          status: true,
          subject: true,
          errorMessage: true,
          clientId: true,
          client: {
            select: { displayName: true, firstName: true, lastName: true, companyName: true },
          },
        },
      }),
      // "Neden gitmedi?" — son 7 günün başarısızları (hata mesajına göre gruplanır)
      this.prisma.clientNotification.findMany({
        where: { tenantId, status: "FAILED", createdAt: { gte: since7d }, AND: [notificationFinanceWhere(financeIds)] },
        orderBy: { createdAt: "desc" },
        take: 200,
        select: { errorMessage: true, channel: true, createdAt: true },
      }),
    ]);

    const [poaStatusGroups, poaRecentRows, poaFailedRows, poaLastSent, poaLastFailed] = await Promise.all([
      (this.prisma as any).poaExpiryNotificationDelivery.groupBy({
        by: ["status"],
        where: { tenantId },
        _count: { _all: true },
      }),
      (this.prisma as any).poaExpiryNotificationDelivery.findMany({
        where: { tenantId },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          createdAt: true,
          status: true,
          recipientEmail: true,
          recipientSource: true,
          lastError: true,
          client: { select: { displayName: true, firstName: true, lastName: true, companyName: true } },
        },
      }),
      (this.prisma as any).poaExpiryNotificationDelivery.findMany({
        where: { tenantId, status: "FAILED", updatedAt: { gte: since7d } },
        orderBy: { updatedAt: "desc" },
        take: 200,
        select: { lastError: true, updatedAt: true },
      }),
      (this.prisma as any).poaExpiryNotificationDelivery.findFirst({
        where: { tenantId, status: "SENT" },
        orderBy: { sentAt: "desc" },
        select: { sentAt: true, updatedAt: true },
      }),
      (this.prisma as any).poaExpiryNotificationDelivery.findFirst({
        where: { tenantId, status: "FAILED" },
        orderBy: { updatedAt: "desc" },
        select: { updatedAt: true },
      }),
    ]);
    const sumGroup = (
      groups: Array<Record<string, any>>,
      key: string,
      value: string
    ) => groups.filter((g) => g[key] === value).reduce((s, g) => s + (g._count?._all ?? 0), 0);

    const last24hSent = sumGroup(cnStatusGroups as any, "status", "SENT");
    const last24hFailed = sumGroup(cnStatusGroups as any, "status", "FAILED");
    const last24hPending = sumGroup(cnStatusGroups as any, "status", "PENDING");
    const last24hEscalationSent = sumGroup(escDeliveryGroups as any, "deliveryStatus", "SENT");
    // Teslimi doğrulanamayan (UNCERTAIN) eskalasyon "gönderildi" değildir; dikkat isteyen sayıma girer.
    const last24hEscalationFailed =
      sumGroup(escDeliveryGroups as any, "deliveryStatus", "FAILED") + sumGroup(escDeliveryGroups as any, "deliveryStatus", "UNCERTAIN");

    const poaExpiry = {
      pending: sumGroup(poaStatusGroups as any, "status", "PENDING"),
      sent: sumGroup(poaStatusGroups as any, "status", "SENT"),
      failed: sumGroup(poaStatusGroups as any, "status", "FAILED"),
      lastSentAt: poaLastSent?.sentAt ? poaLastSent.sentAt.toISOString() : null,
      lastFailureAt: poaLastFailed?.updatedAt ? poaLastFailed.updatedAt.toISOString() : null,
    };

    // Hata teşhisi: aynı hata mesajını grupla (neden gitmedi?)
    const failureMap = new Map<
      string,
      { reason: string; count: number; channel: string | null; lastSeenAt: Date }
    >();
    for (const r of failedRows) {
      const reason = (r.errorMessage || "Bilinmeyen hata").trim();
      const existing = failureMap.get(reason);
      if (existing) {
        existing.count += 1;
        if (r.createdAt > existing.lastSeenAt) existing.lastSeenAt = r.createdAt;
      } else {
        failureMap.set(reason, { reason, count: 1, channel: r.channel ?? null, lastSeenAt: r.createdAt });
      }
    }
    for (const r of poaFailedRows) {
      const reason = (r.lastError || "POA teslimat hatasi").trim();
      const existing = failureMap.get(reason);
      if (existing) {
        existing.count += 1;
        if (r.updatedAt > existing.lastSeenAt) existing.lastSeenAt = r.updatedAt;
      } else {
        failureMap.set(reason, { reason, count: 1, channel: "EMAIL", lastSeenAt: r.updatedAt });
      }
    }
    const failureGroups = Array.from(failureMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
      .map((f) => ({
        reason: f.reason,
        count: f.count,
        channel: f.channel,
        lastSeenAt: f.lastSeenAt.toISOString(),
      }));

    const displayNameOf = (c: any): string | null =>
      c?.displayName ||
      [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() ||
      c?.companyName ||
      null;

    const clientRecentDeliveries = recentRows.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      channel: r.channel,
      type: r.type,
      status: r.status,
      ...(isNotificationTextVisible(financeIds, r)
        ? { subject: r.subject, errorMessage: r.errorMessage }
        : { subject: CLIENT_FINANCE_HIDDEN_NOTICE, errorMessage: null }),
      recipientName: displayNameOf((r as any).client),
    }));

    const poaRecentDeliveries = (poaRecentRows as PoaRecentDeliveryOverviewRow[]).map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      channel: "EMAIL",
      type: "POA_EXPIRY",
      status: r.status,
      subject: "Vekalet süresi uyarısı",
      recipientName: maskEmail(r.recipientEmail),
      errorMessage: r.lastError,
    }));

    const recentDeliveries = [...clientRecentDeliveries, ...poaRecentDeliveries]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 20);

    // Motor durumları — gerçeğe sadık (POA artık gerçek delivery tablosundan beslenir)
    const escChannels = [
      escalation.opEmailEnabled && "EMAIL",
      escalation.opSmsEnabled && "SMS",
    ].filter(Boolean) as string[];
    // F-B01-03 / OFF-P2-CAP-07: escalation*LawyerIds alanlari S2'dir. ADM01 S2 icin "exact field-level
    // permission" ister, OD-07 "missing policy fails closed" der ve tasiyici henuz yoktur. Bu alanlardan
    // TURETILEN toplam (manager listesi uzunlugu + founder listesi uzunlugu) da S2 turevidir; rol kapisi
    // (ADMIN) alan izni + purpose yerine GECMEZ. Politika tasiyicisi tanimlanana kadar HTTP okuma yuzeyine
    // CIKARILMAZ (yokluk, maskeleme degil) ve yerine turetilmis baska bir alan KONMAZ.
    // Buro Ayarlari sayfasi da ayni omit nedeniyle listeleri GOSTEREMEZ: orada sayi "—" olarak gosterilir
    // (settings/office/page.tsx escAssignedCount === null) ve alanin gizli oldugu ayrica uyarilir.
    // Servis getter'i ve escalation motoru DEGISMEZ: gercek alici listeleri ic tuketicide kullanilmaya devam eder.

    const poaGloballyEnabled = process.env.POA_EXPIRY_NOTIFICATION_ENABLED?.toLowerCase() === "true";
    const poaEnabled = poaGloballyEnabled && poaSettings.poaExpiryNotificationEnabled;
    const engines = {
      greeting: {
        key: "greeting",
        status: greeting.autoGreetingEnabled ? "ACTIVE" : "OFF",
        time: greeting.autoGreetingTime || null,
      },
      escalation: {
        key: "escalation",
        status: "ACTIVE", // operasyonel eskalasyon cron'u koşulsuz çalışır
        reminderDays: escalation.opReminderDays ?? null,
        founderDays: escalation.opFounderDays ?? null,
        channels: escChannels,
        last24hSent: last24hEscalationSent,
        last24hFailed: last24hEscalationFailed,
      },
      poa: {
        key: "poa",
        status: poaEnabled ? "ACTIVE" : "OFF",
        reason: !poaGloballyEnabled ? "GLOBAL_DISABLED" : !poaEnabled ? "OFFICE_DISABLED" : "DELIVERY_WIRED",
        poaExpiry,
      },
    };

    const channels = {
      email: {
        configured: !!smtp.smtpHost,
        host: smtp.smtpHost || null,
        sender: smtp.smtpFromEmail || smtp.smtpUser || null,
      },
      sms: {
        configured: !!sms.smsProvider,
        provider: sms.smsProvider || null,
        title: sms.smsSender || null,
      },
    };

    const activeEngines = [engines.greeting, engines.escalation, engines.poa].filter(
      (e) => e.status === "ACTIVE"
    ).length;
    const attentionEngines = 0;
    // Planlandı listesi statiktir (motoru olmayan, sahte aktiflik gösterilmeyen özellikler)
    const plannedEngines = 5;

    const monthlyDeliveries = [];
    if (!limited && this.prisma.clientStatementDeliveryLedger) {
      const select = { statementId: true, clientId: true, periodKey: true, dedupeKey: true, status: true, attempts: true, nextRetryAt: true, reservedAt: true, updatedAt: true,
        sentAt: true, recipientEmail: true, statement: { select: { tenantId: true, clientId: true, periodStart: true, periodEnd: true, status: true, caseId: true } },
        client: { select: { isActive: true, email: true, contacts: true, displayName: true, firstName: true, lastName: true, companyName: true } } } satisfies Prisma.ClientStatementDeliveryLedgerSelect;
      // Soru 17 (B): iki sorgu da aynı büro ve müvekkil süzgecinden geçer.
      const visible = { tenantId, clientId: { in: financeIds } };
      const recent = await this.prisma.clientStatementDeliveryLedger.findMany({ where: visible, orderBy: { updatedAt: 'desc' }, take: 20, select });
      // F07 K14: yeni gönderilenler listeyi doldurunca, elle yeniden açılabilecek başarısız teslim ekrandan düşmez.
      const rows = [...recent, ...await this.prisma.clientStatementDeliveryLedger.findMany({ where: { ...visible, status: 'FAILED', statement: { status: 'ACTIVE' },
        statementId: { notIn: recent.map(row => row.statementId) } }, orderBy: { updatedAt: 'desc' }, take: 50, select })];
      const eligible = !!actorUserId && !!this.officeApproval && await this.officeApproval.isApproverEligible(actorUserId, tenantId);
      for (const row of rows) {
        const notifications = await this.prisma.clientNotification.findMany({ where: { tenantId, dedupeKey: row.dedupeKey }, take: 2,
          select: { clientId: true, caseId: true, channel: true, type: true, status: true, sentAt: true, deliveredAt: true } });
        const n = notifications.length === 1 ? notifications[0] : null;
        const valid = n && n.caseId === null && (n.status === 'SENT' || n.deliveredAt === null) && n.clientId === row.clientId && n.channel === 'EMAIL' && n.type === 'STATEMENT_READY' &&
          ['SENT', 'FAILED', 'PENDING'].includes(n.status) && ((n.status === 'SENT') === (n.sentAt !== null));
        const address = clientEmailRecipient(row.client)?.trim().toLowerCase();
        const recipient = address?.includes('@') ? address : null, sameRecipient = recipient === row.recipientEmail;
        const period = identifyMonthlyStatementPeriod(row.statement.periodStart, row.statement.periodEnd);
        const matching = period?.periodKey === row.periodKey && row.statement.tenantId === tenantId && row.statement.clientId === row.clientId &&
          row.dedupeKey === buildMonthlyStatementDedupeKey(row.statementId, row.periodKey) &&
          (row.status === 'SENT') === !!row.sentAt &&
          await this.prisma.clientStatementDeliveryLedger.count({ where: { tenantId, statementId: row.statementId } }) === 1;
        let state = !matching || !row.client.isActive || row.statement.status !== 'ACTIVE' || row.statement.caseId ? 'RECONCILIATION_REQUIRED'
          : notifications.length > 1 || (n && !valid) ? 'RECONCILIATION_REQUIRED'
          : n?.status === 'PENDING' ? 'RECONCILIATION_REQUIRED'
          : n?.status === 'SENT' ? (row.status === 'SENT' ? 'SENT' : 'RECONCILE_SENT')
          : row.status === 'SENT' ? 'RECONCILIATION_REQUIRED'
          : row.status === 'PENDING' ? (row.reservedAt && row.reservedAt.getTime() >= now.getTime() - CLIENT_STATEMENT_DELIVERY_LOCK_TIMEOUT_MINUTES * 60_000 ? 'IN_PROGRESS' : 'RECONCILIATION_REQUIRED')
          // Buradan sonrası kesin gönderilmemiş (FAILED) teslimdir. F07 K14: RETRY_* dışındakiler kapalıdır.
          : !recipient ? 'RECIPIENT_MISSING'
          : !sameRecipient ? 'RECIPIENT_CHANGED'
          : row.attempts >= CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS ? 'EXHAUSTED'
          : !n ? 'NOT_STARTED'
          : !row.nextRetryAt ? 'REOPEN_FAILED'
          : row.nextRetryAt > now ? 'RETRY_NOT_DUE' : 'RETRY_ELIGIBLE';
        let reopenable = ['RECIPIENT_CHANGED', 'EXHAUSTED', 'NOT_STARTED', 'REOPEN_FAILED'].includes(state);
        if (reopenable && await hasOtherPeriodDelivery(this.prisma, { tenantId, clientId: row.clientId, periodKey: row.periodKey, dedupeKey: row.dedupeKey })) {
          state = 'PERIOD_DELIVERY_EXISTS'; reopenable = false;
        }
        const related = eligible && await isClientObjectInScope(this.prisma, tenantId, actorUserId, row.clientId);
        const actionable = process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY === 'true' && !!related;
        monthlyDeliveries.push({ statementId: row.statementId, periodKey: row.periodKey, attempts: row.attempts,
          // Eylemin kime ait olduğu görünsün; ad yalnız müvekkile bağlı yetkiliye, adres hiç kimseye verilmez.
          clientName: related ? displayNameOf(row.client) : null,
          state, nextRetryAt: row.nextRetryAt?.toISOString() ?? null,
          canRecover: actionable && sameRecipient && ['RETRY_ELIGIBLE', 'RECONCILE_SENT'].includes(state),
          // Gönderildiği kanıtlı ama alıcısı değişmiş teslim de yalnız bu uçtan (göndermeden) uzlaştırılır.
          canReopen: actionable && (reopenable || (state === 'RECONCILE_SENT' && !!recipient && !sameRecipient)) });
      }
    }
    return {
      generatedAt: now.toISOString(),
      ...(!limited && this.prisma.clientStatementDeliveryLedger ? { monthlyDeliveries } : {}),
      // K-EK-23: kurulum düzeyi durum (büro ayarından bağımsız). Yalnız iki evet/hayır; ayar adı ya da değeri verilmez.
      outbound: {
        disabled: isOutboundMessagingDisabled(),
        systemEmailConfigured: missingEmailProviderSettings((key) => process.env[key]).length === 0,
      },
      channels,
      engines,
      // İzinden gelir, gizli bildirimin varlığından değil.
      financeNotice: (await isOfficeFinanceHidden(this.prisma, tenantId, actorUserId)) ? NOTIFICATION_COUNT_PARTIAL_NOTICE : null,
      stats: {
        last24hSent,
        last24hFailed,
        last24hPending,
        last24hEscalationSent,
        last24hEscalationFailed,
        activeEngines,
        attentionEngines,
        plannedEngines,
      },
      recentDeliveries,
      failureGroups,
    };
  }

  /** @remarks Called by ClientNotificationController.sendEmail after its action gate; raw transport stays internal. */
  async sendEmailForActor(tenantId: string, userId: string, dto: SendEmailDto) {
    await assertClientObjectScope(this.prisma, tenantId, userId, dto.clientId, dto.caseId ?? undefined);
    const template = dto.templateId ? await this.prisma.messageTemplate.findFirst({ where: { id: dto.templateId, tenantId }, select: { category: true } }) : null;
    await this.assertLawyerForFinance(tenantId, userId, dto.type, template?.category);
    await assertFinanceTextLawyer(this.prisma, tenantId, userId, dto.subject, dto.body);
    return this.sendEmail(tenantId, userId, await this.fieldFreeEmail(tenantId, dto));
  }

  /** S34 (A): mali türdeki ya da mali şablondan yazılan elle iletiyi yalnız avukat gönderir. MASRAF_ISTEK kendi yolunda reddedilir. */
  private async assertLawyerForFinance(tenantId: string, userId: string, type: string, category?: (typeof FINANCE_TEMPLATE_CATEGORIES)[number]): Promise<void> {
    const finance = isFinanceNotification(type) || (!!category && FINANCE_TEMPLATE_CATEGORIES.includes(category));
    if (finance && type !== "MASRAF_ISTEK") await assertFinanceMessageLawyer(this.prisma, tenantId, userId);
  }

  /**
   * R06 / S29 — ekrandan gönderim de iki genel bildirimin kuralına uyar: bu iki şablondan biri seçiliyse yalnız sunucunun
   * alansız metni gider (farklı metin reddedilir); türü genel bildirim olan e-postada doldurulmamış alan bulunamaz.
   * Şablonsuz elle yazılan metinde bu kural aranmaz; metin mali ise gönderenin avukat olması ayrıca istenir (`assertFinanceTextLawyer`).
   */
  private async fieldFreeEmail(tenantId: string, dto: SendEmailDto): Promise<SendEmailDto> {
    if (dto.templateId) {
      const template = await this.prisma.messageTemplate.findFirst({
        where: { id: dto.templateId, tenantId }, select: { code: true, subject: true, body: true },
      });
      if (template && isFieldFreeTemplate(template.code)) {
        const text = fieldFreeTemplate(template.code, template);
        const same = (a?: string | null, b?: string | null) => (a ?? "").replace(/\r\n/g, "\n").trim() === (b ?? "").replace(/\r\n/g, "\n").trim();
        if (!same(dto.subject, text.subject) || !same(dto.body, text.body)) {
          throw new BadRequestException({
            code: "TEMPLATE_TEXT_CHANGED",
            message: "Bu şablonun metni değiştirilerek gönderilemez. Şablonu yeniden seçin ya da şablon seçmeden kendi metninizi yazın.",
          });
        }
        return { ...dto, subject: text.subject ?? dto.subject, body: text.body };
      }
    }
    return { ...dto, ...fieldFreeTemplate(dto.type, { subject: dto.subject, body: dto.body }) };
  }

  /** @remarks Called by ClientNotificationController.sendSms after its action gate; raw transport stays internal. */
  async sendSmsForActor(tenantId: string, userId: string, dto: SendSmsDto) {
    await assertClientObjectScope(this.prisma, tenantId, userId, dto.clientId, dto.caseId ?? undefined);
    await this.assertLawyerForFinance(tenantId, userId, dto.type);
    await assertFinanceTextLawyer(this.prisma, tenantId, userId, dto.body);
    fieldFreeTemplate(dto.type, dto); // R06 / S29: genel bildirimde doldurulmamış alan gönderilmez
    return this.sendSms(tenantId, userId, dto);
  }

  /** @remarks Called by ClientNotificationController.testSend after its existing ADMIN gate. */
  async testSendForActor(tenantId: string, userId: string, params: { clientId: string; channel: 'EMAIL' | 'SMS' }) {
    await assertClientObjectScope(this.prisma, tenantId, userId, params.clientId);
    return this.testSend(tenantId, userId, params);
  }

  /** @remarks Called by ClientNotificationController.sendBulkEmail after its action gate. */
  async sendBulkEmailForActor(
    tenantId: string,
    userId: string,
    data: Parameters<ClientNotificationService['sendBulkEmail']>[2],
    visibleCase?: () => Promise<Prisma.CaseWhereInput | undefined>,
  ) {
    // Authorize the whole Client batch BEFORE any provider/configuration read or partial send.
    if (data.type === 'clients') {
      for (const clientId of data.recipients) await assertClientObjectScope(this.prisma, tenantId, userId, clientId);
      await assertFinanceTextLawyer(this.prisma, tenantId, userId, data.subject, data.message); // S34 (A)
    } else if (visibleCase) {
      // K-EK-09: borçlu alıcı, borçlu ana kaydına yazmayla aynı kapsamı ister. Bir alıcı bile kapsam dışıysa kısmî gönderim olmaz;
      // yalnız görünmeyen dosyalara bağlı borçlu var olmayan borçluyla aynı 404'ü alır. Bayrak kapalıyken verilmez (ek sorgu yok).
      const recipients = [...new Set(data.recipients)];
      const writable = await this.prisma.debtor.count({ where: { id: { in: recipients }, ...(await debtorScopeWhere(this.prisma, tenantId, userId, await visibleCase())) } });
      if (writable !== recipients.length) throw new NotFoundException(DEBTOR_RECORD_NOT_FOUND.debtor);
    }
    return this.sendBulkEmail(tenantId, userId, data);
  }

  /**
   * Bildirim Kontrol Merkezi — seçili GERÇEK müvekkile GERÇEK [TEST] bildirimi (PR-N3).
   *
   * Mevcut sendEmail/sendSms yolunu type:"TEST" + NÖTR içerikle yeniden kullanır:
   * gerçek gönderim yapılır ve sonuç ClientNotification'a (SENT/FAILED) loglanır.
   * Yeni model / migration / transport YOK; rastgele alıcı YOK (clientId zorunlu, tenant-scoped).
   * Alıcı yanıtta maskelenir; sağlayıcı hata mesajı sır/uzunluk açısından sanitize edilir.
   *
   * /// <remarks>
   * Çağrıldığı yerler:
   * - ClientNotificationController.testSend() → ClientNotificationService.testSendForActor() → POST /client-notifications/test-send (ADMIN) — Kontrol Merkezi "Gerçek Test Gönderimi"
   * </remarks>
   */
  async testSend(
    tenantId: string,
    userId: string,
    params: { clientId: string; channel: "EMAIL" | "SMS" }
  ): Promise<{
    success: boolean;
    channel: "EMAIL" | "SMS";
    status: "SENT" | "FAILED";
    recipient?: string;
    notificationId?: string;
    errorMessage?: string;
  }> {
    const { clientId, channel } = params;

    // Müvekkil bu tenant'ta gerçekten var mı? Yoksa 404 — gönderim DENENMEZ
    // (cross-tenant / geçersiz id engellenir, hiçbir gerçek mesaj çıkmaz).
    const exists = await this.prisma.client.findFirst({
      where: { id: clientId, tenantId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException("Müvekkil bulunamadı");
    }

    // Nötr, [TEST] etiketli içerik — dosya/borç/vekalet/müvekkil verisi İÇERMEZ.
    const TEST_SUBJECT = "[TEST] Hukuk Platform Bildirim Testi";
    const TEST_EMAIL_HTML =
      "<p>Bu bir <strong>test bildirimidir</strong>.</p>" +
      "<p>Bu mesaj, hukuk platformundaki e-posta bildirim kanalının çalıştığını doğrulamak " +
      "amacıyla gönderilmiştir. Herhangi bir dosya, borç, vekalet veya hukuki işlem bildirimi değildir.</p>";
    const TEST_SMS_TEXT =
      "[TEST] Hukuk Platform test mesajıdır. Herhangi bir hukuki işlem bildirimi değildir.";

    try {
      if (channel === "EMAIL") {
        const r = await this.sendEmail(tenantId, userId, {
          clientId,
          type: "TEST",
          subject: TEST_SUBJECT,
          body: TEST_EMAIL_HTML,
        });
        return {
          success: true,
          channel,
          status: "SENT",
          recipient: maskEmail(r.recipient),
          notificationId: r.notificationId,
        };
      }
      const r = await this.sendSms(tenantId, userId, {
        clientId,
        type: "TEST",
        body: TEST_SMS_TEXT,
      });
      return {
        success: true,
        channel,
        status: "SENT",
        recipient: maskPhone(r.recipient),
        notificationId: r.notificationId,
      };
    } catch (error: any) {
      // sendEmail/sendSms başarısızlıkta BadRequestException FIRLATIR (ve gönderim-hatasında
      // FAILED satırını zaten yazar). Burada dürüst bir FAILED sonucuna çeviriyoruz ki UI anında
      // gösterebilsin; sağlayıcı ham mesajındaki olası sırları redakte ediyoruz.
      return {
        success: false,
        channel,
        status: "FAILED",
        errorMessage: this.sanitizeProviderError(error?.message),
      };
    }
  }

  /**
   * Büronun SMTP taşıyıcısı: süre sınırı ve aşama izleme tek yerden (K-EK-21).
   * Çağıranlar: sendEmail, sendBulkEmail, testSmtpConnection.
   */
  private openSmtp(
    settings: { smtpHost?: string | null; smtpPort?: number | null; smtpSecure?: boolean | null; smtpUser?: string | null; smtpPass?: string | null },
    delivery: SmtpDelivery,
  ): nodemailer.Transporter {
    return nodemailer.createTransport({
      host: settings.smtpHost,
      port: settings.smtpPort || 587,
      secure: settings.smtpSecure || false,
      auth: { user: settings.smtpUser, pass: settings.smtpPass },
      ...delivery.transportOptions,
    } as nodemailer.TransportOptions);
  }

  /**
   * Taşıyıcıdan hemen önceki son denetim: müvekkil hâlâ etkin mi, ekstre tesliminde rezervasyon hâlâ geçerli mi.
   * Taşıyıcı çağrılmadığı için sonuç belirsiz değildir: yalnız hâlâ bekleyen satır nedeniyle kapatılır, başka bir sonuç ezilmez.
   * Çağıranlar: sendEmail, sendSms.
   */
  private async assertBeforeCarrier(tenantId: string, clientId: string, notificationId: string, assertStatementDelivery?: StatementDeliveryGuard) {
    let reason = PRE_SEND_CHECK_INCOMPLETE_REASON;
    try {
      await assertClientStillActive(this.prisma, tenantId, clientId);
      if (assertStatementDelivery) {
        reason = 'statement-delivery-pre-send-denied';
        await this.prisma.$transaction(tx => assertStatementDelivery(tx, notificationId));
      }
    } catch (error) {
      await this.prisma.clientNotification.updateMany({
        where: { id: notificationId, tenantId, status: 'PENDING', sentAt: null },
        data: { status: 'FAILED', errorMessage: isClientInactiveError(error) ? CLIENT_INACTIVE_REASON : reason },
      }).catch(() => undefined);
      throw error;
    }
  }

  /** Provider hatasını response, persistence veya log yüzeyine vermeden önce temizler. */
  private sanitizeProviderError(message?: string): string {
    const raw = (message || "Gönderim başarısız").toString();
    return raw
      .replace(/https?:\/\/[^\s?]+\?[^\s]*/gi, (url) => `${url.split("?")[0]}?[REDACTED_QUERY]`)
      .replace(/\/\/([^:/\s]+):([^@\s]+)@/g, "//$1:***@")
      .replace(
        /\b(pass(?:word)?|secret|api[_-]?key|api[_-]?secret|token|usercode|username)\b\s*[:=]?\s*[^\s&,;]+/gi,
        "$1=***"
      )
      .slice(0, 300);
  }

  // E-posta gönder
  async sendEmail(tenantId: string, userId: string, dto: SendEmailDto, expenseContext?: ExpenseSendContext) {
    if ((dto.type === 'MASRAF_ISTEK' || expenseContext) && (!expenseContext || !this.expenseApproval || !dto.reuseNotificationId || dto.attachments?.length)) {
      throw new ForbiddenException({ code: 'EXPENSE_SEND_DOMAIN_REQUIRED' });
    }
    // Inv-2: reuse yolu → provider'a ulaşmadan ÖNCE claim kaydını tenant+client+dedupeKey+PENDING ile
    // YENİDEN DOĞRULA ve id'yi al. Pre-send hataları (no-recipient/SMTP) bu claim'i FAILED işaretler
    // (orphan-PENDING bırakılmaz; owner düzeltme-3).
    let claimRowId: string | null = null;
    if (dto.reuseNotificationId) {
      const claimed = await this.prisma.clientNotification.findFirst({
        where: {
          id: dto.reuseNotificationId,
          tenantId,
          clientId: dto.clientId,
          ...(dto.dedupeKey ? { dedupeKey: dto.dedupeKey } : { dedupeKey: null }),
          status: "PENDING",
        },
        select: { id: true },
      });
      if (!claimed) {
        throw new BadRequestException(
          "Claim doğrulaması başarısız (tenant/client/dedupeKey/PENDING eşleşmedi) — gönderim iptal edildi",
        );
      }
      claimRowId = claimed.id;
    }
    const markClaimFailed = async (reason: string): Promise<void> => {
      if (claimRowId) {
        await this.prisma.clientNotification
          .update({ where: { id: claimRowId }, data: { status: "FAILED", errorMessage: reason.slice(0, 300) } })
          .catch(() => undefined);
      }
    };
    if (isOutboundMessagingDisabled()) {
      // Masraf onayı `begin` ile yürütmeye alınmadan önce: gönderim açılınca aynı onay geçerlidir.
      await markClaimFailed(OUTBOUND_DISABLED_REASON);
      throw new ServiceUnavailableException(OUTBOUND_MESSAGING_DISABLED);
    }

    // Müvekkil + CANONICAL recipient resolution (TEK source-of-truth): primary EMAIL → any EMAIL → client.email.
    const client = await this.prisma.client.findFirst({
      where: { id: dto.clientId, tenantId },
      include: { contacts: true },
    });
    if (!client) {
      await markClaimFailed("client-not-found");
      throw new BadRequestException("Müvekkil bulunamadı");
    }
    if (client.isActive === false) {
      // F09 K20: bütün e-posta üreticileri buradan geçer. Masraf onayı `begin` ile yürütmeye alınmadan önce reddedilir.
      await markClaimFailed(CLIENT_INACTIVE_REASON);
      throw new BadRequestException(CLIENT_INACTIVE);
    }
    const recipientEmail = clientEmailRecipient(client);
    if (!recipientEmail) {
      // Fail-closed: geçerli alıcı yok → provider çağrısı YOK, claim FAILED (güvenli terminal).
      await markClaimFailed("recipient-missing");
      throw new BadRequestException("Müvekkilin e-posta adresi bulunamadı");
    }

    if (dto.expectedRecipientEmail !== undefined &&
      recipientEmail.trim().toLowerCase() !== dto.expectedRecipientEmail.trim().toLowerCase()) {
      await markClaimFailed('statement-recipient-changed');
      throw new BadRequestException('Ekstre teslim alıcısı değişmiş; gönderim durduruldu');
    }
    const smtpSettings = await this.officeService.getFullSmtpSettings(tenantId);
    if (!smtpSettings.smtpHost || !smtpSettings.smtpUser) {
      await markClaimFailed("smtp-not-configured");
      throw new BadRequestException(
        "E-posta ayarları yapılandırılmamış. Lütfen Büro Ayarları > E-posta bölümünden SMTP ayarlarını yapın.",
      );
    }

    const safeHtmlBody = sanitizeNotificationHtml(dto.body);
    const safePersistedBody = sanitizeNotificationHtml(dto.persistedBody ?? dto.body);

    if (expenseContext) {
      try {
        await this.expenseApproval!.begin(tenantId, userId, expenseContext, dto, recipientEmail);
      } catch (error) {
        // No provider call has started: this exact claim can safely be failed, never left uncertain.
        await markClaimFailed(isClientInactiveError(error) ? CLIENT_INACTIVE_REASON : 'expense-approval-pre-send-denied');
        throw error;
      }
    }

    const delivery = new SmtpDelivery();
    const transporter = this.openSmtp(smtpSettings, delivery);

    // Ek TAŞIMA-ONLY: içerik burada tutulmaz, yalnız nodemailer'a devredilir.
    const attachments = dto.attachments?.length
      ? dto.attachments.map((a) => ({
          filename: a.filename,
          content: a.content,
          ...(a.contentType ? { contentType: a.contentType } : {}),
        }))
      : undefined;

    // Kalıcı yüzeye yalnız ek KİMLİĞİ düşer (dosya adı/tipi) — Buffer ASLA yazılmaz.
    const metadata = {
      ...(dto.templateId ? { templateId: dto.templateId } : {}),
      ...(attachments
        ? { attachments: attachments.map((a) => ({ filename: a.filename, contentType: a.contentType ?? null })) }
        : {}),
    };

    // Kayıt: reuse (claim satırı) VEYA yeni oluştur (geriye-uyumlu doğrudan çağıranlar; call-shape korunur).
    const notification: { id: string } = claimRowId
      ? { id: claimRowId }
      : await this.prisma.clientNotification.create({
          data: {
            tenantId,
            clientId: dto.clientId,
            caseId: dto.caseId,
            channel: "EMAIL",
            type: dto.type,
            subject: dto.persistedSubject ?? dto.subject,
            body: safePersistedBody,
            status: "PENDING",
            sentById: userId,
            metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
            dedupeKey: dto.dedupeKey,
          },
        });

    // Recheck after asynchronous preparation. SMTP runs outside the transaction.
    await this.assertBeforeCarrier(tenantId, dto.clientId, notification.id, dto.assertStatementDelivery);

    // Provider gönderimi
    const fromName = smtpSettings.smtpFromName || "Hukuk Bürosu";
    const fromEmail = smtpSettings.smtpFromEmail || smtpSettings.smtpUser;
    try {
      await transporter.sendMail(withBoundedAddresses({
        from: `"${fromName}" <${fromEmail}>`,
        to: recipientEmail,
        subject: dto.subject,
        ...(attachments ? { attachments } : {}),
        html: safeHtmlBody,
      }));
    } catch (error: any) {
      // OWNER SAFETY: provider çağrısı BAŞLADIKTAN sonra outcome sınıflandırması (K-EK-21).
      // FAILED yalnız iletinin KESİN gönderilmediği kanıtlıysa: kalıcı ret ya da ileti verilmeden önceki geçici hata
      // (bağlantı / karşılama zaman aşımı, bağlantı reddi, 4xx). Diğer her şey (ileti verildikten sonra yanıt yok,
      // kanıtsız hata) = SONUÇ BELİRSİZ → PENDING KALIR (güvenli varsayılan; FAILED VARSAYILMAZ). Belirsizde teslim
      // olmuş olabilir → kör resend duplicate riski.
      const safeError = this.sanitizeProviderError(error?.message);
      const failure = delivery.classify(error);
      if (failure === "TEMPORARY") {
        await this.prisma.clientNotification.update({
          where: { id: notification.id },
          data: { status: "FAILED", errorMessage: SMTP_TEMPORARILY_UNAVAILABLE_REASON },
        });
        this.logger.warn(`E-posta gönderilmedi; e-posta sunucusu geçici olarak kullanılamıyor: notif=${notification.id}`);
        throw new ServiceUnavailableException(EMAIL_TEMPORARILY_UNAVAILABLE);
      }
      if (failure === "REJECTED") {
        await this.prisma.clientNotification.update({
          where: { id: notification.id },
          data: { status: "FAILED", errorMessage: safeError },
        });
        this.logger.error(`E-posta kesin reddedildi (SMTP ${error?.responseCode ?? error?.code}): ${safeError}`);
        throw new BadRequestException(`E-posta gönderilemedi (kesin red)`);
      }
      // Belirsiz sonuç → PENDING kalır (FAILED yapılmaz), delivery-uncertain. Raw error kullanıcıya çıkmaz.
      this.logger.error(
        `E-posta gönderim sonucu BELİRSİZ — kayıt PENDING kalıyor (manuel reconciliation): notif=${notification.id}`,
      );
      throw new BadRequestException("E-posta gönderim sonucu belirsiz — teslim doğrulanamadı (manuel reconciliation gerekir)");
    }

    // Provider KABUL ETTİ. Inv-4 (owner düzeltmesi): SENT damgası AYRI ve ZORUNLU kanıttır.
    // Damga başarısızsa KALICI KANIT YOKTUR → sonuç `sent` DÖNEMEZ; sanitize `failed` throw edilir.
    // Kayıt PENDING KALIR (FAILED'a çevrilmez — mail gitmiş olabilir) → normal dispatch tekrar
    // gönderemez (EXISTING_PENDING skip). Belirsizlik manuel reconciliation ister; kör resend yok.
    try {
      await this.prisma.clientNotification.update({
        where: { id: notification.id },
        data: { status: "SENT", sentAt: new Date() },
      });
    } catch (markError: any) {
      this.logger.error(
        `SENT damgası yazılamadı; kalıcı kanıt yok, kayıt PENDING kalıyor (manuel reconciliation): notif=${notification.id}`,
      );
      throw new BadRequestException(
        "E-posta gönderim sonucu kalıcılaştırılamadı — sonuç belirsiz (manuel reconciliation gerekir)",
      );
    }

    this.logger.log(`E-posta gönderildi: ${maskEmail(recipientEmail)}`);
    return { success: true, notificationId: notification.id, recipient: recipientEmail };
  }

  /**
   * G4 (C1-B05-A) — ATOMİK + KALICI CLAIM. Provider çağrısından ÖNCE, migration OLMADAN.
   * Advisory xact-lock (Inv-3: hashtextextended(tenant|sep|dedupeKey)) altında dedupeKey için
   * mevcut kayıt kontrolü + yoksa PENDING claim satırı create. Lock xact-scoped → COMMIT'te
   * bırakılır; provider ağ çağrısı bu tx'in DIŞINDA yapılır. İki concurrent çağrıdan yalnız biri
   * ACQUIRED alır; diğeri EXISTING_PENDING görür (Inv-1: SENT/PENDING/FAILED üçü de EXISTING —
   * normal dispatch FAILED'ı da retry etmez, retry yalnız resend yolundan force ile).
   * `retryNeverSent` (yalnız tebrik): taşıyıcıya hiç verilmeden reddedilmiş FAILED satır aynı kilit altında yeniden alınır.
   * Taşıyıcıya ulaşmış ya da ulaşmış olabilecek satır (SENT, PENDING, başka nedenli FAILED) hiçbir zaman yeniden alınmaz.
   * Callers: NotificationDispatcherService.dispatch (default EMAIL), GreetingService.sendGreeting (EMAIL/SMS).
   */
  async claimNotificationSlot(
    tenantId: string,
    userId: string,
    dto: SendEmailDto,
    channel: 'EMAIL' | 'SMS' = 'EMAIL',
    retryNeverSent = false,
  ): Promise<NotificationClaimResult> {
    if (!dto.dedupeKey) {
      throw new BadRequestException("claimNotificationSlot: dedupeKey zorunlu");
    }
    const lockKeyText = `client-notification-dispatch|${tenantId}|${dto.dedupeKey}`;
    const safePersistedBody = channel === 'EMAIL' ? sanitizeNotificationHtml(dto.persistedBody ?? dto.body) : (dto.persistedBody ?? dto.body);
    const metadata = dto.templateId ? { templateId: dto.templateId } : undefined;

    return this.prisma.$transaction(async (tx) => {
      await dto.assertStatementDelivery?.(tx);
      // Inv-3: deterministic advisory xact lock (tenant + domain-separator + dedupeKey)
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKeyText}, 0))`;

      const existing = await tx.clientNotification.findFirst({
        where: { tenantId, dedupeKey: dto.dedupeKey },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, clientId: true, channel: true },
      });
      if (existing) {
        if (existing.clientId !== dto.clientId || existing.channel !== channel) {
          throw new BadRequestException('Notification claim scope mismatch');
        }
        if (existing.status === "SENT") return { kind: "EXISTING_SENT", notificationId: existing.id };
        if (existing.status === "PENDING") return { kind: "EXISTING_PENDING", notificationId: existing.id };
        if (retryNeverSent) {
          const reclaimed = await tx.clientNotification.updateMany({
            where: { id: existing.id, tenantId, status: 'FAILED', sentAt: null, deliveredAt: null, errorMessage: { in: [...NEVER_REACHED_CARRIER_REASONS] } },
            data: { status: 'PENDING', errorMessage: null, subject: dto.persistedSubject ?? dto.subject, body: safePersistedBody },
          });
          if (reclaimed.count === 1) return { kind: 'ACQUIRED', notificationId: existing.id };
        }
        // FAILED (veya diğer terminal): normal dispatch RETRY ETMEZ (Inv-1).
        return { kind: "EXISTING_FAILED", notificationId: existing.id };
      }

      const row = await tx.clientNotification.create({
        data: {
          tenantId,
          clientId: dto.clientId,
          caseId: dto.caseId,
          channel,
          type: dto.type,
          subject: dto.persistedSubject ?? dto.subject,
          body: safePersistedBody,
          status: "PENDING",
          sentById: userId,
          metadata,
          dedupeKey: dto.dedupeKey,
        },
        select: { id: true },
      });
      return { kind: "ACQUIRED", notificationId: row.id };
    });
  }

  /**
   * G4 resend (owner düzeltme-2) — resend/force YENİ satır oluşturmaz ve kilitsiz göndermez.
   * Aynı advisory lock (Inv-3) altında dedupeKey için mevcut kayıt: PENDING→RED, SENT→RED,
   * FAILED→atomik FAILED→PENDING reclaim (aynı satır) → provider'a reuse ile gider. Kayıt yoksa NO_RECORD.
   */
  async reclaimFailedNotificationSlot(
    tenantId: string,
    _userId: string,
    dto: SendEmailDto,
  ): Promise<NotificationReclaimResult> {
    if (!dto.dedupeKey) {
      throw new BadRequestException("reclaimFailedNotificationSlot: dedupeKey zorunlu");
    }
    const lockKeyText = `client-notification-dispatch|${tenantId}|${dto.dedupeKey}`;
    const safePersistedBody = sanitizeNotificationHtml(dto.persistedBody ?? dto.body);

    return this.prisma.$transaction(async (tx) => {
      await dto.assertStatementDelivery?.(tx);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKeyText}, 0))`;

      // A monthly resend can only reuse the exact attempt reserved before rendering.
      if (dto.dedupeKey!.startsWith('STATEMENT_MONTHLY:ClientStatement:')) {
        const proof = await tx.clientNotification.findMany({
          where: { tenantId, dedupeKey: dto.dedupeKey }, take: 2, select: { id: true },
        });
        if (proof.length !== 1 || !dto.retryNotificationId || proof[0].id !== dto.retryNotificationId ||
          dto.type !== 'STATEMENT_READY' || dto.caseId != null) return { kind: 'NO_RECORD' };
        const changed = await tx.clientNotification.updateMany({
          where: { id: dto.retryNotificationId, tenantId, clientId: dto.clientId, dedupeKey: dto.dedupeKey,
            caseId: null, type: 'STATEMENT_READY', channel: 'EMAIL', status: 'FAILED', sentAt: null, deliveredAt: null },
          data: { status: 'PENDING', errorMessage: null, subject: dto.persistedSubject ?? dto.subject, body: safePersistedBody },
        });
        if (changed.count !== 1) return { kind: 'NO_RECORD' };
        return { kind: 'RECLAIMED', notificationId: dto.retryNotificationId };
      }

      const existing = await tx.clientNotification.findFirst({
        where: { tenantId, dedupeKey: dto.dedupeKey },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true },
      });
      if (!existing) return { kind: "NO_RECORD" };
      if (existing.status === "SENT") return { kind: "EXISTING_SENT", notificationId: existing.id };
      if (existing.status === "PENDING") return { kind: "EXISTING_PENDING", notificationId: existing.id };

      // FAILED → atomik FAILED→PENDING reclaim (AYNI satır; yeni satır YOK). errorMessage temizlenir,
      // güncel render (subject/body) yazılır; reuse re-verify (Inv-2) bu PENDING satırı doğrular.
      await tx.clientNotification.update({
        where: { id: existing.id },
        data: {
          status: "PENDING",
          errorMessage: null,
          subject: dto.persistedSubject ?? dto.subject,
          body: safePersistedBody,
        },
      });
      return { kind: "RECLAIMED", notificationId: existing.id };
    });
  }

  /**
   * C1-B05-B — QUEUED delivery-intent'i FİNANSAL POSTING TX'İ İÇİNDE kalıcılaştırır (owner outcome-4).
   * Render YAPMAZ (şablon hatası finansal tx'i bozamaz); token'lar metadata'da taşınır. Provider'a
   * dokunmaz. Aynı dedupeKey için mevcut satır varsa yeni satır AÇMAZ (idempotent replay).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseBalanceService.postExpenseActual() → typed EXPENSE_ACTUAL posting tx'i (aynı transaction)
   * - NotificationDispatcherService.dispatch() → avukat onayı bekleyen ödeme bildirimi ve müvekkil onayı iletisi (S34-A)
   * </remarks>
   */
  async enqueueEmailIntentInTransaction(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
    params: EnqueueEmailIntentParams,
  ): Promise<{ notificationId: string; created: boolean }> {
    if (!params.dedupeKey) {
      throw new BadRequestException("enqueueEmailIntentInTransaction: dedupeKey zorunlu");
    }
    const existing = await tx.clientNotification.findFirst({
      where: { tenantId, dedupeKey: params.dedupeKey },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (existing) {
      return { notificationId: existing.id, created: false };
    }
    const row = await tx.clientNotification.create({
      data: {
        tenantId,
        clientId: params.clientId,
        caseId: params.caseId,
        channel: "EMAIL",
        type: params.type,
        // Nötr placeholder — PII/render İÇERMEZ; gerçek içerik claim anında render edilip yazılır.
        subject: "Bildirim kuyruğa alındı",
        body: params.type === "PAYMENT_INFO" ? "Ödeme bildirimi avukat onayı bekliyor (henüz gönderilmedi)."
          : params.type === CLIENT_APPROVAL_MESSAGE_TYPE ? "Müvekkil onayı iletisi avukat onayı bekliyor (henüz gönderilmedi)."
          : "Gerçekleşen masraf bildirimi kuyruğa alındı (henüz gönderilmedi).",
        status: "QUEUED",
        sentById: userId,
        metadata: { intent: "EMAIL_TEMPLATE", templateCode: params.templateCode, tokens: params.tokens, ...(params.manualSendOnly ? { manualSendOnly: true } : {}) },
        dedupeKey: params.dedupeKey,
      },
      select: { id: true },
    });
    return { notificationId: row.id, created: true };
  }

  /**
   * C1-B05-B — atomik QUEUED→PENDING claim (advisory lock altında; commit sonrası provider).
   * YALNIZ QUEUED satır claim edilebilir; PENDING/SENT/FAILED DOKUNULMAZ (PENDING otomatik
   * yeniden gönderilmez — owner crash kuralı). Render edilmiş içerik claim ile birlikte yazılır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - NotificationDispatcherService.dispatchQueuedIntent() → render sonrası atomik claim
   * </remarks>
   */
  async claimQueuedNotificationSlot(
    tenantId: string,
    notificationId: string,
    rendered: { subject: string; body: string },
  ): Promise<QueuedNotificationClaimResult> {
    // dedupeKey immutable — lock anahtarı için önce okunur; status kararı LOCK ALTINDA verilir.
    const row = await this.prisma.clientNotification.findFirst({
      where: { id: notificationId, tenantId },
      select: { id: true, dedupeKey: true },
    });
    if (!row || !row.dedupeKey) return { kind: "NOT_FOUND" };
    const lockKeyText = `client-notification-dispatch|${tenantId}|${row.dedupeKey}`;
    const safeBody = sanitizeNotificationHtml(rendered.body);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKeyText}, 0))`;
      const current = await tx.clientNotification.findFirst({
        where: { id: notificationId, tenantId },
        select: { id: true, status: true },
      });
      if (!current) return { kind: "NOT_FOUND" };
      if (current.status !== "QUEUED") {
        return { kind: "NOT_QUEUED", notificationId: current.id, status: current.status };
      }
      await tx.clientNotification.update({
        where: { id: current.id },
        data: { status: "PENDING", subject: rendered.subject, body: safeBody },
      });
      return { kind: "CLAIMED", notificationId: current.id };
    });
  }

  /**
   * Callers: ClientNotificationController.sendSms, testSend, GreetingService.sendGreeting.
   * The fourth argument is server-only claim context, never read from an HTTP DTO.
   */
  async sendSms(tenantId: string, userId: string, dto: SendSmsDto, claim?: { notificationId: string; dedupeKey: string }) {
    if (dto.type === 'MASRAF_ISTEK') throw new ForbiddenException({ code: 'EXPENSE_SEND_DOMAIN_REQUIRED' });
    if (claim) {
      const row = await this.prisma.clientNotification.findFirst({
        where: { id: claim.notificationId, tenantId, clientId: dto.clientId, dedupeKey: claim.dedupeKey, channel: 'SMS', status: 'PENDING' },
        select: { id: true },
      });
      if (!row) throw new BadRequestException('SMS claim doğrulaması başarısız; gönderim iptal edildi');
    }
    const markClaimFailed = async (reason: string) => {
      if (claim) await this.prisma.clientNotification.updateMany({
        where: { id: claim.notificationId, tenantId, status: 'PENDING' },
        data: { status: 'FAILED', errorMessage: reason },
      });
    };
    if (isOutboundMessagingDisabled()) {
      await markClaimFailed(OUTBOUND_DISABLED_REASON);
      throw new ServiceUnavailableException(OUTBOUND_MESSAGING_DISABLED);
    }
    const client = await this.prisma.client.findFirst({
      where: { id: dto.clientId, tenantId },
      include: { contacts: true },
    });

    if (!client) {
      await markClaimFailed('client-not-found');
      throw new BadRequestException("Müvekkil bulunamadı");
    }
    if (client.isActive === false) {
      await markClaimFailed(CLIENT_INACTIVE_REASON);
      throw new BadRequestException(CLIENT_INACTIVE);
    }

    // Telefon numarasını bul
    const phoneContact = client.contacts?.find(
      (c) => c.type === "MOBILE" && c.isPrimary
    ) || client.contacts?.find((c) => c.type === "MOBILE");
    
    let recipientPhone = phoneContact?.value || client.phone;

    if (!recipientPhone) {
      await markClaimFailed('recipient-missing');
      throw new BadRequestException("Müvekkilin telefon numarası bulunamadı");
    }

    // Telefon numarasını formatla (90 ile başlamalı)
    recipientPhone = this.formatPhoneNumber(recipientPhone);

    // SMS ayarlarını al
    const smsSettings = await this.officeService.getFullSmsSettings(tenantId);

    if (!smsSettings.smsProvider || !smsSettings.smsApiKey) {
      await markClaimFailed('sms-not-configured');
      throw new BadRequestException(
        "SMS ayarları yapılandırılmamış. Lütfen Büro Ayarları > SMS bölümünden ayarları yapın."
      );
    }

    // Bildirim kaydı oluştur
    const notification = claim ? { id: claim.notificationId } : await this.prisma.clientNotification.create({
      data: {
        tenantId,
        clientId: dto.clientId,
        caseId: dto.caseId,
        channel: "SMS",
        type: dto.type,
        body: dto.body,
        status: "PENDING",
        sentById: userId,
      },
    });

    await this.assertBeforeCarrier(tenantId, dto.clientId, notification.id);

    try {
      let result;
      
      const smsConfig = {
        smsApiKey: smsSettings.smsApiKey || "",
        smsApiSecret: smsSettings.smsApiSecret || "",
        smsSender: smsSettings.smsSender || "",
      };

      if (smsSettings.smsProvider === "NETGSM") {
        result = await this.sendNetGsmSms(smsConfig, recipientPhone, dto.body);
      } else if (smsSettings.smsProvider === "ILETI_MERKEZI") {
        result = await this.sendIletiMerkeziSms(smsConfig, recipientPhone, dto.body);
      } else {
        throw new BadRequestException(`Desteklenmeyen SMS sağlayıcı: ${smsSettings.smsProvider}`);
      }

      // Başarılı - durumu güncelle
      await this.prisma.clientNotification.update({
        where: { id: notification.id },
        data: {
          status: "SENT",
          sentAt: new Date(),
          metadata: { smsResult: result },
        },
      });

      this.logger.log(`SMS gönderildi: ${maskPhone(recipientPhone)}`);

      return {
        success: true,
        notificationId: notification.id,
        recipient: recipientPhone,
      };
    } catch (error: any) {
      const safeError = this.sanitizeProviderError(error?.message);
      if (claim) {
        // The provider may have accepted before a timeout or failed SENT write. No blind retry.
        await this.prisma.clientNotification.updateMany({
          where: { id: notification.id, tenantId, status: 'PENDING' },
          data: { errorMessage: safeError },
        });
        this.logger.error('SMS gönderim sonucu belirsiz; claim PENDING kalıyor (manuel reconciliation)');
        throw new BadRequestException('SMS gönderim sonucu doğrulanamadı; otomatik yeniden gönderilmedi');
      }
      // Hata - durumu güncelle
      await this.prisma.clientNotification.update({
        where: { id: notification.id },
        data: {
          status: "FAILED",
          errorMessage: safeError,
        },
      });

      this.logger.error(`SMS gönderilemedi: ${safeError}`);
      throw new BadRequestException(`SMS gönderilemedi: ${safeError}`);
    }
  }

  // Telefon numarasını formatla
  private formatPhoneNumber(phone: string): string {
    // Boşlukları ve özel karakterleri temizle
    let cleaned = phone.replace(/[\s\-\(\)\.]/g, "");
    
    // +90 ile başlıyorsa + işaretini kaldır
    if (cleaned.startsWith("+")) {
      cleaned = cleaned.substring(1);
    }
    
    // 0 ile başlıyorsa 90 ekle
    if (cleaned.startsWith("0")) {
      cleaned = "90" + cleaned.substring(1);
    }
    
    // 5 ile başlıyorsa (sadece numara) 90 ekle
    if (cleaned.startsWith("5") && cleaned.length === 10) {
      cleaned = "90" + cleaned;
    }
    
    return cleaned;
  }

  // NetGSM API ile SMS gönder
  private async sendNetGsmSms(
    settings: { smsApiKey: string; smsApiSecret: string; smsSender: string },
    phone: string,
    message: string
  ): Promise<any> {
    const url = "https://api.netgsm.com.tr/sms/send/get";
    
    const params = new URLSearchParams({
      usercode: settings.smsApiKey,
      password: settings.smsApiSecret,
      gsmno: phone,
      message: message,
      msgheader: settings.smsSender || "HUKUKBURO",
      filter: "0",
    });

    const response = await fetchWithTimeout(`${url}?${params.toString()}`, undefined, 10_000);
    const result = await response.text();

    // NetGSM yanıt kodları
    // 00: Başarılı, 20: Mesaj metni boş, 30: Geçersiz kullanıcı, vb.
    const code = result.split(" ")[0];
    
    if (code !== "00" && !result.startsWith("00")) {
      const errorMessages: Record<string, string> = {
        "20": "Mesaj metni boş",
        "30": "Geçersiz kullanıcı adı veya şifre",
        "40": "Gönderen adı sistemde tanımlı değil",
        "50": "Abone hesabı aktif değil",
        "51": "Abone hesabı aktif değil",
        "70": "Hatalı sorgulama",
        "80": "Gönderim tarihi hatalı",
        "85": "Mükerrer gönderim",
      };
      throw new Error(errorMessages[code] || `NetGSM hatası: ${result}`);
    }

    return { provider: "NETGSM", response: result };
  }

  // İleti Merkezi API ile SMS gönder
  private async sendIletiMerkeziSms(
    settings: { smsApiKey: string; smsApiSecret: string; smsSender: string },
    phone: string,
    message: string
  ): Promise<any> {
    const url = "https://api.iletimerkezi.com/v1/send-sms/get";
    
    const params = new URLSearchParams({
      username: settings.smsApiKey,
      password: settings.smsApiSecret,
      text: message,
      receipents: phone,
      sender: settings.smsSender || "HUKUKBURO",
    });

    const response = await fetchWithTimeout(`${url}?${params.toString()}`, undefined, 10_000);
    const result = await response.text();

    // Basit hata kontrolü
    if (result.includes("error") || result.includes("Error")) {
      throw new Error(`İleti Merkezi hatası: ${result}`);
    }

    return { provider: "ILETI_MERKEZI", response: result };
  }

  // SMS bağlantı testi
  /**
   * SMS sağlayıcı bağlantısını GERÇEKTEN doğrular — bakiye/kredi ucunu çağırır, SMS GÖNDERMEZ.
   * Sahte "başarılı" dönmez:
   *  - NETGSM / ILETI_MERKEZI → bakiye ucu ile kimlik+bağlantı doğrulanır (status "verified"),
   *    kimlik reddi/ağ hatası → "error".
   *  - Desteklenmeyen sağlayıcı → "unverified" (ayar kayıtlı ama gerçek test yapılamadı; YEŞİL DEĞİL).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientNotificationController.testSmsConnection() → POST /client-notifications/test-sms
   *   (Büro Ayarları > SMS > "Test" butonu; office/page.tsx handleTestSms)
   * </remarks>
   */
  async testSmsConnection(tenantId: string): Promise<SmsTestResult> {
    const smsSettings = await this.officeService.getFullSmsSettings(tenantId);

    if (!smsSettings.smsProvider || !smsSettings.smsApiKey) {
      throw new BadRequestException("SMS ayarları yapılandırılmamış");
    }

    const provider = smsSettings.smsProvider;
    const apiKey = smsSettings.smsApiKey || "";
    const apiSecret = smsSettings.smsApiSecret || "";

    try {
      if (provider === "NETGSM") {
        const params = new URLSearchParams({ usercode: apiKey, password: apiSecret });
        const res = await fetchWithTimeout(
          `https://api.netgsm.com.tr/balance/list/get?${params.toString()}`,
          undefined,
          10_000
        );
        const parsed = parseNetGsmBalance(await res.text());
        if (parsed.ok) {
          return {
            status: "verified",
            provider,
            balance: parsed.balance,
            message: `NetGSM bağlantısı doğrulandı${parsed.balance ? ` (kalan kredi: ${parsed.balance})` : ""}`,
          };
        }
        return {
          status: parsed.definite ? "error" : "unverified",
          provider,
          message: parsed.definite
            ? `NetGSM doğrulanamadı: ${parsed.error}`
            : `NetGSM bağlantısı doğrulanamadı (yanıt anlaşılamadı): ${parsed.error}`,
        };
      }

      if (provider === "ILETI_MERKEZI") {
        const params = new URLSearchParams({ username: apiKey, password: apiSecret });
        const res = await fetchWithTimeout(
          `https://api.iletimerkezi.com/v1/get-balance/get?${params.toString()}`,
          undefined,
          10_000
        );
        const parsed = parseIletiMerkeziBalance(await res.text());
        if (parsed.ok) {
          return {
            status: "verified",
            provider,
            balance: parsed.balance,
            message: `İleti Merkezi bağlantısı doğrulandı${parsed.balance ? ` (kalan kredi: ${parsed.balance})` : ""}`,
          };
        }
        return {
          status: parsed.definite ? "error" : "unverified",
          provider,
          message: parsed.definite
            ? `İleti Merkezi doğrulanamadı: ${parsed.error}`
            : `İleti Merkezi bağlantısı doğrulanamadı (yanıt anlaşılamadı): ${parsed.error}`,
        };
      }

      // Desteklenmeyen sağlayıcı: gerçek test yapılamıyor → sahte başarı DÖNME
      return {
        status: "unverified",
        provider,
        message: `Ayarlar kayıtlı ancak "${provider}" için gerçek SMS bağlantı testi desteklenmiyor (bağlantı test edilmedi).`,
      };
    } catch (e: any) {
      return {
        status: "error",
        provider,
        message: `SMS sağlayıcısına bağlanılamadı: ${e.message}`,
      };
    }
  }

  // E-posta şablonlarını getir. R06 / S29: iki genel bildirimin metni gönderilecek hâliyle döner; kişi / dosya alanı taşıyan
  // büro şablonu `unavailableReason` ile işaretlenir ve ekranda seçilemez. Kayıt değişmez.
  async getEmailTemplates(tenantId: string, category?: string) {
    const templates = await this.prisma.messageTemplate.findMany({
      where: {
        tenantId,
        isActive: true,
        ...(category ? { category: category as any } : {}),
      },
      orderBy: { name: "asc" },
    });
    return templates.map((template) => {
      try {
        return financeSafeTemplate(template.code, template.category, fieldFreeTemplate(template.code, template));
      } catch {
        return { ...template, unavailableReason: TEMPLATE_FIELDS_NOT_ALLOWED_MESSAGE };
      }
    });
  }

  // E-posta şablonu oluştur
  async createEmailTemplate(
    tenantId: string,
    data: {
      name: string;
      code: string;
      category: string;
      subject: string;
      body: string;
      isDefault?: boolean;
    }
  ) {
    fieldFreeTemplate(data.code, data);
    return this.prisma.messageTemplate.create({
      data: {
        tenantId,
        code: data.code,
        name: data.name,
        category: data.category as any,
        channel: 'EMAIL',
        subject: data.subject,
        body: data.body,
        isActive: true,
        isSystem: false,
      },
    });
  }

  // E-posta şablonu güncelle
  // CLIENT-SEC-H2B: atomik tenant-scoped update. `updateMany({id,tenantId})` + count===0 kontrolü
  // ile cross-tenant ve nonexistent template AYNI güvenli sonucu üretir (varlık ifşası yok);
  // read-then-write TOCTOU'suna dönülmez (bkz. office-approval.service.ts'in aynı deseni).
  //
  // F07 R03 PR-7 — sistem şablonu politikası `MessageTemplateService.update` ile AYNIDIR: sistem
  // şablonunda yalnız konu ve gövde yazılır; ad ve etkinlik sessizce düşer (pasifleştirilemez /
  // yeniden adlandırılamaz). Ayrım yine atomik ve büro kapsamlıdır: iki koşullu `updateMany`
  // (`isSystem` hiçbir güncelleme yolunda yazılmaz, bu yüzden iki adım arasında yarış yoktur).
  //
  // Çağrıldığı yerler:
  // - ClientNotificationController.updateEmailTemplate() → PUT /client-notifications/templates/:id
  async updateEmailTemplate(
    tenantId: string,
    templateId: string,
    data: {
      name?: string;
      subject?: string;
      body?: string;
      isActive?: boolean;
      isDefault?: boolean;
    }
  ) {
    // R06 / S29: metin değişiyorsa büro kapsamlı satırla birleşen sonuç denetlenir. Satır bu büroda yoksa aşağıdaki koşullu
    // güncellemeler 0 satır bulur ve var olmayanla aynı 404 döner.
    if (data.subject !== undefined || data.body !== undefined) {
      const existing = await this.prisma.messageTemplate.findFirst({
        where: { id: templateId, tenantId },
        select: { code: true, subject: true, body: true },
      });
      if (existing) assertFieldFreeUpdate(existing, data);
    }
    let result = await this.prisma.messageTemplate.updateMany({
      where: { id: templateId, tenantId, isSystem: false },
      data: {
        name: data.name,
        subject: data.subject,
        body: data.body,
        isActive: data.isActive,
      },
    });
    if (result.count === 0) {
      const systemWhere = { id: templateId, tenantId, isSystem: true };
      // Prisma, yazılacak alanı olmayan updateMany için 0 döndürür (gerçek PostgreSQL'de ölçüldü).
      // İstek yalnız düşen alanları taşıyorsa (ör. `{ isActive: false }`) satır YAZILMAZ; varlığı
      // aynı büro kapsamıyla sayılır ve mevcut satır döndürülür (birinci yazım yoluyla aynı sonuç).
      result = data.subject !== undefined || data.body !== undefined
        ? await this.prisma.messageTemplate.updateMany({ where: systemWhere, data: { subject: data.subject, body: data.body } })
        : { count: await this.prisma.messageTemplate.count({ where: systemWhere }) };
    }
    if (result.count === 0) {
      throw new NotFoundException("Şablon bulunamadı");
    }
    // updateMany güncellenmiş satırı döndürmez; response-contract'ı korumak için aynı
    // tenant-scope ile yeniden okunur (yukarıdaki updateMany zaten bu tenant'a ait olduğunu
    // kanıtladığından bu okuma güvenlidir).
    return this.prisma.messageTemplate.findFirst({ where: { id: templateId, tenantId } });
  }

  // SMTP bağlantı testi
  async testSmtpConnection(tenantId: string) {
    const smtpSettings = await this.officeService.getFullSmtpSettings(tenantId);

    if (!smtpSettings.smtpHost || !smtpSettings.smtpUser) {
      throw new BadRequestException("SMTP ayarları yapılandırılmamış");
    }

    const transporter = this.openSmtp(smtpSettings, new SmtpDelivery());

    try {
      await transporter.verify();
      return { success: true, message: "SMTP bağlantısı başarılı" };
    } catch (error: any) {
      throw new BadRequestException(`SMTP bağlantı hatası: ${error.message}`);
    }
  }

  // Toplu e-posta gönder
  async sendBulkEmail(
    tenantId: string,
    userId: string,
    data: {
      recipients: string[];
      subject: string;
      message: string;
      type: "clients" | "debtors";
    }
  ) {
    const { recipients, subject, message, type } = data;
    
    if (!recipients || recipients.length === 0) {
      throw new BadRequestException("En az bir alıcı seçilmelidir");
    }
    if (isOutboundMessagingDisabled()) throw new ServiceUnavailableException(OUTBOUND_MESSAGING_DISABLED);

    // SMTP ayarlarını al
    const smtpSettings = await this.officeService.getFullSmtpSettings(tenantId);
    if (!smtpSettings.smtpHost || !smtpSettings.smtpUser) {
      throw new BadRequestException("SMTP ayarları yapılandırılmamış");
    }

    // Alıcıları getir
    let recipientList: { id: string; email: string | null; name: string }[] = [];
    // F09 K20: pasif müvekkile gönderilmez; sessizce düşürülmez, nedeniyle birlikte "başarısız" sayılır.
    let inactiveRecipients: string[] = [];
    
    if (type === "clients") {
      const clients = await this.prisma.client.findMany({
        where: { id: { in: recipients }, tenantId },
        select: { id: true, email: true, displayName: true, isActive: true },
      });
      inactiveRecipients = clients.filter(c => c.isActive === false).map(c => c.email || c.displayName || "Müvekkil");
      recipientList = clients.filter(c => c.isActive !== false)
        .map(c => ({ id: c.id, email: c.email, name: c.displayName || "Müvekkil" }));
    } else {
      const debtors = await this.prisma.debtor.findMany({
        where: { id: { in: recipients }, tenantId },
        select: { id: true, email: true, name: true },
      });
      recipientList = debtors.map(d => ({ id: d.id, email: d.email, name: d.name }));
    }

    // E-posta adresi olanları filtrele
    const validRecipients = recipientList.filter(r => r.email);
    
    if (validRecipients.length === 0 && inactiveRecipients.length === 0) {
      throw new BadRequestException("Seçilen alıcıların hiçbirinde e-posta adresi yok");
    }

    // Her alıcıya e-posta gönder
    const results = {
      sent: 0,
      failed: inactiveRecipients.length,
      errors: inactiveRecipients.map(recipient => `${recipient}: ${CLIENT_INACTIVE.message}`),
      rejectedInactive: inactiveRecipients.length,
    };
    
    for (const recipient of validRecipients) {
      // Gönderim uzun sürebilir: sıradayken pasifleşen müvekkil, kendi gönderiminden hemen önce yeniden denetlenir.
      // Durumu okunamayan ya da kaydı artık olmayan müvekkile gönderilmez; öbür alıcılar ve önceki sonuçlar etkilenmez.
      if (type === "clients") {
        const [current] = await this.prisma.client
          .findMany({ where: { id: recipient.id, tenantId }, select: { isActive: true } }).catch(() => []);
        if (!current || current.isActive === false) {
          results.failed++;
          if (current) results.rejectedInactive++;
          results.errors.push(`${recipient.email}: ${current ? CLIENT_INACTIVE.message : BULK_CLIENT_STATE_UNREADABLE_MESSAGE}`);
          continue;
        }
      }
      const delivery = new SmtpDelivery();
      let accepted = false;
      try {
        await this.openSmtp(smtpSettings, delivery).sendMail(withBoundedAddresses({
          from: smtpSettings.smtpFromEmail || smtpSettings.smtpUser,
          to: recipient.email!,
          subject: subject,
          text: `Sayın ${recipient.name},\n\n${message}`,
        }));
        accepted = true;

        // Bildirim kaydı oluştur
        if (type === "clients") {
          await this.prisma.clientNotification.create({
            data: {
              tenantId,
              clientId: recipient.id,
              type: "BULK_EMAIL",
              channel: "EMAIL",
              subject,
              body: message,
              status: "SENT",
              sentAt: new Date(),
              sentById: userId,
            },
          });
        }

        results.sent++;
      } catch (error: any) {
        results.failed++;
        const failure = accepted ? "UNCERTAIN" : delivery.classify(error);
        results.errors.push(`${recipient.email}: ${
          failure === "TEMPORARY" ? EMAIL_TEMPORARILY_UNAVAILABLE.message
            : failure === "UNCERTAIN" ? BULK_DELIVERY_UNCERTAIN_MESSAGE
              : error.message}`);
      }
    }

    return {
      success: true,
      message: `${results.sent} e-posta gönderildi, ${results.failed} başarısız${
        results.rejectedInactive ? ` (${results.rejectedInactive} pasif müvekkile gönderilmedi)` : ""}`,
      details: results,
    };
  }
}
