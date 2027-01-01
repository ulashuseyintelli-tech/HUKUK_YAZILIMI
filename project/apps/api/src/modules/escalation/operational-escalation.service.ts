import { turkeyDateText } from '@/common/turkey-calendar';
import { currentRecipientOffice, EscalationRecipients, escalationDeliveryCheck, activeRecipientWhere, filterFrozenRecipients, OfficeWorkPoolReader, WorkPoolReadError } from '../office/work-pool/office-work-pool-reader.service';
import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { PrismaService } from "../../prisma/prisma.service";
import { EscalationTier } from "@prisma/client";
import {
  computeEscalationUpdate,
  channelsForTier,
  EscalationConfig,
} from "./escalation-logic";
import { TenantNotifier, DispatchResult } from "./tenant-notifier.service";
import { SCHEDULER_TIMEZONE } from "../../common/scheduler-timezone";
import { reportCronJobFailure } from "../../common/cron-failure-reporting";
import { runWithOverlapGuard } from "../../common/scheduler-overlap-guard";
import { IntegrationErrorReporter } from "../error-log/integration-error-reporter";
import { ACTIVE_TENANT_WHERE } from "../tenant/tenant-lifecycle";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { decideManualSchedulerRun, type SchedulerActor } from "../scheduler/scheduler-manual-run-policy";

/** Dispatch çıktısı (K2): sonuç + denenen kanallar/alıcı sayıları (EscalationEvent metadata'sı için). */
interface DispatchOutcome {
  result: DispatchResult;
  channels: string[]; // gerçekten denenen kanallar, ör. ["EMAIL"] / ["EMAIL","SMS"]
  emailRecipients: number;
  smsRecipients: number;
}

/**
 * Operasyonel eksik görevlerinin (taskCategory=OPERATIONAL_COMPLETENESS) eskalasyon motoru.
 * Saat başı çalışır; büro-geneli config'e (Office) göre STAFF→MANAGER→FOUNDER bildirim atar.
 * Çift-gönderim guard'ı: Task.lastNotifiedLevel (aynı tier'a saat başı tekrar göndermez).
 * Göndericiler office SMTP/SMS yapılandırılmamışsa "skipped" loglar, HİÇBİR ŞEY göndermez.
 *
 * PR-3b.2 retry-safety: guard (lastNotifiedLevel) gönderim SONUCUNA göre yazılır →
 * yalnız SENT'te ilerler. FAILED (sağlayıcı hatası) / SKIPPED (alıcı/yapılandırma yok)
 * durumunda baseline'da kalır → sonraki tick aynı tier'ı retry eder. Zaman çizelgesi
 * (escalationLevel + nextFollowUpAt) gönderimden bağımsız HER ZAMAN kalıcıdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - @Cron(EVERY_HOUR) scheduledRun() → processEscalations() (otomatik; GLOBAL = tüm ACTIVE kiracılar)
 * - EscalationController.run() → runManual() → processEscalations(now, { tenantId }) (manuel tetik; KI-019: YALNIZ
 *   aktörün kiracısı; J-26: ELEVATED eşiği)
 * </remarks>
 */
@Injectable()
export class OperationalEscalationService {
  private readonly logger = new Logger(OperationalEscalationService.name);

  constructor(
    private prisma: PrismaService,
    private tenantNotifier: TenantNotifier,
    private errorReporter: IntegrationErrorReporter,
    // J-26 (owner kararı 2026-10-29): manuel tetik eşiği = scheduler ile AYNI elevated yüklem (isApproverEligible).
    private officeApproval: OfficeApprovalService,
    private readonly pools: OfficeWorkPoolReader = OfficeWorkPoolReader.fromPrisma(prisma),
  ) {}

