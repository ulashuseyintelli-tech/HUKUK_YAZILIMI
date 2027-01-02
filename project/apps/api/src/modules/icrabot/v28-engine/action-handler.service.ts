/**
 * v28 Action Handler Service
 * 
 * Outbox action'larını işleyen servis.
 * Python v28_factstore_actions/engine_v28/actions/handlers.py'den port edildi.
 * Python v28_factstore_actions/engine_v28/actions/router.py'den port edildi.
 * Python v28_policy_feedback/engine_v28/patches/dispatch_outbox_with_feedback.py'den port edildi.
 * 
 * Action Types:
 * - open_lock: Distributed lock açma
 * - release_lock: Lock serbest bırakma
 * - enqueue: Queue'ya iş ekleme
 * - send_email: Email gönderme
 * - send_sms: SMS gönderme
 * - send_notification: In-app bildirim
 * - uyap_submit: UYAP'a belge gönderme
 * - update_case_status: Dosya durumu güncelleme
 * - create_task: Görev oluşturma
 * - set_fact: Fact değeri set etme
 * - set_flag: Flag değeri set etme
 * 
 * Feedback Integration:
 * - Action sonuçları FactStore'a yazılır
 * - actions.<action_type>.last_status, last_action_id, last_result
 * - actions.last.success_at / fail_at timestamps
 */
import { ConflictException, HttpException, Injectable, Logger, Inject, forwardRef, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import {
  assertNoPendingFinancialClose,
  auditPendingFinancialCloseRefusal,
  FinancialCloseStatusRefusal,
  lockCaseStatus,
} from '../../case-status/pending-financial-close';
import { assertLegacyCloseAllowed, CLOSE_REVIEW_MESSAGES, closeReviewReasonOf } from '../../case-status/case-close-interest-gate';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { OutboxService, OutboxFailureMarkResult } from './outbox.service';
import { isCaseVisibleInScope, OutboxScope, outboxRowInScope } from './outbox-scope';
import { isRecoveryActionHidden, outboxActorWhere } from './recovery-scope';
import { TimelineService } from './timeline.service';
import { FactStoreService } from './factstore.service';
import { maskPhone } from '../../../common/pii-mask.util';
import { NonRetryableOutboxError } from './non-retryable-outbox.error';
import { resolveOutboxActionOwnership } from './outbox-action-ownership';
import { PredefinedOutboxSkip, resolvePredefinedOutboxSkip } from './outbox-predefined-skips';
import {
  getIcrabotOutboxMaxAttempts,
  getIcrabotOutboxRetryBaseMs,
} from './outbox.constants';

/**
 * CAN-P0-001: send_email/send_sms handler'ları gerçek bir provider'a bağlı değil
 * (yalnız log + DB kaydı yapıyor). Provider success dönmeden 'sent' yazılamaz;
 * gerçek entegrasyon eklenene kadar durum her zaman NOT_SENT olarak loglanır.
 * (IcrabotEmailLog.status / IcrabotSmsLog.status: schema'da enum değil, serbest
 * String — bu değer migration gerektirmez.)
 */
const ICRABOT_NOTIFICATION_NOT_SENT_STATUS = 'NOT_SENT';
const UYAP_NOT_SUBMITTED = 'Belge UYAP’a gönderilmedi: UYAP bağlantısı kurulu değil.';

/**
 * TM3 M1: handler'a outbox satır bağlamı. Consumer'ın IcrabotOutboxAction.tenantId'yi
 * satırdan thread edip cross-tenant doğrulaması için. Geriye uyumlu (opsiyonel 3. param —
 * mevcut handler'lar yok sayar). Domain logic action-handler'a KONMAZ; yalnız bağlam iletilir.
 */
export interface ActionHandlerContext {
  actionId: string;
  tenantId: string;
  actionType: string;
  idempotencyKey?: string;
}

/**
 * V28-TENANT-ISOLATION-CLOSEOUT-R01: dahili handler'lar FactStore'a yazarken kapsam
 * TASIMAK ZORUNDA. Kapsam yalnizca outbox satirindan thread'lenen `context.tenantId`
 * ile kurulur; payload/caseId gibi cagiran-kontrollu alanlardan ASLA turetilemez.
 *
 * Fail-closed: context veya tenantId yoksa yazim yapilmaz, hata firlatilir.
 */
function scopeFromHandlerContext(
  actionType: string,
  context: ActionHandlerContext | undefined,
): Extract<OutboxScope, { kind: 'tenant' }> {
  const tenantId = context?.tenantId;
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new Error(
      `handler_scope_missing_tenant: ${actionType} handler'i tenant context olmadan cagrildi`,
    );
  }
  return { kind: 'tenant', tenantId };
}

/**
 * Bağlantısı olmayan eylem türleri `{ notPerformed: neden }` döner: kayıt yazılmıştır ama iş yapılmamıştır. Böyle bir eylem tamamlanmış
 * sayılmaz; yeniden denemek bağlantı kurmayacağı için doğrudan hata kuyruğuna düşer.
 */
const assertPerformed = (result: Record<string, any> | void): void => {
  if (!result?.notPerformed) return;
  const body = { code: 'TRANSPORT_NOT_CONFIGURED', message: result.notPerformed as string };
  throw new NonRetryableOutboxError({ reasonCode: body.code, message: body.message, cause: new ConflictException(body) });
};

export type ActionHandler = (
  payload: Record<string, any>,
  caseId: string,
  context?: ActionHandlerContext,
) => Promise<Record<string, any> | void>;

