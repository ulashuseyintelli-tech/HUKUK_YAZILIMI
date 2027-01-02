import { currentRecipientOffice, activeRecipientWhere, filterFrozenRecipients, OfficeWorkPoolReader, WorkPoolReadError } from '../office/work-pool/office-work-pool-reader.service';
import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { maskEmail } from "../../common/pii-mask.util";
import { DispatchResult, TenantNotifier } from "../escalation/tenant-notifier.service";
import { isOutboundMessagingDisabled } from "../notification/outbound-messaging-switch";
// C15 PR-4A: scope'suz (cron / cross-tenant) dal QUERY-LEVEL olarak ACTIVE tenant'a daraltılır;
// tenant-scoped manuel dal DEĞİŞMEZ.
import { ACTIVE_TENANT_WHERE } from "../tenant/tenant-lifecycle";

type RecipientSource = "PRIMARY_ATTORNEY" | "POA_ATTORNEY" | "ESCALATION_MANAGER" | "ADMIN_FALLBACK" | "OFFICE_OVERRIDE";
type DeliveryStatus = "PENDING" | "SENT" | "FAILED";

/** ACT-07: büro-geneli POA expiry ayarı (Office tablosundan okunur; kayıt yoksa DEFAULT_* uygulanır). */
interface OfficePoaExpirySettings {
  enabled: boolean;
  thresholdDays: number;
}

interface PoaRecipient {
  lawyerId?: string;
  userId: string | null;
  dedupeIdentity: string;
  email: string;
  source: RecipientSource;
  displayName: string;
}

interface ClaimResult {
  row: any;
  action: "CLAIMED" | "SKIPPED";
  reason?: string;
}

interface LawyerRecipientRow {
  id: string;
  tenantId: string;
  name: string | null;
  surname: string | null;
  email: string | null;
  isActive: boolean;
  userId: string | null;
  user?: { id: string; tenantId: string; isActive: boolean; email: string | null } | null;
}

interface AdminRecipientRow {
  id: string;
  tenantId: string;
  email: string | null;
  name: string | null;
  surname: string | null;
  isActive: boolean;
}

export interface PoaExpiryDeliveryRunResult {
  scanned: number;
  recipients: number;
  sent: number;
  failed: number;
  skipped: number;
}

interface PoaExpiryDeliveryScope {
  tenantId?: string;
  clientId?: string;
}

// ACT-07: eşik artık Office.poaExpiryThresholdDays'ten okunur (büro-geneli ayar); bu değer yalnız
// Office kaydı bulunamazsa (teorik olarak olmamalı, getOrCreate her yerde office garantiler) DEFAULT
// olarak kullanılır — schema default'uyla (30) birebir aynı.
const DEFAULT_POA_EXPIRY_THRESHOLD_DAYS = 30;
const POA_DELIVERY_LOCK_TIMEOUT_MINUTES = 15;
const POA_DELIVERY_MAX_ATTEMPTS = 3;
const POA_DELIVERY_RETRY_MINUTES = 60;

@Injectable()
export class PoaExpiryDeliveryService {
  private readonly logger = new Logger(PoaExpiryDeliveryService.name);

  constructor(
    private prisma: PrismaService,
    private tenantNotifier: TenantNotifier,
    private readonly pools: OfficeWorkPoolReader = OfficeWorkPoolReader.fromPrisma(prisma),
  ) {}

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AutomationService.sendExpiringPoaNotifications() → @Cron EVERY_DAY_AT_9AM (POA expiry gerçek teslimat motoru)
  /// </remarks>
  async sendExpiringPoaNotifications(now: Date = new Date()): Promise<PoaExpiryDeliveryRunResult> {
    return this.sendExpiringPoaNotificationsScoped(now);
  }

  /// <remarks>
  /// Cagrildigi yerler:
  /// - ClientService.sendPoaReminder() -> POST /clients/:clientId/poa-reminders/send (manual typed command)
  /// </remarks>
  async sendExpiringPoaNotificationsForClient(
    tenantId: string,
    clientId: string,
    now: Date = new Date(),
  ): Promise<PoaExpiryDeliveryRunResult> {
    return this.sendExpiringPoaNotificationsScoped(now, { tenantId, clientId });
  }