  /**
   * J-26 / F02 (owner kararı 2026-10-29: ELEVATED) — manuel tetiklemenin TEK giriş kapısı. Çağrıldığı yer:
   *  - EscalationController.run() → POST /escalation/run
   *
   * Sözleşme (SchedulerService.runManual ile AYNI):
   *  1) Yetki HERHANGİ bir DB yazımından ÖNCE doğrulanır: VIEWER deny; elevated = OfficeApprovalService.isApproverEligible
   *     (PARTNER veya canApproveOfficeActions); UserRole.ADMIN TEK BAŞINA YETMEZ. Ret = 403 + stabil reasonCode
   *     (`ESCALATION_MANUAL_RUN_DENIED_*`), yan etki YOK.
   *  2) Kapsam HER ZAMAN aktörün kiracısıdır (KI-019); HTTP isteği global kapsam SEÇEMEZ.
   *  3) Politika yeniden kullanılır (`decideManualSchedulerRun`, saf) — yeni politika YOK; yalnız kod ön eki ESCALATION_.
   * Cron girişi (`scheduledRun` → parametresiz `processEscalations`) bu kapıdan GEÇMEZ ve değişmez.
   */
  async runManual(actor: SchedulerActor) {
    await this.assertCanRunManual(actor);
    return this.processEscalations(new Date(), { tenantId: actor.tenantId });
  }

  private async assertCanRunManual(actor: SchedulerActor): Promise<void> {
    if (!actor?.tenantId) {
      throw new ForbiddenException({ reasonCode: "ESCALATION_MANUAL_RUN_DENIED_NO_TENANT" });
    }
    const elevatedAuthority = actor.userId
      ? await this.officeApproval.isApproverEligible(actor.userId, actor.tenantId)
      : false;
    const decision = decideManualSchedulerRun({ userId: actor.userId, role: actor.role, elevatedAuthority });
    if (!decision.allowed) {
      throw new ForbiddenException({ reasonCode: decision.reasonCode.replace(/^SCHEDULER_/, "ESCALATION_") });
    }
  }

  // W3-F07: overlap guard yalniz bu cron-entrypoint'i sarar — processEscalations()
  // manuel/test cagrisi icin bagimsiz cagrilabilir kalir.
  @Cron(CronExpression.EVERY_HOUR, { name: 'OperationalEscalationService.scheduledRun', timeZone: SCHEDULER_TIMEZONE })
  async scheduledRun(): Promise<void> {
    const result = await runWithOverlapGuard('OperationalEscalationService.scheduledRun', async () => {
      try {
        await this.processEscalations();
      } catch (error) {
        this.logger.error("Operasyonel eskalasyon turu hatası:", error);
        reportCronJobFailure(this.errorReporter, "operationalEscalation.scheduledRun", error);
      }
    });
    if (result === 'SKIPPED_ALREADY_RUNNING') {
      this.logger.warn("[scheduler] OperationalEscalationService.scheduledRun already running, skipping");
    }
  }

