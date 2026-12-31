import { currentRecipientOffice, EscalationRecipients, escalationDeliveryCheck, activeRecipientWhere, filterFrozenRecipients, OfficeWorkPoolReader, WorkPoolReadError } from '../office/work-pool/office-work-pool-reader.service';
import { Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantNotifier, type DispatchResult } from "./tenant-notifier.service";
import {
  computeCaseTaskEscalationUpdate,
  channelsForCaseTaskTier,
  CaseTaskTier,
  CaseTaskEscalationConfig,
} from "./case-task-escalation-logic";
import { caseTaskEscalationSubject, buildCaseTaskEmailHtml, buildCaseTaskSmsText } from "./case-task-escalation-content";
import { SCHEDULER_TIMEZONE } from "../../common/scheduler-timezone";
import { reportCronJobFailure } from "../../common/cron-failure-reporting";
import { runWithOverlapGuard } from "../../common/scheduler-overlap-guard";
import { IntegrationErrorReporter } from "../error-log/integration-error-reporter";
import { ACTIVE_TENANT_WHERE } from "../tenant/tenant-lifecycle";
import { approvedOfficeHolidays } from "../owner-confirmation/calendar-review";
import { businessHolidayQuery } from "../greeting/business-calendar";
import { fullBusinessDaysBetween, type HolidayRow } from "../greeting/turkey-business-days";
import { systemTaskHistoryRow } from "../task/task-history";
import { isCaseTaskEscalationEnabled, recordCaseTaskEscalationRun } from "./case-task-escalation-status";
import { REVIEW_OVERDUE_BUSINESS_DAYS, TASK_REVIEW_EVENT, TASK_REVIEW_STATUS } from "../task/task-review";

/** Owner kararı 1-A: kontrole gönderilen iş bu kadar iş günü bakılmazsa kontrolcü uyarılır. */

/**
 * D-G3b — Dosya görevi (case-linked LEGAL_WORKFLOW) owner-first eskalasyon motoru.
 * Operasyonel OperationalEscalationService'ten TAMAMEN AYRI (K-D1): ayrı cron, ayrı alan/enum
 * (case* + CaseTaskTier), ayrı audit tablosu (CaseTaskEscalationEvent). Hedef sorgu DİSJOİNT
 * (LEGAL_WORKFLOW + caseId) → bir görev asla iki motorda işlenmez.
 *
 * FLAG: CASE_TASK_ESCALATION_ENABLED (varsayılan OFF). Kapalıyken cron hiçbir şey yapmaz
 * (prod'da kapalı; açma kararı D-G6). processCaseTaskEscalations() flag'den bağımsız çağrılabilir (test).
 *
 * Reuse: computeCaseTaskEscalationUpdate/channelsForCaseTaskTier (D-G2) · TenantNotifier (D-G1) ·
 * CaseTaskEscalationEvent (D-G3a) · formatRemaining/formatTrDateTime/priorityTr (operasyonel saf helper).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - @Cron(EVERY_HOUR) scheduledRun() (flag açıksa): eskalasyon + bakılmayan kontrol uyarısı (owner kararı 1-A)
 * </remarks>
 */
@Injectable()
export class CaseTaskEscalationService {
  private readonly logger = new Logger(CaseTaskEscalationService.name);

  constructor(
    private prisma: PrismaService,
    private tenantNotifier: TenantNotifier,
    private errorReporter: IntegrationErrorReporter,
    private readonly pools: OfficeWorkPoolReader = OfficeWorkPoolReader.fromPrisma(prisma),
  ) {}