export interface ActionDispatchResult {
  success: boolean;
  actionId: string;
  actionType: string;
  result?: Record<string, any>;
  error?: string;
  retryScheduled?: boolean;
  deadLettered?: boolean;
  feedbackWritten?: boolean;
  /** Satır alınamadı (başka işçide ya da zaten kapalı). Gerekçeli atlama DEĞİLDİR; o `predefinedSkip`tir. */
  skipped?: boolean;
  /** S40: olay, kapalı listedeki gerekçeyle atlandı; kayıt dosya çizelgesindedir. */
  predefinedSkip?: { reason: string; effectCompletedAt: string };
}

export interface LockInfo {
  key: string;
  expiresAt: number;
  owner?: string;
  /**
   * V28-XTEN-I03: lock anahtari `${caseId}:${key}` formatinda oldugu icin lock
   * listesi caseId sizdirir. Sahibi tenant lock olusturulurken kaydedilir; listeleme
   * kapsam disi lock'lari gostermez. Tenant'i bilinmeyen (legacy/in-memory) lock
   * tenant kapsaminda ASLA gorunmez (fail-closed).
   */
  tenantId?: string;
}

@Injectable()
export class ActionHandlerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ActionHandlerService.name);
  private readonly handlers: Map<string, ActionHandler> = new Map();
  private readonly locks: Map<string, LockInfo> = new Map(); // In-memory lock (dev only)
  private lockCleanupTimer?: ReturnType<typeof setInterval>;
  private readonly maxAttempts = getIcrabotOutboxMaxAttempts();
  private readonly retryBaseMs = getIcrabotOutboxRetryBaseMs();

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly timeline: TimelineService,
    private readonly factStore: FactStoreService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {
    this.registerDefaultHandlers();
  }

  /**
   * Lock temizleme aralığı constructor'da DEĞİL burada başlar: Nest bu kancayı yalnız tüm
   * onModuleInit'ler başarılı olduktan sonra çağırır. Bootstrap yarıda düşerse (ör. DB'ye
   * ulaşılamaz) bağlam çağırana hiç dönmez ve kapatılamaz; aralık o durumda hiç açılmamış olur.
   */
  onApplicationBootstrap(): void {
    this.startLockCleanupInterval();
  }

  /**
   * Handler register eder
   */
  register(actionType: string, handler: ActionHandler): void {
    this.handlers.set(actionType, handler);
    this.logger.log(`Action handler registered: ${actionType}`);
  }

  /**
   * Action'ı dispatch eder (Python router.dispatch pattern + feedback)
   */
  async dispatch(actionId: string, scope: OutboxScope): Promise<ActionDispatchResult> {
    const action = await (this.prisma as any).icrabotOutboxAction.findUnique({
      where: { id: actionId },
    });

    if (!action) {
      return {
        success: false,
        actionId,
        actionType: 'unknown',
        error: `Action not found: ${actionId}`,
      };
    }

    // OUTBOX-F2/F3: satir-seviyesi kapsam dogrulamasi (defense-in-depth).
    // Controller guard'i TEK guvenlik siniri degildir; dispatch her cagirida
    // satirin tenant'inin cagiranin kapsamiyla esleştigini yeniden dogrular.
    // Kapsam disi satir "bulunamadi" ile AYNI sekilde doner (varlik sizintisi yok)
    // ve HICBIR state mutation (claim/attempt/timeline/feedback) uretilmez.
    // Soru 61 (A): izinsiz kişi tahsilat olayını çalıştıramaz; yanıt var olmayan satırla aynıdır.
    if (!outboxRowInScope(action, scope) || (await isRecoveryActionHidden(this.prisma, scope, action))) {
      return {
        success: false,
        actionId,
        actionType: 'unknown',
        error: `Action not found: ${actionId}`,
      };
    }

    const claimForProcessing = async (): Promise<boolean> => {
      const maybeOutbox = this.outbox as any;
      if (typeof maybeOutbox.claimForProcessing === 'function') {
        return maybeOutbox.claimForProcessing(actionId);
      }

      await this.outbox.markSent(actionId);
      return true;
    };

    // outbox.tenantId DB-NOT NULL olmalı; mock/eski satır null ise tenant fallback YOK.
    const effectiveTenantId = action.tenantId;
    if (!effectiveTenantId) {
      const claimed = await claimForProcessing();
      if (!claimed) {
        return {
          success: false,
          actionId,
          actionType: action.actionType,
          error: `Action not claimable: ${actionId}`,
          skipped: true,
        };
      }

      const errorCode = 'MISSING_TENANT_ID';
      const maybeOutbox = this.outbox as any;
      if (typeof maybeOutbox.markDeadLetter === 'function') {
        await maybeOutbox.markDeadLetter(actionId, { error: errorCode });
      } else {
        await this.outbox.markFailed(actionId, errorCode);
      }

      this.logger.error(`Outbox action dead-lettered without tenantId: ${actionId}`);
      return {
        success: false,
        actionId,
        actionType: action.actionType,
        error: errorCode,
        deadLettered: true,
      };
    }

    const handler = this.handlers.get(action.actionType);
    // S40: kayıtlı işleyici her zaman önceliklidir; atlama yalnız işleyicisi olmayan ve kapalı listede bulunan tür içindir.
    const predefinedSkip = handler ? null : resolvePredefinedOutboxSkip(action.actionType);
    if (!handler && !predefinedSkip) {
      // W3-F05-OUTBOX-NO-HANDLER-POISON-DISPOSITION-R01: kayitli handler'i olmayan
      // bir action tipi, MISSING_TENANT_ID ile AYNI desen izlenerek terminal kapatilir.
      // ONCE claim (mevcut atomik CAS — claimForProcessing) alinir: aksi halde satir
      // hic claim edilmeden "pending" kalir ve dispatch() sonraki HER cron turunda
      // AYNI action'i tekrar tekrar bulur (attemptCount hic artmaz, terminal
      // disposition hic olusmaz, retry/backoff yoluna da hic girilmez) — W3-D09'un
      // tarif ettigi "sonsuz pending" deseninin ta kendisi. Claim, iki concurrent
      // worker'in ayni satiri ayni anda dead-letter'a cekmesini de engeller (yalniz
      // biri claim'i kazanir; kaybeden asagidaki "not claimable" yoluna gider).
      const claimedForPoison = await claimForProcessing();
      if (!claimedForPoison) {
        return {
          success: false,
          actionId,
          actionType: action.actionType,
          error: `Action not claimable: ${actionId}`,
          skipped: true,
        };
      }

      await this.outbox.markDeadLetter(actionId, {
        error: 'NO_REGISTERED_HANDLER',
        reasonCode: 'NO_REGISTERED_HANDLER',
        failureClass: 'NON_RETRYABLE',
        actionType: action.actionType,
        tenantId: effectiveTenantId,
        attempt: action.attemptCount,
        correlationId: action.runId ?? actionId,
      });
      this.logger.error(
        `Outbox action dead-lettered: NO_REGISTERED_HANDLER (actionId=${actionId}, actionType=${action.actionType})`,
      );
      return {
        success: false,
        actionId,
        actionType: action.actionType,
        error: 'NO_REGISTERED_HANDLER',
        deadLettered: true,
      };
    }

    const claimed = await claimForProcessing();
    if (!claimed) {
      return {
        success: false,
        actionId,
        actionType: action.actionType,
        error: `Action not claimable: ${actionId}`,
        skipped: true,
      };
    }

    // W3-F02-OUTBOX-CONSUMER-TENANT-OWNERSHIP-R01: handler cagirilmadan ONCE
    // action.tenantId'nin GERCEK Case sahipligiyle eslestigi dogrulanir. Bu,
    // "Adim C"da kaldirilan caseId->tenant FALLBACK-cozumlemesiyle KARISTIRILMAMALI
    // (bkz. tenant-boundary-hardening.spec.ts): o, EKSIK bir tenantId'yi caseId'den
    // turetiyordu; bu ise HALIHAZIRDA VAR olan (DB NOT NULL) tenantId'nin doğruluğunu
    // dogrular. Uyumsuzlukta handler HICBIR sekilde cagrilmaz (sifir side effect) ve
    // case-timeline'a YAZILMAZ — MISSING_TENANT_ID ile AYNI desen: markDeadLetter +
    // logger.error + return, generic catch/timeline yoluna hic girilmez.
    let ownership: Awaited<ReturnType<typeof resolveOutboxActionOwnership>>;
    try {
      ownership = await resolveOutboxActionOwnership(this.prisma as any, action.caseId, effectiveTenantId);
    } catch (lookupError: any) {
      // Sahiplik sorgusunun KENDISI basarisiz oldu (orn. transient DB hatasi) — bu,
      // TENANT_MISMATCH'ten AYRI bir kategori (brief: "Transient DB failure: retryable";
      // security mismatch ile ayni kategoriye KONMAZ). Sahiplik henuz KANITLANAMADigi
      // icin handler yine de cagrilmaz, ama mevcut markFailed/retry-backoff yoluna gider;
      // case-timeline'a yazilmaz (sahiplik dogrulanamadi — ayni "timeline:0" gerekcesi).
      if (predefinedSkip) return this.failPredefinedSkip(action, lookupError);
      const failure = await this.outbox.markFailed(actionId, lookupError.message, this.retryBaseMs);
      return {
        success: false,
        actionId,
        actionType: action.actionType,
        error: lookupError.message,
        retryScheduled: failure.status === 'failed',
        deadLettered: failure.status === 'dead',
      };
    }
    if (!ownership.ok) {
      await this.outbox.markDeadLetter(actionId, {
        error: ownership.reason,
        reasonCode: ownership.reason,
        securityRelevant: ownership.reason === 'TENANT_MISMATCH',
        actionType: action.actionType,
        declaredTenantId: effectiveTenantId,
        resourceType: ownership.resourceType,
        resourceId: ownership.resourceId,
        attempt: action.attemptCount,
        correlationId: action.runId ?? actionId,
      });
      this.logger.error(
        `Outbox action dead-lettered: ${ownership.reason} (actionId=${actionId}, actionType=${action.actionType})`,
      );
      return {
        success: false,
        actionId,
        actionType: action.actionType,
        error: ownership.reason,
        deadLettered: true,
      };
    }

    if (!handler) {
      return this.completePredefinedSkip(action, effectiveTenantId, predefinedSkip!);
    }

    try {
      // Handler may return a result object.
      // TM3 M1: outbox satır bağlamı (tenantId/actionId) handler'a thread edilir → consumer
      // cross-tenant doğrulaması yapar. Domain logic burada DEĞİL; yalnız context iletimi.
      const handlerResult = await handler(action.payload, action.caseId, {
        actionId,
        tenantId: effectiveTenantId,
        actionType: action.actionType,
        idempotencyKey: action.idempotencyKey,
      });
      assertPerformed(handlerResult);
      await this.outbox.markDone(actionId);

      // Timeline: OUTCOME success
      await this.timeline.addEntry({
        caseId: action.caseId,
        tenantId: effectiveTenantId, // fail-closed resolved tenant (boundary hardening)
        type: 'OUTCOME',
        title: `Action done: ${action.actionType}`,
        severity: 'info',
        body: { 
          action_id: actionId, 
          action_type: action.actionType,
          status: 'done',
          result: handlerResult,
        },
        runId: action.runId,
        source: 'system',
      });

      // Write feedback facts (v28_policy_feedback integration)
      await this.writeActionFeedback(
        action.caseId,
        action.actionType,
        actionId,
        'done',
        handlerResult as Record<string, any> | undefined,
        action.runId,
        effectiveTenantId,
      );

      return {
        success: true,
        actionId,
        actionType: action.actionType,
        result: handlerResult as Record<string, any> | undefined,
        feedbackWritten: true,
      };

    } catch (error: any) {
      // OutboxService tek retry/dead-letter sözleşmesini uygular; fake test double'lar için fallback korunur.
      const updatedAction = await (this.prisma as any).icrabotOutboxAction.findUnique({
        where: { id: actionId },
      });
      const fallbackAttemptCount = (updatedAction?.attemptCount || 0) + 1;
      // DEBTOR-OF01-HISTORY-P04-C-I02: NonRetryableOutboxError marker'ı taşıyan hatalar ilk
      // denemede dead-letter'a düşer (mevcut max-attempt eşiği beklenmez). Marker taşımayan
      // TÜM hatalar (bilinmeyenler dahil) mevcut markFailed exponential retry yoluna aynen gider
      // — default davranış değişmez, string/message eşleştirmesi YAPILMAZ.
      const failure: OutboxFailureMarkResult =
        error instanceof NonRetryableOutboxError
          ? await this.markNonRetryableDeadLetter(actionId, error, fallbackAttemptCount)
          : await this.outbox.markFailed(actionId, error.message, this.retryBaseMs);
      const newAttemptCount = failure?.attemptCount ?? fallbackAttemptCount;
      const isDead = failure?.status === 'dead' || newAttemptCount >= this.maxAttempts;
      if (isDead) {
        // Timeline: OUTCOME dead-lettered
        await this.timeline.addEntry({
          caseId: action.caseId,
          tenantId: effectiveTenantId, // fail-closed resolved tenant (boundary hardening)
          type: 'OUTCOME',
          title: `Action dead-lettered: ${action.actionType}`,
          severity: 'critical',
          body: { 
            action_id: actionId, 
            action_type: action.actionType,
            status: 'dead',
            last_error: { error: error.message },
            attempt_count: newAttemptCount,
          },
          runId: action.runId,
          source: 'system',
        });

        // Write feedback facts for dead action
        await this.writeActionFeedback(
          action.caseId,
          action.actionType,
          actionId,
          'dead',
          { error: error.message },
          action.runId,
          effectiveTenantId,
        );

        return {
          success: false,
          actionId,
          actionType: action.actionType,
          error: error.message,
          deadLettered: true,
          feedbackWritten: true,
        };
      } else {
        // Timeline: OUTCOME failed (will retry)
        const nextRetryAt = failure?.nextRetryAt ?? new Date(Date.now() + this.retryBaseMs * Math.pow(2, newAttemptCount - 1));
        
        await this.timeline.addEntry({
          caseId: action.caseId,
          tenantId: effectiveTenantId, // fail-closed resolved tenant (boundary hardening)
          type: 'OUTCOME',
          title: `Action failed (will retry): ${action.actionType}`,
          severity: 'warn',
          body: { 
            action_id: actionId, 
            action_type: action.actionType,
            status: 'failed',
            last_error: { error: error.message },
            attempt_count: newAttemptCount,
            next_retry_at: nextRetryAt.toISOString(),
          },
          runId: action.runId,
          source: 'system',
        });

        // Write feedback facts for failed action
        await this.writeActionFeedback(
          action.caseId,
          action.actionType,
          actionId,
          'failed',
          { error: error.message },
          action.runId,
          effectiveTenantId,
        );

        return {
          success: false,
          actionId,
          actionType: action.actionType,
          error: error.message,
          retryScheduled: true,
          feedbackWritten: true,
        };
      }
    }
  }

  /**
   * S40: kapalı listedeki olayı gerekçesiyle kapatır. İşleyici çalışmaz, FactStore'a yazılmaz. Kayıt yazılamazsa satır
   * tamamlanmış sayılmaz (mevcut yeniden deneme yolu); kaynak olay bulunamazsa hata kuyruğuna düşer.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - dispatch() → claim ve dosya sahipliği doğrulandıktan sonra
   * /// </remarks>
   */
  private async completePredefinedSkip(
    action: { id: string; caseId: string; runId: string | null; actionType: string; payload: any; attemptCount: number },
    tenantId: string,
    skip: PredefinedOutboxSkip,
  ): Promise<ActionDispatchResult> {
    const base = { actionId: action.id, actionType: action.actionType };
    let outcome: Awaited<ReturnType<OutboxService['completePredefinedSkip']>>;
    try {
      outcome = await this.outbox.completePredefinedSkip({
        actionId: action.id,
        caseId: action.caseId,
        tenantId,
        runId: action.runId,
        actionType: action.actionType,
        eventId: action.payload?.eventId,
        skip,
      });
    } catch (error: any) {
      return this.failPredefinedSkip(action, error);
    }

    if (outcome === 'CLAIM_LOST') return this.predefinedSkipClaimLost(action);

    if (outcome === 'SOURCE_EVENT_NOT_FOUND') {
      const reasonCode = 'SKIP_SOURCE_EVENT_NOT_FOUND';
      await this.outbox.markDeadLetter(action.id, {
        error: reasonCode,
        reasonCode,
        failureClass: 'NON_RETRYABLE',
        actionType: action.actionType,
        tenantId,
        attempt: action.attemptCount,
        correlationId: action.runId ?? action.id,
      });
      this.logger.error(
        `Outbox action dead-lettered: ${reasonCode} (actionId=${action.id}, actionType=${action.actionType})`,
      );
      return { ...base, success: false, error: reasonCode, deadLettered: true };
    }

    return {
      ...base,
      success: true,
      predefinedSkip: { reason: skip.reason, effectCompletedAt: skip.effectCompletedAt },
    };
  }

  /** S40: atlama yolundaki hata; satır artık işlemde değilse durumuna dokunulmaz (kapanmış satır yeniden açılmaz). */
  private async failPredefinedSkip(action: { id: string; actionType: string }, error: Error): Promise<ActionDispatchResult> {
    const failure = await this.outbox.markFailedIfProcessing(action.id, error.message, this.retryBaseMs);
    if (!failure) return this.predefinedSkipClaimLost(action);
    return {
      success: false,
      actionId: action.id,
      actionType: action.actionType,
      error: error.message,
      retryScheduled: failure.status === 'failed',
      deadLettered: failure.status === 'dead',
    };
  }

  private predefinedSkipClaimLost(action: { id: string; actionType: string }): ActionDispatchResult {
    this.logger.warn(`Outbox action claim lost: ${action.id} (${action.actionType})`);
    return {
      success: false,
      actionId: action.id,
      actionType: action.actionType,
      error: `Action claim lost: ${action.id}`,
      skipped: true,
    };
  }

  /**
   * DEBTOR-OF01-HISTORY-P04-C-I02: NonRetryableOutboxError'ı ilk denemede terminal dead-letter'a
   * çevirir. `error.message` HER ZAMAN güvenli/PII-free'dir (marker'ın kendi sözleşmesi) — lastError'a
   * yalnız bu güvenli metin + reasonCode + securityRelevant yazılır, `error.cause` (ham/iç hata)
   * ASLA yazılmaz. attemptCount markFailed/markDone ile aynı "her dispatch denemesi +1" sözleşmesiyle
   * tutarlı biçimde artırılır (bu yol yalnız handler GERÇEKTEN çağrılıp başarısız olduğunda girilir).
   */
  private async markNonRetryableDeadLetter(
    actionId: string,
    error: NonRetryableOutboxError,
    fallbackAttemptCount: number,
  ): Promise<OutboxFailureMarkResult> {
    await this.outbox.markDeadLetter(
      actionId,
      {
        error: error.message,
        reasonCode: error.reasonCode,
        securityRelevant: error.securityRelevant,
      },
      { incrementAttempt: true },
    );
    return { status: 'dead', attemptCount: fallbackAttemptCount, nextRetryAt: null };
  }

  /**
   * Action feedback'i FactStore'a yazar (v28_policy_feedback)
   */
  private async writeActionFeedback(
    caseId: string,
    actionType: string,
    actionId: string,
    status: 'done' | 'failed' | 'dead',
    result?: Record<string, any>,
    runId?: string,
    tenantId?: string, // fail-closed resolved tenant (dispatch'ten gelir; boundary hardening)
  ): Promise<void> {
    // fail-closed: tenant yoksa feedback timeline'ı yazma (non-critical; null yazımı YOK).
    // Pratikte dispatch daima effectiveTenantId geçer → tetiklenmez; tip daraltması + savunma.
    if (!tenantId) {
      this.logger.warn(`Action feedback skipped: tenantId yok (actionId=${actionId})`);
      return;
    }
    try {
      const now = new Date().toISOString();

      const facts: Record<string, any> = {
        [`actions.${actionType}.last_status`]: status,
        [`actions.${actionType}.last_action_id`]: actionId,
        [`actions.last.status`]: status,
      };

      if (status === 'done') {
        facts['actions.last.success_at'] = now;
        facts[`actions.${actionType}.last_success_at`] = now;
      } else {
        facts['actions.last.fail_at'] = now;
        facts[`actions.${actionType}.last_fail_at`] = now;
      }

      if (result !== undefined) {
        facts[`actions.${actionType}.last_result`] = result;
      }

      await this.factStore.write(
        caseId,
        facts,
        {},
        {
          source: 'action_feedback',
          action_id: actionId,
          action_type: actionType,
          status,
        },
        { kind: 'tenant', tenantId },
      );

      // Timeline entry for feedback write
      await this.timeline.addEntry({
        caseId,
        tenantId, // fail-closed resolved tenant (dispatch effectiveTenantId)
        type: 'FACT_WRITE',
        title: 'Action feedback written',
        severity: 'info',
        body: { facts, action_id: actionId, action_type: actionType, status },
        runId,
        source: 'system',
      });

      this.logger.debug(`Action feedback written: ${actionType} -> ${status} for case ${caseId}`);
    } catch (e: any) {
      // Don't fail the action if feedback write fails
      this.logger.warn(`Failed to write action feedback: ${e.message}`);
    }
  }

  /**
   * Pending action'ları işler (Python dispatch_outbox.py pattern).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - OutboxController.processPending() → POST /icrabot/v28/outbox/process (manuel pending tüketim)
   * /// - OutboxCronService.processOutboxActions() → @Cron(EVERY_MINUTE) platform pending tüketim
   * /// </remarks>
   */
  async processPendingActions(scope: OutboxScope, limit = 10): Promise<ActionDispatchResult[]> {
    const actions = await this.outbox.getPendingActions(scope, limit);
    const results: ActionDispatchResult[] = [];

    for (const action of actions) {
      const result = await this.dispatch(action.id, scope);
      results.push(result);

      if (!result.success) {
        this.logger.error(`Failed to process action ${action.id}: ${result.error}`);
      }
    }

    return results;
  }
  /**
   * Retry edilebilir action'ları işler.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - OutboxController.processRetryable() → POST /icrabot/v28/outbox/process-retryable (manuel retry tüketim)
   * /// - OutboxCronService.processOutboxActions() → @Cron(EVERY_MINUTE) platform retry tüketim
   * /// </remarks>
   */
  async processRetryableActions(scope: OutboxScope, limit = 10): Promise<ActionDispatchResult[]> {
    const actions = await this.outbox.getRetryableActions(scope, limit);
    const results: ActionDispatchResult[] = [];

    for (const action of actions) {
      const result = await this.dispatch(action.id, scope);
      results.push(result);
    }

    return results;
  }
  /**
   * Varsayılan handler'ları register eder
   */
  private registerDefaultHandlers(): void {
    // Open Lock Handler (Python handle_open_lock)
    this.register('open_lock', async (payload, caseId, context) => {
      const { key, ttl_sec = 3600, owner } = payload;
      if (!key) throw new Error('open_lock requires payload.key');

      // V28-XTEN-I03: lock sahibi tenant kaydedilir; listeleme kapsam disi
      // lock'lari (ve dolayisiyla yabanci caseId'leri) gostermez. Kapsam yalniz
      // outbox satirindan gelen context'ten kurulur — payload'dan ASLA.
      const { tenantId } = scopeFromHandlerContext('open_lock', context);

      const lockKey = `${caseId}:${key}`;
      const expiresAt = Date.now() + ttl_sec * 1000;

      if (this.locks.has(lockKey)) {
        const existing = this.locks.get(lockKey)!;
        if (existing.expiresAt > Date.now()) {
          this.logger.debug(`Lock already exists: ${lockKey}`);
          return; // Lock exists, treat as success (Python behavior)
        }
      }

      this.locks.set(lockKey, { key: lockKey, expiresAt, owner, tenantId });
      this.logger.debug(`Lock acquired: ${lockKey} (expires in ${ttl_sec}s)`);
    });

    // Release Lock Handler
    this.register('release_lock', async (payload, caseId) => {
      const { key } = payload;
      if (!key) throw new Error('release_lock requires payload.key');

      const lockKey = `${caseId}:${key}`;
      this.locks.delete(lockKey);
      this.logger.debug(`Lock released: ${lockKey}`);
    });

    // Enqueue Handler (Python handle_enqueue)
    this.register('enqueue', async (payload, caseId) => {
      const { queue, ...data } = payload;
      if (!queue) throw new Error('enqueue requires payload.queue');

      // DB-based queue (production'da Celery/BullMQ kullanılmalı)
      await (this.prisma as any).icrabotQueueItem.create({
        data: {
          queue,
          caseId,
          payload: data,
          status: 'pending',
        },
      });

      this.logger.debug(`Enqueued to ${queue}: caseId=${caseId}`);
    });

    // Send Email Handler (Python handle_send_email)
    this.register('send_email', async (payload, caseId) => {
      const { to, subject, body, template, from_email } = payload;
      if (!to || !subject) throw new Error('send_email requires to and subject');

      const toList = Array.isArray(to) ? to : [to];

      // Email gönderimi (production'da gerçek email servisi kullanılmalı).
      // Gerçek provider entegrasyonu yok; bu nedenle 'sent' yazılamaz (CAN-P0-001).
      this.logger.warn(`[EMAIL][NOT_SENT] Provider entegrasyonu yok, gerçek gönderim yapılmadı. To: ${toList.join(', ')}, Subject: ${subject}`);

      // Log to DB
      await (this.prisma as any).icrabotEmailLog.create({
        data: {
          caseId,
          to: toList.join(','),
          subject,
          body: body || '',
          template,
          fromEmail: from_email,
          status: ICRABOT_NOTIFICATION_NOT_SENT_STATUS,
        },
      });
      return { notPerformed: 'E-posta gönderilmedi: bu eylem türünün e-posta bağlantısı kurulu değil.' };
    });

    // Send SMS Handler
    this.register('send_sms', async (payload, caseId) => {
      const { phone, message } = payload;
      if (!phone || !message) throw new Error('send_sms requires phone and message');

      // SMS gönderimi (production'da gerçek SMS servisi kullanılmalı).
      // Gerçek provider entegrasyonu yok; bu nedenle 'sent' yazılamaz (CAN-P0-001).
      this.logger.warn(`[SMS][NOT_SENT] Provider entegrasyonu yok, gerçek gönderim yapılmadı. To: ${maskPhone(phone)}, Message: ${message.substring(0, 50)}...`);

      // Log to DB
      await (this.prisma as any).icrabotSmsLog.create({
        data: {
          caseId,
          phone,
          message,
          status: ICRABOT_NOTIFICATION_NOT_SENT_STATUS,
        },
      });
      return { notPerformed: 'SMS gönderilmedi: bu eylem türünün SMS bağlantısı kurulu değil.' };
    });

    // Send Notification Handler
    this.register('send_notification', async (payload, caseId) => {
      const { type, recipient, title, message } = payload;

      // In-app notification
      await (this.prisma as any).icrabotNotification.create({
        data: {
          caseId,
          type: type || 'info',
          recipient: recipient || 'all',
          title: title || 'Bildirim',
          message: message || '',
          isRead: false,
        },
      });

      this.logger.debug(`Notification created: ${type} for ${recipient}`);
    });

    // UYAP Submit Handler
    this.register('uyap_submit', async (payload, caseId) => {
      const { document_type, document_id } = payload;

      // UYAP bağlantısı yok: belge iletilmez, yalnız gönderilmedi kaydı yazılır.
      this.logger.warn(`[UYAP][NOT_SENT] Submit document: ${document_type} (${document_id}) for case ${caseId}`);

      // Log submission attempt
      await (this.prisma as any).icrabotUyapSubmission.create({
        data: {
          caseId,
          documentType: document_type,
          documentId: document_id,
          status: 'failed',
          errorMessage: UYAP_NOT_SUBMITTED,
          payload,
        },
      });
      return { notPerformed: UYAP_NOT_SUBMITTED };
    });

    // Update Case Status Handler
    // K-EK-04 / Y-27: bekleyen mali kapanış onayı varken bu yol da dosya statüsünü değiştiremez; denetim dosya kilidi altındadır.
    // Ret kalıcıdır (yeniden denenmez): eylem, kapanış sonuçlandıktan sonra kendiliğinden uygulanmaz.
    this.register('update_case_status', async (payload, caseId) => {
      const { status, reason } = payload;
      // Dosyanın çağıranın bürosunda olduğu burada değil çağrıdan önce doğrulanmıştır (dispatch / executeDirectly).
      const { tenantId } = await this.prisma.case.findUniqueOrThrow({ where: { id: caseId }, select: { tenantId: true } });

      try {
        await auditPendingFinancialCloseRefusal(this.audit, { tenantId, caseId, refusedStatus: status }, () =>
          this.prisma.$transaction(async (tx) => {
            const locked = await lockCaseStatus(tx, tenantId, caseId);
            await assertNoPendingFinancialClose(tx, tenantId, caseId);
            // Soru 19-A / 61-A: otomatik eylem dosyayı onaysız kapatamaz. Eylemin sonucu dosyayı gören herkese açık olduğundan mali durum
            // okunmaz (aktör yok = göremez); ret her dosyada aynıdır ve kalıcıdır.
            await assertLegacyCloseAllowed(tx, this.caseBalance, { tenantId, caseId, actorUserId: null, status, currentCaseStatus: locked.caseStatus });
            await tx.case.update({
              where: { id: caseId },
              data: {
                status,
              },
            });

            // Add to lifecycle separately - use INITIAL stage for system actions
            await tx.caseLifecycle.create({
              data: {
                caseId,
                stage: 'INITIAL',
                action: 'STATUS_CHANGED',
                description: reason || `Status changed to ${status}`,
                triggeredBy: 'SYSTEM',
              },
            });
          }),
        );
      } catch (error) {
        if (error instanceof FinancialCloseStatusRefusal) {
          throw new NonRetryableOutboxError({ reasonCode: error.code, message: error.refusal, cause: error });
        }
        const code = closeReviewReasonOf(error instanceof ConflictException ? (error.getResponse() as { code?: string }).code : undefined);
        if (code) {
          throw new NonRetryableOutboxError({ reasonCode: code, message: CLOSE_REVIEW_MESSAGES[code], cause: error });
        }
        throw error;
      }

      this.logger.debug(`Case ${caseId} status updated to ${status}`);
    });

    // Create Task Handler
    this.register('create_task', async (payload, caseId) => {
      const { title, description, dueDate, assignee, priority } = payload;

      await (this.prisma as any).icrabotTask.create({
        data: {
          caseId,
          title,
          description,
          dueDate: dueDate ? new Date(dueDate) : null,
          assignee,
          priority: priority || 'medium',
          status: 'pending',
        },
      });

      this.logger.debug(`Task created: ${title} for case ${caseId}`);
    });

    // Set Fact Handler (FactStore integration)
    this.register('set_fact', async (payload, caseId, context) => {
      const { key, value, meta } = payload;
      if (!key) throw new Error('set_fact requires payload.key');

      await this.factStore.write(
        caseId,
        { [key]: value },
        {},
        meta || { source: 'action' },
        scopeFromHandlerContext('set_fact', context),
      );
      this.logger.debug(`Fact set: ${key} for case ${caseId}`);
    });

    // Set Flag Handler (FactStore integration)
    this.register('set_flag', async (payload, caseId, context) => {
      const { key, value, meta } = payload;
      if (!key) throw new Error('set_flag requires payload.key');

      await this.factStore.write(
        caseId,
        {},
        { [key]: Boolean(value) },
        meta || { source: 'action' },
        scopeFromHandlerContext('set_flag', context),
      );
      this.logger.debug(`Flag set: ${key}=${value} for case ${caseId}`);
    });

    // Batch Set Facts Handler
    this.register('batch_set_facts', async (payload, caseId, context) => {
      const { facts, flags, meta } = payload;

      await this.factStore.batchWrite(
        caseId,
        facts || {},
        flags || {},
        meta || { source: 'action' },
        scopeFromHandlerContext('batch_set_facts', context),
      );
      this.logger.debug(`Batch facts/flags set for case ${caseId}`);
    });

    // W3-F01-OUTBOX-WEBHOOK-HANDLER-MODEL-CONTRACT-R01: 'webhook' action type
    // KASITLI OLARAK KAYITLI DEGIL. Onceki handler semada hic var olmamis
    // `IcrabotWebhookLog`'a `(prisma as any)` ile yaziyordu VE gercek bir HTTP
    // cagrisi hic yapmadan kosulsuz status:'sent' iddia ediyordu (CAN-P0-001'deki
    // send_email/send_sms "fake-sent" deseninin ayni ornegi). Aktif/test rule-pack
    // `action: webhook` uretmiyor (repo genelinde dogrulandi); gercek HTTP teslimati
    // hic implemente edilmemisti. Bu nedenle "webhook" canonical bir yetenek olarak
    // KABUL EDILMEDI: sema eklemek yalniz sahte-basari desenini tipli/kalici hale
    // getirirdi. Producer tarafi da engellenir — bkz. EngineRunnerService, actionType
    // === 'webhook' icin outbox satiri hic OLUSTURULMAZ (dispatch()'in "No handler
    // for action type" sonsuz-pending yoluna hic girilmez).
    this.logger.log(`Registered ${this.handlers.size} default action handlers`);
  }

  /**
   * Lock'u kontrol eder
   */
  isLocked(caseId: string, key: string): boolean {
    const lockKey = `${caseId}:${key}`;
    const lock = this.locks.get(lockKey);
    if (!lock) return false;
    if (lock.expiresAt <= Date.now()) {
      this.locks.delete(lockKey);
      return false;
    }
    return true;
  }

  /**
   * Lock'u serbest bırakır
   */
  releaseLock(caseId: string, key: string): void {
    const lockKey = `${caseId}:${key}`;
    this.locks.delete(lockKey);
    this.logger.debug(`Lock released: ${lockKey}`);
  }

  /**
   * Tüm aktif lock'ları listeler
   */
  getActiveLocks(scope: OutboxScope): LockInfo[] {
    const now = Date.now();
    const active: LockInfo[] = [];

    for (const [, lock] of this.locks.entries()) {
      if (lock.expiresAt <= now) continue;
      // Fail-closed: tenant kapsaminda yalniz sahibi dogrulanmis lock'lar gorunur.
      if (scope.kind === 'tenant' && lock.tenantId !== scope.tenantId) continue;
      // K-EK-09: anahtar `${caseId}:${key}` biçimindedir; görünmeyen dosyanın kilidi listelenmez.
      if (!isCaseVisibleInScope(lock.key.split(':')[0], scope)) continue;
      active.push(lock);
    }

    return active;
  }

  /**
   * Lock bilgisini döner
   */
  getLockInfo(caseId: string, key: string): LockInfo | null {
    const lockKey = `${caseId}:${key}`;
    const lock = this.locks.get(lockKey);
    if (!lock || lock.expiresAt <= Date.now()) {
      return null;
    }
    return lock;
  }

  /**
   * Expired lock'ları temizler
   */
  private cleanupExpiredLocks(): void {
    const now = Date.now();
    let cleaned = 0;
    
    for (const [key, lock] of this.locks.entries()) {
      if (lock.expiresAt <= now) {
        this.locks.delete(key);
        cleaned++;
      }
    }
    
    if (cleaned > 0) {
      this.logger.debug(`Cleaned up ${cleaned} expired locks`);
    }
  }

  /**
   * Lock cleanup interval başlatır
   */
  private startLockCleanupInterval(): void {
    if (this.lockCleanupTimer) return;
    // Her 5 dakikada bir expired lock'ları temizle
    this.lockCleanupTimer = setInterval(() => this.cleanupExpiredLocks(), 5 * 60 * 1000);
  }

  /**
   * Nest kapanışında (app.close()) lock temizleme aralığını durdurur. Aksi halde ref'li
   * aralık event loop'u açık tutar ve bağlamı kapatılan süreç (ör. ADR-014 runner)
   * kendiliğinden çıkamaz (izole gate DB'de ölçüldü).
   */
  onModuleDestroy(): void {
    if (this.lockCleanupTimer) {
      clearInterval(this.lockCleanupTimer);
      this.lockCleanupTimer = undefined;
    }
  }

  /**
   * Handler listesini döner
   */
  getRegisteredHandlers(): string[] {
    return Array.from(this.handlers.keys());
  }

  /**
   * Handler var mı kontrol eder
   */
  hasHandler(actionType: string): boolean {
    return this.handlers.has(actionType);
  }

  /**
   * Action'ı doğrudan çalıştırır (outbox'a eklemeden)
   */
  async executeDirectly(
    actionType: string,
    payload: Record<string, any>,
    caseId: string,
    scope: OutboxScope,
  ): Promise<void> {
    // OUTBOX-F1: caseId cagiran tarafindan serbestce verilir; outbox satiri yoktur,
    // dolayisiyla satir-tenant'i uzerinden dogrulama YAPILAMAZ. Tek guvenli bagimlilik
    // hedef Case'in cagiranin tenant'ina ait oldugunun DOGRUDAN dogrulanmasidir.
    // Bulunamayan/baska tenant'a ait case ayni sekilde reddedilir (varlik sizintisi yok).
    if (scope.kind === 'tenant') {
      const owned = await (this.prisma as any).case.findFirst({
        where: { id: caseId, tenantId: scope.tenantId },
        select: { id: true },
      });
      if (!owned) {
        throw new Error(`Case not found: ${caseId}`);
      }
    }

    const handler = this.handlers.get(actionType);
    // actionType istekten gelir: yalnız kayıtlı bir işlev çağrılır.
    if (typeof handler !== 'function') {
      throw new Error(`No handler for action type: ${actionType}`);
    }
    try {
      assertPerformed(await handler(payload, caseId));
    } catch (error) {
      // Kuyruk yok: kalıcı reddin asıl nedeni (ör. mali kapanış, 409) çağırana döner.
      if (error instanceof NonRetryableOutboxError && error.cause instanceof HttpException) throw error.cause;
      throw error;
    }
  }

  /**
   * Batch action dispatch
   */
  async dispatchBatch(actionIds: string[], scope: OutboxScope): Promise<ActionDispatchResult[]> {
    const results: ActionDispatchResult[] = [];

    for (const actionId of actionIds) {
      const result = await this.dispatch(actionId, scope);
      results.push(result);
    }

    return results;
  }

  /**
   * Action istatistiklerini döner
   */
  async getHandlerStats(
    scope: OutboxScope,
  ): Promise<Record<string, { total: number; success: number; failed: number }>> {
    const stats: Record<string, { total: number; success: number; failed: number }> = {};

    // V28-XTEN-I03: onceki hali TUM tenant'larin outbox sayimlarini donen global
    // aggregate'ti. `IcrabotOutboxAction.tenantId` NOT NULL oldugu icin burada
    // gercek kolon predicate'i kullanilabilir (OUTBOX-F4 ile ayni kapsam sozlesmesi).
    const scoped = await outboxActorWhere(this.prisma, scope);

    for (const actionType of this.handlers.keys()) {
      const [total, success, failed] = await Promise.all([
        (this.prisma as any).icrabotOutboxAction.count({ where: { ...scoped, actionType } }),
        (this.prisma as any).icrabotOutboxAction.count({ where: { ...scoped, actionType, status: 'done' } }),
        (this.prisma as any).icrabotOutboxAction.count({ where: { ...scoped, actionType, status: 'dead' } }),
      ]);

      stats[actionType] = { total, success, failed };
    }

    return stats;
  }
}