  /**
   * Açık operasyonel görevleri işler. Kapsam (KI-019 / F02-D):
   *  - `scope` yok → GLOBAL: tüm ACTIVE kiracılar (yalnız cron giriş noktası `scheduledRun` böyle çağırır).
   *  - `scope.tenantId` → yalnız o kiracı (manuel tetik). ACTIVE kiracı yüklemi her iki kapsamda korunur;
   *    HTTP isteği global kapsamı SEÇEMEZ (bkz. EscalationController).
   * Tek görevin ya da tek büronun beklenmeyen hatası `failed` sayılır ve bildirilir; öteki görev ve bürolar işlenir.
   * Tek istisna: ileti gittikten sonra "bildirildi" kaydı yazılamazsa tur durur (yinelenen ileti görev sayısıyla çoğalmaz).
   */
  async processEscalations(
    now: Date = new Date(),
    scope?: { readonly tenantId: string },
  ): Promise<{ processed: number; notified: number; skipped: number; failed: number }> {
    let processed = 0;
    let notified = 0;
    let skipped = 0;
    let failed = 0;
    const itemFailed = (error: unknown, tenantId: string, taskId?: string) => {
      failed++;
      this.logger.error(`Operasyonel eskalasyon: tenant ${tenantId}${taskId ? `, task ${taskId}` : ""} işlenemedi:`, error);
      reportCronJobFailure(this.errorReporter, "operationalEscalation.scheduledRun", error, { tenantId });
    };

    // C15-S1-MODIFIED PR-2: eleme QUERY-LEVEL. Yüklem enumeration sorgusunun KENDİSİNDE;
    // "önce hepsini çek sonra ele" YAPILMAZ (aradaki pencerede ACTIVE olmayan tenant seçilirdi).
    // KI-019: manuel kapsamda yalnız `id` daraltması eklenir; ACTIVE_TENANT_WHERE call-site'ta LİTERAL kalır
    // (C15 PR-4A statik AST kapısı tanımlayıcıyı sorgu çağrısının alt ağacında arar).
    const tenants = await this.prisma.tenant.findMany({
      where: scope ? { ...ACTIVE_TENANT_WHERE, id: scope.tenantId } : ACTIVE_TENANT_WHERE,
      include: { office: true },
    });

    turn: for (const tenant of tenants) {
      const office = tenant.office;
      if (!office) continue;

      const tasks = await this.prisma.task.findMany({
        where: {
          tenantId: tenant.id,
          taskCategory: "OPERATIONAL_COMPLETENESS",
          status: { in: ["PENDING", "IN_PROGRESS"] },
          escalationLevel: { not: null },
        },
        // Mail/SMS şablonunda "hangi müvekkil/borçlu?" sorusunu yanıtlamak için ad alanları çekilir.
        // PR-D4b: borçlu-bağlı görevler için debtor.name de çekilir (debtor-aware dispatch).
        include: {
          client: { select: { displayName: true, firstName: true, lastName: true, companyName: true } },
          debtor: { select: { name: true } },
          // PR-D4e-1: istihbarat görevinde "hangi adres" mailde gösterilsin.
          address: { select: { street: true, district: true, city: true } },
        },
      }).catch(error => {
        itemFailed(error, tenant.id);
        return [];
      });

      const cfg: EscalationConfig = {
        reminderDays: office.opReminderDays,
        founderDays: office.opFounderDays,
        repeatMonths: office.opRepeatMonths,
      };

      for (const task of tasks) {
        processed++;
        let delivered = false; // ileti gitti (ya da gitmiş olabilir), "bildirildi" kaydı henüz yazılmadı
        try {
          const upd = computeEscalationUpdate(
            {
              createdAt: task.createdAt,
              escalationLevel: task.escalationLevel,
              lastNotifiedLevel: task.lastNotifiedLevel,
              nextFollowUpAt: task.nextFollowUpAt,
            },
            cfg,
            now
          );

          // K2: tier GERÇEKTEN ilerlediyse append-only iz bırak (FOUNDER periyodik tekrarda tier
          // değişmez → TIER_ADVANCED yok, yalnız NOTIFICATION). best-effort.
          if (task.escalationLevel && upd.escalationLevel !== task.escalationLevel) {
            await this.recordEscalationEvent(tenant.id, task.id, {
              eventType: "TIER_ADVANCED",
              fromLevel: task.escalationLevel,
              toLevel: upd.escalationLevel,
            });
          }

          // PR-3b.2 retry-safety: guard (lastNotifiedLevel) gönderim SONUCUNA göre yazılır.
          // Zaman çizelgesi (escalationLevel + nextFollowUpAt) zamana bağlıdır → HER ZAMAN kalıcı.
          // Guard yalnız SENT'te ilerler; FAILED/SKIPPED'te baseline'da kalır → sonraki tick retry.
          // Zaman çizelgesi ve baseline guard gönderimden ÖNCE yazılır: görev yazılamıyorsa ileti hiç gitmez
          // (yoksa sürekli yazım hatasında her görevin iletisi her saat yinelenirdi).
          await this.prisma.task.update({
            where: { id: task.id },
            data: {
              escalationLevel: upd.escalationLevel,
              lastNotifiedLevel: upd.notifyTier ? upd.lastNotifiedLevelOnFailure : upd.lastNotifiedLevel,
              nextFollowUpAt: upd.nextFollowUpAt,
            },
          });

          if (upd.notifyTier) {
            const outcome = await this.dispatch(tenant.id, office, task, upd.notifyTier, now, upd.nextFollowUpAt);
            const result = outcome.result;
            if (result === "SENT") {
              notified++;
              delivered = true;
            } else if (result === "UNCERTAIN") {
              // K-EK-21: iletilmiş olabilir → guard ilerler, kendiliğinden yeniden gönderilmez; gönderildi de sayılmaz.
              delivered = true;
              failed++;
              this.logger.warn(
                `Eskalasyon gönderiminin sonucu BELİRSİZ → yeniden gönderilmeyecek: ` +
                  `tenant ${tenant.id}, task ${task.id}, tier ${upd.notifyTier}`
              );
            } else {
              // FAILED veya SKIPPED → guard ilerlemez (baseline), aynı tier retry edilebilir kalır.
              if (result === "FAILED") {
                failed++;
                this.logger.warn(
                  `Eskalasyon gönderimi BAŞARISIZ → guard ilerletilmedi (retry edilecek): ` +
                    `tenant ${tenant.id}, task ${task.id}, tier ${upd.notifyTier}`
                );
              } else {
                skipped++;
              }
            }

            // K2: dispatch başına TEK aggregated NOTIFICATION_* event (kanal/alıcı detayı metadata'da).
            await this.recordEscalationEvent(tenant.id, task.id, {
              eventType: `NOTIFICATION_${result === "UNCERTAIN" ? "FAILED" : result}` as any,
              toLevel: upd.notifyTier,
              channel: outcome.channels.length ? outcome.channels.join(",") : null,
              deliveryStatus: result,
              metadata: {
                channels: outcome.channels,
                emailRecipients: outcome.emailRecipients,
                smsRecipients: outcome.smsRecipients,
                notifyTier: upd.notifyTier,
              },
            });

            if (delivered) {
              await this.prisma.task.update({ where: { id: task.id }, data: { lastNotifiedLevel: upd.lastNotifiedLevel } });
            }
          }
        } catch (error) {
          itemFailed(error, tenant.id, task.id);
          if (delivered) {
            // Bu görevin iletisi sonraki turda yinelenir; tur sürseydi aynı arıza sıradaki her görevde yineleme üretirdi.
            this.logger.error(`Operasyonel eskalasyon turu durduruldu: ileti gitti, "bildirildi" kaydı yazılamadı (task ${task.id})`);
            break turn;
          }
        }
      }
    }

    this.logger.log(
      `Eskalasyon turu bitti: processed=${processed} notified=${notified} skipped=${skipped} failed=${failed}`
    );
    return { processed, notified, skipped, failed };
  }