  // W3-F07: overlap guard yalniz bu cron-entrypoint'i sarar — processCaseTaskEscalations()
  // manuel/test cagrisi icin (flag'den bagimsiz) cagrilabilir kalir.
  @Cron(CronExpression.EVERY_HOUR, { name: 'CaseTaskEscalationService.scheduledRun', timeZone: SCHEDULER_TIMEZONE })
  async scheduledRun(): Promise<void> {
    if (!isCaseTaskEscalationEnabled()) return; // FLAG OFF → çalışmaz (D-G6'da açılır)
    const result = await runWithOverlapGuard('CaseTaskEscalationService.scheduledRun', async () => {
      let failed = false;
      try {
        failed = !!(await this.processCaseTaskEscalations()).taskErrors;
      } catch (error) {
        failed = true;
        this.logger.error("Dosya görevi eskalasyon turu hatası:", error);
        reportCronJobFailure(this.errorReporter, "caseTaskEscalation.scheduledRun", error);
      }
      try {
        if ((await this.processOverdueReviewAlerts()).failed) failed = true;
      } catch (error) {
        failed = true;
        this.logger.error("Bakılmayan kontrol uyarısı turu hatası:", error);
        reportCronJobFailure(this.errorReporter, "caseTaskEscalation.overdueReviewAlerts", error);
      }
      recordCaseTaskEscalationRun(failed);
    });
    if (result === 'SKIPPED_ALREADY_RUNNING') {
      this.logger.warn("[scheduler] CaseTaskEscalationService.scheduledRun already running, skipping");
    }
  }

  /**
   * Tek görevin (ya da `taskId` yoksa tek büronun okumasının) hatası: yazılır, bildirilir, tur sıradakiyle sürer.
   * Çağrıldığı yerler: processCaseTaskEscalations(), processOverdueReviewAlerts().
   */
  private reportItemFailure(jobId: string, error: unknown, tenantId: string, taskId?: string): void {
    this.logger.error(`${jobId}: tenant ${tenantId}${taskId ? `, task ${taskId}` : ""} işlenemedi:`, error);
    reportCronJobFailure(this.errorReporter, jobId, error, { tenantId });
  }

