import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { APPROVAL_REQUEST_TEMPLATE, assertFinanceMessageLawyer, assertFinanceTextLawyer, isClientApprovalMessage, isFinanceMessageLawyer, isFinanceNotification, isLawyerApprovedMessage } from '../work-scope-permission/notification-finance-scope';
import { assertCaseStatusNotificationComplete } from './case-status-notification';
import { TEMPLATE_FIELDS_NOT_ALLOWED, fieldFreeTemplate, financeSafeTemplate } from '../message-template/message-template-defaults';
import { assertClientObjectScope } from '../client/client-object-scope';
import { Injectable, Logger, Optional, ForbiddenException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { ClientNotificationService, type ClientNotificationAttachment, type SendEmailDto } from './client-notification.service';
import { MessageTemplateService, TemplateTokens, withAmountCurrency } from '@/modules/message-template/message-template.service';
import { ExpenseSendApprovalService, type ExpenseSendContext, type ExpenseSendApprovalOutcome } from './expense-send-approval.service';

export interface DispatchInput {
  clientId: string;
  caseId?: string;
  templateCode: string; // MessageTemplate.code (EMAIL)
  type: string; // ClientNotification.type (ör. CLIENT_APPROVAL, STATEMENT_READY, PAYMENT_INFO)
  tokens: TemplateTokens; // çağıran doldurur (render motoru değişmez — m3a-4)
  amountCurrency?: string; // Masraf hatırlatması: şablondaki sabit "TL" yerine yazılacak para birimi (bkz. withAmountCurrency).
  /** Masraf hatırlatması: metnin üretildiği kalan. Yalnız sunucu içi; hiçbir istek gövdesinden doldurulmaz. */
  renderedRemaining?: Prisma.Decimal;
  persistedTokens?: TemplateTokens; // DBde saklanacak subject/body icin redacted token seti.
  dedupeKey?: string; // Cagiran typed command stable artifact dedupeKey'i verebilir.
  refType: string; // 'ClientApprovalRequest' | 'ClientStatement' | 'ExpenseRequest' ...
  refId: string;
  force?: boolean; // Explicit FAILED reclaim only; PENDING/SENT and missing records cannot be forced.
  /**
   * CAD C3: opsiyonel mail ekleri — TAŞIMA-ONLY. Verilmezse dispatch davranışı
   * birebir aynıdır (backward-compatible). Ek içeriği ne render motoruna, ne
   * ClientNotification kaydına, ne de loga girer; yalnız sendEmail'e devredilir.
   */
  attachments?: readonly ClientNotificationAttachment[];
  expectedRecipientEmail?: string;
  retryNotificationId?: string;
  assertStatementDelivery?: SendEmailDto['assertStatementDelivery'];
}

export type DispatchStatus = 'sent' | 'failed' | 'skipped';
export interface DispatchResult {
  status: DispatchStatus;
  notificationId?: string;
  dedupeKey: string;
  error?: string;
  approval?: ExpenseSendApprovalOutcome;
  existingStatus?: 'PENDING' | 'SENT' | 'FAILED' | 'MISSING';
  /** S34 (A): ileti gönderilmedi; dosyanın sorumlu avukatının onayını bekliyor (`status: 'skipped'`). */
  awaitingApproval?: true;
  /**
   * F07 R03 PR-7: yalnız `failed` sonuçta ve yalnız özgün şablonda karşılığı olmayan alan varsa
   * dolar (eksik şablon ve taşıyıcı hatası bu kodu ALMAZ). Gönderim / claim oluşmamıştır.
   */
  failureCode?: 'TEMPLATE_FIELD_UNRESOLVED' | typeof TEMPLATE_FIELDS_NOT_ALLOWED; // ikincisi R06 / S29
  /** Yalnız alan ADLARI (değer / kişisel veri taşımaz); `failureCode` ile birlikte dolar. */
  unresolvedTokens?: string[];
}

/**
 * Mail dispatch'inin ORTAK, BEST-EFFORT zemini (Faz 3 alt-faz 3.3).
 *
 * SÖZLEŞME (Faz 3 omurgası):
 * - Mail gönderimi/başarısızlığı finansal/onay/ekstre state'ini DEĞİŞTİRMEZ.
 * - Transport hataları best-effort sonucudur; masraf gönderim yetkisi/onayı ve atomik audit reddi fırlatılır.
 * - Idempotency: aynı dedupeKey için SENT bildirim varsa tekrar gönderilmez (force hariç).
 * - Yeni mail sistemi YOK: ClientNotificationService.sendEmail reuse edilir.
 */
@Injectable()
export class NotificationDispatcherService {
  private readonly logger = new Logger(NotificationDispatcherService.name);

  constructor(
    private prisma: PrismaService,
    private clientNotification: ClientNotificationService,
    private messageTemplate: MessageTemplateService,
    @Optional() private readonly expenseApproval?: ExpenseSendApprovalService,
  ) {}

  /**
   * dedupeKey üret: "{templateCode}:{refType}:{refId}:{bucket}". bucket sabit "1"
   * (talep/onay/ekstre/teyit tek mail). Hatırlatma gün/sayı bucket'ı sonraki faz.
   */
  buildDedupeKey(templateCode: string, refType: string, refId: string, bucket = '1'): string {
    return `${templateCode}:${refType}:${refId}:${bucket}`;
  }

  /**
   * Tek bir mail gönder (best-effort, idempotent); masraf yetki/onay reddi çağırana taşınır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseNotificationService.sendExpenseRequest/sendReminder; ExpenseRequestService.recordPayment
   * - ClientApprovalService (avukat olmayan kişide gönderilmez, onay bekler); ClientStatementService; ClientStatementNotificationDeliveryAdapter
   * - ClientService; ClientIntakeLinkService; resendForActor (HTTP resend adapter)
   * </remarks>
   */
  async dispatch(tenantId: string, userId: string, input: DispatchInput): Promise<DispatchResult> {
    let dedupeKey = input.dedupeKey ?? this.buildDedupeKey(input.templateCode, input.refType, input.refId);
    let isExpense = input.refType === 'ExpenseRequest' || ['EXPENSE_REQUEST', 'EXPENSE_REMINDER'].includes(input.templateCode) || input.type === 'MASRAF_ISTEK';
    let expenseContext: ExpenseSendContext | undefined;
    let approvalPhaseFailed = false;

    try {
      // S34 (A): bu iletiler buradan gönderilmez. Metin sabittir ve onay ekranında kurulur; tutar ve dosya alanları kayda da yazılmaz.
      // Müvekkil onayı iletisini avukat kendisi gönderebilir; avukat olmayanınki aynı kuyrukta bekler.
      if (isLawyerApprovedMessage(input.type, input.templateCode)
        || (isClientApprovalMessage(input.type, input.templateCode) && !(await isFinanceMessageLawyer(this.prisma, tenantId, userId)))) {
        const { notificationId } = await this.prisma.$transaction((tx) => this.clientNotification.enqueueEmailIntentInTransaction(tx, tenantId, userId, {
          clientId: input.clientId, caseId: input.caseId, type: input.type, dedupeKey, templateCode: input.templateCode, tokens: {}, manualSendOnly: true,
        }));
        return { status: 'skipped', notificationId, dedupeKey, awaitingApproval: true };
      }
      // 1) Şablonu bul + render et (fail-closed: çözülmemiş {{token}} → throw → aşağıda 'failed').
      //    Render CLAIM'den ÖNCE: kalıcı claim satırına güvenli subject/body yazılabilsin, hatalı
      //    şablon için orphan claim oluşmasın.
      const template = await this.messageTemplate.findByCode(tenantId, input.templateCode);
      isExpense ||= ['EXPENSE_REQUEST', 'EXPENSE_REMINDER'].includes(template.category);
      const original = fieldFreeTemplate(input.templateCode, { subject: template.subject, body: template.body });
      const source = financeSafeTemplate(input.templateCode, template.category, original); // soru 15-A
      // Büro şablonundaki bilinmeyen alan, metin değiştirilse de gönderimi durdurur (düzeltilmesi gereken hata gizlenmez).
      if (source !== original) this.messageTemplate.renderTemplate(original, input.tokens);
      // S34 (A): mali olmayan türün büroda değiştirilmiş metni para anlatıyorsa gönderen avukat olmalıdır. Alan değerleri (ad, dosya no) ölçülmez.
      if (!isExpense && !isFinanceNotification(input.type, input.templateCode)) await assertFinanceTextLawyer(this.prisma, tenantId, userId, source.subject, source.body);
      const { subject, body } = this.messageTemplate.renderTemplate(
        input.amountCurrency ? withAmountCurrency(source, input.amountCurrency) : source,
        input.tokens,
      );
      const persisted = input.persistedTokens ? this.messageTemplate.renderTemplate(source, input.persistedTokens) : undefined;

      const sendDto = {
        clientId: input.clientId,
        caseId: input.caseId,
        type: input.type,
        subject: subject || source.subject || '',
        body,
        persistedSubject: persisted?.subject,
        persistedBody: persisted?.body,
        templateId: template.id,
        dedupeKey,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.retryNotificationId ? { retryNotificationId: input.retryNotificationId } : {}),
        ...(input.assertStatementDelivery ? { assertStatementDelivery: input.assertStatementDelivery } : {}),
        ...(input.expectedRecipientEmail ? { expectedRecipientEmail: input.expectedRecipientEmail } : {}),
      };

      if (isExpense) {
        if (!this.expenseApproval || input.refType !== 'ExpenseRequest' || !input.refId || input.attachments?.length) {
          throw new ForbiddenException({ code: 'EXPENSE_SEND_DOMAIN_REQUIRED' });
        }
        const purpose = input.templateCode === 'EXPENSE_REMINDER' ? 'REMINDER' : 'REQUEST';
        const decision = await this.expenseApproval.prepare(tenantId, userId, input.refId, sendDto, purpose, input.renderedRemaining).catch(error => {
          approvalPhaseFailed = true;
          throw error;
        });
        if (!decision.allowed) return { status: 'skipped', dedupeKey, approval: decision.outcome };
        expenseContext = decision.context;
        // A new approved business content has its own slot; transport retries share that exact slot.
        dedupeKey = `${input.templateCode}:ExpenseRequest:${input.refId}:${expenseContext.approvalRequestId}`;
        sendDto.dedupeKey = dedupeKey;
      }

      // 2) G4 atomik claim (force değilse). Inv-1: SENT/PENDING/FAILED üçü de EXISTING → normal
      //    dispatch retry ETMEZ (retry yalnız resend/force). Inv-5: claim sonucu public DispatchResult'a
      //    map edilir (status kümesi 'sent'|'failed'|'skipped' DEĞİŞMEZ).
      if (!input.force) {
        const claim = await this.clientNotification.claimNotificationSlot(tenantId, userId, sendDto);
        if (claim.kind !== 'ACQUIRED') {
          if (expenseContext) await this.expenseApproval!.reconcile(tenantId, userId, expenseContext, claim.notificationId);
          // EXISTING_PENDING | EXISTING_SENT | EXISTING_FAILED → skipped (ikinci normal send yok).
          return { status: 'skipped', notificationId: claim.notificationId, dedupeKey,
            ...(input.expectedRecipientEmail ? { existingStatus: claim.kind === 'EXISTING_SENT' ? 'SENT' as const : claim.kind === 'EXISTING_PENDING' ? 'PENDING' as const : 'FAILED' as const } : {}) };
        }
        // 3) Yalnız claim sahibi provider'a ulaşır (Inv-2/3). reuseNotificationId ile claim tx DIŞINDA gönderilir.
        const claimedDto = {
          ...sendDto,
          reuseNotificationId: claim.notificationId,
        };
        const res = expenseContext ? await this.clientNotification.sendEmail(tenantId, userId, claimedDto, expenseContext)
          : await this.clientNotification.sendEmail(tenantId, userId, claimedDto);
        if (expenseContext) await this.expenseApproval!.reconcile(tenantId, userId, expenseContext, res.notificationId);
        return { status: 'sent', notificationId: res.notificationId, dedupeKey };
      }

      // force = resend (owner düzeltme-2): claim BYPASS EDİLMEZ, kilitsiz force-send YASAK.
      // Aynı advisory lock altında YALNIZ FAILED→PENDING reclaim gönderebilir; PENDING/SENT/kayıt-yok → RED.
      const reclaim = await this.clientNotification.reclaimFailedNotificationSlot(tenantId, userId, sendDto);
      if (reclaim.kind !== 'RECLAIMED') {
        // EXISTING_PENDING | EXISTING_SENT | NO_RECORD → resend RED → skipped (yeni satır/gönderim yok).
        return {
          status: 'skipped',
          ...(reclaim.kind !== 'NO_RECORD' ? { notificationId: reclaim.notificationId } : {}),
          dedupeKey,
          ...(input.expectedRecipientEmail ? { existingStatus: reclaim.kind === 'NO_RECORD' ? 'MISSING' as const : reclaim.kind === 'EXISTING_SENT' ? 'SENT' as const : 'PENDING' as const } : {}),
        };
      }
      const reclaimedDto = {
        ...sendDto,
        reuseNotificationId: reclaim.notificationId,
      };
      const res = expenseContext ? await this.clientNotification.sendEmail(tenantId, userId, reclaimedDto, expenseContext)
        : await this.clientNotification.sendEmail(tenantId, userId, reclaimedDto);
      if (expenseContext) await this.expenseApproval!.reconcile(tenantId, userId, expenseContext, res.notificationId);
      return { status: 'sent', notificationId: res.notificationId, dedupeKey };
    } catch (error: any) {
      // Approval/its atomic audit failed before transport: no fabricated EMAIL_FAILED attempt downstream.
      if (approvalPhaseFailed) throw error;
      if (expenseContext) {
        const notification = await this.prisma.clientNotification.findFirst({ where: { tenantId, dedupeKey }, select: { id: true } });
        if (notification) await this.expenseApproval!.reconcile(tenantId, userId, expenseContext, notification.id);
      }
      if (isExpense && (error instanceof ForbiddenException || error instanceof ConflictException ||
        (expenseContext && error instanceof NotFoundException))) throw error;
      // BEST-EFFORT: hata yutulur, çağırana fırlatılmaz (state bozulmaz).
      this.logger.warn(`Mail dispatch başarısız (dedupeKey=${dedupeKey}): ${error.message}`);
      // F07 R03 PR-7: çözülemeyen alan eksik şablondan AYRI kodla bildirilir (render claim'den önce
      // fırlattığı için satır / gönderim yoktur). Sınıf adıyla tanınır: dispatchQueuedIntent ile aynı desen.
      if (error?.name === 'UnresolvedTemplateTokenError') {
        return {
          status: 'failed', dedupeKey, error: error.message, failureCode: 'TEMPLATE_FIELD_UNRESOLVED',
          unresolvedTokens: Array.isArray(error.tokenNames) ? [...error.tokenNames] : [],
        };
      }
      if (error?.response?.code === TEMPLATE_FIELDS_NOT_ALLOWED) {
        return { status: 'failed', dedupeKey, error: error.message, failureCode: TEMPLATE_FIELDS_NOT_ALLOWED };
      }
      return { status: 'failed', dedupeKey, error: error.message };
    }
  }

  /**
   * Manuel resend: explicit force yalnız mevcut FAILED satırını yeniden sahiplenebilir; PENDING/SENT reddedilir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - NotificationDispatchController.resend() → POST /client-notifications/resend
   * </remarks>
   */
  /** Manual HTTP resend; background dispatch is explicitly a different entry point. */
  async resendForActor(tenantId: string, userId: string, input: DispatchInput): Promise<DispatchResult> {
    // Public resend supplies arbitrary tokens. Expense payloads must be rebuilt by the expense domain.
    if (input.refType === 'ExpenseRequest' || ['EXPENSE_REQUEST', 'EXPENSE_REMINDER'].includes(input.templateCode) || input.type === 'MASRAF_ISTEK') {
      throw new ForbiddenException({ code: 'EXPENSE_SEND_DOMAIN_REQUIRED' });
    }
    // F07 R03 PR-7: ekstre e-postası yalnız kendi teslim yolundan (teslim defteri, alıcı doğrulaması,
    // PDF eki, dönem başına tek teslim) çıkar; o yollar `dispatch`i doğrudan çağırır. Çağıranın yazdığı
    // alanlarla genel yeniden gönderim, masraf reddiyle aynı biçimde (403 + kod) reddedilir.
    // Sabitler literal: client-statement modülü bu servisi içe aktarır (döngü oluşmasın).
    if (input.templateCode === 'STATEMENT_READY' || input.type === 'STATEMENT_READY' ||
      ['ClientStatement', 'ClientStatementNativeSet'].includes(input.refType) ||
      input.templateCode.startsWith('STATEMENT_MONTHLY')) {
      throw new ForbiddenException({ code: 'STATEMENT_SEND_DOMAIN_REQUIRED' });
    }
    // S34 (A): masraf ve ödeme bildirimi yalnız dosyanın bekleyen iletilerinden, sorumlu avukatın onayıyla gider.
    if (isLawyerApprovedMessage(input.type, input.templateCode)) {
      throw new ForbiddenException({
        code: 'FINANCE_MESSAGE_APPROVAL_REQUIRED', message: 'Bu mali ileti buradan gönderilmez. Dosyanın sorumlu avukatı, dosyadaki bekleyen iletilerden önizleyip onaylayarak gönderir.',
      });
    }
    await assertClientObjectScope(this.prisma, tenantId, userId, input.clientId, input.caseId ?? undefined);
    // Soru 17 (B): yanıt (gönderilmiş / bekliyor) mali bildirimin varlığını açar.
    if (isFinanceNotification(input.type, input.templateCode)) {
      await assertClientFinanceVisible(this.prisma, tenantId, userId, { clientIds: [input.clientId] });
      await assertFinanceMessageLawyer(this.prisma, tenantId, userId); // S34 (A)
    }
    await assertFinanceTextLawyer(this.prisma, tenantId, userId, ...Object.values((input.tokens ?? {}) as Record<string, unknown>).map(String));
    assertCaseStatusNotificationComplete(input.templateCode, input.caseId, input.tokens as Record<string, unknown>);
    // Etiketleri nötr ama kategorisi ekstre olan özel kodlu şablon da aynı kapıdadır. Kapsam
    // denetiminden SONRA okunur (kapsam dışı aktöre şablon bilgisi sızmaz). Şablon yoksa ret
    // üretilmez: `dispatch` eksik şablonu mevcut sözleşmesiyle `failed` bildirir. Başka okuma
    // hatası yutulmaz (fail-closed).
    const template = await this.messageTemplate.findByCode(tenantId, input.templateCode).catch((error: unknown) => {
      if (error instanceof NotFoundException) return null;
      throw error;
    });
    if (template?.category === 'STATEMENT_READY') {
      throw new ForbiddenException({ code: 'STATEMENT_SEND_DOMAIN_REQUIRED' });
    }
    if (template) await assertFinanceTextLawyer(this.prisma, tenantId, userId, template.subject, template.body);
    // Kapanmış (karar verilmiş, iptal edilmiş, süresi dolmuş) onay talebinin "Onayınız Gerekiyor" iletisi yeniden gönderilmez.
    if (input.templateCode === APPROVAL_REQUEST_TEMPLATE && !(await this.prisma.clientApprovalRequest.findFirst({
      where: { id: String(input.refId ?? ''), tenantId, clientId: input.clientId, status: 'SENT' }, select: { id: true },
    }))) {
      throw new ConflictException({ code: 'APPROVAL_REQUEST_CLOSED', message: 'İleti gönderilmedi. Onay talebi kapanmış ya da bulunamadı; müvekkilden artık onay istenmez.' });
    }
    return this.resend(tenantId, userId, input);
  }

  async resend(tenantId: string, userId: string, input: DispatchInput): Promise<DispatchResult> {
    // force=false normal claim; force=true yalnız atomik FAILED reclaim.
    return this.dispatch(tenantId, userId, input);
  }

  /**
   * C1-B05-B — QUEUED delivery-intent'i işler (COMMIT SONRASI çağrılır; ASLA throw etmez).
   * Sıra: render (fail-closed → FAILED) → atomik QUEUED→PENDING claim (advisory lock) →
   * provider (mevcut sendEmail reuse yolu; SENT/PENDING/FAILED semantiği DEĞİŞMEZ).
   * QUEUED olmayan satıra DOKUNMAZ: PENDING otomatik yeniden gönderilmez (crash kuralı),
   * SENT tekrar gönderilmez, FAILED yalnız explicit reclaim/resend ile.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - NotificationDispatcherService.drainQueuedNotifications() → crash sonrası QUEUED kurtarma
   * </remarks>
   */
  async dispatchQueuedIntent(tenantId: string, userId: string, notificationId: string): Promise<DispatchResult> {
    let dedupeKey = '';
    try {
      const row = await this.prisma.clientNotification.findFirst({
        where: { id: notificationId, tenantId },
        select: { id: true, status: true, dedupeKey: true, clientId: true, caseId: true, type: true, metadata: true },
      });
      if (!row || !row.dedupeKey) {
        return { status: 'failed', dedupeKey, error: 'intent-not-found' };
      }
      dedupeKey = row.dedupeKey;
      if (row.status !== 'QUEUED') {
        // PENDING (belirsiz/in-flight) / SENT / FAILED → bu yol DOKUNMAZ.
        return { status: 'skipped', notificationId: row.id, dedupeKey };
      }

      const meta = (row.metadata ?? {}) as { templateCode?: string; tokens?: Record<string, string> };
      if (row.type === 'MASRAF_ISTEK' || ['EXPENSE_REQUEST', 'EXPENSE_REMINDER'].includes(meta.templateCode ?? '')) {
        return { status: 'failed', notificationId: row.id, dedupeKey, error: 'expense-send-domain-required' };
      }
      // S34 (A): işareti olsun olmasın onay bekleyen ileti buradan gönderilmez.
      if (isLawyerApprovedMessage(row.type, meta.templateCode)) return { status: 'skipped', notificationId: row.id, dedupeKey, awaitingApproval: true };
      if (!meta.templateCode || !meta.tokens) {
        await this.markQueuedIntentFailed(tenantId, row.id, 'intent-metadata-missing');
        return { status: 'failed', notificationId: row.id, dedupeKey, error: 'intent-metadata-missing' };
      }

      // Render — FAIL-CLOSED. Hata: yalnız token ADLARI / jenerik sınıf (PII/secret yok) → FAILED.
      let rendered: { subject?: string; body: string };
      let template: { id: string; subject: string | null };
      try {
        const t = await this.messageTemplate.findByCode(tenantId, meta.templateCode);
        if (['EXPENSE_REQUEST', 'EXPENSE_REMINDER'].includes(t.category)) {
          return { status: 'failed', notificationId: row.id, dedupeKey, error: 'expense-send-domain-required' };
        }
        const source = financeSafeTemplate(meta.templateCode, t.category, fieldFreeTemplate(meta.templateCode, { subject: t.subject, body: t.body }));
        template = { id: t.id, subject: source.subject };
        rendered = this.messageTemplate.renderTemplate(source, meta.tokens);
      } catch (renderError: any) {
        const reason =
          renderError?.name === 'UnresolvedTemplateTokenError'
            ? `unresolved-tokens: ${(renderError.tokenNames ?? []).join(',')}`.slice(0, 300)
            : `template-render-failed: ${meta.templateCode}`;
        await this.markQueuedIntentFailed(tenantId, row.id, reason);
        return { status: 'failed', notificationId: row.id, dedupeKey, error: reason };
      }

      const subject = rendered.subject || template.subject || '';
      const claim = await this.clientNotification.claimQueuedNotificationSlot(tenantId, row.id, {
        subject,
        body: rendered.body,
      });
      if (claim.kind !== 'CLAIMED') {
        // Concurrent claim kazandı veya satır QUEUED değil → ikinci gönderim YOK.
        return { status: 'skipped', ...(claim.kind === 'NOT_QUEUED' ? { notificationId: claim.notificationId } : {}), dedupeKey };
      }

      // Provider — claim tx'i COMMIT edildikten sonra (mevcut kanıtlı yol; tx içinde provider YOK).
      const res = await this.clientNotification.sendEmail(tenantId, userId, {
        clientId: row.clientId,
        caseId: row.caseId ?? undefined,
        type: row.type,
        subject,
        body: rendered.body,
        templateId: template.id,
        dedupeKey,
        reuseNotificationId: row.id,
      });
      return { status: 'sent', notificationId: res.notificationId, dedupeKey };
    } catch (error: any) {
      // BEST-EFFORT: finansal POSTED kayıt asla etkilenmez; satır durumu sendEmail tarafından yönetildi
      // (deterministik/5xx → FAILED; belirsiz → PENDING kalır — otomatik resend YOK).
      this.logger.warn(`QUEUED intent dispatch başarısız (dedupeKey=${dedupeKey}): ${error.message}`);
      return { status: 'failed', dedupeKey, error: error.message };
    }
  }

  /**
   * C1-B05-B — crash kurtarma: commit sonrası claim öncesi düşen QUEUED intent'ler güvenle
   * yeniden işlenir (yalnız QUEUED; PENDING/SENT/FAILED bu taramada DOKUNULMAZ). Ortak dosyada hazırlanıp bekletilen bildirim
   * (`metadata.manualSendOnly`, S12) ve türü avukat onayı isteyen bildirim (S34-A; kuraldan önce yazılmış işaretsiz satır dahil) atlanır ve
   * sınırı doldurmaz; işaret bu yüzden veritabanı süzgecinde değil burada okunur (JSON alanında "değil" süzgeci işaretsiz satırı da düşürür).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - NotificationDispatchController.processQueued() → POST /client-notifications/process-queued (ADMIN)
   * </remarks>
   */
  async drainQueuedNotifications(
    tenantId: string,
    userId: string,
    limit = 10,
  ): Promise<{ processed: number; sent: number; failed: number; skipped: number }> {
    const take = Math.min(Math.max(1, Math.floor(limit)), 50);
    const rows: { id: string }[] = [];
    for (let after: string | undefined; ; ) {
      const page = await this.prisma.clientNotification.findMany({
        where: { tenantId, status: 'QUEUED' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        select: { id: true, type: true, metadata: true },
      });
      rows.push(...page.filter((row) => {
        const meta = row.metadata as { manualSendOnly?: boolean; templateCode?: string } | null;
        return meta?.manualSendOnly !== true && !isLawyerApprovedMessage(row.type, meta?.templateCode);
      }));
      if (page.length < take || rows.length >= take) break;
      after = page[page.length - 1].id;
    }
    const summary = { processed: 0, sent: 0, failed: 0, skipped: 0 };
    for (const r of rows.slice(0, take)) {
      const result = await this.dispatchQueuedIntent(tenantId, userId, r.id);
      summary.processed += 1;
      summary[result.status] += 1;
    }
    return summary;
  }

  /** QUEUED intent'i kontrollü FAILED yapar (render/metadata hatası; PII/secret yazılmaz). */
  private async markQueuedIntentFailed(tenantId: string, notificationId: string, reason: string): Promise<void> {
    await this.prisma.clientNotification
      .updateMany({
        where: { id: notificationId, tenantId, status: 'QUEUED' },
        data: { status: 'FAILED', errorMessage: reason.slice(0, 300) },
      })
      .catch(() => undefined);
  }
}