  /**
   * K2: Eskalasyon geçmişine append-only iz yazar. BEST-EFFORT — yazım hatası motoru/retry'ı
   * BOZMAZ (yalnız warn loglar). Append-only: bu kayıtlar asla update/delete edilmez.
   */
  private async recordEscalationEvent(
    tenantId: string,
    taskId: string,
    ev: {
      eventType: string;
      fromLevel?: EscalationTier | null;
      toLevel?: EscalationTier | null;
      channel?: string | null;
      deliveryStatus?: string | null;
      metadata?: any;
    }
  ): Promise<void> {
    try {
      await this.prisma.escalationEvent.create({
        data: {
          tenantId,
          taskId,
          eventType: ev.eventType as any,
          fromLevel: ev.fromLevel ?? null,
          toLevel: ev.toLevel ?? null,
          channel: ev.channel ?? null,
          deliveryStatus: ev.deliveryStatus ?? null,
          metadata: ev.metadata ?? undefined,
        },
      });
    } catch (e: any) {
      this.logger.warn(`EscalationEvent yazılamadı (task ${taskId}, ${ev.eventType}): ${e?.message}`);
    }
  }

  /** Bir tier için alıcıları çözer (config → fallback rank/role). */
  private async resolveRecipients(tenantId: string, _office: unknown, tier: EscalationTier): Promise<EscalationRecipients> {
    const office = await currentRecipientOffice(this.prisma, tenantId);
    if (!office) throw new WorkPoolReadError();
    if (tier === "STAFF") {
      const candidates = await this.prisma.staffMember.findMany({
        where: { ...activeRecipientWhere(tenantId), staffType: { in: await this.pools.staffTypes(tenantId, office.opStaffTypes) } },
        select: { id: true, firstName: true, lastName: true, email: true },
      });
      const staff = await filterFrozenRecipients(this.prisma, tenantId, "STAFF", candidates);
      return {
        emails: staff
          .filter((s) => !!s.email)
          .map((s) => ({ id: s.id, name: `${s.firstName} ${s.lastName}`.trim(), email: s.email as string })),
        phones: [],
      };
    }

    if (tier === "MANAGER") {
      const managerIds = await this.pools.lawyers(tenantId, "ESCALATION_MANAGER", office.escalationManagerLawyerIds);
      const candidates = managerIds.length
        ? await this.prisma.lawyer.findMany({ where: { ...activeRecipientWhere(tenantId), id: { in: managerIds } }, select: { id: true, name: true, surname: true, email: true } })
        : await this.prisma.lawyer.findMany({ where: { ...activeRecipientWhere(tenantId), lawyerRank: "MANAGER" }, select: { id: true, name: true, surname: true, email: true } });
      const lawyers = await filterFrozenRecipients(this.prisma, tenantId, "LAWYER", candidates);
      return {
        emails: lawyers
          .filter((l) => !!l.email)
          .map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.trim(), email: l.email as string })),
        phones: [],
      };
    }

    // FOUNDER
    const founderIds = await this.pools.lawyers(tenantId, "ESCALATION_FOUNDER", office.escalationFounderLawyerIds);
    const candidates = founderIds.length
      ? await this.prisma.lawyer.findMany({ where: { ...activeRecipientWhere(tenantId), id: { in: founderIds } }, select: { id: true, name: true, surname: true, email: true, mobilePhone: true } })
      : await this.prisma.lawyer.findMany({ where: { ...activeRecipientWhere(tenantId), role: { in: ["OWNER", "PARTNER"] } }, select: { id: true, name: true, surname: true, email: true, mobilePhone: true } });
    const founders = await filterFrozenRecipients(this.prisma, tenantId, "LAWYER", candidates);
    return {
      emails: founders
        .filter((l) => !!l.email)
        .map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.trim(), email: l.email as string })),
      phones: founders
        .filter((l) => !!l.mobilePhone)
        .map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.trim(), phone: l.mobilePhone as string })),
    };
  }

  /**
   * Bildirimi ilgili kanallardan gönderir (PR-3b.2).
   * Sonuç: SENT (≥1 kanal teslim) / FAILED (sağlayıcı hatası→retry) / SKIPPED (alıcı/yapılandırma yok).
   * `now` + `nextEscalationAt` mail/SMS şablonunda "kalan süre" ve "ne zaman eskale olur"
   * bilgisini üretmek için kullanılır (motor mantığını DEĞİŞTİRMEZ, yalnız içerik).
   */
  private async dispatch(
    tenantId: string,
    office: any,
    task: any,
    tier: EscalationTier,
    now: Date,
    nextEscalationAt: Date | null
  ): Promise<DispatchOutcome> {
    const { email, sms } = channelsForTier(tier);
    const resolve = () => this.resolveRecipients(tenantId, office, tier);
    const eligible = escalationDeliveryCheck(resolve);
    let recipients;
    try {
      recipients = await resolve();
    } catch (error) {
      if (!(error instanceof WorkPoolReadError)) throw error;
      return { result: "FAILED", channels: [], emailRecipients: 0, smsRecipients: 0 };
    }

    if (recipients.emails.length === 0 && recipients.phones.length === 0) {
      this.logger.warn(`Eskalasyon skipped: ${tier} alıcısı yok (tenant ${tenantId}, task ${task.id})`);
      return { result: "SKIPPED", channels: [], emailRecipients: 0, smsRecipients: 0 };
    }

    // PR-D4b: muhatap müvekkil VEYA borçlu olabilir → etiket/ad/deep-link entity'den gelir.
    const entity = escalationEntity(task);
    const missingList = humanizeMissingFields(task.missingFields, task.description);
    const link = entity.link;
    const createdStr = formatTrDateTime(task.createdAt);
    const dueStr = task.dueDate ? formatTrDateTime(task.dueDate) : "Belirtilmemiş";
    const remainingStr = formatRemaining(task.dueDate, now);
    const priorityStr = priorityTr(task.priority);
    const escalationLine = nextEscalationLine(tier, nextEscalationAt);

    // PR-D4e-1: istihbarat görevi farklı içerik ("saha teyidi gerekli", "eksik bilgi" DEĞİL).
    const intel = isIntelligenceTask(task);
    const addressText = taskAddressText(task);
    const subject = escalationSubject(task, entity);
    let anySent = false;
    let anyUncertain = false;
    let anyFailed = false;
    const channels: string[] = [];
    let emailRecipients = 0;
    let smsRecipients = 0;

    if (email && office.opEmailEnabled !== false && recipients.emails.length > 0) {
      for (const r of recipients.emails) {
        try {
          if (!(await eligible(r))) continue;
        } catch {
          anyFailed = true;
          break;
        }
        if (!emailRecipients) channels.push("EMAIL");
        emailRecipients++;
        const html = intel
          ? // PR-D4e-1: SAHA İSTİHBARATI içeriği (veri eksikliği değil).
            `Sayın ${r.name},<br><br>` +
            `Aşağıdaki <b>saha istihbaratı</b> görevi teyidinizi beklemektedir:<br><br>` +
            `<b>${entity.label}:</b><br>${entity.name}<br><br>` +
            (addressText ? `<b>Adres:</b><br>${addressText}<br><br>` : "") +
            `<b>Görev:</b><br>${task.title || "Saha teyidi"}<br>${(task.description || "").replace(/\n/g, "<br>")}<br><br>` +
            `<b>Son Tamamlama Tarihi:</b><br>${dueStr}<br><br>` +
            `<b>Kalan Süre:</b><br>${remainingStr}<br><br>` +
            `<b>Görev Önceliği:</b><br>${priorityStr}<br><br>` +
            (link ? `<b>Borçluya Git:</b><br><a href="${link}">${link}</a><br><br>` : "") +
            `Lütfen sahada teyit edip sonucu sisteme girin.<br><br>` +
            `<b>Eskalasyon:</b><br>${escalationLine}`
          : `Sayın ${r.name},<br><br>` +
            `Aşağıdaki operasyonel görev sizin çözümünüzü beklemektedir.<br><br>` +
            `<b>${entity.label}:</b><br>${entity.name}<br><br>` +
            `<b>Eksik Bilgiler:</b><br>${missingList.map((m) => `&bull; ${m}`).join("<br>")}<br><br>` +
            `<b>Oluşturulma Tarihi:</b><br>${createdStr}<br><br>` +
            `<b>Son Tamamlama Tarihi:</b><br>${dueStr}<br><br>` +
            `<b>Kalan Süre:</b><br>${remainingStr}<br><br>` +
            `<b>Görev Önceliği:</b><br>${priorityStr}<br><br>` +
            (link ? `<b>Göreve Git:</b><br><a href="${link}">${link}</a><br><br>` : "") +
            `<b>Eskalasyon:</b><br>${escalationLine}`;
        const r1 = await this.tenantNotifier.sendEmail(tenantId, r.email, subject, html);
        if (r1 === "SENT") anySent = true;
        else if (r1 === "UNCERTAIN") anyUncertain = true;
        else if (r1 === "FAILED") anyFailed = true;
      }
    }
    if (sms && office.opSmsEnabled !== false && recipients.phones.length > 0) {
      for (const r of recipients.phones) {
        try {
          if (!(await eligible(r))) continue;
        } catch {
          anyFailed = true;
          break;
        }
        if (!smsRecipients) channels.push("SMS");
        smsRecipients++;
        const msg = intel
          ? `Sayın ${r.name}, ${entity.name} için saha teyidi bekliyor${addressText ? ` (${addressText})` : ""}. ` +
            `Kalan süre: ${remainingStr}.` +
            (link ? ` ${link}` : "")
          : `Sayın ${r.name}, ${entity.name} (${entity.label.toLowerCase()}) için bilgiler eksik (${missingList.join(", ")}). ` +
            `Kalan süre: ${remainingStr}.` +
            (link ? ` ${link}` : "");
        const r2 = await this.tenantNotifier.sendSms(tenantId, r.phone, msg);
        if (r2 === "SENT") anySent = true;
        else if (r2 === "UNCERTAIN") anyUncertain = true;
        else if (r2 === "FAILED") anyFailed = true;
      }
    }

    // En az bir teslim → SENT. Belirsiz teslim FAILED'den önce gelir (retry aynı iletiyi ikinci kez gönderebilir).
    // Aksi halde gerçek hata varsa FAILED (retry), yoksa SKIPPED (self-heal).
    const result: DispatchResult = anySent ? "SENT" : anyUncertain ? "UNCERTAIN" : anyFailed ? "FAILED" : "SKIPPED";
    return { result, channels, emailRecipients, smsRecipients };
  }

}