  /**
   * Tüm tenant'ların caseId'li + LEGAL_WORKFLOW görevlerini (atanmış olsun olmasın) owner-first işler.
   * Lazy-adopt: caseEscalationLevel=null görev RESPONSIBLE'dan başlatılır (creator dokunulmaz).
   * Flag'den BAĞIMSIZ — doğrudan çağrılabilir (test/manuel).
   * Bir görevin hatası ötekileri durdurmaz; yalnız ileti gittikten sonra "bildirildi" kaydı yazılamazsa tur durur.
   * `taskErrors`: beklenmeyen hatayla işlenemeyen görev / okunamayan büro sayısı (yalnız varsa); `failed` bunları da içerir.
   */
  async processCaseTaskEscalations(
    now: Date = new Date()
  ): Promise<{ processed: number; notified: number; skipped: number; failed: number; taskErrors?: number }> {
    let processed = 0;
    let notified = 0;
    let skipped = 0;
    let failed = 0;
    let taskErrors = 0;
    const itemFailed = (error: unknown, tenantId: string, taskId?: string) => {
      failed++;
      taskErrors++;
      this.reportItemFailure("caseTaskEscalation.scheduledRun", error, tenantId, taskId);
    };

    // C15-S1-MODIFIED PR-2: eleme QUERY-LEVEL. Yüklem enumeration sorgusunun KENDİSİNDE;
    // "önce hepsini çek sonra ele" YAPILMAZ (aradaki pencerede ACTIVE olmayan tenant seçilirdi).
    const tenants = await this.prisma.tenant.findMany({
      where: ACTIVE_TENANT_WHERE,
      include: { office: true },
    });

    turn: for (const tenant of tenants) {
      const office = tenant.office;
      if (!office) continue;

      // DİSJOİNT hedef sorgu: operasyonel motor OPERATIONAL_COMPLETENESS işler; bu motor
      // LEGAL_WORKFLOW + caseId. Disjointlik kategori+caseId ile korunur. G4b: `assigneeId`
      // filtresi KALDIRILDI — atanmamış ama geç görev de Dosya Sorumlusu'na eskale olur.
      const tasks = await this.prisma.task.findMany({
        where: {
          tenantId: tenant.id,
          taskCategory: "LEGAL_WORKFLOW",
          caseId: { not: null },
          case: { tenantId: tenant.id },
          status: { in: ["PENDING", "IN_PROGRESS"] },
        },
        include: { case: { select: { fileNumber: true } } },
      }).catch(error => {
        itemFailed(error, tenant.id);
        return [];
      });

      const cfg: CaseTaskEscalationConfig = {
        ownerDays: office.caseTaskOwnerDays,
        teamLeadDays: office.caseTaskTeamLeadDays,
        managerDays: office.caseTaskManagerDays,
        repeatMonths: office.opRepeatMonths, // FOUNDER periyodik tekrar (operasyonel ile aynı)
        hasTeamLead: (office.escalationTeamLeadLawyerIds?.length || 0) > 0,
      };

      for (const task of tasks) {
        processed++;
        let delivered = false; // ileti gitti (ya da gitmiş olabilir), "bildirildi" kaydı henüz yazılmadı
        try {
          const prevLevel = task.caseEscalationLevel as CaseTaskTier | null;
          const upd = computeCaseTaskEscalationUpdate(
            {
              createdAt: task.createdAt,
              caseEscalationLevel: prevLevel,
              caseLastNotifiedLevel: task.caseLastNotifiedLevel as CaseTaskTier | null,
              caseNextFollowUpAt: task.caseNextFollowUpAt,
            },
            cfg,
            now
          );

          // Audit: tier GERÇEKTEN ilerlediyse iz bırak (lazy-adopt'ta prevLevel=null → TIER_ADVANCED yok).
          if (prevLevel && upd.caseEscalationLevel !== prevLevel) {
            await this.recordEvent(tenant.id, task.caseId as string, task.id, {
              eventType: "TIER_ADVANCED",
              fromLevel: prevLevel,
              toLevel: upd.caseEscalationLevel,
            });
          }

          // retry-safety: guard (caseLastNotifiedLevel) yalnız SENT'te ilerler; zaman çizelgesi her zaman kalıcı.
          // Zaman çizelgesi ve baseline guard gönderimden ÖNCE yazılır: görev yazılamıyorsa ileti hiç gitmez
          // (yoksa sürekli yazım hatasında her görevin iletisi her saat yinelenirdi).
          await this.prisma.task.update({
            where: { id: task.id },
            data: {
              caseEscalationLevel: upd.caseEscalationLevel,
              caseLastNotifiedLevel: upd.notifyTier ? upd.caseLastNotifiedLevelOnFailure : upd.caseLastNotifiedLevel,
              caseNextFollowUpAt: upd.caseNextFollowUpAt,
            },
          });

          if (upd.notifyTier) {
            const outcome = await this.dispatch(tenant.id, office, task, upd.notifyTier, now, upd.caseNextFollowUpAt);
            if (outcome.result === "SENT") {
              notified++;
              delivered = true;
            } else if (outcome.result === "UNCERTAIN") {
              // K-EK-21: iletilmiş olabilir → guard ilerler, kendiliğinden yeniden gönderilmez; gönderildi de sayılmaz.
              delivered = true;
              failed++;
              this.logger.warn(
                `Dosya görevi eskalasyon gönderiminin sonucu BELİRSİZ → yeniden gönderilmeyecek: ` +
                  `tenant ${tenant.id}, task ${task.id}, tier ${upd.notifyTier}`
              );
            } else {
              if (outcome.result === "FAILED") {
                failed++;
                this.logger.warn(
                  `Dosya görevi eskalasyon gönderimi BAŞARISIZ → guard ilerletilmedi (retry): ` +
                    `tenant ${tenant.id}, task ${task.id}, tier ${upd.notifyTier}`
                );
              } else {
                skipped++;
              }
            }

            await this.recordEvent(tenant.id, task.caseId as string, task.id, {
              eventType: `NOTIFICATION_${outcome.result === "UNCERTAIN" ? "FAILED" : outcome.result}`,
              toLevel: upd.notifyTier,
              channel: outcome.channels.length ? outcome.channels.join(",") : null,
              deliveryStatus: outcome.result,
              metadata: {
                channels: outcome.channels,
                emailRecipients: outcome.emailRecipients,
                smsRecipients: outcome.smsRecipients,
                notifyTier: upd.notifyTier,
              },
            });

            if (delivered) {
              await this.prisma.task.update({ where: { id: task.id }, data: { caseLastNotifiedLevel: upd.caseLastNotifiedLevel } });
            }
          }
        } catch (error) {
          itemFailed(error, tenant.id, task.id);
          if (delivered) {
            // Bu görevin iletisi sonraki turda yinelenir; tur sürseydi aynı arıza sıradaki her görevde yineleme üretirdi.
            this.logger.error(`Dosya görevi eskalasyon turu durduruldu: ileti gitti, "bildirildi" kaydı yazılamadı (task ${task.id})`);
            break turn;
          }
        }
      }
    }

    this.logger.log(
      `Dosya görevi eskalasyon turu: processed=${processed} notified=${notified} skipped=${skipped} failed=${failed}`
    );
    return { processed, notified, skipped, failed, ...(taskErrors ? { taskErrors } : {}) };
  }

