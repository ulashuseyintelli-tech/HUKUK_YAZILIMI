/**
 * v28 Outbox Service
 * 
 * Action queue sistemi - idempotent action dispatch.
 * Python v28_decision_timeline/db/schema.sql'den port edildi.
 * 
 * Action Types:
 * - open_lock: Redis/DB lock açma
 * - enqueue: Celery/queue'ya iş ekleme
 * - send_email: Email gönderme
 * - send_sms: SMS gönderme
 * - uyap_submit: UYAP'a belge gönderme
 * - notify_client: Müvekkile bildirim
 */
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AggregateVersionAllocator } from '../domain-event-ingest';
import { OutboxScope, outboxScopeWhere } from './outbox-scope';
import { outboxActorWhere } from './recovery-scope';
import type { PredefinedOutboxSkip } from './outbox-predefined-skips';
import {
  getIcrabotOutboxMaxAttempts,
  getIcrabotOutboxRetryBaseMs,
  getIcrabotOutboxStaleClaimMs,
} from './outbox.constants';

export type OutboxStatus = 'pending' | 'sent' | 'done' | 'failed' | 'dead';

export interface OutboxFailureMarkResult {
  status: Extract<OutboxStatus, 'failed' | 'dead'>;
  attemptCount: number;
  nextRetryAt: Date | null;
}

export interface OutboxStaleRecoveryResult {
  recoveredCount: number;
  failedCount: number;
  deadCount: number;
  cutoff: Date;
}

export interface CompletePredefinedSkipParams {
  actionId: string;
  caseId: string;
  tenantId: string;
  runId: string | null;
  actionType: string;
  /** Satırın kaynak olay kimliği (payload.eventId). */
  eventId: unknown;
  skip: PredefinedOutboxSkip;
}

export type PredefinedSkipOutcome = 'COMPLETED' | 'SOURCE_EVENT_NOT_FOUND' | 'CLAIM_LOST';

export interface CreateOutboxActionParams {
  caseId: string;
  /**
   * outbox-tenancy Adım A: write-time tenant capture — ZORUNLU (fail-closed).
   * Üreticiler tenantId taşımak zorunda; sessiz NULL yazımı tip + runtime guard ile engellenir.
   */
  tenantId: string;
  actionType: string;
  idempotencyKey: string;
  payload: Record<string, any>;
  runId?: string;
}

// OpenAPI spec uyumlu response format
export interface OutboxActionResponse {
  action_id: string;
  run_id: string | null;
  case_id: string;
  action_type: string;
  idempotency_key: string;
  payload: Record<string, any>;
  status: OutboxStatus;
  attempt_count: number;
  last_error: Record<string, any> | null;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string | null;
}