// ───────────────────────── Saf şablon yardımcıları (test edilebilir) ─────────────────────────

/** Müvekkil görünen adı: displayName → ad+soyad → kurum adı → fallback. */
export function clientDisplayName(client: any): string {
  if (!client) return "Bilinmeyen Müvekkil";
  if (client.displayName) return client.displayName;
  const full = `${client.firstName || ""} ${client.lastName || ""}`.trim();
  if (full) return full;
  if (client.companyName) return client.companyName;
  return "Bilinmeyen Müvekkil";
}

const MISSING_FIELD_LABELS: Record<string, string> = {
  phone: "Telefon",
  email: "E-posta",
  iban: "IBAN",
  tckn: "TC Kimlik No",
  vkn: "Vergi Kimlik No",
  address: "Adres",
  taxOffice: "Vergi Dairesi",
  // PR-D4c borçlu completeness kodları
  contact: "Telefon veya E-posta",
  detsisOrName: "DETSİS veya Kurum Adı",
  deceasedName: "Muris Adı",
  heirs: "Mirasçı Bilgisi",
};

/**
 * Eksik alan kodlarını insan-okunur Türkçe etiketlere çevirir.
 * Öncelik: Task.missingFields (Json dizi) → yoksa description'daki "Eksik: a, b" metni.
 */