  /**
   * Owner kararı 1-A: iki iş günüdür kontrol bekleyen görev için görev geçmişine bir uyarı olayı yazar. Kontrolcü uyarıyı
   * GET /tasks/review-alerts ile uygulama içinde görür; e-posta / SMS gönderilmez, görev değişmez. Aynı bekleyiş
   * (`reviewSubmittedAt`) için tek olay yazılır; görev satırı kilidi eşzamanlı turları ve kontrol kararını sıraya sokar.
   *
   * Bir görevin hatası öteki görevleri ve büroları durdurmaz; sonraki tur o görevi yeniden dener.
   *
   * R06 / S28: uyarının GÖRÜNMESİ bu tura bağlı değildir; ekran ucu süreyi okurken hesaplar. Bu tur yalnız geçmişe iz bırakır.
   *
   * Çağrıldığı yer: scheduledRun() (motor açıksa). Bayraktan bağımsız çağrılabilir (test).
   */
  async processOverdueReviewAlerts(now: Date = new Date()): Promise<{ raised: number; failed: number }> {
    const awaiting = { status: "IN_PROGRESS", reviewStatus: TASK_REVIEW_STATUS.AWAITING } as const;
    const tasks = await this.prisma.task.findMany({
      where: { ...awaiting, reviewSubmittedAt: { not: null }, tenant: ACTIVE_TENANT_WHERE },
      select: { id: true, tenantId: true, reviewSubmittedAt: true },
    });
    const holidays = new Map<string, HolidayRow[]>();
    let raised = 0;
    let failed = 0;
    for (const { id, tenantId, reviewSubmittedAt } of tasks) {
      if (!reviewSubmittedAt) continue;
      try {
        let days = holidays.get(tenantId);
        if (!days) {
          ({ rows: days } = await approvedOfficeHolidays(this.prisma, tenantId, await this.prisma.specialDay.findMany(businessHolidayQuery(tenantId))));
          holidays.set(tenantId, days);
        }
        if (fullBusinessDaysBetween(reviewSubmittedAt, now, days) < REVIEW_OVERDUE_BUSINESS_DAYS) continue;
        raised += await this.prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
          if (!(await tx.task.count({ where: { id, tenantId, ...awaiting, reviewSubmittedAt } }))) return 0;
          const toValue = reviewSubmittedAt.toISOString();
          const event = { tenantId, taskId: id, eventType: TASK_REVIEW_EVENT.OVERDUE_ALERT, toValue };
          if (await tx.taskHistoryEvent.count({ where: event })) return 0;
          await tx.taskHistoryEvent.create({
            data: systemTaskHistoryRow({
              tenantId, taskId: id, producer: "REVIEW_OVERDUE_ALERT",
              change: { eventType: event.eventType, fromValue: null, toValue },
            }),
          });
          return 1;
        });
      } catch (error) {
        failed++;
        this.reportItemFailure("caseTaskEscalation.overdueReviewAlerts", error, tenantId, id);
      }
    }
    return { raised, failed };
  }

  /** Append-only audit (best-effort; yazım hatası motoru BOZMAZ). */
  private async recordEvent(
    tenantId: string,
    caseId: string,
    taskId: string,
    ev: {
      eventType: string;
      fromLevel?: CaseTaskTier | null;
      toLevel?: CaseTaskTier | null;
      channel?: string | null;
      deliveryStatus?: string | null;
      metadata?: any;
    }
  ): Promise<void> {
    try {
      await this.prisma.caseTaskEscalationEvent.create({
        data: {
          tenantId,
          caseId,
          taskId,
          eventType: ev.eventType as any,
          fromLevel: (ev.fromLevel as any) ?? null,
          toLevel: (ev.toLevel as any) ?? null,
          channel: ev.channel ?? null,
          deliveryStatus: ev.deliveryStatus ?? null,
          metadata: ev.metadata ?? undefined,
        },
      });
    } catch (e: any) {
      this.logger.warn(`CaseTaskEscalationEvent yazılamadı (task ${taskId}, ${ev.eventType}): ${e?.message}`);
    }
  }

  /** Bir tier için alıcıları çözer. L0=case GERÇEK-KİŞİ owner (Lawyer/Staff, legacy sorumluPersonel fallback); L1=teamLead; L2/L3=Lawyer sorgusu. */
  private async resolveRecipients(
    tenantId: string,
    _office: unknown,
    task: any,
    tier: CaseTaskTier
  ): Promise<EscalationRecipients> {
    if (tier === "RESPONSIBLE") {
      // G4b: Dosya Sorumlusu = case'in GERÇEK KİŞİ owner'ı (Lawyer/Staff), task.assignee (doer) DEĞİL.
      // Öncelik: responsibleLawyer → responsibleStaff → legacy sorumluPersonel (User) fallback.
      const empty = { emails: [], phones: [] };
      if (!task.caseId) return empty;
      // Turu başlatan sorgudan sonra sorumlu, iletişim bilgisi veya erişim değişmiş olabilir.
      const account = { select: { tenantId: true, isActive: true } } as const;
      const c = await this.prisma.case.findFirst({
        where: { tenantId, id: task.caseId },
        select: {
          responsibleLawyer: { select: { id: true, tenantId: true, isActive: true, userId: true, user: account, name: true, surname: true, email: true } },
          responsibleStaff: { select: { id: true, tenantId: true, isActive: true, userId: true, user: account, firstName: true, lastName: true, email: true } },
          sorumluPersonel: { select: { id: true, tenantId: true, isActive: true, name: true, surname: true, email: true } },
        },
      });
      if (!c) return empty;
      const active = (card: NonNullable<typeof c.responsibleLawyer | typeof c.responsibleStaff>) =>
        card.tenantId === tenantId && card.isActive && (!card.userId || (card.user?.tenantId === tenantId && card.user.isActive));
      const lawyer = c.responsibleLawyer;
      if (lawyer?.email) {
        if (!active(lawyer)) return empty;
        if (!(await filterFrozenRecipients(this.prisma, tenantId, "LAWYER", [lawyer])).length) return empty;
        return { emails: [{ id: lawyer.id, name: `${lawyer.name || ""} ${lawyer.surname || ""}`.trim(), email: lawyer.email }], phones: [] };
      }
      const staff = c.responsibleStaff;
      if (staff?.email) {
        if (!active(staff)) return empty;
        if (!(await filterFrozenRecipients(this.prisma, tenantId, "STAFF", [staff])).length) return empty;
        return { emails: [{ id: staff.id, name: `${staff.firstName || ""} ${staff.lastName || ""}`.trim(), email: staff.email }], phones: [] };
      }
      const legacy = c.sorumluPersonel; // geçiş dönemi fallback'i (User)
      if (legacy?.email) {
        if (legacy.tenantId !== tenantId || !legacy.isActive) return empty;
        return { emails: [{ id: legacy.id, name: `${legacy.name || ""} ${legacy.surname || ""}`.trim(), email: legacy.email }], phones: [] };
      }
      return { emails: [], phones: [] }; // owner yok → dispatch SKIPPED (fail-safe)
    }

    const office = await currentRecipientOffice(this.prisma, tenantId);
    if (!office) throw new WorkPoolReadError();
    if (tier === "TEAM_LEAD") {
      const ids: string[] = office.escalationTeamLeadLawyerIds || [];
      if (ids.length === 0) return { emails: [], phones: [] }; // K-D2: yapılandırılmamış → skip
      const candidates = await this.prisma.lawyer.findMany({
        where: { ...activeRecipientWhere(tenantId), id: { in: ids } },
        select: { id: true, name: true, surname: true, email: true },
      });
      const lawyers = await filterFrozenRecipients(this.prisma, tenantId, "LAWYER", candidates);
      return {
        emails: lawyers.filter((l) => !!l.email).map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.trim(), email: l.email as string })),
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
        emails: lawyers.filter((l) => !!l.email).map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.trim(), email: l.email as string })),
        phones: [],
      };
    }

    // FOUNDER (+ SMS)
    const founderIds = await this.pools.lawyers(tenantId, "ESCALATION_FOUNDER", office.escalationFounderLawyerIds);
    const candidates = founderIds.length
      ? await this.prisma.lawyer.findMany({ where: { ...activeRecipientWhere(tenantId), id: { in: founderIds } }, select: { id: true, name: true, surname: true, email: true, mobilePhone: true } })
      : await this.prisma.lawyer.findMany({ where: { ...activeRecipientWhere(tenantId), role: { in: ["OWNER", "PARTNER"] } }, select: { id: true, name: true, surname: true, email: true, mobilePhone: true } });
    const founders = await filterFrozenRecipients(this.prisma, tenantId, "LAWYER", candidates);
    return {
      emails: founders.filter((l) => !!l.email).map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.trim(), email: l.email as string })),
      phones: founders.filter((l) => !!l.mobilePhone).map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.trim(), phone: l.mobilePhone as string })),
    };
  }

  /**
   * Bildirimi TenantNotifier ile gönderir (D-G1). İçerik ŞİMDİLİK BASİT (zengin şablon D-G4).
   * SENT (≥1 teslim) / FAILED (sağlayıcı hatası→retry) / SKIPPED (alıcı/yapılandırma yok).
   */
  private async dispatch(
    tenantId: string,
    office: any,
    task: any,
    tier: CaseTaskTier,
    now: Date,
    nextAt: Date | null
  ): Promise<{ result: DispatchResult; channels: string[]; emailRecipients: number; smsRecipients: number }> {
    const { email, sms } = channelsForCaseTaskTier(tier);
    const resolve = () => this.resolveRecipients(tenantId, office, task, tier);
    const eligible = escalationDeliveryCheck(resolve);
    let recipients;
    try {
      recipients = await resolve();
    } catch (error) {
      if (!(error instanceof WorkPoolReadError)) throw error;
      return { result: "FAILED", channels: [], emailRecipients: 0, smsRecipients: 0 };
    }

    if (recipients.emails.length === 0 && recipients.phones.length === 0) {
      this.logger.warn(`Dosya görevi eskalasyon skipped: ${tier} alıcısı yok (tenant ${tenantId}, task ${task.id})`);
      return { result: "SKIPPED", channels: [], emailRecipients: 0, smsRecipients: 0 };
    }

    const subject = caseTaskEscalationSubject(task, tier);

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
        const html = buildCaseTaskEmailHtml({ recipientName: r.name, task, tier, now, nextAt });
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
        const msg = buildCaseTaskSmsText({ recipientName: r.name, task, now });
        const r2 = await this.tenantNotifier.sendSms(tenantId, r.phone, msg);
        if (r2 === "SENT") anySent = true;
        else if (r2 === "UNCERTAIN") anyUncertain = true;
        else if (r2 === "FAILED") anyFailed = true;
      }
    }

    // Belirsiz teslim FAILED'den önce gelir: retry aynı iletiyi ikinci kez gönderebilir.
    const result: DispatchResult = anySent ? "SENT" : anyUncertain ? "UNCERTAIN" : anyFailed ? "FAILED" : "SKIPPED";
    return { result, channels, emailRecipients, smsRecipients };
  }
}