  private async sendExpiringPoaNotificationsScoped(
    now: Date = new Date(),
    scope: PoaExpiryDeliveryScope = {},
  ): Promise<PoaExpiryDeliveryRunResult> {
    const officeSettingsByTenant = await this.loadOfficeSettings(scope.tenantId);
    const maxThresholdDays = this.resolveMaxThresholdDays(officeSettingsByTenant);

    // ACT-07: sorgu penceresi tüm büroların EN GENİŞ eşiğini kapsayacak şekilde genişletilir
    // (over-fetch güvenli, davranış etkisi yok); asıl per-büro eşik filtresi aşağıda kayıt
    // bazında uygulanır — böylece her büro kendi poaExpiryThresholdDays'ine göre değerlendirilir.
    const until = new Date(now);
    until.setDate(until.getDate() + maxThresholdDays);

    const recipientsInclude = {
      client: { select: { id: true, displayName: true, tenantId: true } },
      lawyers: {
        select: { id: true, isPrimary: true, createdAt: true, lawyer: { select: { id: true } } },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }, { id: "asc" }],
      },
    } satisfies Prisma.ClientPowerOfAttorneyInclude;
    const poas = await this.prisma.clientPowerOfAttorney.findMany({
      where: {
        ...(scope.clientId ? { clientId: scope.clientId } : {}),
        isLimited: true,
        isActive: true,
        status: "ACTIVE",
        validUntil: { gte: now, lte: until },
        ...(scope.tenantId ? { client: { tenantId: scope.tenantId } } : { tenant: ACTIVE_TENANT_WHERE }),
      },
      include: recipientsInclude,
      orderBy: [{ validUntil: "asc" }, { id: "asc" }],
    });

    const result: PoaExpiryDeliveryRunResult = {
      scanned: poas.length,
      recipients: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
    };

    for (const poa of poas) {
      const tenantId = poa?.client?.tenantId;
      if (!tenantId || !poa?.validUntil) {
        result.skipped += 1;
        continue;
      }

      const settings = officeSettingsByTenant.get(tenantId) ?? (await this.loadOfficeSettingsForTenant(tenantId));
      // K-EK-23: gönderim kapalıyken deneme hakkı harcanmaz; anahtar açılınca uyarı kendiliğinden gider.
      if (!settings.enabled || isOutboundMessagingDisabled()) {
        result.skipped += 1;
        continue;
      }

      const officeUntil = new Date(now);
      officeUntil.setDate(officeUntil.getDate() + settings.thresholdDays);
      if (new Date(poa.validUntil) > officeUntil) {
        result.skipped += 1;
        continue;
      }

      const windowKey = this.buildWindowKey(settings.thresholdDays);
      let recipients: PoaRecipient[];
      try {
        recipients = await this.resolveRecipientsForPoa(poa, tenantId);
      } catch (error) {
        if (!(error instanceof WorkPoolReadError)) throw error;
        result.failed += 1;
        continue;
      }
      result.recipients += recipients.length;

      for (const recipient of recipients) {
        const claim = await this.claimDeliveryReservation(poa, recipient, now, windowKey);
        if (claim.action !== "CLAIMED") {
          result.skipped += 1;
          continue;
        }

        // Alıcı önceki teslim veya rezervasyon sırasında ayrılmış olabilir. Rezervasyonu
        // askıda bırakma ve geçersiz hedefi taşıyıcıya iletme.
        let current: PoaRecipient | undefined;
        let document;
        try {
          document = await this.prisma.clientPowerOfAttorney.findFirst({
            where: {
              tenantId, id: poa.id, clientId: poa.client.id, validUntil: poa.validUntil,
              isLimited: true, isActive: true, status: "ACTIVE",
              ...(!scope.tenantId && { tenant: ACTIVE_TENANT_WHERE }),
            },
            include: recipientsInclude,
          });
          const fresh = document ? await this.resolveRecipientsForPoa(document, tenantId) : [];
          current = fresh.find(row => row.lawyerId === recipient.lawyerId && row.userId === recipient.userId
            && row.source === recipient.source && row.email === recipient.email);
        } catch {
          // Doğrulanamayan teslim mevcut başarısız deneme kuralına tabidir.
        }
        if (!document || !current) {
          await this.markFailed(claim.row.id, claim.row.attempts, "UNCONFIRMED", now);
          result.failed += 1;
          continue;
        }
        const dispatch = await this.dispatchEmail(document, current, now);
        if (dispatch === "SENT") {
          await this.markSent(claim.row.id, now);
          result.sent += 1;
        } else {
          await this.markFailed(claim.row.id, claim.row.attempts, dispatch, now);
          result.failed += 1;
        }
      }
    }

    return result;
  }

  /**
   * ACT-07: tek sorguda ilgili büro/büroların POA-expiry ayarlarını yükler (tenant → settings map).
   * scope.tenantId verilmişse yalnız o büro, verilmemişse (global cron) TÜM bürolar okunur —
   * büro sayısı küçük (onlarca), tek sorguluk maliyet düşük.
   */
  private async loadOfficeSettings(scopeTenantId?: string): Promise<Map<string, OfficePoaExpirySettings>> {
    const offices = await (this.prisma as any).office.findMany({
      where: scopeTenantId ? { tenantId: scopeTenantId } : {},
      select: {
        tenantId: true,
        poaExpiryNotificationEnabled: true,
        poaExpiryThresholdDays: true,
      },
    });

    const map = new Map<string, OfficePoaExpirySettings>();
    for (const office of offices) {
      map.set(office.tenantId, {
        enabled: office.poaExpiryNotificationEnabled ?? true,
        thresholdDays: office.poaExpiryThresholdDays ?? DEFAULT_POA_EXPIRY_THRESHOLD_DAYS,
      });
    }
    return map;
  }

  /** loadOfficeSettings'te bulunamayan (silinmiş/gecikmeli-oluşturulmuş) bir tenant için tek-kayıt fallback. */
  private async loadOfficeSettingsForTenant(tenantId: string): Promise<OfficePoaExpirySettings> {
    const map = await this.loadOfficeSettings(tenantId);
    return map.get(tenantId) ?? {
      enabled: true,
      thresholdDays: DEFAULT_POA_EXPIRY_THRESHOLD_DAYS,
    };
  }

  private resolveMaxThresholdDays(settingsByTenant: Map<string, OfficePoaExpirySettings>): number {
    let max = DEFAULT_POA_EXPIRY_THRESHOLD_DAYS;
    for (const settings of settingsByTenant.values()) {
      if (settings.thresholdDays > max) max = settings.thresholdDays;
    }
    return max;
  }

  private buildWindowKey(thresholdDays: number): string {
    return `D${thresholdDays}`;
  }

  private async resolveRecipientsForPoa(
    poa: any,
    tenantId: string,
  ): Promise<PoaRecipient[]> {
    const office = await currentRecipientOffice(this.prisma, tenantId);
    if (office?.poaExpiryNotificationEnabled === false) return [];
    const recipientOverrideLawyerIds = office?.poaExpiryRecipientLawyerIds ?? [];
    if (recipientOverrideLawyerIds.length > 0) {
      const override = await this.resolveOfficeOverrideRecipients(tenantId, recipientOverrideLawyerIds);
      if (override.length > 0) return this.uniqueRecipients(override);
      // Override tanımlı ama hiçbiri geçerli değilse (silinmiş/pasif avukat), sessizce mevcut
      // waterfall'a düşülür — alıcısız kalmak yerine mevcut davranış (primary→...→admin) korunur.
    }

    const links: { lawyer: { id: string } | null }[] = poa?.lawyers ?? [];
    const ids = links.flatMap(link => link.lawyer ? [link.lawyer.id] : []);
    const current = await this.activeLawyers(tenantId, ids);
    const eligible = { lawyers: links.map(link => ({ ...link, lawyer: link.lawyer && current.get(link.lawyer.id) })) };
    const primary = this.validPoaLawyerRecipients(eligible, tenantId, "PRIMARY_ATTORNEY", true);
    if (primary.length > 0) return this.uniqueRecipients([primary[0]]);

    const poaLawyers = this.validPoaLawyerRecipients(eligible, tenantId, "POA_ATTORNEY", false);
    if (poaLawyers.length > 0) return this.uniqueRecipients(poaLawyers);

    const managers = await this.resolveEscalationManagers(tenantId, office?.escalationManagerLawyerIds);
    if (managers.length > 0) return this.uniqueRecipients(managers);

    return this.uniqueRecipients(await this.resolveAdminFallback(tenantId));
  }

  /** Çağıranlar: resolveRecipientsForPoa, resolveOfficeOverrideRecipients, resolveEscalationManagers. */
  private async activeLawyers(tenantId: string, ids: string[]): Promise<Map<string, LawyerRecipientRow>> {
    if (!ids.length) return new Map();
    const lawyers = await this.prisma.lawyer.findMany({
      where: { ...activeRecipientWhere(tenantId), id: { in: ids } },
      select: {
        id: true, tenantId: true, name: true, surname: true, email: true, isActive: true, userId: true,
        user: { select: { id: true, tenantId: true, isActive: true, email: true } },
      },
    });
    const available = await filterFrozenRecipients(this.prisma, tenantId, "LAWYER", lawyers);
    return new Map(available.map(lawyer => [lawyer.id, lawyer]));
  }

  /** ACT-07: Office.poaExpiryRecipientLawyerIds override — escalation-manager deseninin AYNISI. */
  private async resolveOfficeOverrideRecipients(tenantId: string, lawyerIds: string[]): Promise<PoaRecipient[]> {
    const byId = await this.activeLawyers(tenantId, lawyerIds);

    return lawyerIds
      .map((id) => byId.get(id))
      .filter((lawyer) => this.isValidLawyerRecipient(lawyer, tenantId))
      .map((lawyer) => this.toRecipient({
        lawyerId: lawyer.id,
        id: lawyer.userId || null,
        email: lawyer.email,
        source: "OFFICE_OVERRIDE",
        displayName: [lawyer.name, lawyer.surname].filter(Boolean).join(" ").trim() || "Yetkili avukat",
      }))
      .filter((r): r is PoaRecipient => !!r);
  }

  private validPoaLawyerRecipients(
    poa: any,
    tenantId: string,
    source: Extract<RecipientSource, "PRIMARY_ATTORNEY" | "POA_ATTORNEY">,
    primaryOnly: boolean,
  ): PoaRecipient[] {
    const links = [...(poa?.lawyers || [])].sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      const at = new Date(a.createdAt || 0).getTime();
      const bt = new Date(b.createdAt || 0).getTime();
      if (at !== bt) return at - bt;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });

    return links
      .filter((link) => !primaryOnly || link.isPrimary === true)
      .map((link) => link.lawyer)
      .filter((lawyer) => this.isValidLawyerRecipient(lawyer, tenantId))
      .map((lawyer) => this.toRecipient({
        lawyerId: lawyer.id,
        id: lawyer.userId || null,
        email: lawyer.email,
        source,
        displayName: [lawyer.name, lawyer.surname].filter(Boolean).join(" ").trim() || "Avukat",
      }))
      .filter((r): r is PoaRecipient => !!r);
  }

  private async resolveEscalationManagers(tenantId: string, legacy: string[] = []): Promise<PoaRecipient[]> {
    const ids = await this.pools.lawyers(tenantId, "ESCALATION_MANAGER", legacy);
    if (ids.length === 0) return [];

    const byId = await this.activeLawyers(tenantId, ids);

    return ids
      .map((id) => byId.get(id))
      .filter((lawyer) => this.isValidLawyerRecipient(lawyer, tenantId))
      .map((lawyer) => this.toRecipient({
        lawyerId: lawyer.id,
        id: lawyer.userId || null,
        email: lawyer.email,
        source: "ESCALATION_MANAGER",
        displayName: [lawyer.name, lawyer.surname].filter(Boolean).join(" ").trim() || "Yönetici avukat",
      }))
      .filter((r): r is PoaRecipient => !!r);
  }

  private async resolveAdminFallback(tenantId: string): Promise<PoaRecipient[]> {
    const admins: AdminRecipientRow[] = await (this.prisma as any).user.findMany({
      where: { tenantId, role: "ADMIN", isActive: true, email: { not: "" } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, tenantId: true, email: true, name: true, surname: true, isActive: true },
    });

    return admins
      .filter((admin) => admin.tenantId === tenantId && admin.isActive === true)
      .map((admin) => this.toRecipient({
        id: admin.id,
        email: admin.email,
        source: "ADMIN_FALLBACK",
        displayName: [admin.name, admin.surname].filter(Boolean).join(" ").trim() || "Tenant admin",
      }))
      .filter((r): r is PoaRecipient => !!r);
  }

  private isValidLawyerRecipient(lawyer: LawyerRecipientRow | null | undefined, tenantId: string): lawyer is LawyerRecipientRow {
    if (!lawyer || lawyer.tenantId !== tenantId || lawyer.isActive !== true) return false;
    if (lawyer.userId && lawyer.user?.isActive === false) return false;
    return !!this.normalizeEmail(lawyer.email);
  }

  private toRecipient(input: { lawyerId?: string; id: string | null; email: string | null | undefined; source: RecipientSource; displayName: string }): PoaRecipient | null {
    const email = this.normalizeEmail(input.email);
    if (!email) return null;
    return {
      lawyerId: input.lawyerId,
      userId: input.id,
      email,
      source: input.source,
      displayName: input.displayName,
      dedupeIdentity: input.id || email,
    };
  }

  private uniqueRecipients(recipients: PoaRecipient[]): PoaRecipient[] {
    const seen = new Set<string>();
    const out: PoaRecipient[] = [];
    for (const recipient of recipients) {
      if (seen.has(recipient.dedupeIdentity)) continue;
      seen.add(recipient.dedupeIdentity);
      out.push(recipient);
    }
    return out;
  }

  private async claimDeliveryReservation(poa: any, recipient: PoaRecipient, now: Date, windowKey: string): Promise<ClaimResult> {
    const dedupeKey = this.buildDedupeKey(poa, recipient, windowKey);
    const data = {
      tenantId: poa.client.tenantId,
      poaId: poa.id,
      clientId: poa.client.id,
      recipientUserId: recipient.userId,
      recipientEmail: recipient.email,
      recipientSource: recipient.source,
      dedupeKey,
      windowKey,
      status: "PENDING" as DeliveryStatus,
      attempts: 1,
      reservedAt: now,
      lastAttemptAt: now,
      nextRetryAt: null,
      lastError: null,
    };

    try {
      const row = await (this.prisma as any).$transaction((tx: any) =>
        tx.poaExpiryNotificationDelivery.create({ data }),
      );
      return { action: "CLAIMED", row };
    } catch (error) {
      if (!this.isUniqueConflict(error)) throw error;
      return this.claimExistingReservation(dedupeKey, now);
    }
  }

  private async claimExistingReservation(dedupeKey: string, now: Date): Promise<ClaimResult> {
    const existing = await (this.prisma as any).poaExpiryNotificationDelivery.findUnique({ where: { dedupeKey } });
    if (!existing) return { action: "SKIPPED", row: null, reason: "missing-after-p2002" };
    if (existing.status === "SENT") return { action: "SKIPPED", row: existing, reason: "already-sent" };
    if (existing.attempts >= POA_DELIVERY_MAX_ATTEMPTS) {
      return { action: "SKIPPED", row: existing, reason: "max-attempts" };
    }

    if (existing.status === "PENDING") {
      const staleCutoff = new Date(now.getTime() - POA_DELIVERY_LOCK_TIMEOUT_MINUTES * 60 * 1000);
      if (existing.reservedAt && existing.reservedAt >= staleCutoff) {
        return { action: "SKIPPED", row: existing, reason: "fresh-pending" };
      }
      const update = await (this.prisma as any).poaExpiryNotificationDelivery.updateMany({
        where: {
          id: existing.id,
          dedupeKey,
          status: "PENDING",
          attempts: { lt: POA_DELIVERY_MAX_ATTEMPTS },
          OR: [{ reservedAt: null }, { reservedAt: { lt: staleCutoff } }],
        },
        data: {
          attempts: { increment: 1 },
          reservedAt: now,
          lastAttemptAt: now,
          nextRetryAt: null,
          lastError: null,
        },
      });
      if (update.count !== 1) return { action: "SKIPPED", row: existing, reason: "pending-claim-lost" };
      const row = await (this.prisma as any).poaExpiryNotificationDelivery.findUnique({ where: { dedupeKey } });
      return { action: "CLAIMED", row };
    }

    if (existing.status === "FAILED") {
      if (existing.nextRetryAt && existing.nextRetryAt > now) {
        return { action: "SKIPPED", row: existing, reason: "retry-not-due" };
      }
      const update = await (this.prisma as any).poaExpiryNotificationDelivery.updateMany({
        where: {
          id: existing.id,
          dedupeKey,
          status: "FAILED",
          attempts: { lt: POA_DELIVERY_MAX_ATTEMPTS },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        },
        data: {
          status: "PENDING",
          attempts: { increment: 1 },
          reservedAt: now,
          lastAttemptAt: now,
          nextRetryAt: null,
          lastError: null,
        },
      });
      if (update.count !== 1) return { action: "SKIPPED", row: existing, reason: "failed-claim-lost" };
      const row = await (this.prisma as any).poaExpiryNotificationDelivery.findUnique({ where: { dedupeKey } });
      return { action: "CLAIMED", row };
    }

    return { action: "SKIPPED", row: existing, reason: "unknown-status" };
  }

  private async dispatchEmail(poa: any, recipient: PoaRecipient, now: Date): Promise<DispatchResult> {
    try {
      return await this.tenantNotifier.sendEmail(
        poa.client.tenantId,
        recipient.email,
        this.buildSubject(poa),
        this.buildEmailBody(poa, recipient, now),
      );
    } catch (error: any) {
      this.logger.error(`POA expiry e-posta hatası (${maskEmail(recipient.email)}): ${error?.message || error}`);
      return "FAILED";
    }
  }

  private async markSent(id: string, now: Date): Promise<void> {
    await (this.prisma as any).poaExpiryNotificationDelivery.update({
      where: { id },
      data: { status: "SENT", sentAt: now, nextRetryAt: null, lastError: null },
    });
  }

  private async markFailed(id: string, attempts: number, result: DispatchResult | "UNCONFIRMED", now: Date): Promise<void> {
    // K-EK-21: sonucu belirsiz teslim iletilmiş OLABİLİR; deneme hakkı kapatılır, kendiliğinden yeniden gönderilmez.
    const uncertain = result === "UNCERTAIN";
    const terminal = uncertain || attempts >= POA_DELIVERY_MAX_ATTEMPTS;
    const nextRetryAt = terminal ? null : new Date(now.getTime() + POA_DELIVERY_RETRY_MINUTES * 60 * 1000);
    await (this.prisma as any).poaExpiryNotificationDelivery.update({
      where: { id },
      data: {
        status: "FAILED",
        ...(uncertain ? { attempts: POA_DELIVERY_MAX_ATTEMPTS } : {}),
        nextRetryAt,
        lastError: this.truncateError(result === "UNCONFIRMED" ? "Recipient not confirmed" : result === "SKIPPED" ? "Delivery skipped by TenantNotifier" : uncertain ? "Delivery uncertain; automatic resend suppressed" : "Delivery failed by TenantNotifier"),
      },
    });
  }

  private buildDedupeKey(poa: any, recipient: PoaRecipient, windowKey: string): string {
    const expiry = this.dateKey(new Date(poa.validUntil));
    return ["poa-expiry", poa.client.tenantId, poa.id, recipient.dedupeIdentity, expiry, windowKey].join(":");
  }

  private buildSubject(poa: any): string {
    const clientName = poa?.client?.displayName || "Müvekkil";
    return `Vekalet süresi uyarısı - ${clientName}`;
  }

  private buildEmailBody(poa: any, recipient: PoaRecipient, now: Date): string {
    const validUntil = new Date(poa.validUntil);
    const daysLeft = Math.max(0, Math.ceil((validUntil.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
    const clientName = this.escapeHtml(poa?.client?.displayName || "Müvekkil");
    const recipientName = this.escapeHtml(recipient.displayName);
    const date = validUntil.toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });
    return `
      <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; line-height: 1.5; color: #111827;">
        <h2 style="color: #b45309;">Vekalet süresi uyarısı</h2>
        <p>Sayın ${recipientName},</p>
        <p><strong>${clientName}</strong> için kayıtlı vekaletin süresi <strong>${date}</strong> tarihinde dolacaktır.</p>
        <p>Kalan süre: <strong>${daysLeft} gün</strong>.</p>
        <p>Gerekli yenileme veya kontrol işlemlerini başlatmanız önerilir.</p>
        <p style="margin-top: 24px; color: #6b7280; font-size: 12px;">Bu bildirim otomatik olarak gönderilmiştir.</p>
      </div>
    `;
  }

  private normalizeEmail(email: string | null | undefined): string | null {
    const normalized = (email || "").trim().toLowerCase();
    return normalized.includes("@") ? normalized : null;
  }

  private dateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private truncateError(message: string): string {
    return (message || "Bilinmeyen hata").slice(0, 500);
  }

  private isUniqueConflict(error: any): boolean {
    return (
      error?.code === "P2002" ||
      (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
    );
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }
}