export function humanizeMissingFields(missingFields: any, description?: string | null): string[] {
  let codes: string[] = [];
  if (Array.isArray(missingFields)) {
    codes = missingFields.map((c) => String(c));
  } else if (description) {
    const m = description.match(/[:：]\s*(.+)$/);
    if (m) codes = m[1].split(/[,\s]+/).filter(Boolean);
  }
  if (codes.length === 0) return ["Eksik bilgi"];
  return codes.map((c) => MISSING_FIELD_LABELS[c] || c);
}

/** Türkiye saatiyle tarih-saat: "15.06.2026 14:07". */
export function formatTrDateTime(date: Date | string | null | undefined): string {
  if (!date) return "Belirtilmemiş";
  const d = typeof date === "string" ? new Date(date) : date;
  if (isNaN(d.getTime())) return "Belirtilmemiş";
  return `${turkeyDateText(d)} ${d.toLocaleTimeString("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit" })}`;
}

/** Kalan süre: "2 gün 18 saat" / "5 saat" / süresi geçtiyse "SÜRESİ GEÇTİ". */
export function formatRemaining(dueDate: Date | string | null | undefined, now: Date): string {
  if (!dueDate) return "Belirtilmemiş";
  const due = typeof dueDate === "string" ? new Date(dueDate) : dueDate;
  if (isNaN(due.getTime())) return "Belirtilmemiş";
  let ms = due.getTime() - now.getTime();
  if (ms <= 0) return "SÜRESİ GEÇTİ";
  const days = Math.floor(ms / 86_400_000);
  ms -= days * 86_400_000;
  const hours = Math.floor(ms / 3_600_000);
  if (days > 0) return hours > 0 ? `${days} gün ${hours} saat` : `${days} gün`;
  if (hours > 0) return `${hours} saat`;
  const mins = Math.max(1, Math.floor(ms / 60_000));
  return `${mins} dakika`;
}

