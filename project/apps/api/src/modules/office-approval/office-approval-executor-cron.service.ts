import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OfficeApprovalExecutionStatus, OfficeApprovalStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { OfficeApprovalExecutorService } from './office-approval-executor.service';
import { readOfficeApprovalExecutorConfig } from './office-approval-executor.config';
import { isRetryBackoffElapsed } from './office-approval-executor-backoff';
import { SCHEDULER_TIMEZONE } from '../../common/scheduler-timezone';
import { reportCronJobFailure } from '../../common/cron-failure-reporting';
import { runWithOverlapGuard } from '../../common/scheduler-overlap-guard';
import { IntegrationErrorReporter } from '../error-log/integration-error-reporter';
import { AuditService } from '../audit/audit.service';
import { settleExpiredFinanceAuthority } from '../work-scope-permission/finance-authority-change';

// P4-5B/P4-5C-2 — OfficeApproval executor AUTOMATION (config-gated cron). Onaylanmış (APPROVED/APPROVED_WITH_CHANGES) NOT_RUN
// backlog'unu deferred yürütür + stuck RUNNING'i reconcile eder + FAILED satırları BOUNDED retry eder. Yetki+karar P4-4'te; burası zamanlayıcı.
//
// KESİN (Ulaş kilidi):
//  - CONFIG-GATED, DEFAULT OFF: enabled=false → prisma'ya HİÇ dokunmaz, sessiz no-op (retention K3 modeli). Merge → runtime SIFIR değişir.
//  - EVERY_30_MINUTES (R3): @Cron literal (env-driven OLAMAZ — decorator class-load'da değerlenir).
//  - SIRA: PASS-1 RUNNING reconcile → PASS-2 NOT_RUN scan → PASS-FAILED bounded retry (5C-2).
//  - CROSS-TENANT (cron'un tek tenantId'si yok; her satırın kendi tenantId'si executor'a geçer) · SIRALI (concurrency=1).
//  - PER-ROW try/catch → satır hatası tick'i ASLA düşürmez (Ulaş ek-kilidi). execute()/executeRetry()/reconcile() beklenen yarışlarda THROW eder.
//  - P4-5C-2 BOUNDED RETRY: PASS-FAILED yalnız executionStatus=FAILED AND retryCount<MAX_ATTEMPTS AND backoff-elapsed tarar;
//    exhausted (retryCount>=MAX) ENUMERATE EDİLMEZ → sonsuz-döngü YOK. backoff = base×2^(retryCount-1) cap'li (saf helper).
//  - VISIBILITY = tick başına özet log (R4); counters/groupBy API YOK. Mutation actor=approverUserId (executor içinde, K4);
//    cron-actor='SYSTEM_CRON' yalnız "kim tetikledi" trigger context'i (resmi case-history/audit actor'ı DEĞİL).
//  - PUBLIC ROUTE YOK · MIGRATION YOK (kolonlar 5C-1'de) · CHANGE_STATUS controller değişmez (executor PURE service çağırır).
//
// /// <remarks>
// /// Çağrıldığı yerler: @Cron timer (otomatik, enabled ise) + testler runSweep()'i DOĞRUDAN çağırır. HTTP route YOK.
// /// </remarks>

const CRON_ACTOR = 'SYSTEM_CRON';
const EXECUTABLE_STATUSES = [OfficeApprovalStatus.APPROVED, OfficeApprovalStatus.APPROVED_WITH_CHANGES];
const SCOPE = { actionCode: 'CHANGE_STATUS', targetType: 'LegalCase' } as const;

export interface ExecutorSweepResult {
  enabled: boolean;
  scanned: number;
  applied: number;
  failed: number;
  stale: number;
  reconciled: number;
  /** P4-5C-2: bu tick'te bounded-retry denenen FAILED satır sayısı (backoff-elapsed). Sonuçları applied/failed/stale'e katılır. */
  retried: number;
}

@Injectable()
export class OfficeApprovalExecutorCronService {
  private readonly logger = new Logger(OfficeApprovalExecutorCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly executor: OfficeApprovalExecutorService,
    private readonly errorReporter: IntegrationErrorReporter,
    private readonly audit: AuditService,
  ) {}

  // W3-F07: overlap guard yalniz bu cron-entrypoint'i sarar — runSweep() testler icin
  // bagimsiz cagrilabilir kalir (dogrudan cagiran testlerin donus degeri sozlesmesi degismez).
  @Cron(CronExpression.EVERY_30_MINUTES, { name: 'officeApprovalExecutor', timeZone: SCHEDULER_TIMEZONE })
  async handleCron(): Promise<void> {
    const result = await runWithOverlapGuard('officeApprovalExecutor', async () => {
      try {
        // S2 (owner 31.12.2026): süresi dolan mali yetkinin onayları yeniden onaya döner. Yürütme açmaz; yürütme ayarından bağımsızdır.
        await settleExpiredFinanceAuthority(this.prisma, this.audit);
      } catch (error) {
        this.logger.error('Süresi dolan mali yetki işlenemedi:', error);
        reportCronJobFailure(this.errorReporter, 'officeApprovalExecutorCron.settleExpiredFinanceAuthority', error);
      }
      try {
        await this.runSweep();
      } catch (error) {
        this.logger.error('OfficeApproval executor tick hatası:', error);
        reportCronJobFailure(this.errorReporter, 'officeApprovalExecutorCron.handleCron', error);
      }
    });
    if (result === 'SKIPPED_ALREADY_RUNNING') {
      this.logger.warn('[scheduler] officeApprovalExecutor already running, skipping');
    }
  }

