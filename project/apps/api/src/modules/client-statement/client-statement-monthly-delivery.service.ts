import { withSystemCreation } from '../task/task-history';
import { INTERACTIVE_ONLY } from '../../common/interactive-only';
import { ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional, type OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ClientStatementStatus, type Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { OfficeService } from '@/modules/office/office.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { assertClientObjectScope } from '../client/client-object-scope';
import { refuseOutOfScopeFinanceRecord } from '../work-scope-permission/client-finance-scope';
import { ACTIVE_TENANT_WHERE } from '@/modules/tenant/tenant-lifecycle';
import { resolveSchedulerTimezone } from '../../common/scheduler-timezone';
import { ClientStatementNativeMonthlyService, resolveStatementRecipient } from './client-statement-native-monthly.service';
import { buildMonthlyStatementNoRecipientTask } from './client-statement-monthly-no-recipient-trace';
import { buildMonthlyStatementRenewalTask } from './client-statement-monthly-renewal-trace';
import { nativeMonthlyLockKey } from './client-statement-native.contract';
import { ClientStatementService } from './client-statement.service';
import { isCollectionSplitRefusal, STATEMENT_SPLIT_UNVERIFIED } from './client-statement-collection-split';
import { buildMonthlyStatementSplitTask } from './client-statement-monthly-split-trace';
import { sharedInterestCheck, STATEMENT_RENEWAL_REQUIRED, type StatementRenewalBlock } from './client-statement-shared-interest';
import {
  CLIENT_STATEMENT_UNSUPPORTED_CURRENCY_CODE,
  type ClientStatementCurrencySource,
} from './client-statement-currency-guard';
import { buildMonthlyStatementSkipTask, type MonthlyStatementSkipTraceResult } from './client-statement-monthly-skip-trace';
import { ClientStatementPdfService } from './client-statement-pdf.service';
import { resolveClientSafeFileReferences } from './client-statement-file-reference';
import { buildClientStatementRender } from './client-statement-render.mapper';
import {
  assertStatementDeliverable,
  buildStatementDeliveryMessage,
  buildStatementDeliveryTokens,
  type ClientStatementDeliveryPort,
} from './client-statement-delivery.contract';
import {
  CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS,
  isTerminalAttempt,
  truncateLedgerError,
  decideDeliveryClaim,
  canClaimStatementDelivery,
  canReopenStatementDelivery,
  isHeldDelivery,
  type ClientStatementDeliveryLedgerReservation,
  type ClientStatementDeliveryLedgerPort,
  type ClientStatementDeliveryLedgerRecord,
} from './client-statement-delivery-ledger.contract';
import { isOutboundMessagingDisabled, OUTBOUND_DISABLED_REASON } from '../notification/outbound-messaging-switch';
import { reportCronJobFailure } from '../../common/cron-failure-reporting';
import { IntegrationErrorReporter } from '@/modules/error-log/integration-error-reporter';
import {
  CLIENT_STATEMENT_MONTHLY_CRON,
  CLIENT_STATEMENT_MONTHLY_JOB_CLASS,
  buildMonthlyStatementDedupeKey,
  buildMonthlyStatementLockKey,
  resolvePreviousMonthPeriod,
  identifyMonthlyStatementPeriod,
} from './client-statement-monthly-period';

/**
 * CAD C3-B04 — AYLIK EKSTRE ÜRETİMİ VE TESLİMİ (P6).
 *
 * VARSAYILAN KAPALI: `CLIENT_STATEMENT_MONTHLY_DELIVERY` env'i açıkça `'true'`
 * olmadıkça koşu HİÇBİR sorgu çalıştırmaz, HİÇBİR ekstre üretmez, HİÇBİR mail
 * göndermez. Kalıcı schedule activation owner teyidine tabidir (ACTIVATION DEBT).
 *
 * TESLİM MODU: taşıma portu (`CLIENT_STATEMENT_DELIVERY_PORT`) bu modülde
 * KAYITLI DEĞİLDİR. Port enjekte edilmemişse koşu `PLAN_ONLY` çalışır — teslim
 * adayı hesaplanır, PDF/mail ÜRETİLMEZ ve gönderilmez. Gerçek gönderim, kalıcı
 * outbox + audit kaydıyla birlikte C3-B05'te bağlanır.
 *
 * DUPLICATE ÜRETİM: asıl garanti `ClientStatementService.createClientLevel`in
 * kendi advisory lock + period-scoped tek-ACTIVE guard'ıdır. Buradaki ön kontrol
 * yalnız gereksiz iş ve gereksiz Conflict üretimini önler; yarışta gelen Conflict
 * duplicate'in ENGELLENDİĞİ anlamına gelir ve hata olarak değil `SKIPPED` olarak
 * raporlanır.
 *
 * DUPLICATE GÖNDERİM (C3-B05): kalıcı teslim defteri portu bağlıysa idempotency
 * ONUN rezervasyonuna dayanır — yarışı kaybeden koşu `claim()`ten null alır ve
 * GÖNDERMEZ; başarı/başarısızlık kalıcı olarak damgalanır, deneme sınırına ulaşan
 * başarısızlık kanonik cron arıza raporlamasıyla (W3-F04) operatöre GÖRÜNÜR olur.
 * Port bağlı DEĞİLSE koşu, mevcut ClientNotification kaydını READ-ONLY okuyarak
 * yalnız zayıf bir koruma sağlar ve bunu `persistentDeliveryLedger: false` ile
 * açıkça raporlar — "engellendi" diye örtülmez. Kalıcı defterin tablosu şema
 * gerektirdiği için (MIGRATION OWNER = X3) adaptör bu hatta YAZILMAZ.
 */

export const CLIENT_STATEMENT_DELIVERY_PORT = 'CLIENT_STATEMENT_DELIVERY_PORT';

/** C3-B05: kalici teslim defteri (outbox) portu — sema acildiginda adaptor baglanir. */
export const CLIENT_STATEMENT_DELIVERY_LEDGER_PORT = 'CLIENT_STATEMENT_DELIVERY_LEDGER_PORT';

/** Ariza gorunurlugu icin kanonik cron job kimligi (W3-F04 konvansiyonu). */
export const CLIENT_STATEMENT_MONTHLY_JOB_ID = 'client-statement.monthlyDelivery';

/** Sistem koşusunun ürettiği ekstrelerde `generatedById` (FK yok — plain string). */
export const CLIENT_STATEMENT_MONTHLY_ACTOR = 'SYSTEM_MONTHLY_STATEMENT';

export type MonthlyDeliveryOutcome =
  | 'DELIVERED'
  | 'PLANNED'
  | 'SKIPPED_NO_RECIPIENT'
  | 'SKIPPED_EMPTY_PERIOD'
  | 'SKIPPED_ALREADY_DELIVERED'
  | 'SKIPPED_LEDGER_CLAIM_LOST'
  | 'SKIPPED_DUPLICATE_RUN'
  /** Gönderim anahtarı kapalı: teslim denenmedi, hak düşmedi; anahtar açılınca bir kez denenir. */
  | 'SKIPPED_OUTBOUND_DISABLED'
  /** E1: ekstreye girecek kayıtlarda TL dışı / belirlenemeyen para birimi var — ekstre üretilmedi (hata değil, açık atlama). */
  | 'SKIPPED_UNSUPPORTED_CURRENCY'
  | 'FAILED'
  | 'RECONCILED'
  | 'RECONCILIATION_REQUIRED';

export interface MonthlyDeliveryTargetResult {
  tenantId: string;
  clientId: string;
  outcome: MonthlyDeliveryOutcome;
  /** Üretim kararı: yeni ekstre mi, aynı dönemde zaten ACTIVE olan mı, hiç üretilmedi mi. */
  statementSource: 'GENERATED' | 'REUSED' | 'NONE';
  reason?: string;
  /** Yalnız `statement-renewal-required` ve `statement-collection-split-unverified`: gönderilmeyen / üretilmeyen ekstrenin dönemi. */
  periodKey?: string;
  /** Yalnız `statement-renewal-required`: teslimi başlamamış set güncel kuralla yenilenemedi; yoksa neden teslim kaydıdır. */
  renewalBlock?: StatementRenewalBlock;
  /** SKIPPED_UNSUPPORTED_CURRENCY, SKIPPED_NO_RECIPIENT ve otomatik koşuda `statement-renewal-required` / `statement-collection-split-unverified`: atlamanın kalıcı izi (görev) yazıldı mı? Atlama hiçbir koşulda "gönderildi" sayılmaz. */
  skipTrace?: MonthlyStatementSkipTraceResult;
  skipResolution?: import('./client-statement-monthly-skip-trace').MonthlyStatementSkipResolution;
}

export interface MonthlyDeliveryRunResult {
  enabled: boolean;
  deliveryMode: 'PLAN_ONLY' | 'PORT';
  /** Kalıcı teslim defteri runtime'a bağlı mı (X3-B03 Prisma adaptörü varsayılan kayıttır). */
  persistentDeliveryLedger: boolean;
  periodKey: string | null;
  scanned: number;
  generated: number;
  reused: number;
  delivered: number;
  planned: number;
  skipped: number;
  failed: number;
  reconciled: number;
  reconciliationRequired: number;
  targets: readonly MonthlyDeliveryTargetResult[];
}

/** Hedef satırlarının sayaçları. Callers: runMonthlyDelivery; ClientStatementController.runMonthlyDeliveryNow (yalnız kişiye dönen satırlar). */
export function tallyMonthlyTargets(targets: readonly MonthlyDeliveryTargetResult[]) {
  const counts = { generated: 0, reused: 0, delivered: 0, planned: 0, skipped: 0, failed: 0, reconciled: 0, reconciliationRequired: 0 };
  for (const target of targets) {
    if (target.statementSource === 'GENERATED') counts.generated += 1;
    if (target.statementSource === 'REUSED') counts.reused += 1;
    if (target.outcome === 'DELIVERED') counts.delivered += 1;
    else if (target.outcome === 'PLANNED') counts.planned += 1;
    else if (target.outcome === 'FAILED') counts.failed += 1;
    else if (target.outcome === 'RECONCILED') counts.reconciled += 1;
    else if (target.outcome === 'RECONCILIATION_REQUIRED') counts.reconciliationRequired += 1;
    else counts.skipped += 1;
  }
  return counts;
}

interface ClientContactRow {
  type: string | null;
  value: string | null;
  isPrimary: boolean | null;
}

interface ClientRow {
  id: string;
  tenantId: string;
  displayName: string | null;
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  contacts?: ClientContactRow[] | null;
}

@Injectable()
export class ClientStatementMonthlyDeliveryService implements OnModuleInit {
  private readonly logger = new Logger(ClientStatementMonthlyDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly statements: ClientStatementService,
    private readonly pdf: ClientStatementPdfService,
    private readonly office: OfficeService,
    @Optional() private readonly scheduler?: SchedulerRegistry,
    @Optional() @Inject(CLIENT_STATEMENT_DELIVERY_PORT)
    private readonly deliveryPort?: ClientStatementDeliveryPort,
    @Optional() @Inject(CLIENT_STATEMENT_DELIVERY_LEDGER_PORT)
    private readonly ledger?: ClientStatementDeliveryLedgerPort,
    @Optional() private readonly errorReporter?: IntegrationErrorReporter,
    @Optional() private readonly approval?: OfficeApprovalService,
    @Optional() private readonly nativeMonthly?: ClientStatementNativeMonthlyService,
  ) {}

  /** Env bayrağı — açık teyit olmadan KAPALI. */
  isEnabled(): boolean {
    return process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY === 'true';
  }

  /**
   * Cron KAYDI bayrağa bağlıdır: kapalıyken `@Cron` dekoratörünün aksine hiçbir job
   * kaydedilmez → kanonik cron envanteri (W3-F03 runtime doğrulaması) DEĞİŞMEZ.
   * Aktivasyon owner teyidine tabidir; teyit geldiğinde envanter beklentisi de o
   * aktivasyon değişikliğinin parçası olarak güncellenir (ACTIVATION DEBT).
   */
  onModuleInit(): void {
    if (INTERACTIVE_ONLY || !this.isEnabled() || !this.scheduler) return;

    // `cron` paketi @nestjs/schedule'in transitive bagimliligidir ve api paketinden
    // TIP olarak cozulmez; runtime cozumu icin require kullanilir (pdfmake ile ayni desen).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CronJob } = require('cron');
    const job = new CronJob(
      CLIENT_STATEMENT_MONTHLY_CRON,
      () => {
        void this.handleMonthlyCron();
      },
      null,
      false,
      resolveSchedulerTimezone(CLIENT_STATEMENT_MONTHLY_JOB_CLASS),
    );
    this.scheduler.addCronJob(CLIENT_STATEMENT_MONTHLY_JOB_CLASS, job as any);
    job.start();
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - onModuleInit'te bayrak açıkken kaydedilen cron (her ayın 1'i 03:00, Europe/Istanbul)
  /// </remarks>
  async handleMonthlyCron(): Promise<void> {
    if (!this.isEnabled()) return;
    const result = await this.runMonthlyDelivery(new Date());
    this.logger.log(
      `Aylık ekstre koşusu (${result.periodKey}): tarandı=${result.scanned} üretildi=${result.generated} ` +
        `yeniden-kullanıldı=${result.reused} teslim=${result.delivered} plan=${result.planned} ` +
        `atlandı=${result.skipped} başarısız=${result.failed} uzlaştırıldı=${result.reconciled} uzlaştırma-gerekli=${result.reconciliationRequired}`,
    );
  }

  async runMonthlyDelivery(
    now: Date,
    scope: { tenantId?: string; clientId?: string } = {},
  ): Promise<MonthlyDeliveryRunResult> {
    const deliveryMode: 'PLAN_ONLY' | 'PORT' = this.deliveryPort ? 'PORT' : 'PLAN_ONLY';

    if (!this.isEnabled()) {
      // Kapalıyken TEK sorgu bile çalıştırılmaz.
      return this.emptyResult(deliveryMode, null, false);
    }

    const period = resolvePreviousMonthPeriod(now);
    const clients = (await this.prisma.client.findMany({
      where: {
        isActive: true,
        // C15 PR-4A: scope'suz (cron) dal QUERY-LEVEL olarak ACTIVE tenant'a daraltılır;
        // tenant-scoped manuel dal DEĞİŞMEZ.
        ...(scope.tenantId ? { tenantId: scope.tenantId } : { tenant: ACTIVE_TENANT_WHERE }),
        ...(scope.clientId ? { id: scope.clientId } : {}),
      },
      select: {
        id: true,
        tenantId: true,
        displayName: true,
        name: true,
        firstName: true,
        lastName: true,
        email: true,
        contacts: { select: { type: true, value: true, isPrimary: true } },
      },
      orderBy: [{ tenantId: 'asc' }, { id: 'asc' }],
    })) as unknown as ClientRow[];

    const result = this.emptyResult(deliveryMode, period.periodKey, true);
    const targets: MonthlyDeliveryTargetResult[] = [];
    const deliveredInRun = new Set<string>();
    result.scanned = clients.length;

    for (const client of clients) {
      targets.push(await this.processClient(client, period, deliveredInRun, now));
    }
    targets.push(...await this.deliverHeldPeriods(scope, period.periodKey, deliveredInRun, now));

    for (const target of targets) {
      if ([STATEMENT_RENEWAL_REQUIRED, STATEMENT_SPLIT_UNVERIFIED].includes(target.reason ?? '') && target.periodKey) target.skipTrace = await this.recordRenewalTrace(target, target.periodKey);
    }

    return { ...result, ...tallyMonthlyTargets(targets), targets };
  }

  /**
   * Gönderim anahtarı kapalıyken bekletilmiş ÖNCEKİ dönemler: koşu yalnız geçen aya baktığı için anahtar sonraki ay açılırsa
   * bu dönemleri başka hiçbir otomatik yol göndermez. Gönderilebilen her satır bir kez denenir (deneme sayacı 1 olur, listeden çıkar).
   * Alıcısı olmayan ya da değişmiş satır denenmez: bekler, sonraki koşuda yeniden seçilir; koşu başına en eski 500 satır ele alınır.
   * Ekstre yeniden üretilmez; geçersiz kılınmış ekstre, pasif müvekkil ve değişmiş alıcı gönderim almaz.
   */
  private async deliverHeldPeriods(scope: { tenantId?: string; clientId?: string }, currentPeriodKey: string,
    deliveredInRun: Set<string>, now: Date): Promise<MonthlyDeliveryTargetResult[]> {
    if (!this.deliveryPort || isOutboundMessagingDisabled()) return [];
    const targets: MonthlyDeliveryTargetResult[] = [];
    for (const row of await this.ledger?.findHeldDeliveries?.(scope, currentPeriodKey) ?? []) {
      const base = { tenantId: row.tenantId, clientId: row.clientId };
      try {
        const statement = await this.statements.findOne(row.tenantId, row.statementId);
        const period = identifyMonthlyStatementPeriod(statement.periodStart, statement.periodEnd);
        const client = await this.prisma.client.findFirst({ where: { tenantId: row.tenantId, id: row.clientId, isActive: true }, include: { contacts: true } });
        const recipientEmail = client && this.resolveRecipientEmail(client);
        if (!client || !period || statement.caseId || statement.status !== 'ACTIVE') continue;
        targets.push(recipientEmail
          ? await this.deliverStatement(client, statement, period, 'REUSED', recipientEmail, deliveredInRun, now, base)
          : { ...base, outcome: 'SKIPPED_NO_RECIPIENT', statementSource: 'REUSED' });
      } catch (error: any) {
        this.logger.warn(`Bekleyen aylık ekstre işlenemedi (${row.tenantId}/${row.clientId}): ${error?.message || error}`);
        targets.push({ ...base, outcome: 'FAILED', statementSource: 'REUSED', reason: 'held-delivery-error' });
      }
    }
    return [...targets, ...await this.nativeMonthly?.deliverHeld(scope, currentPeriodKey, now) ?? []];
  }

  private async processClient(
    client: ClientRow,
    period: { periodKey: string; periodStart: Date; periodEnd: Date },
    deliveredInRun: Set<string>,
    now: Date,
  ): Promise<MonthlyDeliveryTargetResult> {
    const base = { tenantId: client.tenantId, clientId: client.id };

    const recipientEmail = this.resolveRecipientEmail(client);
    if (!recipientEmail) {
      // Kalıcı iz: e-postasız atlama yalnız koşu sayacında kalmaz; müvekkil + dönem başına TEK görev yazılır.
      return {
        ...base,
        outcome: 'SKIPPED_NO_RECIPIENT',
        statementSource: 'NONE',
        skipTrace: await this.recordNoRecipientSkipTrace(client, period.periodKey),
      };
    }

    const nativeTarget = await this.nativeMonthly?.existingTarget(client.tenantId, client.id, period, now);
    if (nativeTarget) return nativeTarget;

    let statementId: string | null = null;
    let statementSource: 'GENERATED' | 'REUSED' = 'REUSED';

    try {
      statementId = await this.findActiveClientLevelStatementId(client, period);
      if (!statementId) {
        const created = await this.statements.createClientLevel(
          client.tenantId,
          client.id,
          CLIENT_STATEMENT_MONTHLY_ACTOR,
          {
            periodStart: period.periodStart.toISOString(),
            periodEnd: period.periodEnd.toISOString(),
          } as any,
        );
        statementId = created.id;
        statementSource = 'GENERATED';
      } else {
        const renewed = await this.renewBeforeFirstDelivery(client, period, statementId);
        if (renewed) {
          statementId = renewed;
          statementSource = 'GENERATED';
        }
      }
    } catch (error: any) {
      // YR-4b: anapara / faiz ayrımı doğrulanamadı — mükerrer koşu DEĞİLDİR; ekstre üretilmedi, dönem insana bırakılır ve iz yazılır.
      if (isCollectionSplitRefusal(error)) {
        return { ...base, outcome: 'RECONCILIATION_REQUIRED', statementSource: 'NONE', reason: STATEMENT_SPLIT_UNVERIFIED, periodKey: period.periodKey };
      }
      // Yarışta ikinci koşu Conflict alır → duplicate üretim ENGELLENDİ demektir.
      if (error?.status === 409 || error?.constructor?.name === 'ConflictException') {
        return { ...base, outcome: 'SKIPPED_DUPLICATE_RUN', statementSource: 'NONE', reason: 'active-statement-race' };
      }
      // E1: para birimi sınırı ihlali — ekstre üretilmedi ve hiçbir kayıt yazılmadı; "başarısız" değil, nedeniyle atlandı.
      if (error?.response?.code === CLIENT_STATEMENT_UNSUPPORTED_CURRENCY_CODE) {
        if (this.nativeMonthly?.isEnabled()) return this.nativeMonthly.process(client.tenantId, client.id, period, now);
        const reason = String(error.response.reasonCode ?? CLIENT_STATEMENT_UNSUPPORTED_CURRENCY_CODE);
        return {
          ...base,
          outcome: 'SKIPPED_UNSUPPORTED_CURRENCY',
          statementSource: 'NONE',
          reason,
          // Kalıcı iz: atlama yalnız koşu sonucunda kalmaz; müvekkil + dönem + neden başına TEK görev yazılır (yeniden koşu mükerrer üretmez).
          skipTrace: await this.recordSkippedStatementTrace(client, period.periodKey, reason, error.response),
        };
      }
      this.logger.warn(`Aylık ekstre üretilemedi (${client.tenantId}/${client.id}): ${error?.message || error}`);
      return { ...base, outcome: 'FAILED', statementSource: 'NONE', reason: 'generate-failed' };
    }

    const skipResolution = await this.statements.resolveCurrencySkipTasks(client.tenantId, statementId);
    Object.assign(base, { skipResolution });
    const statement = await this.statements.findOne(client.tenantId, statementId);
    if (!statement.lines || statement.lines.length === 0) {
      return { ...base, outcome: 'SKIPPED_EMPTY_PERIOD', statementSource };
    }

    return this.deliverStatement(client, statement, period, statementSource, recipientEmail, deliveredInRun, now, base);
  }

  /** Caller: ClientStatementController.retryMonthlyDelivery → POST /client-statements/:id/monthly-delivery/retry. */
  async retryDeliveryForActor(tenantId: string, actorUserId: string, statementId: string, now = new Date()) {
    return this.recoverDeliveryForActor(tenantId, actorUserId, statementId, now, false);
  }

  /**
   * F07 K14 — deneme sınırı dolmuş, alıcısı değişmiş ya da hiç başlayamamış teslimi yetkili elle yeniden açar: müvekkilin
   * bugünkü adresine TEK deneme. Başarısızsa teslim yine kapalı kalır; otomatik koşu ve "güvenli tekrar" onu göndermez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.reopenMonthlyDelivery() → POST /client-statements/:id/monthly-delivery/reopen
   * </remarks>
   */
  async reopenDeliveryForActor(tenantId: string, actorUserId: string, statementId: string, now = new Date()) {
    return this.recoverDeliveryForActor(tenantId, actorUserId, statementId, now, true);
  }

  /** Targeted recovery never regenerates a statement or chooses a period from today's month. */
  private async recoverDeliveryForActor(tenantId: string, actorUserId: string, statementId: string, now: Date, reopen: boolean) {
    const actor = actorUserId ? await this.prisma.user.findFirst({ where: { id: actorUserId, tenantId, isActive: true }, select: { role: true } }) : null;
    if (!actor || actor.role === 'VIEWER' || !this.approval || !await this.approval.isApproverEligible(actorUserId, tenantId)) {
      throw new ForbiddenException('MONTHLY_DELIVERY_AUTHORITY_REQUIRED');
    }
    if (!this.isEnabled()) return { enabled: false, target: null };
    const statement = await this.statements.findOne(tenantId, statementId);
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, statement.clientId).catch(error => {
      // Kapsam dışı ekstre, var olmayan ekstreyle aynı yanıtı alır (soru 17); teslim kaydı ancak bundan sonra sorulur.
      if (error instanceof NotFoundException) return refuseOutOfScopeFinanceRecord(this.prisma, tenantId, actorUserId, 'Ekstre bulunamadı');
      throw error;
    });
    const rows = await this.prisma.clientStatementDeliveryLedger.findMany({ where: { tenantId, statementId }, take: 2 });
    if (rows.length !== 1) throw new NotFoundException('Tekil aylık teslim bulunamadı');
    const row = rows[0];
    const period = identifyMonthlyStatementPeriod(statement.periodStart, statement.periodEnd);
    const client = await this.prisma.client.findFirst({ where: { tenantId, id: row.clientId, isActive: true }, include: { contacts: true } });
    if (!client || statement.caseId || !period || period.periodKey !== row.periodKey ||
      statement.clientId !== row.clientId || statement.status !== 'ACTIVE') throw new NotFoundException('Aylık teslim kapsamı geçerli değil');
    const recipientEmail = this.resolveRecipientEmail(client);
    if (row.dedupeKey !== buildMonthlyStatementDedupeKey(statementId, period.periodKey)) {
      throw new NotFoundException('Aylık teslim anahtarı uyuşmuyor');
    }
    if (reopen && !recipientEmail) return { enabled: true, target: {
      tenantId, clientId: row.clientId, statementSource: 'REUSED', outcome: 'SKIPPED_NO_RECIPIENT', reason: 'recipient-missing',
    } };
    if (!recipientEmail || (!reopen && recipientEmail !== row.recipientEmail)) return { enabled: true, target: {
      tenantId, clientId: row.clientId, statementSource: 'REUSED', outcome: 'RECONCILIATION_REQUIRED', reason: 'recipient-scope-changed',
    } };
    if (!this.ledger?.inspectDelivery || !this.ledger.claimDelivery || !this.ledger.finishDelivery || !this.ledger.reconcileSent) {
      throw new ForbiddenException('MONTHLY_DELIVERY_RECOVERY_UNAVAILABLE');
    }
    return { enabled: true, target: await this.deliverStatement(client, statement, period, 'REUSED', recipientEmail,
      new Set(), now, { tenantId, clientId: row.clientId }, actorUserId, reopen) };
  }

  private async deliverStatement(client: ClientRow, statement: Awaited<ReturnType<ClientStatementService['findOne']>>,
    period: { periodKey: string }, statementSource: 'GENERATED' | 'REUSED', recipientEmail: string,
    deliveredInRun: Set<string>, now: Date, base: { tenantId: string; clientId: string }, actorUserId?: string, reopen = false): Promise<MonthlyDeliveryTargetResult> {
    const dedupeKey = buildMonthlyStatementDedupeKey(statement.id, period.periodKey);
    if (deliveredInRun.has(dedupeKey)) {
      return { ...base, outcome: 'SKIPPED_ALREADY_DELIVERED', statementSource, reason: 'in-run-ledger' };
    }

    if (!this.ledger) {
      // Kalici defter bagli DEGILKEN idempotency yalniz mevcut ClientNotification
      // kaydindan okunabilir (READ-ONLY); bu, kalici defterin yerine GECMEZ.
      const alreadySent = await this.prisma.clientNotification.findFirst({
        where: { tenantId: client.tenantId, dedupeKey, status: 'SENT' },
        select: { id: true },
      });
      if (alreadySent) {
        return { ...base, outcome: 'SKIPPED_ALREADY_DELIVERED', statementSource, reason: 'notification-ledger' };
      }
    }

    if (!this.deliveryPort) {
      // PLAN_ONLY: PDF uretilmez, mail kurulmaz, gonderim yapilmaz.
      return { ...base, outcome: 'PLANNED', statementSource };
    }

    const input: ClientStatementDeliveryLedgerReservation = {
      tenantId: client.tenantId, clientId: client.id, statementId: statement.id, dedupeKey,
      periodKey: period.periodKey, recipientEmail, now, actorUserId, auditActorId: actorUserId ?? CLIENT_STATEMENT_MONTHLY_ACTOR,
      ...(reopen ? { reopen } : {}),
    };
    const paired = !!this.ledger?.inspectDelivery;
    if (paired) {
      try {
        const evidence = await this.ledger!.inspectDelivery!(input);
        if (evidence.notificationStatus === 'SENT') {
          const reconciled = await this.ledger!.reconcileSent!(input);
          return { ...base, statementSource, outcome: reconciled ? 'RECONCILED' : 'RECONCILIATION_REQUIRED', reason: 'durable-notification-sent' };
        }
        if (['PENDING', 'CONFLICT'].includes(evidence.notificationStatus) || evidence.ledger?.status === 'SENT') {
          return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: 'notification-outcome-unresolved' };
        }
        if (reopen) {
          if (evidence.otherPeriodDelivery) return { ...base, statementSource, outcome: 'SKIPPED_ALREADY_DELIVERED', reason: 'period-delivery-exists' };
          if (!canReopenStatementDelivery(evidence.ledger, evidence.notificationStatus, !!evidence.recipientChanged)) {
            return { ...base, statementSource, outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'delivery-not-closed' };
          }
        } else {
          const decision = decideDeliveryClaim(evidence.ledger, now);
          if (decision.action === 'SKIP') return { ...base, statementSource, outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: decision.reason };
          if (!canClaimStatementDelivery(evidence.ledger?.status, evidence.notificationStatus, actorUserId, isHeldDelivery(evidence.ledger))) {
            return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: 'failed-pair-required' };
          }
        }
      } catch (error) {
        if (error instanceof ForbiddenException || error instanceof NotFoundException) throw error;
        return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: 'delivery-evidence-unavailable' };
      }
    }

    // K1-B: ortak dosyanın toplam faizini taşıyan belge müvekkile gitmez. Gönderilmiş / belirsiz teslim yukarıda sonuçlanmıştır;
    // buraya gelen belge ne denenir ne bekletilir, teslim kaydı değişmez ve yetkiliye bırakılır.
    const stale = await sharedInterestCheck(this.prisma, client.tenantId).statement(statement).catch(() => null);
    if (stale === null) return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: 'delivery-evidence-unavailable' };
    if (stale) return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: STATEMENT_RENEWAL_REQUIRED, periodKey: period.periodKey };
    // YR-4b: anapara / faiz ayrımı doğrulanamayan belge de gönderilmez ve bekletilmez.
    const split = await this.statements.collectionSplitVerified({
      tenantId: client.tenantId, clientId: client.id, caseId: statement.caseId, periodStart: statement.periodStart, periodEnd: statement.periodEnd, documentAt: statement.createdAt, statementId: statement.id,
    }).catch(() => null);
    if (split === null) return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: 'delivery-evidence-unavailable' };
    if (!split) return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: STATEMENT_SPLIT_UNVERIFIED, periodKey: period.periodKey };

    if (isOutboundMessagingDisabled()) {
      // Hiç denenmemiş gönderim hak düşürmez: rezervasyon alınmaz, taşıyıcıya gidilmez. Otomatik koşu dönemi bekletir.
      try {
        if (!actorUserId) await this.ledger?.holdDelivery?.(input);
      } catch (error: any) {
        this.logger.warn(`Aylık ekstre bekletilemedi (${dedupeKey}): ${error?.message || error}`);
        return { ...base, outcome: 'RECONCILIATION_REQUIRED', statementSource, reason: 'delivery-evidence-unavailable' };
      }
      return { ...base, outcome: 'SKIPPED_OUTBOUND_DISABLED', statementSource, reason: OUTBOUND_DISABLED_REASON };
    }

    // Kalici defter bagliysa rezervasyon ONUN unique kisitina dayanir: yarisi
    // kaybeden kosu null alir ve GONDERMEZ (cift gonderim yapisal olarak imkansiz).
    let reservation: ClientStatementDeliveryLedgerRecord | null = null;
    if (this.ledger) {
      try {
        reservation = paired ? await this.ledger.claimDelivery!(input) : await this.ledger.claim({
          tenantId: client.tenantId,
          clientId: client.id,
          statementId: statement.id,
          dedupeKey,
          periodKey: period.periodKey,
          recipientEmail,
          now,
        });
      } catch (error: any) {
        if (error instanceof ForbiddenException || error instanceof NotFoundException) throw error;
        this.logger.warn(`Teslim defteri rezervasyonu alinamadi (${dedupeKey}): ${error?.message || error}`);
        if (this.errorReporter) reportCronJobFailure(this.errorReporter, CLIENT_STATEMENT_MONTHLY_JOB_ID, new Error('Delivery claim unavailable'), {
          tenantId: client.tenantId, reasonCode: 'STATEMENT_DELIVERY_CLAIM_FAILED', metadata: { dedupeKey },
        });
        return { ...base, outcome: 'FAILED', statementSource, reason: 'ledger-claim-error' };
      }
      if (!reservation) {
        return { ...base, outcome: 'SKIPPED_LEDGER_CLAIM_LOST', statementSource, reason: 'ledger-claim-lost' };
      }
    }

    try {
      assertStatementDeliverable(statement.status as ClientStatementStatus, recipientEmail);

      const caseIds = statement.lines
        .map((line: any) => line.caseId)
        .filter((id: any): id is string => typeof id === 'string' && id.length > 0);
      const fileReferences = await resolveClientSafeFileReferences(
        this.prisma,
        client.tenantId,
        client.id,
        caseIds,
      );
      const office = await this.office.getOfficeIdentity(client.tenantId);

      const render = buildClientStatementRender({
        statement: statement as any,
        officeName: office?.name ?? '',
        clientName: this.resolveClientName(client),
        fileReferences,
      });
      const pdf = await this.pdf.render(render, statement.status as ClientStatementStatus);
      const message = buildStatementDeliveryMessage({ render, recipientEmail, pdf });

      const sent = await this.deliveryPort.send(message, {
        tenantId: client.tenantId,
        clientId: client.id,
        caseId: statement.caseId ?? null,
        statementId: statement.id,
        dedupeKey,
        periodKey: period.periodKey,
        actorId: CLIENT_STATEMENT_MONTHLY_ACTOR,
        ...(reservation?.retryFailed ? { retryFailed: true, retryNotificationId: reservation.retryNotificationId } : {}),
        ...(reservation?.assertStatementDelivery ? { assertStatementDelivery: reservation.assertStatementDelivery } : {}),
        tokens: buildStatementDeliveryTokens(render),
      });
      if (paired && reservation) {
        const state = await this.ledger!.finishDelivery!(input, reservation, !!sent?.success, sent?.errorCode);
        if (state === 'UNCERTAIN') return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: 'delivery-outcome-unresolved' };
        if (state === 'FAILED') {
          this.reportTerminalFailure(client.tenantId, dedupeKey, reservation.attempts, sent?.errorCode ?? 'delivery-failed');
          return { ...base, statementSource, outcome: 'FAILED', reason: sent?.errorCode ?? 'delivery-failed' };
        }
        deliveredInRun.add(dedupeKey);
        return { ...base, statementSource, outcome: sent?.success && !sent.reconciled ? 'DELIVERED' : 'RECONCILED' };
      }
      if (!sent?.success) {
        await this.recordDeliveryFailure(client.tenantId, dedupeKey, reservation, sent?.errorCode, now);
        return { ...base, outcome: 'FAILED', statementSource, reason: sent?.errorCode || 'delivery-failed' };
      }

      // Mail GİTTİ. Damga yazılamazsa sonuç FAILED'a çevrilmez (aksi hâlde retry
      // ikinci bir mail gönderirdi); bunun yerine olay operatöre GÖRÜNÜR kılınır —
      // damgasız kalan gönderim sessizce yutulmaz.
      deliveredInRun.add(dedupeKey);
      if (this.ledger) {
        try {
          await this.ledger.markSent(dedupeKey, now);
        } catch (ledgerError: any) {
          const detail = truncateLedgerError(ledgerError?.message);
          this.logger.error(`Teslim defteri SENT damgası yazılamadı (${dedupeKey}): ${detail}`);
          if (this.errorReporter) {
            reportCronJobFailure(this.errorReporter, CLIENT_STATEMENT_MONTHLY_JOB_ID, new Error(detail), {
              tenantId: client.tenantId,
              reasonCode: 'STATEMENT_DELIVERY_SENT_MARK_FAILED',
              metadata: { dedupeKey },
            });
          }
        }
      }
      return { ...base, outcome: 'DELIVERED', statementSource };
    } catch (error: any) {
      if (paired && reservation) {
        try {
          const state = await this.ledger!.finishDelivery!(input, reservation, false, 'delivery-error');
          if (state === 'FAILED') this.reportTerminalFailure(client.tenantId, dedupeKey, reservation.attempts, 'delivery-error');
          return { ...base, statementSource, outcome: state === 'FAILED' ? 'FAILED' : state === 'SENT' ? 'RECONCILED' : 'RECONCILIATION_REQUIRED', reason: 'delivery-error' };
        } catch {
          return { ...base, statementSource, outcome: 'RECONCILIATION_REQUIRED', reason: 'delivery-state-write-failed' };
        }
      }
      this.logger.warn(`Aylık ekstre teslim edilemedi (${client.tenantId}/${client.id}): ${error?.message || error}`);
      await this.recordDeliveryFailure(client.tenantId, dedupeKey, reservation, error?.message, now);
      return { ...base, outcome: 'FAILED', statementSource, reason: 'delivery-error' };
    }
  }

  /**
   * K1-B / K3-A — hiç teslim denenmemiş, ortak dosyanın toplam faizini taşıyan etkin genel ekstreyi güncel kuralla yeniler: eski belge
   * içeriği değişmeden SUPERSEDED olur. Dönemin teslimi (eski ya da para birimi başına, herhangi bir durumda) başlamışsa yenilemez:
   * ikinci gönderim doğmasın diye karar `deliverStatement` kapısına ve insana kalır. Kontrol teslim rezervasyonuyla aynı dönem
   * kilidi altında yinelenir. Yeni ekstrenin kimliği; yenileme gerekmiyorsa null.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - processClient() → aynı dönemde etkin ekstre bulunduğunda
   * </remarks>
   */
  private async renewBeforeFirstDelivery(client: ClientRow, period: { periodKey: string; periodStart: Date; periodEnd: Date }, statementId: string): Promise<string | null> {
    const statement = await this.statements.findOne(client.tenantId, statementId);
    if (!await sharedInterestCheck(this.prisma, client.tenantId).statement(statement)) return null;
    const scope = { tenantId: client.tenantId, clientId: client.id, periodKey: period.periodKey };
    const started = async (db: Prisma.TransactionClient) =>
      await db.clientStatementDeliveryLedger.count({ where: scope }) > 0 ||
      await db.clientStatementNativeDelivery.count({ where: scope }) > 0 ||
      await db.clientNotification.count({
        where: { tenantId: client.tenantId, clientId: client.id, dedupeKey: { startsWith: 'STATEMENT_MONTHLY', endsWith: `:${period.periodKey}` } },
      }) > 0;
    if (await started(this.prisma)) return null;
    let deliveryStarted = false;
    try {
      const renewed = await this.statements.supersede(client.tenantId, statementId, CLIENT_STATEMENT_MONTHLY_ACTOR,
        { periodStart: period.periodStart.toISOString(), periodEnd: period.periodEnd.toISOString() },
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${nativeMonthlyLockKey(client.tenantId, client.id, period.periodKey)}, 0))`;
          deliveryStarted = await started(tx);
          if (deliveryStarted) throw new ConflictException('Dönemin teslimi başlamış.');
        });
      return renewed.id;
    } catch (error) {
      // Eşzamanlı koşu / kullanıcı ekstreyi bu arada yenilediyse bu koşu geri durur.
      if (await this.findActiveClientLevelStatementId(client, period) !== statementId) throw new ConflictException('Ekstre bu arada yenilendi.');
      if (deliveryStarted) return null;
      throw error;
    }
  }

  /** Caller: runMonthlyDelivery() → `statement-renewal-required` ya da `statement-collection-split-unverified` ile gönderilmeyen her hedef (genel ekstre ve para birimi başına set). */
  private async recordRenewalTrace({ tenantId, clientId, renewalBlock, reason }: MonthlyDeliveryTargetResult, periodKey: string): Promise<MonthlyStatementSkipTraceResult> {
    try {
      const client = await this.prisma.client.findFirstOrThrow({ where: { tenantId, id: clientId } });
      const input = { tenantId, clientId, clientName: this.resolveClientName(client), periodKey };
      const data = reason === STATEMENT_SPLIT_UNVERIFIED ? buildMonthlyStatementSplitTask(input) : buildMonthlyStatementRenewalTask({ ...input, renewalBlock });
      await this.prisma.task.create({ data: withSystemCreation(data, 'MONTHLY_STATEMENT_RENEWAL') });
      return 'CREATED';
    } catch (error: any) {
      if (error?.code === 'P2002') return 'ALREADY_RECORDED';
      const detail = truncateLedgerError(error?.message);
      this.logger.error(`Gönderilmeyen aylık ekstrenin izi yazılamadı (${tenantId}/${clientId}/${periodKey}): ${detail}`);
      if (this.errorReporter) {
        reportCronJobFailure(this.errorReporter, CLIENT_STATEMENT_MONTHLY_JOB_ID, new Error(detail), {
          tenantId, reasonCode: 'STATEMENT_SKIP_TRACE_WRITE_FAILED', metadata: { periodKey },
        });
      }
      return 'WRITE_FAILED';
    }
  }

  /**
   * E1 atlamasının KALICI izi: (büro, müvekkil, dönem, neden) başına tek görev. `Task.dedupeKey` UNIQUE olduğundan ikinci yazım
   * P2002 alır → `ALREADY_RECORDED` (mükerrer iz yok; eşzamanlı koşular da tek kayıt bırakır). Yazım hatası GİZLENMEZ:
   * `WRITE_FAILED` döner, günlüğe yazılır ve cron arıza raporuna (kanonik W3-F04) düşer. Atlama "gönderildi" sayılmaz ve
   * teslim defterine (statementId zorunlu FK) HİÇBİR kayıt yazılmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - processClient() → statements.createClientLevel E1 ile reddedildiğinde (SKIPPED_UNSUPPORTED_CURRENCY)
   * </remarks>
   */
  private async recordSkippedStatementTrace(
    client: ClientRow,
    periodKey: string,
    reasonCode: string,
    response: { currencies?: unknown; sources?: unknown },
  ): Promise<MonthlyStatementSkipTraceResult> {
    const data = buildMonthlyStatementSkipTask({
      tenantId: client.tenantId,
      clientId: client.id,
      clientName: this.resolveClientName(client),
      periodKey,
      reasonCode,
      currencies: Array.isArray(response?.currencies) ? (response.currencies as string[]) : [],
      sources: Array.isArray(response?.sources) ? (response.sources as ClientStatementCurrencySource[]) : [],
    });
    try {
      await this.prisma.task.create({ data: withSystemCreation(data, 'MONTHLY_STATEMENT_SKIP') });
      return 'CREATED';
    } catch (error: any) {
      if (error?.code === 'P2002') return 'ALREADY_RECORDED';
      const detail = truncateLedgerError(error?.message);
      this.logger.error(`Atlanan aylık ekstre izi yazılamadı (${client.tenantId}/${client.id}/${periodKey}): ${detail}`);
      if (this.errorReporter) {
        reportCronJobFailure(this.errorReporter, CLIENT_STATEMENT_MONTHLY_JOB_ID, new Error(detail), {
          tenantId: client.tenantId,
          reasonCode: 'STATEMENT_SKIP_TRACE_WRITE_FAILED',
          metadata: { periodKey },
        });
      }
      return 'WRITE_FAILED';
    }
  }

  /**
   * Basarisizligi KALICI olarak damgalar ve terminal ise operatore GORUNUR kilar.
   * "Sadece logger.warn ile kaybolan" gonderim kabul edilmez: defter bagliysa kayit
   * damgalanir, deneme sinirina ulasildiginda kanonik cron ariza raporlamasi (W3-F04)
   * tetiklenir. Defter bagli degilse bu sinir `persistentDeliveryLedger: false` ile
   * raporlanir — sessizce "kaydedildi" DENMEZ.
   */
  private async recordDeliveryFailure(
    tenantId: string,
    dedupeKey: string,
    reservation: ClientStatementDeliveryLedgerRecord | null,
    message: string | null | undefined,
    now: Date,
  ): Promise<void> {
    const attempts = reservation?.attempts ?? 1;
    const error = truncateLedgerError(message);
    this.logger.warn(
      `Aylik ekstre teslimi basarisiz (${dedupeKey}, deneme ${attempts}/${CLIENT_STATEMENT_DELIVERY_MAX_ATTEMPTS}): ${error}`,
    );

    if (this.ledger) {
      try {
        await this.ledger.markFailed(dedupeKey, attempts, error, now);
      } catch (ledgerError: any) {
        this.logger.error(
          `Teslim defteri basarisizlik damgasi yazilamadi (${dedupeKey}): ${ledgerError?.message || ledgerError}`,
        );
      }
    }

    this.reportTerminalFailure(tenantId, dedupeKey, attempts, error);
  }

  private reportTerminalFailure(tenantId: string, dedupeKey: string, attempts: number, error: string) {
    if (isTerminalAttempt(attempts) && this.errorReporter) {
      reportCronJobFailure(this.errorReporter, CLIENT_STATEMENT_MONTHLY_JOB_ID, new Error(error), {
        tenantId,
        reasonCode: 'STATEMENT_DELIVERY_TERMINAL_FAILURE',
        metadata: { dedupeKey, attempts },
      });
    }
  }

  /**
   * Aynı dönemde ACTIVE client-level ekstre var mı? Eşzamanlı koşular advisory
   * lock ile serileştirilir (üretim garantisi createClientLevel'da; bu kontrol
   * gereksiz iş ve gereksiz Conflict üretimini önler).
   */
  private async findActiveClientLevelStatementId(
    client: ClientRow,
    period: { periodKey: string; periodStart: Date; periodEnd: Date },
  ): Promise<string | null> {
    const lockKey = buildMonthlyStatementLockKey(client.tenantId, client.id, period.periodKey);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      const existing = await tx.clientStatement.findFirst({
        where: {
          tenantId: client.tenantId,
          clientId: client.id,
          caseId: null,
          periodStart: period.periodStart,
          periodEnd: period.periodEnd,
          status: ClientStatementStatus.ACTIVE,
        },
        select: { id: true },
      });
      return existing?.id ?? null;
    });
  }

  /** Kanonik alıcı çözümü (ClientNotificationService.sendEmail deseni — yeni yetki modeli KURULMAZ). */
  private resolveRecipientEmail(client: ClientRow): string | null {
    return resolveStatementRecipient(client);
  }

  private resolveClientName(client: ClientRow): string {
    return (
      client.displayName ||
      client.name ||
      [client.firstName, client.lastName].filter(Boolean).join(' ').trim() ||
      'Müvekkil'
    );
  }

  private emptyResult(
    deliveryMode: 'PLAN_ONLY' | 'PORT',
    periodKey: string | null,
    enabled: boolean,
  ): MonthlyDeliveryRunResult {
    return {
      enabled,
      deliveryMode,
      persistentDeliveryLedger: !!this.ledger,
      periodKey,
      scanned: 0,
      generated: 0,
      reused: 0,
      delivered: 0,
      planned: 0,
      skipped: 0,
      failed: 0,
      reconciled: 0,
      reconciliationRequired: 0,
      targets: [],
    };
  }

  /**
   * E-postasız atlamanın KALICI izi: (büro, müvekkil, dönem) başına tek görev. `Task.dedupeKey` UNIQUE olduğundan ikinci yazım
   * P2002 alır → `ALREADY_RECORDED` (yeniden koşu ve eşzamanlı koşu tek kayıt bırakır; tamamlanmış görev diriltilmez). Yazım
   * hatası GİZLENMEZ: `WRITE_FAILED` döner, günlüğe yazılır ve cron arıza raporuna düşer. Ekstre üretilmez, teslim defterine
   * kayıt yazılmaz, gönderim denenmez. Yeniden gönderim, alıcı değiştirme ve otomatik kapanış YOKTUR: müvekkile sonradan
   * e-posta eklenmesi bu görevi kapatmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - processClient() → kanonik alıcı çözümü e-posta bulamadığında (SKIPPED_NO_RECIPIENT)
   * </remarks>
   */
  private async recordNoRecipientSkipTrace(client: ClientRow, periodKey: string): Promise<MonthlyStatementSkipTraceResult> {
    const data = buildMonthlyStatementNoRecipientTask({
      tenantId: client.tenantId,
      clientId: client.id,
      clientName: this.resolveClientName(client),
      periodKey,
    });
    try {
      await this.prisma.task.create({ data: withSystemCreation(data, 'MONTHLY_STATEMENT_NO_RECIPIENT') });
      return 'CREATED';
    } catch (error: any) {
      if (error?.code === 'P2002') return 'ALREADY_RECORDED';
      const detail = truncateLedgerError(error?.message);
      this.logger.error(`E-postasız aylık ekstre atlamasının izi yazılamadı (${client.tenantId}/${client.id}/${periodKey}): ${detail}`);
      if (this.errorReporter) {
        reportCronJobFailure(this.errorReporter, CLIENT_STATEMENT_MONTHLY_JOB_ID, new Error(detail), {
          tenantId: client.tenantId,
          reasonCode: 'STATEMENT_SKIP_TRACE_WRITE_FAILED',
          metadata: { periodKey },
        });
      }
      return 'WRITE_FAILED';
    }
  }
}