/** Öncelik enum → Türkçe. */
export function priorityTr(priority: any): string {
  switch (priority) {
    case "LOW": return "Düşük";
    case "HIGH": return "Yüksek";
    case "URGENT": return "Acil";
    case "MEDIUM":
    default: return "Orta";
  }
}

/** PR-2 deep-link: müvekkil düzenleme modalını açar. clientId yoksa boş döner. */
export function taskDeepLink(clientId: string | null | undefined): string {
  if (!clientId) return "";
  const base = (process.env.FRONTEND_URL || "http://localhost:3002").replace(/\/$/, "");
  return `${base}/settings/clients?edit=${clientId}`;
}

/** PR-D4b deep-link: borçlu düzenleme modalını açar. debtorId yoksa boş döner. */
export function debtorDeepLink(debtorId: string | null | undefined): string {
  if (!debtorId) return "";
  const base = (process.env.FRONTEND_URL || "http://localhost:3002").replace(/\/$/, "");
  return `${base}/debtors?edit=${debtorId}`;
}

/**
 * PR-D4b: görevin muhatap varlığını çözer (müvekkil VEYA borçlu). Borçlu-bağlı görevde
 * (clientId yok, debtorId var) doğru etiket/ad/deep-link döner → eskalasyon maili patlamaz.
 */