@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);
  private readonly maxAttempts = getIcrabotOutboxMaxAttempts();
  private readonly retryBaseMs = getIcrabotOutboxRetryBaseMs();
  private readonly staleClaimMs = getIcrabotOutboxStaleClaimMs();
  private readonly versionAllocator = new AggregateVersionAllocator();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Outbox'a yeni action ekler (idempotent)
   * Aynı idempotencyKey varsa null döner
   *
   * @remarks
   * Çağrıldığı yerler:
   * - EngineRunnerService.<rule-action-dispatch>() → engine-runner.service.ts:220 (kural aksiyonu enqueue; tenantId=scope)
   * - SeedService.<seed-uyap-events>() → seed.service.ts:110 (demo/seed enqueue; tenantId=seed)
   * NOT: domain-event-ingest.service.ts:122 outbox satırını DOĞRUDAN (bu servisi baypas ederek) yazar;
   *      orada da ayrı runtime guard var (Adım A).
   * outbox-tenancy Adım A: tenantId ZORUNLU — fail-closed guard ile sessiz NULL yazımı engellenir.
   */
  async createAction(params: CreateOutboxActionParams): Promise<string | null> {
    // outbox-tenancy Adım A: fail-closed tenant guard. Tip zorunlu kılsa da untyped/`as any`
    // çağrılara karşı runtime koruma; NULL tenant satırı yazmak yerine throw.
    if (!params.tenantId) {
      throw new Error(
        `outbox_tenant_required: createAction tenantId olmadan çağrıldı (caseId=${params.caseId}, actionType=${params.actionType})`,
      );
    }

    // Check idempotency
    const existing = await (this.prisma as any).icrabotOutboxAction.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });

    if (existing) {
      this.logger.debug(`Outbox action duplicate (ignored): ${params.actionType} - ${params.idempotencyKey}`);
      return null;
    }

    const action = await (this.prisma as any).icrabotOutboxAction.create({
      data: {
        caseId: params.caseId,
        tenantId: params.tenantId, // write-time tenant capture (Adım A: zorunlu + guard'lı)
        actionType: params.actionType,
        idempotencyKey: params.idempotencyKey,
        payload: params.payload,
        runId: params.runId,
        status: 'pending',
        attemptCount: 0,
      },
    });

    this.logger.debug(`Outbox action created: ${params.actionType} (id=${action.id})`);
    return action.id;
  }

  /**
   * Pending action'ları döner (dispatch için).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.processPendingActions() → pending action dispatch listesi
   * /// - OutboxController.getPending() → GET /icrabot/v28/outbox/pending (operasyonel görünürlük)
   * /// </remarks>
   */
  async getPendingActions(scope: OutboxScope, limit = 100): Promise<any[]> {
    return (this.prisma as any).icrabotOutboxAction.findMany({
      where: {
        ...(await outboxActorWhere(this.prisma, scope)),
        status: 'pending',
        OR: [
          { nextRetryAt: null },
          { nextRetryAt: { lte: new Date() } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  }
  /**
   * Retry edilebilir failed action'ları döner.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.processRetryableActions() → failed + due action retry dispatch listesi
   * /// </remarks>
   */
  async getRetryableActions(scope: OutboxScope, limit = 100): Promise<any[]> {
    return (this.prisma as any).icrabotOutboxAction.findMany({
      where: {
        ...(await outboxActorWhere(this.prisma, scope)),
        status: 'failed',
        nextRetryAt: { lte: new Date() },
        attemptCount: { lt: this.maxAttempts },
      },
      orderBy: { nextRetryAt: 'asc' },
      take: limit,
    });
  }

  /**
   * Dispatch öncesi action'ı atomik şekilde claim eder.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.dispatch() → cron/manual çakışmasında aynı action'ın çift çalışmasını engeller
   * /// </remarks>
   */
  async claimForProcessing(actionId: string): Promise<boolean> {
    const result = await (this.prisma as any).icrabotOutboxAction.updateMany({
      where: {
        id: actionId,
        status: { in: ['pending', 'failed'] },
        attemptCount: { lt: this.maxAttempts },
      },
      data: { status: 'sent' },
    });

    return result.count === 1;
  }

  /**
   * Stale claim durumunda kalan sent outbox action'larını retry/dead-letter akışına geri alır.
   * Dedicated lockedAt/claimedAt/sentAt alanı olmadığı için cutoff updatedAt üzerinden hesaplanır.
   * TenantId alanına dokunmaz; satırdaki tenantId aynen korunur.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - OutboxCronService.processOutboxActions() → @Cron(EVERY_MINUTE) pending/retryable tüketimden önce stale claim recovery
   * /// </remarks>
   */
  async recoverStaleProcessingActions(now = new Date()): Promise<OutboxStaleRecoveryResult> {
    const cutoff = new Date(now.getTime() - this.staleClaimMs);
    const lastError = {
      error: 'STALE_OUTBOX_CLAIM_RECOVERED',
      previousStatus: 'sent',
      recoveredAt: now.toISOString(),
      cutoff: cutoff.toISOString(),
    };

    const dead = await (this.prisma as any).icrabotOutboxAction.updateMany({
      where: {
        status: 'sent',
        updatedAt: { lte: cutoff },
        attemptCount: { gte: this.maxAttempts - 1 },
      },
      data: {
        status: 'dead',
        attemptCount: { increment: 1 },
        lastError,
        nextRetryAt: null,
      },
    });

    const failed = await (this.prisma as any).icrabotOutboxAction.updateMany({
      where: {
        status: 'sent',
        updatedAt: { lte: cutoff },
        attemptCount: { lt: this.maxAttempts - 1 },
      },
      data: {
        status: 'failed',
        attemptCount: { increment: 1 },
        lastError,
        nextRetryAt: now,
      },
    });

    return {
      recoveredCount: dead.count + failed.count,
      failedCount: failed.count,
      deadCount: dead.count,
      cutoff,
    };
  }
  /**
   * Action'ı başarılı olarak işaretler.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.dispatch() → handler başarı sonrası outbox action tamamlama
   * /// </remarks>
   */
  async markDone(actionId: string): Promise<void> {
    await (this.prisma as any).icrabotOutboxAction.update({
      where: { id: actionId },
      data: {
        status: 'done',
        attemptCount: { increment: 1 },
        lastError: null,
        nextRetryAt: null,
      },
    });
  }
  /**
   * S40: önceden tanımlı atlamayı gerekçesiyle çizelgeye yazar ve satırı kapatır — ikisi TEK işlemde.
   *
   * - Kaynak olay aynı dosyada aynı türle kayıtlı değilse etki kanıtsızdır; hiçbir şey yazılmaz.
   * - Dosya kilidi altında aynı satırın atlama kaydı aranır; varsa ikincisi yazılmaz (yineleme çoğaltmaz).
   * - Satır artık işlemde değilse (status `sent` değil) hiçbir şey yazılmaz: CLAIM_LOST.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.dispatch() → işleyicisi olmayan ama kapalı atlama listesinde bulunan olay
   * /// </remarks>
   */
  async completePredefinedSkip(params: CompletePredefinedSkipParams): Promise<PredefinedSkipOutcome> {
    const { eventId } = params;
    if (typeof eventId !== 'string' || eventId.length === 0) return 'SOURCE_EVENT_NOT_FOUND';
    const eventType = params.actionType.slice('EVENT_PUBLISHED:'.length);

    return this.prisma.$transaction(async (tx): Promise<PredefinedSkipOutcome> => {
      const aggregateVersion = await this.versionAllocator.next(tx, params.caseId);
      const source = await tx.icrabotTimelineEntry.findFirst({
        where: { caseId: params.caseId, type: eventType, body: { path: ['header', 'eventId'], equals: eventId } },
        select: { id: true },
      });
      if (!source) return 'SOURCE_EVENT_NOT_FOUND';

      const closed = await tx.icrabotOutboxAction.updateMany({
        where: { id: params.actionId, status: 'sent' },
        data: { status: 'done', attemptCount: { increment: 1 }, lastError: Prisma.DbNull, nextRetryAt: null },
      });
      if (closed.count !== 1) return 'CLAIM_LOST';

      const existing = await tx.icrabotTimelineEntry.findFirst({
        where: {
          caseId: params.caseId,
          type: 'OUTCOME',
          AND: [
            { body: { path: ['action_id'], equals: params.actionId } },
            { body: { path: ['status'], equals: 'skipped' } },
          ],
        },
        select: { id: true },
      });
      if (!existing) {
        await tx.icrabotTimelineEntry.create({
          data: {
            caseId: params.caseId,
            tenantId: params.tenantId,
            type: 'OUTCOME',
            title: 'Olay için ayrı işlem gerekmedi',
            severity: 'info',
            body: {
              action_id: params.actionId,
              action_type: params.actionType,
              status: 'skipped',
              event_id: eventId,
              reason: params.skip.reason,
              effect_completed_at: params.skip.effectCompletedAt,
            },
            runId: params.runId,
            source: 'system',
            aggregateVersion,
          },
        });
      }
      return 'COMPLETED';
    });
  }

  /**
   * Action'ı başarısız olarak işaretle (retry için).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.dispatch() → handler hatası sonrası retry/dead-letter status güncellemesi
   * /// </remarks>
   */
  async markFailed(
    actionId: string,
    error: string,
    retryDelayMs = this.retryBaseMs,
  ): Promise<OutboxFailureMarkResult> {
    const failure = await this.nextFailureState(actionId, retryDelayMs);
    await (this.prisma as any).icrabotOutboxAction.update({
      where: { id: actionId },
      data: { ...failure, lastError: { error, timestamp: new Date().toISOString() } },
    });
    return failure;
  }

  /**
   * S40: `markFailed` ile aynı deneme sayımı; yalnız satır hâlâ işlemdeyse (`sent`) yazar. Satır bu arada başka
   * işçi tarafından kapatılmış ya da geri alınmışsa dokunmaz ve `null` döner.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.failPredefinedSkip() → kapalı atlama listesindeki olayın hata yolu
   * /// </remarks>
   */
  async markFailedIfProcessing(
    actionId: string,
    error: string,
    retryDelayMs = this.retryBaseMs,
  ): Promise<OutboxFailureMarkResult | null> {
    const failure = await this.nextFailureState(actionId, retryDelayMs);
    const written = await this.prisma.icrabotOutboxAction.updateMany({
      where: { id: actionId, status: 'sent', attemptCount: failure.attemptCount - 1 },
      data: { ...failure, lastError: { error, timestamp: new Date().toISOString() } },
    });
    return written.count === 1 ? failure : null;
  }

  private async nextFailureState(actionId: string, retryDelayMs: number): Promise<OutboxFailureMarkResult> {
    const action = await (this.prisma as any).icrabotOutboxAction.findUnique({
      where: { id: actionId },
    });
    const attemptCount = (action?.attemptCount || 0) + 1;
    const isDead = attemptCount >= this.maxAttempts;
    return {
      status: isDead ? 'dead' : 'failed',
      attemptCount,
      nextRetryAt: isDead ? null : new Date(Date.now() + retryDelayMs * Math.pow(2, attemptCount - 1)),
    };
  }

  /**
   * Action'ı terminal dead-letter durumuna alır.
   *
   * @remarks
   * `options.incrementAttempt` varsayılan `false`'tur — mevcut MISSING_TENANT_ID çağıranı
   * (attemptCount hiç dokunulmadan tenantId eksikliği daha handler'a ulaşmadan tespit edilir,
   * bu bir gerçek "dispatch denemesi" sayılmaz) davranışsız DEĞİŞMEDEN kalır. DEBTOR-OF01-
   * HISTORY-P04-C-I02 (NonRetryableOutboxError yolu) `incrementAttempt: true` geçer — o yolda
   * handler GERÇEKTEN çağrılmış ve başarısız olmuştur (markFailed/markDone ile aynı "her
   * dispatch denemesi +1" sözleşmesiyle tutarlı).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - ActionHandlerService.dispatch() → tenantId eksik action fail-closed terminal kapatma
   * /// - ActionHandlerService.dispatch() → NonRetryableOutboxError fail-closed terminal kapatma (P04-C-I02, incrementAttempt:true)
   * /// </remarks>
   */
  async markDeadLetter(
    actionId: string,
    error: Record<string, any>,
    options?: { incrementAttempt?: boolean },
  ): Promise<void> {
    const data: Record<string, unknown> = {
      status: 'dead',
      lastError: { ...error, timestamp: new Date().toISOString() },
      nextRetryAt: null,
    };

    if (options?.incrementAttempt) {
      const action = await (this.prisma as any).icrabotOutboxAction.findUnique({
        where: { id: actionId },
      });
      data.attemptCount = (action?.attemptCount || 0) + 1;
    }

    await (this.prisma as any).icrabotOutboxAction.update({
      where: { id: actionId },
      data,
    });
  }
  /**
   * Action'ı sent olarak işaretle (processing)
   */
  async markSent(actionId: string): Promise<void> {
    await (this.prisma as any).icrabotOutboxAction.update({
      where: { id: actionId },
      data: { status: 'sent' },
    });
  }

  /**
   * Dosya için outbox action'larını döner
   */
  async getActionsByCaseId(
    scope: OutboxScope,
    caseId: string,
    options?: {
      status?: OutboxStatus;
      actionType?: string;
      limit?: number;
    },
  ): Promise<any[]> {
    const where: any = { ...(await outboxActorWhere(this.prisma, scope)), caseId };
    if (options?.status) where.status = options.status;
    if (options?.actionType) where.actionType = options.actionType;

    return (this.prisma as any).icrabotOutboxAction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: options?.limit || 50,
    });
  }

  /** K-EK-09: kapsamdaki kuyruk satırlarında geçen dosya kimlikleri (görünür dosya süzgecinin girdisi). */
  async getCaseIds(scope: OutboxScope): Promise<string[]> {
    const rows = await (this.prisma as any).icrabotOutboxAction.groupBy({ by: ['caseId'], where: outboxScopeWhere(scope) });
    return rows.map((row: { caseId: string }) => row.caseId);
  }

  /**
   * Outbox istatistiklerini döner
   */
  async getStats(scope: OutboxScope): Promise<Record<OutboxStatus, number>> {
    const stats = await (this.prisma as any).icrabotOutboxAction.groupBy({
      by: ['status'],
      where: await outboxActorWhere(this.prisma, scope),
      _count: true,
    });

    const result: Record<string, number> = {
      pending: 0,
      sent: 0,
      done: 0,
      failed: 0,
      dead: 0,
    };

    for (const s of stats) {
      result[s.status] = s._count;
    }

    return result as Record<OutboxStatus, number>;
  }

  /**
   * Dead letter queue'daki action'ları döner
   */
  async getDeadLetterQueue(scope: OutboxScope, limit = 100): Promise<any[]> {
    return (this.prisma as any).icrabotOutboxAction.findMany({
      where: { ...(await outboxActorWhere(this.prisma, scope)), status: 'dead' },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
  }

  /**
   * Dead action'i retry icin pending'e cevirir.
   *
   * OUTBOX-F3: Onceki hali kosulsuz `update({where:{id}})` idi; bu, ZATEN
   * `done`/`sent` olan bir action'i da pending'e dusurup gercek yan etkinin
   * tekrar calismasina (replay) izin veriyordu. Artik gecis ATOMIK ve
   * on-kosulludur: yalniz `status='dead'` VE kapsam icindeki satir donusur.
   * Read-then-update (TOCTOU) deseni bilincli olarak kullanilmaz — kosul
   * `updateMany` where'inin kendisindedir, dolayisiyla ayni dead action icin
   * es zamanli iki retry'dan en fazla biri basarili olur.
   *
   * `count !== 1` => fail-closed hata (baska tenant / bulunamayan / dead olmayan).
   */
  async retryDeadAction(scope: OutboxScope, actionId: string): Promise<void> {
    const result = await (this.prisma as any).icrabotOutboxAction.updateMany({
      where: {
        ...(await outboxActorWhere(this.prisma, scope)),
        id: actionId,
        status: 'dead',
      },
      data: {
        status: 'pending',
        attemptCount: 0,
        lastError: null,
        nextRetryAt: null,
      },
    });

    if (result.count !== 1) {
      throw new NotFoundException(
        'Retry edilebilir dead action bulunamadi',
      );
    }
  }

  /**
   * Tek bir action döner
   * OpenAPI spec: GET /actions/{action_id}
   *
   * OUTBOX-F4: findUnique yerine findFirst + scope where — baska tenant'in
   * action'i "bulunamadi" olarak doner (varlik sizintisi da yok).
   */
  async getAction(scope: OutboxScope, actionId: string): Promise<OutboxActionResponse | null> {
    const action = await (this.prisma as any).icrabotOutboxAction.findFirst({
      where: { ...(await outboxActorWhere(this.prisma, scope)), id: actionId },
    });
    return action ? this.toApiFormat(action) : null;
  }

  /**
   * DB formatından API formatına dönüştürür (snake_case)
   */
  private toApiFormat(action: any): OutboxActionResponse {
    return {
      action_id: action.id,
      run_id: action.runId || null,
      case_id: action.caseId,
      action_type: action.actionType,
      idempotency_key: action.idempotencyKey,
      payload: action.payload,
      status: action.status,
      attempt_count: action.attemptCount,
      last_error: action.lastError && Object.keys(action.lastError).length > 0 
        ? action.lastError 
        : null,
      next_retry_at: action.nextRetryAt?.toISOString() || null,
      created_at: action.createdAt.toISOString(),
      updated_at: action.updatedAt?.toISOString() || null,
    };
  }
}