  /**
   * Tek tick: PASS-1 RUNNING reconcile → PASS-2 NOT_RUN scan. Testler DOĞRUDAN çağırır.
   * enabled=false → prisma'ya dokunmadan no-op döner. Satır hataları YUTULUR (app/tick düşmez). FAILED ENUMERATE EDİLMEZ.
   */
  async runSweep(): Promise<ExecutorSweepResult> {
    const config = readOfficeApprovalExecutorConfig();
    if (!config.enabled) {
      // default-off: prisma'ya HİÇ erişmeden no-op (spam log YOK).
      return { enabled: false, scanned: 0, applied: 0, failed: 0, stale: 0, reconciled: 0, retried: 0 };
    }

    let scanned = 0;
    let applied = 0;
    let failed = 0;
    let stale = 0;
    let reconciled = 0;
    let retried = 0;

    // PASS-1 — RUNNING reconcile (P4-5C-1 PRECISE: runningStartedAt stuckCutoff'tan eski olanlar; taze in-flight claim ATLANIR).
    //   runningStartedAt=null → pre-migration orphan → eligible. stuckCutoff = now - STUCK_TIMEOUT.
    const stuckCutoff = new Date(Date.now() - config.stuckTimeoutMinutes * 60_000);
    const running = await this.prisma.officeApprovalRequest.findMany({
      where: {
        status: { in: EXECUTABLE_STATUSES },
        executionStatus: OfficeApprovalExecutionStatus.RUNNING,
        ...SCOPE,
        OR: [{ runningStartedAt: { lte: stuckCutoff } }, { runningStartedAt: null }],
      },
      select: { id: true, tenantId: true },
      orderBy: { createdAt: 'asc' },
      take: config.batchSize,
    });
    for (const row of running) {
      try {
        await this.executor.reconcileStuckRunning(row.id, row.tenantId, stuckCutoff);
        reconciled++;
      } catch (e) {
        // beklenen yarış: canlı executor önce terminalize etti → markExecution* count=0 Conflict → logla+devam.
        this.logger.warn(`reconcile satır ${row.id} atlandı: ${(e as Error)?.message ?? e}`);
      }
    }

    // PASS-2 — NOT_RUN scan (onaylı backlog drain; YALNIZ NOT_RUN → FAILED retry YOK, R1=A).
    const pending = await this.prisma.officeApprovalRequest.findMany({
      where: { status: { in: EXECUTABLE_STATUSES }, executionStatus: OfficeApprovalExecutionStatus.NOT_RUN, ...SCOPE },
      select: { id: true, tenantId: true },
      orderBy: { createdAt: 'asc' },
      take: config.batchSize,
    });
    for (const row of pending) {
      scanned++;
      try {
        const r = await this.executor.execute(row.id, row.tenantId, CRON_ACTOR);
        if (r.executionStatus === OfficeApprovalExecutionStatus.SUCCEEDED) applied++;
        else if (r.executionStatus === OfficeApprovalExecutionStatus.FAILED) failed++;
        else if (r.executionStatus === OfficeApprovalExecutionStatus.STALE) stale++;
      } catch (e) {
        // execute() beklenen yarışlarda THROW eder (Conflict/BadRequest/NotFound) → satır hatası tick'i DÜŞÜRMEZ (Ulaş ek-kilidi).
        this.logger.warn(`execute satır ${row.id} atlandı: ${(e as Error)?.message ?? e}`);
      }
    }

    // PASS-FAILED — P4-5C-2 BOUNDED retry: FAILED + retryCount<MAX + backoff-elapsed → executeRetry. exhausted (retryCount>=MAX)
    //   ENUMERATE EDİLMEZ (sonsuz-döngü yok). Cheap SQL pre-filter: lastRetryAt<=now-base ∨ null (pre-migration); precise backoff JS'te.
    const now = new Date();
    const backoffPrefilter = new Date(now.getTime() - config.backoffBaseMinutes * 60_000);
    const failedRows = await this.prisma.officeApprovalRequest.findMany({
      where: {
        status: { in: EXECUTABLE_STATUSES },
        executionStatus: OfficeApprovalExecutionStatus.FAILED,
        ...SCOPE,
        retryCount: { lt: config.maxAttempts },
        OR: [{ lastRetryAt: { lte: backoffPrefilter } }, { lastRetryAt: null }],
      },
      select: { id: true, tenantId: true, retryCount: true, lastRetryAt: true },
      orderBy: { createdAt: 'asc' },
      take: config.batchSize,
    });
    for (const row of failedRows) {
      // precise backoff (per retryCount; SQL pre-filter yalnız base ile kabaca süzdü → tam eligibility JS'te).
      if (!isRetryBackoffElapsed(row.lastRetryAt, row.retryCount, config.backoffBaseMinutes, config.backoffMaxMinutes, now)) {
        continue; // backoff dolmadı → bu tick atla
      }
      retried++;
      try {
        const r = await this.executor.executeRetry(row.id, row.tenantId, CRON_ACTOR, config.maxAttempts);
        if (r.executionStatus === OfficeApprovalExecutionStatus.SUCCEEDED) applied++;
        else if (r.executionStatus === OfficeApprovalExecutionStatus.FAILED) failed++;
        else if (r.executionStatus === OfficeApprovalExecutionStatus.STALE) stale++;
      } catch (e) {
        // executeRetry beklenen yarışlarda THROW eder (Conflict/BadRequest) → satır hatası tick'i DÜŞÜRMEZ.
        this.logger.warn(`retry satır ${row.id} atlandı: ${(e as Error)?.message ?? e}`);
      }
    }

    // R4 — tick başına özet log (counters API YOK).
    this.logger.log(
      `P4-5C tick: scanned=${scanned} applied=${applied} failed=${failed} stale=${stale} reconciled=${reconciled} retried=${retried}`,
    );
    return { enabled: true, scanned, applied, failed, stale, reconciled, retried };
  }
}