export function escalationEntity(task: any): { label: string; name: string; link: string } {
  if (!task.clientId && task.debtorId) {
    return {
      label: "Borçlu",
      name: task.debtor?.name || "Bilinmeyen Borçlu",
      link: debtorDeepLink(task.debtorId),
    };
  }
  return {
    label: "Müvekkil",
    name: clientDisplayName(task.client),
    link: taskDeepLink(task.clientId),
  };
}

/** PR-D4e-1: görev subtype'ı DEBTOR_INTELLIGENCE mı? (saha istihbaratı ≠ veri eksikliği). */
export function isIntelligenceTask(task: any): boolean {
  return task?.taskSubType === "DEBTOR_INTELLIGENCE";
}

/** PR-D4e-1: subtype-aware mail konusu. İstihbarat "Bilgileri Eksik" DEĞİL → "Saha İstihbaratı". */
export function escalationSubject(task: any, entity: { label: string; name: string }): string {
  if (isIntelligenceTask(task)) return `[Saha İstihbaratı] ${entity.name}`;
  return `[Operasyonel Görev] ${entity.label} Bilgileri Eksik - ${entity.name}`;
}

/** PR-D4e-1: görevdeki adresi tek satır metne çevirir (istihbarat mailinde gösterilir). */
export function taskAddressText(task: any): string {
  const a = task?.address;
  if (!a) return "";
  return [a.street, a.district, a.city].filter(Boolean).join(", ");
}

/** Bir sonraki eskalasyon kademesi açıklaması. */
export function nextEscalationLine(tier: EscalationTier, nextAt: Date | null): string {
  const dateStr = nextAt ? formatTrDateTime(nextAt) : "ileri tarihte";
  if (tier === "STAFF") return `Tamamlanmazsa ${dateStr} tarihinde yönetici avukatlara bildirilecektir.`;
  if (tier === "MANAGER") return `Tamamlanmazsa ${dateStr} tarihinde kurucu/ortak avukatlara bildirilecektir.`;
  return `Tamamlanmazsa ${dateStr} tarihinde tekrar hatırlatılacaktır.`;
}
