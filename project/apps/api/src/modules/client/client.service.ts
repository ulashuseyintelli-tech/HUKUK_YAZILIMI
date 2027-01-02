import { lockProducerTask, reopenOperationalTask } from '../task/operational-task-reopen';
import * as f03 from '../../common/f03-boundary';
import {
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
  CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION,
} from '../client-financial-disclosure/client-financial-disclosure-publication.contract';
import { assertClientObjectScope, clientCaseObjectScope, clientObjectScope, isClientObjectInScope } from './client-object-scope';
import { Injectable, Inject, BadRequestException, ConflictException, ForbiddenException, NotFoundException, Optional, ServiceUnavailableException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { PoaExpiryDeliveryService, type PoaExpiryDeliveryRunResult } from '../automation/poa-expiry-delivery.service';
import { NotificationDispatcherService, type DispatchResult } from '../client-notification/notification-dispatcher.service';
import { assertCaseStatusNotificationComplete } from '../client-notification/case-status-notification';
import { TEMPLATE_FIELDS_NOT_ALLOWED, TEMPLATE_FIELDS_NOT_ALLOWED_MESSAGE } from '../message-template/message-template-defaults';
import { ClientNotificationHistoryAccessService } from '../client-notification/client-notification-history-access.service';
import { buildClientFieldDiff, buildContactsDiff, buildClientRemoveSnapshot } from './client-audit.util';
import { Prisma, type Client } from '@prisma/client';
import { partyDb, runPartyWrite, type PartyWriteTxContext } from '../../common/party-write-tx';
import { assertNewClientName } from './dto/create-client.dto';
import { withSystemCreation, systemTransition, TASK_HISTORY_PRODUCER_CLIENT_CONTACT } from '../task/task-history';
import {
  assertChangedIdentityChecksum,
  assertCreateIdentityChecksum,
  assertReactivationIdentityChecksum,
  resolveEffectiveIdentity,
} from './client-identity-checksum.util';
import {
  CLIENT_MUTATION_REASON,
  classifyClientPayload,
  decideClientCreate,
  decideClientUpdate,
  decideClientBulkMutation,
  deriveClientMutationCapabilities,
  type ClientMutationCapabilities,
  type ClientMutationDecision,
} from './client-mutation-policy';
// C3-B01 (§13/5 K5.5): rıza-kapılı tercih bayrakları için fail-closed kapı (DI'sız tüketim).
import { assertClientConsentGateForWrite } from './client-consent.service';
import { presentInternalClient } from './client-internal-read.presenter';
import { activePoaWindow } from './client-poa-validity';
import { effectiveClientIdentityNo } from './client-effective-identity';
import { withClientCaseCounts } from './client-case-membership';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { searchSpellings } from '../case/case-list-search';
import { financeClientIds, STATEMENT_ADDRESS_FINANCE_DENIED, withFinanceCases } from '../work-scope-permission/client-finance-scope';
import { clientFinanceHiddenInTx } from '../work-scope-permission/second-finance-approver';
import { clientEmailDestinationChanged } from '../client-notification/client-email-recipient';
import { notificationFinanceWhere } from '../work-scope-permission/notification-finance-scope';
import { clientUpdateBusinessPayload, requireClientUpdateVersion, clientVersionConflict } from './client-update-version';
import { assertNoMaskedClientWrite } from './client-masked-write-guard';
import { disableClientPortalAccessInTx } from './client-portal-access-state';
import { presentPoaRead } from '../poa/poa.service';
import { dayInput } from "../../common/calendar-day.validator";

/** C0-a: audit actor — YALNIZ auth context'ten (req.user.id); body/data'dan ASLA türetilmez. */
export interface AuditActor {
  userId?: string;
  /**
   * OWN-13 I01 (owner D01/D02): actor'un `UserRole` değeri (ADMIN/USER/VIEWER). C0-a ile
   * AYNI kural — YALNIZ auth context'ten (`req.user.role`) gelir, body/data'dan ASLA
   * okunmaz. Eksik veya tanınmayan rol fail-closed reddedilir (client-mutation-policy.ts).
   */
  role?: string | null;
}

/**
 * OWN-13 I02-R1 (owner) — CLIENT mutasyonlarının ZORUNLU yetki bağlamı.
 *
 * `AuditActor`'dan FARKI: üç alan da **zorunludur** ve `tenantId` bağlamın İÇİNDEDİR. Böylece
 * "actor yok → izin ver" yolu tip düzeyinde ortadan kalkar: `create()`/`update()` bu parametreyi
 * opsiyonel almadığı için actor geçirmeyen bir üretim çağrısı **derlenmez** (compile-time
 * fail-closed). Değerlerin tamamı YALNIZ auth context'ten (`req.user`) gelir; body/DTO'dan
 * ASLA türetilmez.
 *
 * `tenantId` burada ayrıca taşınır ki hedef tenant ile actor tenant'ı arasında **exact eşitlik**
 * doğrulanabilsin (owner req. 7) — tek bir tenant parametresi bu kontrolü imkânsız kılardı.
 */
export interface ClientMutationActorContext {
  userId: string;
  tenantId: string;
  role: string;
}

/**
 * OWN-13 I02-R1 — auth context'inin ham (ve tip düzeyinde opsiyonel olabilen) alanlarından
 * `ClientMutationActorContext` üretir. TEK yerdedir ki her çağıran aynı fail-closed davranışı
 * alsın.
 *
 * Eksik `userId`/`role` burada `''`e indirgenir; `client-mutation-policy` boş/tanınmayan
 * değeri `NO_ACTOR` / `UNKNOWN_ROLE` ile REDDEDER. Yani eksik alan sessizce "izin" DEĞİL,
 * garanti bir 403 üretir — `as` cast'i ile tipin susturulması KASITLI OLARAK yapılmaz.
 */
export function buildClientMutationActor(raw: {
  userId?: string | null;
  tenantId?: string | null;
  role?: string | null;
}): ClientMutationActorContext {
  return {
    userId: raw?.userId ?? '',
    tenantId: raw?.tenantId ?? '',
    role: raw?.role ?? '',
  };
}

// ── Operasyonel iletişim eksiği takibi (PR-1, saf yardımcılar) ──

type ContactSyncResult = Pick<Client, 'id' | 'tenantId' | 'contactFollowUpStatus' | 'version' | 'updatedAt'>;

export const CONTACT_TASK_DEDUPE_PREFIX = 'OPCOMP:CONTACT:';

export type ClientTimelineSource =
  | 'client_notification'
  | 'intake_submission'
  | 'client_intake_link_delivery'
  | 'client_document_request'
  | 'poa_expiry_notification_delivery'
  | 'client_financial_disclosure';

export interface ClientTimelineQuery {
  limit?: string;
  cursor?: string;
  sources?: string;
}

export interface ClientTimelineItem {
  id: string;
  source: ClientTimelineSource;
  eventType: string;
  occurredAt: string;
  title: string;
  summary: string;
  status: string;
  caseId?: string | null;
  metadataSafe?: Record<string, string | null>;
}

export interface ClientTimelineResponse {
  data: ClientTimelineItem[];
  pageInfo: {
    nextCursor: string | null;
    hasNextPage: boolean;
    limit: number;
  };
}

export type ClientActionKey =
  | 'contact.update_missing_info'
  | 'intake.link.create'
  | 'intake.link.send'
  | 'poa.reminder.send'
  | 'notification.template.send'
  | 'document.request.send'
  | 'case.open_related'
  | 'activity.view_timeline';

export type ClientActionCategory = 'intake' | 'poa' | 'notification' | 'document' | 'contact' | 'case' | 'activity';
export type ClientActionVisibility = 'visible' | 'hidden' | 'forbidden';
export type ClientActionDangerLevel = 'low' | 'medium' | 'high';
export type ClientActionRole = 'ADMIN' | 'USER' | 'VIEWER';

export interface ClientActionCatalogItem {
  key: ClientActionKey;
  label: string;
  description: string;
  category: ClientActionCategory;
  enabled: boolean;
  disabledReason?: string;
  visibility: ClientActionVisibility;
  dangerLevel: ClientActionDangerLevel;
  requiredRole?: string;
  requiredState?: string;
  target?: {
    clientId: string;
    caseId?: string;
  };
  href?: string;
  order: number;
}

export interface ClientActionCatalogResponse {
  data: ClientActionCatalogItem[];
}

export type ClientPoaReminderSendStatus = 'sent' | 'partial' | 'failed' | 'skipped';

export interface ClientPoaReminderSendResult extends PoaExpiryDeliveryRunResult {
  clientId: string;
  status: ClientPoaReminderSendStatus;
}

export const CLIENT_TEMPLATE_NOTIFICATION_CODES = ['GENEL_BILGILENDIRME', 'DOSYA_DURUMU'] as const;
export type ClientTemplateNotificationCode = typeof CLIENT_TEMPLATE_NOTIFICATION_CODES[number];

export interface ClientTemplateNotificationSendInput {
  templateCode: ClientTemplateNotificationCode;
  caseId?: string;
}

export type ClientTemplateNotificationSendStatus = 'sent' | 'skipped' | 'failed';

export const CLIENT_DOCUMENT_REQUEST_CODES = ['GENEL_BELGE', 'DOSYA_EVRAKI'] as const;
export type ClientDocumentRequestCode = typeof CLIENT_DOCUMENT_REQUEST_CODES[number];

export interface ClientDocumentRequestSendInput {
  documentCodes: ClientDocumentRequestCode[];
  caseId?: string;
}

export type ClientDocumentRequestSendStatus = 'sent' | 'skipped' | 'failed';

export interface ClientDocumentRequestSendResult {
  clientId: string;
  caseId: string;
  documentCodes: ClientDocumentRequestCode[];
  status: ClientDocumentRequestSendStatus;
  documentRequestId: string;
  notificationId?: string;
}

export interface ClientTemplateNotificationSendResult {
  clientId: string;
  caseId: string | null;
  templateCode: ClientTemplateNotificationCode;
  status: ClientTemplateNotificationSendStatus;
  notificationId?: string;
}

export type ClientOperatingHealth = 'healthy' | 'attention' | 'blocked';
export type ClientOperatingRiskLevel = 'low' | 'medium' | 'high';
export type ClientOperatingSignalSeverity = 'info' | 'warning' | 'critical';
export type ClientOperatingSignalKey =
  | 'contact.missing_info'
  | 'contact.follow_up_overdue'
  | 'poa.missing_or_inactive'
  | 'poa.expiring'
  | 'poa.reminder_sent'
  | 'poa.reminder_delivery_pending'
  | 'poa.reminder_delivery_failed'
  | 'intake.pending_review'
  | 'intake.delivery_failed'
  | 'intake.delivery_stuck'
  | 'notification.failed'
  | 'notification.template_sent'
  | 'notification.template_pending'
  | 'notification.template_failed'
  | 'document.request_sent'
  | 'document.request_pending'
  | 'document.request_stuck'
  | 'document.request_failed';

export interface ClientOperatingSignal {
  key: ClientOperatingSignalKey;
  label: string;
  description: string;
  severity: ClientOperatingSignalSeverity;
  actionKey?: ClientActionKey;
  target: { clientId: string; caseId?: string | null };
}

export interface ClientOperatingSnapshot {
  clientId: string;
  health: ClientOperatingHealth;
  riskLevel: ClientOperatingRiskLevel;
  contact: {
    status: 'complete' | 'missing' | 'waived';
    missingFields: string[];
    followUpStatus: string | null;
    openTaskCount: number;
    overdueTaskCount: number;
    nextFollowUpAt: string | null;
    escalationLevel: string | null;
  };
  poa: {
    status: 'active' | 'missing' | 'expiring' | 'expired_or_inactive';
    activeCount: number;
    nearestValidUntil: string | null;
  };
  intake: {
    status: 'none' | 'link_active' | 'submitted' | 'in_review' | 'completed' | 'rejected';
    latestSubmission: {
      id: string;
      status: string;
      caseId: string | null;
      occurredAt: string;
    } | null;
    latestLink: {
      id: string;
      status: string;
      caseId: string | null;
      expiresAt: string | null;
    } | null;
  };
  notification: {
    status: 'none' | 'healthy' | 'pending' | 'failed';
    latest: {
      id: string;
      status: string;
      type: string | null;
      channel: string | null;
      caseId: string | null;
      occurredAt: string;
    } | null;
  };
  signals: ClientOperatingSignal[];
}

export interface ClientOperatingSnapshotResponse {
  data: ClientOperatingSnapshot;
}

interface ClientTimelineCursor {
  occurredAt: string;
  source: ClientTimelineSource;
  id: string;
}

const CLIENT_TIMELINE_DEFAULT_LIMIT = 25;
const CLIENT_TIMELINE_MAX_LIMIT = 100;
const CLIENT_TIMELINE_DEFAULT_SOURCES: ClientTimelineSource[] = ['client_notification', 'intake_submission'];
const CLIENT_TIMELINE_V2_SOURCES: ClientTimelineSource[] = [
  'client_intake_link_delivery',
  'client_document_request',
  'poa_expiry_notification_delivery',
  'client_financial_disclosure',
];
/** F09 K18 — mali bildirim satırının durumu ve özeti: yalnız ne oldu; tutar, alıcı ve gerekçe hiçbir alanda yoktur. */
const DISCLOSURE_TIMELINE_SUMMARIES = {
  PREPARED: 'Mali bildirim hazırlandı.',
  PUBLISHED: 'Mali bildirim yayımlandı.',
  REVERSED: 'Mali bildirim geri alındı.',
  CANCELLED: 'Mali bildirim iptal edildi.',
  SEND_CLOSED: 'Mali bildirimin gönderimi kapatıldı.',
} as const;
type DisclosureTimelineEvent = { versionId: string; caseId: string; status: keyof typeof DISCLOSURE_TIMELINE_SUMMARIES; at: Date };
const CLIENT_TIMELINE_ALLOWED_SOURCES = new Set<ClientTimelineSource>([...CLIENT_TIMELINE_DEFAULT_SOURCES, ...CLIENT_TIMELINE_V2_SOURCES]);
const CLIENT_INTAKE_DELIVERY_STALE_MS = 15 * 60 * 1000;
const CLIENT_POA_REMINDER_WINDOW_KEY = 'D30';
const CLIENT_POA_DELIVERY_LOCK_TIMEOUT_MS = 15 * 60 * 1000;
const CLIENT_POA_DELIVERY_MAX_ATTEMPTS = 3;
const CLIENT_TEMPLATE_NOTIFICATION_DEDUPE_PREFIX = 'CLIENT_WORKSPACE_TEMPLATE_NOTIFICATION';
const CLIENT_DOCUMENT_REQUEST_TEMPLATE_CODE = 'CLIENT_DOCUMENT_REQUEST_V1';
/** FINAL-R01 B05: dağıtıcı gönderimi atladığında belge talebi kaydına yazılan sabit, veri taşımayan açıklama. */
export const CLIENT_DOCUMENT_REQUEST_NOT_SENT_ERROR =
  'E-posta bu işlemde gönderilmedi: bildirim atlandı. Önceki bildirim kaydını kontrol edin.';
const CLIENT_DOCUMENT_REQUEST_DEDUPE_PREFIX = 'CLIENT_WORKSPACE_DOCUMENT_REQUEST';
const CLIENT_FOLLOW_UP_FRESH_MS = 15 * 60 * 1000;

/** Müvekkil için contact-task dedupe anahtarı (tek aktif görev garantisi). */
export function contactTaskDedupeKey(clientId: string): string {
  return `${CONTACT_TASK_DEDUPE_PREFIX}${clientId}`;
}

/**
 * Müvekkilde eksik iletişim alanlarını hesaplar. PR-1: yalnız telefon + e-posta.
 * Generic dizi döner → ileride IBAN/vergi levhası/kimlik aynı makineyle eklenebilir (yeni tablo yok).
 */
export function computeMissingContactFields(client: { phone?: string | null; email?: string | null }): string[] {
  const missing: string[] = [];
  if (!client.phone || !String(client.phone).trim()) missing.push('phone');
  if (!client.email || !String(client.email).trim()) missing.push('email');
  return missing;
}

@Injectable()
export class ClientService {
  private readonly logger = new Logger(ClientService.name);
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
    private poaExpiryDelivery?: PoaExpiryDeliveryService,
    private notificationDispatcher?: NotificationDispatcherService,
    @Inject(ClientNotificationHistoryAccessService) private readonly notificationHistory?: ClientNotificationHistoryAccessService,
    // Test modül bağlamları sağlamayabilir; bayrak açıkken eksikse requireCaseViewScope 403 verir (fail-closed).
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  private async getPoaReminderDeliveryState(
    tenantId: string,
    clientId: string,
    poas?: Array<{ id?: string | null; status?: string | null; isLimited?: boolean | null; validUntil?: Date | string | null }> | null,
  ): Promise<ClientPoaReminderDeliveryState> {
    const poaIds = currentPoaReminderCandidateIds(poas);
    if (poaIds.length === 0) return { status: 'none' };

    const rows = await (this.prisma as any).poaExpiryNotificationDelivery.findMany({
      where: {
        tenantId,
        clientId,
        poaId: { in: poaIds },
        windowKey: CLIENT_POA_REMINDER_WINDOW_KEY,
        status: { in: ['PENDING', 'SENT', 'FAILED'] },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: 20,
      select: {
        status: true,
        attempts: true,
        reservedAt: true,
        nextRetryAt: true,
        sentAt: true,
        updatedAt: true,
      },
    });

    return buildPoaReminderDeliveryState(rows);
  }

  /**
   * Task 8A (owner-locked 2026-07-02) — müvekkil lifecycle (archive/delete) mutasyon yetkisi.
   * case-fee-agreement.service.ts:assertCanManage ile BİREBİR desen (reuse, yeni altyapı YOK):
   * PARTNER veya canApproveOfficeActions=true delege avukat. Staff/normal kullanıcı 403.
   *
   * ~~Reactivate-via-create (dedup yan-etkisi) BU KAPSAM DIŞI~~ → ~~OWN-13 I02-R1A: create yolunda lifecycle kapısı~~ →
   * **CL-R04 (owner kararı 2026-10-29/30):** create yolu ARTIK REAKTİVE ETMEZ; pasif mükerrer kayıt 409 döner ve
   * `isActive:false → true` geçişi YALNIZ bu kapıdan (update) geçer. Create yetkisi lifecycle yetkisini İÇERMEZ.
   *
   * @remarks Çağrıldığı yerler:
   * - ClientService.remove() → DELETE /clients/:id (soft-delete, isActive:false)
   * - ClientService.update() → PUT /clients/:id, YALNIZ data.isActive mevcut değerden FARKLIYSA
   *   (CBND-6/H5 — deaktivasyon VE reaktivasyon, generic update yan-kapısı kapatıldı)
   */
  private async assertCanManageLifecycle(userId: string | undefined, tenantId: string): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligible(userId, tenantId))) {
      throw new ForbiddenException(
        'Müvekkil arşivleme/silme için yetki yok (PARTNER veya yetkilendirilmiş avukat gerekir)',
      );
    }
  }

  /**
   * OWN-13 I02-R3 (owner D04/D06/D09, RATIFIED) — toplu/backfill CLIENT mutasyon yetki kapısı.
   *
   * Seed (`/seed/clients`, `/seed/all`, `/seed/fix-clients`) ve contact-followup backfill
   * TEK bir gerçek okuma/yazmadan önce ÇAĞIRDIĞI ortak kapı. Tenant eşitliği (owner req. 7
   * ile AYNI desen) ÖNCE, sonra elevated eşiği kontrol edilir. `UserRole.ADMIN` TEK BAŞINA
   * yetmez — eşik `assertCanManageLifecycle` ile AYNI predicate'tir (`isApproverEligible`,
   * ikinci bir hesap YOK, D03). Rol yalnız VIEWER coarse gate'ini belirler (owner D07 deseni).
   */
  async assertCanRunElevatedClientBulkOperation(
    tenantId: string,
    actor: ClientMutationActorContext,
  ): Promise<void> {
    this.assertActorTenantMatches(tenantId, actor);
    const elevatedAuthority = await this.canManageLifecycle(actor?.userId, actor?.tenantId);
    const decision = decideClientBulkMutation({
      userId: actor?.userId,
      role: actor?.role,
      elevatedAuthority,
    });
    if (!decision.allowed) this.denyMutation(decision);
  }

  /**
   * OWN-13 I01 — reddedilen mutasyonu stabil `reasonCode` ile 403'e çevirir.
   *
   * PII YASAĞI: gövde YALNIZ alan ADLARINI taşır (`offendingFields`); ham TCKN/VKN veya
   * başka bir alan DEĞERİ hata mesajına, log'a veya audit'e ASLA yazılmaz.
   */
  private denyMutation(decision: ClientMutationDecision): never {
    const messages: Record<string, string> = {
      [CLIENT_MUTATION_REASON.NO_ACTOR]: 'Yetkilendirme bağlamı yok.',
      [CLIENT_MUTATION_REASON.UNKNOWN_ROLE]: 'Kullanıcı rolü tanınmadı.',
      [CLIENT_MUTATION_REASON.VIEWER_DENIED]:
        'Görüntüleyici (VIEWER) rolü müvekkil kaydı oluşturamaz veya değiştiremez.',
      [CLIENT_MUTATION_REASON.SENSITIVE_DENIED]:
        'Bu alanlar hukuki kimlik veya temsil yetkisi niteliğindedir; değiştirmek için ADMIN ' +
        'veya yetkilendirilmiş avukat olmanız gerekir.',
      [CLIENT_MUTATION_REASON.LIFECYCLE_DENIED]:
        'Müvekkil arşivleme/silme için yetki yok (PARTNER veya yetkilendirilmiş avukat gerekir).',
      [CLIENT_MUTATION_REASON.TENANT_MISMATCH]:
        'İşlem bağlamı ile hedef büro eşleşmiyor.',
    };
    throw new ForbiddenException({
      code: decision.reasonCode,
      message: messages[decision.reasonCode] ?? 'Bu işlem için yetkiniz yok.',
      ...(decision.offendingFields?.length ? { fields: decision.offendingFields } : {}),
    });
  }

  /**
   * C1-B05 (FIND-C3): DB-seviyesi kimlik tekilliği (partial unique index — aktif satırda
   * tenantId+tckn / tenantId+vkn) ihlalini mevcut DUPLICATE_IDENTITY sözleşmesine çevirir.
   * Çağrıldığı üç tx call-site'ında (create ana tx, reactivate tx, update tx) dokunulan
   * TEK unique yüzey bu kimlik index'leridir; bu yüzden P2002 meta-parsing yapılmadan
   * doğrudan eşlenir (meta.target raw-SQL index'lerde güvenilir gelmez). Prisma dışı ve
   * P2002 dışı hatalar OLDUĞU GİBİ yayılır (çağıran rethrow eder).
   */
  private throwDuplicateIdentityOnUniqueViolation(e: any): void {
    if (e?.code === 'P2002') {
      throw new ConflictException({
        code: 'DUPLICATE_IDENTITY',
        message: 'Bu kimlik numarasına sahip başka bir müvekkil mevcut',
      });
    }
  }

  /**
   * OWN-13 I02-R1 (owner req. 7) — hedef tenant ile actor'un tenant'ı EXACT eşit olmalıdır.
   *
   * Tenant isolation `where` yan-tümceleriyle zaten uygulanır; bu kontrol ondan ÖNCE gelen
   * ayrı bir katmandır: yanlış tenant'a ait bir aktörle yapılan çağrı hiç sorgu üretmeden
   * reddedilir. Ayrıca `tenantId` parametresi ile `actor.tenantId`'nin sessizce ayrışmasını
   * (çağıranın yanlış tenant'ı iletmesi) imkânsız kılar.
   */
  private assertActorTenantMatches(tenantId: string, actor: ClientMutationActorContext): void {
    if (!tenantId || !actor?.tenantId || actor.tenantId !== tenantId) {
      this.denyMutation({
        allowed: false,
        reasonCode: CLIENT_MUTATION_REASON.TENANT_MISMATCH,
      });
    }
  }

  /**
   * OWN-13 I01 / owner D01 — create yetki kapısı. VIEWER DENY, USER/ADMIN ALLOW; lawyer
   * profili ŞART DEĞİL. Herhangi bir yazma yapılmadan ÖNCE çağrılır (fail-closed).
   *
   * OWN-13 I02-R1: bu kapı artık **servis sınırında** (`create()` içinde) authority olarak
   * çalışır. `ClientController.create()` de çağırmaya devam eder — defense-in-depth; iş
   * mantığı TEKRARLANMAZ, iki yol da AYNI merkezi policy'yi kullanır.
   */
  assertCanCreateClient(actor?: AuditActor): void {
    const decision = decideClientCreate({ userId: actor?.userId, role: actor?.role });
    if (!decision.allowed) this.denyMutation(decision);
  }

  /**
   * OWN-13 I01 / owner D02 — update yetki kapısı.
   *
   * Hassas alan varsa eşik ADMIN **veya** `officeApproval.isApproverEligible` (D03: OFFICE
   * hesabı KOPYALANMAZ, çağrılır). Tek request hem standart hem hassas alan içeriyorsa
   * TAMAMI hassas sayılır — partial update UYGULANMAZ. Lifecycle alanları bu kapının
   * DIŞINDADIR; onların yetkisi `assertCanManageLifecycle()`'da AYNEN korunur.
   *
   * `isApproverEligible` YALNIZ gerçekten gerektiğinde sorgulanır (ADMIN ise veya payload
   * hassas alan içermiyorsa DB'ye gidilmez).
   *
   * ÇAĞRI YERİ: `ClientController.update()` → PUT /clients/:id (owner I01 scope, madde 2).
   * `assertCanCreateClient` ile AYNI gerekçeyle `update()`'in içinden değil route'tan çağrılır.
   */
  async assertCanUpdateClient(
    tenantId: string,
    data: any,
    actor?: AuditActor,
  ): Promise<void> {
    const payload = clientUpdateBusinessPayload(data);
    const classification = classifyClientPayload(payload);
    let elevatedAuthority = false;
    if (classification.hasSensitive && actor?.role !== 'ADMIN' && actor?.userId) {
      elevatedAuthority = await this.officeApproval.isApproverEligible(actor.userId, tenantId);
    }
    const decision = decideClientUpdate(
      { userId: actor?.userId, role: actor?.role, elevatedAuthority },
      payload,
    );
    if (!decision.allowed) this.denyMutation(decision);
  }

  /**
   * ACT-11 (2026-07-05) — assertCanManageLifecycle ile AYNI alttaki kontrolü
   * (officeApproval.isApproverEligible) kullanan, throw ETMEYEN boolean varyant.
   * YALNIZ FE'nin "Pasifleştir" butonunu gizlemesi için; gerçek yetki uygulaması
   * hâlâ assertCanManageLifecycle()'da (remove()/update() içinde, DEĞİŞMEDİ) —
   * bu metod defense-in-depth'i ZAYIFLATMAZ, salt-okunur bir ek sinyaldir.
   *
   * @remarks Çağrıldığı yerler:
   * - ClientController.lifecycleEligibility() → GET /clients/lifecycle-eligibility
   */
  /**
   * OWN-13 I01 — FE görünürlük sinyali (BACKEND-DERIVED). Frontend politikayı KENDİ BAŞINA
   * HESAPLAMAZ; bu nesneyi tüketir. API enforcement authority olarak KALIR — bu yalnız
   * "hangi kontrol disabled gösterilsin" sorusunu cevaplar (ACT-11 deseniyle birebir).
   *
   * @remarks Çağrıldığı yerler:
   * - ClientController.lifecycleEligibility() → GET /clients/lifecycle-eligibility (additive alan)
   */
  async getMutationCapabilities(
    userId: string | undefined,
    tenantId: string,
    role: string | null | undefined,
  ): Promise<ClientMutationCapabilities> {
    const lifecycleEligible = await this.canManageLifecycle(userId, tenantId);
    // Elevated eşiği lifecycle ile AYNI kaynaktır (isApproverEligible) — ikinci bir hesap YOK.
    return deriveClientMutationCapabilities(
      { userId, role, elevatedAuthority: lifecycleEligible },
      lifecycleEligible,
    );
  }

  async canManageLifecycle(userId: string | undefined, tenantId: string): Promise<boolean> {
    if (!userId) return false;
    return this.officeApproval.isApproverEligible(userId, tenantId);
  }

  // Tüm müvekkilleri listele
  async findAll(tenantId: string, type?: string, readScope?: Prisma.ClientWhereInput, actorUserId?: string) {
    const clients = await this.prisma.client.findMany({
      where: { 
        tenantId, 
        isActive: true,
        ...(type && { type: type as any }),
        ...(readScope && { AND: [readScope] }),
      },
      include: {
        contacts: true,
        // FIX B (PR-1): Vekalet sütunu için aktif vekaletleri getir (liste eskiden POA join etmiyordu
        // → sütun daima "+Ekle" gösteriyordu, aktif vekaleti olan müvekkilde bile).
        powerOfAttorneys: { where: { isActive: true }, orderBy: { createdAt: 'desc' } },
      },
      orderBy: [{ createdAt: 'desc' }],
    });
    this.logger.debug(`CLIENT_LIST count=${clients.length} tenantId=${tenantId}`);
    // F06 R03 PR-6 (CL-R06): `_count.cases` artık üyelik kuralıyla (Case.clientId YA DA alacaklı / ortak alacaklı
    // CaseClient; ayrık dosya) hesaplanır — eski ilişki sayımı yalnız Case.clientId'yi sayıyordu. Yanıt biçimi aynı.
    return withClientCaseCounts(this.prisma, tenantId, clients, await this.caseCountScope(tenantId, actorUserId));
  }

  /**
   * D05-5 — müvekkil listesindeki dosya sayısının görünüm kapsamı: müvekkil ekranı (ClientCasesReadService) ve dosya listesi
   * (CaseService.findAll) ile AYNI kaynak. Yeni kapsam kuralı tanımlamaz; `null` → bayrak kapalı ya da büro geneli izin.
   *
   * @remarks Çağrıldığı yerler: findAll() ve search() → readInternalClients() → GET /clients
   */
  private async caseCountScope(tenantId: string, actorUserId: string | undefined): Promise<Prisma.CaseWhereInput | null> {
    return (await requireCaseViewScope(this.caseViewScope)?.scopeWhere(tenantId, actorUserId)) ?? null;
  }

  // Tek müvekkil getir
  // Task 4A (owner-locked karar #2): findOne VARSAYILAN olarak soft-deleted (isActive:false)
  // DÖNDÜRMEZ → GET /clients/:id arşivlenmiş müvekkili göstermez (findAll ile tutarlı). İç çağıran (update dönüşü)
  // mutasyon sonrası kaydı her durumda almak için includeInactive:true geçer. CL-R04: create dedup dönüşü artık
  // VARSAYILAN (aktif) + K16 presenter ile okur. Tek dış çağıran = ClientController GET (default).
  async findOne(
    id: string,
    tenantId: string,
    opts: { includeInactive?: boolean; readScope?: Prisma.ClientWhereInput } = {},
    // DAR ATOMİKLİK: ortak transaction içinde çağrıldığında okuma AYNI client'tan yapılır — aksi hâlde
    // dış transaction'ın HENÜZ COMMIT EDİLMEMİŞ müvekkil satırı görülmez ve dönüş null olur.
    db: Prisma.TransactionClient = this.prisma,
  ) {
    return db.client.findFirst({
      where: { id, tenantId, ...(opts.includeInactive ? {} : { isActive: true }), ...(opts.readScope && { AND: [opts.readScope] }) },
      include: {
        contacts: true,
        bankAccounts: true,
        powerOfAttorneys: true,
        // ClientAddress-4: yalnız güncel adresler, birincil önce (Workspace UI listesi bu sırayı bekler).
        addresses: {
          where: { isCurrent: true },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        },
        // A2B: Portal Option B — whitelist-select. passwordHash/resetToken/resetTokenExp/
        // twoFactorSecret KESİNLİKLE dönmez (sızıntı riski); yalnız FE'nin görüntülemesi
        // gereken 3 alan.
        portalUser: {
          select: { email: true, lastLoginAt: true, loginCount: true },
        },
      },
    });
  }

  // A response relation can be unreadable even when the mutation is permitted.
  // Read it on the writing connection so a missing result or DB error aborts the write.
  private async mutationResult(tx: Prisma.TransactionClient, id: string, tenantId: string) {
    const result = await this.findOne(id, tenantId, { includeInactive: true }, tx);
    if (!result) throw new NotFoundException('Müvekkil bulunamadı');
    // F08 R03 PR-11 (§3.16): yazma yanıtı da vekâlet satırında iç dosya yolu taşımaz (okumalarla aynı
    // sınırlı projeksiyon: `filePath` yerine `hasFile`); diğer alanlar ve sözleşme değişmez.
    if (!Array.isArray(result.powerOfAttorneys)) return result;
    return { ...result, powerOfAttorneys: result.powerOfAttorneys.map((poa) => presentPoaRead(poa)) };
  }

  /**
   * Owner K16 choice 2: explicit client read derivation, not approval/mutation authority.
   * Called by ClientController.findAll() for GET /clients (including search).
   */
  async readInternalClients(tenantId: string, actorUserId: string, type?: string, search?: string) {
    const scope = await this.internalClientReadScope(tenantId, actorUserId);
    const clients = search
      ? await this.search(tenantId, search, scope, actorUserId)
      : await this.findAll(tenantId, type, scope, actorUserId);
    return clients.map(client => presentInternalClient(client, 'LIST'));
  }

  /** Called only by ClientController.findOne() -> GET /clients/:id, communication purpose. */
  async readInternalClient(id: string, tenantId: string, actorUserId: string) {
    const scope = await this.internalClientReadScope(tenantId, actorUserId);
    const client = await this.findOne(id, tenantId, { readScope: scope });
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');
    return presentInternalClient(client, 'CONTACT_DETAIL');
  }

  /** @remarks Called by ClientController.runWorkspaceCommand after the existing action policy. */
  async assertObjectScope(tenantId: string, actorUserId: string, clientId: string): Promise<void> {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, clientId);
  }

  /** Consumed only by the two bounded internal HTTP readers above. No rank/Admin shortcut. */
  private async internalClientReadScope(tenantId: string, actorUserId: string): Promise<Prisma.ClientWhereInput> {
    return clientObjectScope(this.prisma, tenantId, actorUserId);
  }

  /**
   * CL-R04 (owner kararı 2026-10-29/30) — dedup hedefi aktörün K16 okuma kapsamında mı?
   * `internalClientReadScope` ile AYNI türetim (CaseClient ∧ aktörün CaseLawyer / CaseStaff(canView) olduğu dosya; rütbe,
   * ADMIN, ReportingLine ve görev/masraf view_all izinleri kapsam ÜRETMEZ). Kapsam türetilemezse (CLIENT_READ_DENIED)
   * FALSE — fail-closed. Yalnız `id` seçer; profil okunmaz.
   *
   * @remarks Çağrıldığı yer: ClientService.create() dedup dalı (mevcut kaydı bağlama = işlem yetkisi ∧ kapsam).
   */
  private async isClientWithinInternalReadScope(
    db: Prisma.TransactionClient,
    tenantId: string,
    actorUserId: string | undefined,
    clientId: string,
  ): Promise<boolean> {
    if (!actorUserId) return false;
    let scope: Prisma.ClientWhereInput;
    try {
      scope = await this.internalClientReadScope(tenantId, actorUserId);
    } catch (e) {
      if (e instanceof ForbiddenException) return false;
      throw e;
    }
    const hit = await db.client.findFirst({ where: { id: clientId, tenantId, AND: [scope] }, select: { id: true } });
    return hit !== null;
  }

  /**
   * Client Workspace unified timeline V1 (read-only).
   *
   * <remarks>
   * Cagrildigi yerler:
   * - ClientController.timeline() -> GET /clients/:clientId/timeline (Client Workspace read model)
   * </remarks>
   */
  async getTimeline(id: string, tenantId: string, query: ClientTimelineQuery = {}, actorUserId?: string): Promise<ClientTimelineResponse> {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, id);
    const limit = this.parseTimelineLimit(query.limit);
    const sources = this.parseTimelineSources(query.sources);
    const cursor = this.parseTimelineCursor(query.cursor);

    const client = await this.prisma.client.findFirst({
      where: { id, tenantId, isActive: true },
      select: { id: true },
    });
    if (!client) throw new NotFoundException('Client not found');

    const scanTake = Math.min(Math.max(limit * 4, limit + 1), CLIENT_TIMELINE_MAX_LIMIT * 4);
    if (sources.includes('client_notification') && !this.notificationHistory) {
      throw new ServiceUnavailableException('Notification history reader unavailable');
    }
    const groups = await Promise.all([
      sources.includes('client_notification')
        ? this.notificationHistory!.readForTimeline(tenantId, actorUserId ?? '', id, { limit: scanTake, cursor })
        : Promise.resolve([]),
      sources.includes('intake_submission')
        ? this.prisma.clientIntakeSubmission.findMany({
            where: { tenantId, clientId: id },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: scanTake,
            select: {
              id: true,
              status: true,
              submittedAt: true,
              claimedAt: true,
              reviewedAt: true,
              createdAt: true,
              caseId: true,
            },
          })
        : Promise.resolve([]),
      sources.includes('client_intake_link_delivery')
        ? this.prisma.clientIntakeLinkDelivery.findMany({
            where: { tenantId, clientId: id },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: scanTake,
            select: {
              id: true,
              channel: true,
              status: true,
              caseId: true,
              ...(!f03.limited && { notificationId: true, attemptCount: true, createdAt: true }),
              updatedAt: true,
            },
          })
        : Promise.resolve([]),
      sources.includes('client_document_request')
        ? (this.prisma as any).clientDocumentRequest.findMany({
            where: { tenantId, clientId: id },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: scanTake,
            select: {
              id: true,
              channel: true,
              status: true,
              caseId: true,
              ...(!f03.limited && { requestedDocumentCodes: true, templateCode: true, notificationId: true, attemptCount: true }),
              sentAt: true,
              createdAt: true,
              updatedAt: true,
            },
          })
        : Promise.resolve([]),
      sources.includes('poa_expiry_notification_delivery')
        ? (this.prisma as any).poaExpiryNotificationDelivery.findMany({
            where: { tenantId, clientId: id },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: scanTake,
            select: {
              id: true,
              status: true,
              windowKey: true,
              attempts: true,
              sentAt: true,
              lastAttemptAt: true,
              createdAt: true,
              updatedAt: true,
            },
          })
        : Promise.resolve([]),
      sources.includes('client_financial_disclosure')
        ? this.disclosureTimelineEvents(tenantId, id, actorUserId, scanTake, cursor)
        : Promise.resolve([]),
    ]);

    const items = [
      ...groups[0].map((row: any) => this.notificationTimelineItem(row)),
      ...groups[1].map((row: any) => this.intakeSubmissionTimelineItem(row)),
      ...groups[2].map((row: any) => this.intakeLinkDeliveryTimelineItem(row)),
      ...groups[3].map((row: any) => this.documentRequestTimelineItem(row)),
      ...groups[4].map((row: any) => this.poaExpiryDeliveryTimelineItem(id, row)),
      ...groups[5].map((row) => this.disclosureTimelineItem(row)),
    ]
      .sort(compareTimelineItems)
      .filter((item) => !cursor || isAfterCursor(item, cursor));

    const page = items.slice(0, limit);
    const hasNextPage = items.length > limit;

    return {
      data: page,
      pageInfo: {
        nextCursor: hasNextPage ? this.encodeTimelineCursor(page[page.length - 1]) : null,
        hasNextPage,
        limit,
      },
    };
  }

  /**
   * Client Workspace Action Catalog V1 (read-only).
   *
   * <remarks>
   * Cagrildigi yerler:
   * - ClientController.actionCatalog() -> GET /clients/:clientId/action-catalog (Client Workspace read model)
   * </remarks>
   */
  async getActionCatalog(id: string, tenantId: string, actorRole?: string | null, actorUserId?: string): Promise<ClientActionCatalogResponse> {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, id);
    // Yalnız aktörün görevli olduğu dosyalar sayılır: komutlar da aynı kapsamı ister (K16).
    const caseScope = await clientCaseObjectScope(this.prisma, tenantId, actorUserId);
    const client = await this.prisma.client.findFirst({
      where: { id, tenantId, isActive: true },
      select: {
        id: true,
        phone: true,
        email: true,
        contactFollowUpStatus: true,
        contacts: {
          where: { type: 'EMAIL' },
          take: 1,
          select: { id: true },
        },
        caseClients: {
          where: { case: caseScope },
          orderBy: { createdAt: 'desc' },
          take: 2,
          select: { caseId: true },
        },
        powerOfAttorneys: {
          where: { isActive: true },
          orderBy: [{ validUntil: 'asc' }, { createdAt: 'desc' }],
          take: 10,
          select: { id: true, status: true, isLimited: true, validUntil: true },
        },
      },
    });
    if (!client) throw new NotFoundException('Client not found');

    const [poaReminderDelivery, templateNotificationAction, documentRequestAction] = await Promise.all([
      this.getPoaReminderDeliveryState(tenantId, client.id, client.powerOfAttorneys),
      this.getTemplateNotificationActionAvailability(tenantId, client),
      this.getDocumentRequestActionAvailability(tenantId, client),
    ]);

    return {
      data: buildClientActionCatalog({
        actorRole: normalizeClientActionRole(actorRole),
        client,
        poaReminderDelivery,
        templateNotificationAction,
        documentRequestAction,
      }),
    };
  }

  /**
   * Client Workspace Operating Snapshot V1 (read-only).
   *
   * <remarks>
   * Cagrildigi yerler:
   * - ClientController.operatingSnapshot() -> GET /clients/:clientId/operating-snapshot (Client Workspace health read model)
   * </remarks>
   */
  async getOperatingSnapshot(id: string, tenantId: string, actorUserId?: string): Promise<ClientOperatingSnapshotResponse> {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, id);
    const client = await this.prisma.client.findFirst({
      where: { id, tenantId, isActive: true },
      select: {
        id: true,
        phone: true,
        email: true,
        contactFollowUpStatus: true,
      },
    });
    if (!client) throw new NotFoundException('Client not found');

    const deliveryStaleBefore = new Date(Date.now() - CLIENT_INTAKE_DELIVERY_STALE_MS);
    // Soru 17 (B): mali bildirimin varlığı da yalnız izinli müvekkilde görünür.
    const financeIds = await financeClientIds(this.prisma, tenantId, actorUserId);
    const [poas, latestSubmission, latestLink, latestNotification, latestTemplateNotification, latestDocumentRequest, latestDeliveryIssue, openTasks] = await Promise.all([
      this.prisma.clientPowerOfAttorney.findMany({
        where: { clientId: id, isActive: true },
        orderBy: [{ validUntil: 'asc' }, { createdAt: 'desc' }],
        take: 10,
        select: { id: true, status: true, isLimited: true, validUntil: true },
      }),
      this.prisma.clientIntakeSubmission.findFirst({
        where: { tenantId, clientId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          status: true,
          submittedAt: true,
          claimedAt: true,
          reviewedAt: true,
          createdAt: true,
          caseId: true,
        },
      }),
      this.prisma.clientIntakeLink.findFirst({
        where: { tenantId, clientId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, status: true, expiresAt: true, caseId: true, useCount: true, maxUses: true },
      }),
      this.prisma.clientNotification.findFirst({
        where: { tenantId, clientId: id, AND: [notificationFinanceWhere(financeIds)] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          type: true,
          channel: true,
          status: true,
          sentAt: true,
          deliveredAt: true,
          createdAt: true,
          caseId: true,
        },
      }),
      this.prisma.clientNotification.findFirst({
        where: {
          tenantId,
          clientId: id,
          channel: 'EMAIL',
          type: { in: [...CLIENT_TEMPLATE_NOTIFICATION_CODES] },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          type: true,
          channel: true,
          status: true,
          sentAt: true,
          deliveredAt: true,
          createdAt: true,
          updatedAt: true,
          caseId: true,
        },
      }),
      (this.prisma as any).clientDocumentRequest.findFirst({
        where: { tenantId, clientId: id },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          status: true,
          channel: true,
          caseId: true,
          sentAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.clientIntakeLinkDelivery.findFirst({
        where: {
          tenantId,
          clientId: id,
          OR: [
            { status: 'FAILED' },
            { status: 'PENDING', updatedAt: { lt: deliveryStaleBefore } },
            { status: 'SENDING', updatedAt: { lt: deliveryStaleBefore } },
          ],
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          status: true,
          channel: true,
          caseId: true,
          updatedAt: true,
        },
      }),
      this.prisma.task.findMany({
        where: {
          tenantId,
          clientId: id,
          taskCategory: 'OPERATIONAL_COMPLETENESS',
          status: { in: ['PENDING', 'IN_PROGRESS'] },
        },
        orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          status: true,
          dueDate: true,
          missingFields: true,
          escalationLevel: true,
          nextFollowUpAt: true,
        },
      }),
    ]);

    const poaReminderDelivery = await this.getPoaReminderDeliveryState(tenantId, id, poas);

    return {
      data: buildClientOperatingSnapshot(id, client, poas, poaReminderDelivery, latestSubmission, latestLink, latestNotification, latestTemplateNotification, latestDocumentRequest, latestDeliveryIssue, openTasks),
    };
  }
  /**
   * Client Workspace POA reminder typed command V1.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - ClientController.sendPoaReminder() -> POST /clients/:clientId/poa-reminders/send (manual typed command)
   * </remarks>
   */
  async sendPoaReminder(id: string, tenantId: string, actorUserId?: string): Promise<ClientPoaReminderSendResult> {
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, id);
    const client = await this.prisma.client.findFirst({
      where: { id, tenantId, isActive: true },
      select: { id: true },
    });
    if (!client) throw new NotFoundException('Client not found');

    if (!this.poaExpiryDelivery) {
      throw new Error('POA expiry delivery service is not configured');
    }

    const result = await this.poaExpiryDelivery.sendExpiringPoaNotificationsForClient(tenantId, client.id);
    return {
      clientId: client.id,
      status: poaReminderCommandStatus(result),
      ...result,
    };
  }

  /**
   * Client Workspace template notification typed command V1.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - ClientController.sendTemplateNotification() -> POST /clients/:clientId/template-notifications/send (manual typed command)
   * </remarks>
   */
  async sendTemplateNotification(
    id: string,
    tenantId: string,
    userId: string,
    idempotencyKey: string | undefined,
    input: ClientTemplateNotificationSendInput,
  ): Promise<ClientTemplateNotificationSendResult> {
    await assertClientObjectScope(this.prisma, tenantId, userId, id, input.caseId ?? undefined);
    const normalizedKey = String(idempotencyKey ?? '').trim();
    if (!normalizedKey) throw new BadRequestException('Idempotency-Key header is required');
    if (!CLIENT_TEMPLATE_NOTIFICATION_CODES.includes(input.templateCode)) throw new BadRequestException('Unsupported templateCode');
    assertCaseStatusNotificationComplete(input.templateCode, input.caseId);
    if (!this.notificationDispatcher) throw new Error('Notification dispatcher is not configured');

    const client = await this.prisma.client.findFirst({
      where: { id, tenantId, isActive: true },
      select: { id: true },
    });
    if (!client) throw new NotFoundException('Client not found');

    const relatedCase = input.caseId
      ? await this.prisma.case.findFirst({
          where: {
            id: input.caseId,
            tenantId,
            caseClients: { some: { clientId: client.id } },
          },
          select: { id: true },
        })
      : null;
    if (input.caseId && !relatedCase) throw new NotFoundException('Case not found');

    const dedupeKey = this.buildTemplateNotificationDedupeKey(client.id, input.templateCode, relatedCase?.id ?? null, normalizedKey);
    const dispatch = await this.notificationDispatcher.dispatch(tenantId, userId, {
      clientId: client.id,
      caseId: relatedCase?.id,
      templateCode: input.templateCode,
      type: templateNotificationType(input.templateCode),
      tokens: {}, // R06 / S29: bu iki bildirim kişi ya da dosya alanı taşımaz
      refType: 'ClientWorkspaceTemplateNotification',
      refId: [client.id, relatedCase?.id ?? 'client', normalizedKey].join(':'),
      dedupeKey,
    });
    if (dispatch.failureCode === TEMPLATE_FIELDS_NOT_ALLOWED) {
      throw new BadRequestException({ code: TEMPLATE_FIELDS_NOT_ALLOWED, message: TEMPLATE_FIELDS_NOT_ALLOWED_MESSAGE });
    }

    return buildTemplateNotificationCommandResult(client.id, relatedCase?.id ?? null, input.templateCode, dispatch);
  }


  /**
   * Client Workspace document request typed command V1.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - ClientController.sendDocumentRequest() -> POST /clients/:clientId/document-requests/send (manual typed command)
   * </remarks>
   */
  async sendDocumentRequest(
    id: string,
    tenantId: string,
    userId: string,
    idempotencyKey: string | undefined,
    input: ClientDocumentRequestSendInput,
  ): Promise<ClientDocumentRequestSendResult> {
    await assertClientObjectScope(this.prisma, tenantId, userId, id, input.caseId ?? undefined);
    const normalizedKey = String(idempotencyKey ?? '').trim();
    if (!normalizedKey) throw new BadRequestException('Idempotency-Key header is required');
    if (!this.notificationDispatcher) throw new Error('Notification dispatcher is not configured');

    const documentCodes = normalizeDocumentRequestCodes(input.documentCodes);

    const client = await this.prisma.client.findFirst({
      where: { id, tenantId, isActive: true },
      select: {
        id: true,
        name: true,
        firstName: true,
        lastName: true,
        email: true,
        contacts: {
          where: { type: 'EMAIL' },
          take: 1,
          select: { id: true },
        },
        caseClients: {
          where: { case: { tenantId } },
          orderBy: { createdAt: 'desc' },
          take: 2,
          select: { caseId: true },
        },
      },
    });
    if (!client) throw new NotFoundException('Client not found');

    const relatedCaseIds = (client.caseClients ?? [])
      .map((caseClient) => caseClient.caseId)
      .filter((caseId): caseId is string => !!caseId);
    const selectedCaseId = input.caseId ?? (relatedCaseIds.length === 1 ? relatedCaseIds[0] : undefined);
    if (!selectedCaseId) {
      throw new BadRequestException(
        relatedCaseIds.length > 0
          ? 'Belge talebi göndermeden önce bağlı bir dosya seçin.'
          : 'Bu müvekkile bağlı dosya henüz yok.',
      );
    }

    await assertClientObjectScope(this.prisma, tenantId, userId, id, selectedCaseId);
    const relatedCase = selectedCaseId
      ? await this.prisma.case.findFirst({
          where: {
            id: selectedCaseId,
            tenantId,
            caseClients: { some: { clientId: client.id } },
          },
          select: {
            id: true,
            fileNumber: true,
            executionFileNumber: true,
            executionOffice: { select: { name: true } },
          },
        })
      : null;
    if (!relatedCase) throw new NotFoundException('Case not found');

    const dedupeKey = this.buildDocumentRequestDedupeKey(client.id, relatedCase.id, documentCodes, normalizedKey);
    const existing = await (this.prisma as any).clientDocumentRequest.findFirst({
      where: { tenantId, idempotencyKey: normalizedKey },
      select: { id: true, clientId: true, caseId: true, requestedDocumentCodes: true, status: true, notificationId: true, dedupeKey: true },
    });
    if (existing) {
      const samePayload = existing.clientId === client.id
        && existing.caseId === relatedCase.id
        && sameDocumentRequestCodes(existing.requestedDocumentCodes, documentCodes)
        && existing.dedupeKey === dedupeKey;
      if (!samePayload) throw new ConflictException('Idempotency-Key conflicts with an existing document request.');
      return buildDocumentRequestCommandResult(existing.clientId, existing.caseId, documentCodes, existing.status, existing.id, existing.notificationId ?? undefined);
    }

    const readiness = await this.getDocumentRequestActionAvailability(tenantId, client);
    if (!readiness.enabled) throw new BadRequestException(readiness.disabledReason ?? 'Belge talebi henüz hazır değil.');

    const artifact = await (this.prisma as any).clientDocumentRequest.create({
      data: {
        tenantId,
        clientId: client.id,
        caseId: relatedCase.id,
        requestedDocumentCodes: documentCodes,
        templateCode: CLIENT_DOCUMENT_REQUEST_TEMPLATE_CODE,
        idempotencyKey: normalizedKey,
        dedupeKey,
        channel: 'EMAIL',
        status: 'PENDING',
        createdById: userId,
      },
      select: { id: true },
    });

    await (this.prisma as any).clientDocumentRequest.update({
      where: { id: artifact.id },
      data: { status: 'SENDING', attemptCount: { increment: 1 } },
    });

    const tokens = buildDocumentRequestTokens(client, relatedCase, documentCodes);
    const dispatch = await this.notificationDispatcher.dispatch(tenantId, userId, {
      clientId: client.id,
      caseId: relatedCase.id,
      templateCode: CLIENT_DOCUMENT_REQUEST_TEMPLATE_CODE,
      type: 'DOCUMENT_REQUEST',
      tokens,
      persistedTokens: tokens,
      refType: 'ClientWorkspaceDocumentRequest',
      refId: artifact.id,
      dedupeKey,
    });

    // FINAL-R01 B05: yalnız dağıtıcının "sent" sonucu SENT + sentAt yazar. "Atlandı" (aynı bildirim için
    // önceki kayıt) bu işlemde e-posta gitmediği anlamına gelir; "gönderildi" diye kaydedilmez. Enum değeri
    // eklenmez: form bağlantısı tesliminde olduğu gibi kayıt FAILED + sabit, veri taşımayan açıklama alır.
    const finalStatus = dispatch.status === 'sent' ? 'SENT' : 'FAILED';
    await (this.prisma as any).clientDocumentRequest.update({
      where: { id: artifact.id },
      data: {
        status: finalStatus,
        ...(dispatch.notificationId ? { notificationId: dispatch.notificationId } : {}),
        ...(finalStatus === 'SENT'
          ? { sentAt: new Date(), lastError: null }
          : { lastError: dispatch.status === 'skipped' ? CLIENT_DOCUMENT_REQUEST_NOT_SENT_ERROR : 'Document request delivery failed.' }),
      },
    });

    return buildDocumentRequestCommandResult(client.id, relatedCase.id, documentCodes, finalStatus, artifact.id, dispatch.notificationId, dispatch.status);
  }
  private buildTemplateNotificationDedupeKey(
    clientId: string,
    templateCode: ClientTemplateNotificationCode,
    caseId: string | null,
    idempotencyKey: string,
  ): string {
    return [CLIENT_TEMPLATE_NOTIFICATION_DEDUPE_PREFIX, clientId, templateCode, caseId ?? 'client', idempotencyKey].join(':');
  }


  private buildDocumentRequestDedupeKey(
    clientId: string,
    caseId: string | null,
    documentCodes: ClientDocumentRequestCode[],
    idempotencyKey: string,
  ): string {
    return [CLIENT_DOCUMENT_REQUEST_DEDUPE_PREFIX, clientId, caseId ?? 'client', documentCodes.join(','), idempotencyKey].join(':');
  }

  private async getDocumentRequestActionAvailability(
    tenantId: string,
    client: { id: string; email?: string | null; contacts?: Array<{ id?: string | null }> | null; caseClients?: Array<{ caseId?: string | null }> | null },
  ): Promise<{ enabled: boolean; requiredState: string; disabledReason?: string }> {
    if (!this.notificationDispatcher) {
      return {
        enabled: false,
        requiredState: 'DOCUMENT_REQUEST_DISPATCH_CONTRACT_READY',
        disabledReason: 'Belge talebi gönderimi bu ortamda kurulu değil.',
      };
    }

    const hasRecipient = !!String(client.email ?? '').trim() || (client.contacts?.length ?? 0) > 0;
    if (!hasRecipient) {
      return {
        enabled: false,
        requiredState: 'CLIENT_EMAIL_MISSING',
        disabledReason: 'Belge talebi bir müvekkil e-posta alıcısı gerektirir.',
      };
    }

    const activeTemplateCount = await (this.prisma as any).messageTemplate.count({
      where: {
        tenantId,
        code: CLIENT_DOCUMENT_REQUEST_TEMPLATE_CODE,
        isActive: true,
        channel: 'EMAIL',
      },
    });
    if (activeTemplateCount < 1) {
      return {
        enabled: false,
        requiredState: 'DOCUMENT_REQUEST_TEMPLATE_MISSING',
        disabledReason: 'Belge talebi için etkin bir e-posta şablonu gerekir.',
      };
    }

    const relatedCaseIds = (client.caseClients ?? [])
      .map((caseClient) => caseClient.caseId)
      .filter((caseId): caseId is string => !!caseId);
    const singleRelatedCaseId = relatedCaseIds.length === 1 ? relatedCaseIds[0] : undefined;
    if (singleRelatedCaseId) {
      const freshPending = await (this.prisma as any).clientDocumentRequest.findFirst({
        where: {
          tenantId,
          clientId: client.id,
          caseId: singleRelatedCaseId,
          status: { in: ['PENDING', 'SENDING'] },
          updatedAt: { gte: new Date(Date.now() - CLIENT_FOLLOW_UP_FRESH_MS) },
        },
        select: { id: true },
      });
      if (freshPending) {
        return {
          enabled: false,
          requiredState: 'DOCUMENT_REQUEST_DELIVERY_PENDING',
          disabledReason: 'Bu müvekkil ve dosya için bekleyen bir belge talebi teslimi zaten var.',
        };
      }
    }

    return { enabled: true, requiredState: 'DOCUMENT_REQUEST_READY' };
  }
  private async getTemplateNotificationActionAvailability(
    tenantId: string,
    client: { id: string; email?: string | null; contacts?: Array<{ id?: string | null }> | null },
  ): Promise<{ enabled: boolean; requiredState: string; disabledReason?: string }> {
    if (!this.notificationDispatcher) {
      return {
        enabled: false,
        requiredState: 'NOTIFICATION_DISPATCH_CONTRACT_READY',
        disabledReason: 'Şablon bildirimi gönderimi bu ortamda kurulu değil.',
      };
    }

    const hasRecipient = !!String(client.email ?? '').trim() || (client.contacts?.length ?? 0) > 0;
    if (!hasRecipient) {
      return {
        enabled: false,
        requiredState: 'CLIENT_EMAIL_MISSING',
        disabledReason: 'Şablon bildirimi bir müvekkil e-posta alıcısı gerektirir.',
      };
    }

    const activeTemplateCount = await (this.prisma as any).messageTemplate.count({
      where: {
        tenantId,
        code: { in: [...CLIENT_TEMPLATE_NOTIFICATION_CODES] },
        isActive: true,
        channel: 'EMAIL',
      },
    });
    if (activeTemplateCount < CLIENT_TEMPLATE_NOTIFICATION_CODES.length) {
      return {
        enabled: false,
        requiredState: 'TEMPLATE_NOTIFICATION_TEMPLATE_MISSING',
        disabledReason: 'Şablon bildirimi için etkin bir e-posta şablonu gerekir.',
      };
    }

    const freshPending = await this.prisma.clientNotification.findFirst({
      where: {
        tenantId,
        clientId: client.id,
        channel: 'EMAIL',
        type: { in: [...CLIENT_TEMPLATE_NOTIFICATION_CODES] },
        status: 'PENDING',
        updatedAt: { gte: new Date(Date.now() - CLIENT_FOLLOW_UP_FRESH_MS) },
      },
      select: { id: true },
    });
    if (freshPending) {
      return {
        enabled: false,
        requiredState: 'TEMPLATE_NOTIFICATION_DELIVERY_PENDING',
        disabledReason: 'Bu müvekkil için bekleyen bir şablon bildirimi teslimi zaten var.',
      };
    }

    return { enabled: true, requiredState: 'TEMPLATE_NOTIFICATION_READY' };
  }


  private parseTimelineLimit(raw?: string): number {
    if (raw === undefined || raw === '') return CLIENT_TIMELINE_DEFAULT_LIMIT;
    if (!/^\d+$/.test(raw)) throw new BadRequestException('Invalid limit');
    const limit = Number(raw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > CLIENT_TIMELINE_MAX_LIMIT) {
      throw new BadRequestException('Invalid limit');
    }
    return limit;
  }

  private parseTimelineSources(raw?: string): ClientTimelineSource[] {
    if (!raw || !raw.trim()) return CLIENT_TIMELINE_DEFAULT_SOURCES;
    const values = raw.split(',').map((item) => item.trim()).filter(Boolean);
    if (values.length === 0) return CLIENT_TIMELINE_DEFAULT_SOURCES;
    for (const source of values) {
      if (!CLIENT_TIMELINE_ALLOWED_SOURCES.has(source as ClientTimelineSource)) {
        throw new BadRequestException(`Unknown timeline source: ${source}`);
      }
    }
    return Array.from(new Set(values as ClientTimelineSource[]));
  }

  private parseTimelineCursor(raw?: string): ClientTimelineCursor | null {
    if (!raw) return null;
    try {
      const decoded = Buffer.from(raw, 'base64url').toString('utf8');
      const parsed = JSON.parse(decoded) as Partial<ClientTimelineCursor>;
      if (
        typeof parsed.occurredAt !== 'string' ||
        typeof parsed.id !== 'string' ||
        !CLIENT_TIMELINE_ALLOWED_SOURCES.has(parsed.source as ClientTimelineSource) ||
        Number.isNaN(new Date(parsed.occurredAt).getTime())
      ) {
        throw new Error('invalid cursor');
      }
      return parsed as ClientTimelineCursor;
    } catch {
      throw new BadRequestException('Invalid cursor');
    }
  }

  private encodeTimelineCursor(item: ClientTimelineItem): string {
    return Buffer.from(JSON.stringify({ occurredAt: item.occurredAt, source: item.source, id: item.id })).toString('base64url');
  }

  /**
   * F09 K18 (A) — mali bildirimin hazırlandı / yayımlandı / geri alındı / iptal / gönderimi kapatıldı olayları.
   *
   * Yalnız kimlik ve zaman damgası SEÇİLİR; tutar, para birimi, alıcı adresi, gerekçe ve içerik okunmaz. Dosya kapsamı
   * bildirim ekranıyla aynıdır (`caseRowFilter`): görünmeyen dosyanın bildirimi satır üretmez. Kapatılan gönderim sürümde
   * `CANCELLED` durur; iptalden denetim kaydıyla ayrılır ve iptal gibi gösterilmez (F09 K1). Bir sürüm birden çok olay
   * ürettiği için her damga kendi sırasıyla ve imleç zamanıyla sınırlanarak okunur. Kısıtlı profilde (F03) tablo okunamaz.
   *
   * Çağrıldığı yer: getTimeline().
   */
  private async disclosureTimelineEvents(
    tenantId: string, clientId: string, actorUserId: string | undefined, take: number, cursor: ClientTimelineCursor | null,
  ): Promise<DisclosureTimelineEvent[]> {
    if (f03.limited) return [];
    const caseFilter = await withFinanceCases(this.prisma, tenantId, actorUserId,
      await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId ?? ''));
    const read = async (field: 'createdAt' | 'publishedAt' | 'reversedAt' | 'cancelledAt', status: DisclosureTimelineEvent['status']) => {
      const rows = await this.prisma.clientFinancialDisclosureVersion.findMany({
        where: {
          tenantId,
          disclosure: { tenantId, caseClient: { clientId, case: { AND: [{ tenantId }, caseFilter ?? {}] } } },
          [field]: { ...(field === 'createdAt' ? {} : { not: null }), ...(cursor ? { lte: new Date(cursor.occurredAt) } : {}) },
        },
        orderBy: [{ [field]: 'desc' }, { id: 'desc' }],
        take,
        select: { id: true, createdAt: true, publishedAt: true, reversedAt: true, cancelledAt: true, disclosure: { select: { caseId: true } } },
      });
      return rows.map((row): DisclosureTimelineEvent => ({ versionId: row.id, caseId: row.disclosure.caseId, status, at: row[field]! }));
    };
    const [prepared, published, reversed, cancelled] = await Promise.all([
      read('createdAt', 'PREPARED'), read('publishedAt', 'PUBLISHED'), read('reversedAt', 'REVERSED'), read('cancelledAt', 'CANCELLED'),
    ]);
    const closed = new Set(cancelled.length === 0 ? [] : (await this.prisma.auditLog.findMany({
      where: {
        tenantId, entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY, action: CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION,
        entityId: { in: cancelled.map((event) => event.versionId) },
      },
      select: { entityId: true },
    })).map((audit) => audit.entityId));
    return [
      ...prepared, ...published, ...reversed,
      ...cancelled.map((event): DisclosureTimelineEvent => (closed.has(event.versionId) ? { ...event, status: 'SEND_CLOSED' } : event)),
    ];
  }

  private disclosureTimelineItem(event: DisclosureTimelineEvent): ClientTimelineItem {
    return {
      id: `${event.versionId}:${event.status}`,
      source: 'client_financial_disclosure',
      eventType: `FINANCIAL_DISCLOSURE_${event.status}`,
      occurredAt: toIso(event.at),
      title: 'Mali bildirim',
      summary: DISCLOSURE_TIMELINE_SUMMARIES[event.status],
      status: event.status,
      caseId: event.caseId,
    };
  }

  private notificationTimelineItem(row: any): ClientTimelineItem {
    const status = String(row.status ?? 'PENDING').toUpperCase();
    const occurredAt = row.deliveredAt ?? row.sentAt ?? row.createdAt;
    const eventType = `NOTIFICATION_${status}`;
    const title = row.subject || notificationTypeLabel(row.type) || 'Client notification';
    return {
      id: row.id,
      source: 'client_notification',
      eventType,
      occurredAt: toIso(occurredAt),
      title,
      summary: `${notificationChannelLabel(row.channel)} notification: ${notificationStatusLabel(status)}`,
      status,
      caseId: row.caseId ?? null,
      metadataSafe: {
        channel: row.channel ?? null,
        notificationType: row.type ?? null,
      },
    };
  }

  private intakeSubmissionTimelineItem(row: any): ClientTimelineItem {
    const status = String(row.status ?? 'CLIENT_SUBMITTED').toUpperCase();
    const occurredAt = row.reviewedAt ?? row.claimedAt ?? row.submittedAt ?? row.createdAt;
    return {
      id: row.id,
      source: 'intake_submission',
      eventType: intakeEventType(status),
      occurredAt: toIso(occurredAt),
      title: intakeTitle(status),
      summary: intakeSummary(status),
      status,
      caseId: row.caseId ?? null,
    };
  }

  private intakeLinkDeliveryTimelineItem(row: any): ClientTimelineItem {
    const status = String(row.status ?? 'PENDING').toUpperCase();
    const occurredAt = row.updatedAt ?? row.createdAt;
    return {
      id: row.id,
      source: 'client_intake_link_delivery',
      eventType: `INTAKE_LINK_DELIVERY_${status}`,
      occurredAt: toIso(occurredAt),
      title: 'Intake link delivery',
      summary: `${notificationChannelLabel(row.channel)} intake link delivery: ${deliveryStatusLabel(status)}`,
      status,
      caseId: row.caseId ?? null,
      metadataSafe: {
        channel: row.channel ?? null,
        ...(!f03.limited && {
          notificationId: row.notificationId ?? null,
          attemptCount: safeCount(row.attemptCount),
        }),
      },
    };
  }

  private documentRequestTimelineItem(row: any): ClientTimelineItem {
    const status = String(row.status ?? 'PENDING').toUpperCase();
    const occurredAt = row.sentAt ?? row.updatedAt ?? row.createdAt;
    return {
      id: row.id,
      source: 'client_document_request',
      eventType: `DOCUMENT_REQUEST_${status}`,
      occurredAt: toIso(occurredAt),
      title: 'Document request',
      summary: `${notificationChannelLabel(row.channel)} document request: ${deliveryStatusLabel(status)}`,
      status,
      caseId: row.caseId ?? null,
      metadataSafe: {
        channel: row.channel ?? null,
        ...(!f03.limited && {
          templateCode: row.templateCode ?? null,
          documentCodes: safeStringList(row.requestedDocumentCodes),
          notificationId: row.notificationId ?? null,
          attemptCount: safeCount(row.attemptCount),
        }),
      },
    };
  }

  private poaExpiryDeliveryTimelineItem(clientId: string, row: any): ClientTimelineItem {
    const status = String(row.status ?? 'PENDING').toUpperCase();
    const occurredAt = row.sentAt ?? row.lastAttemptAt ?? row.updatedAt ?? row.createdAt;
    return {
      id: row.id,
      source: 'poa_expiry_notification_delivery',
      eventType: `POA_EXPIRY_NOTIFICATION_${status}`,
      occurredAt: toIso(occurredAt),
      title: 'POA reminder delivery',
      summary: `POA reminder delivery: ${deliveryStatusLabel(status)}`,
      status,
      caseId: null,
      metadataSafe: {
        clientId,
        windowKey: row.windowKey ?? null,
        attempts: safeCount(row.attempts),
      },
    };
  }
  /**
   * Create client.
   *
   * OWN-13 I02-R1: `actor` artık **ZORUNLU** ve `ClientMutationActorContext` tipinde. "Actor
   * yok → izin ver" yolu kalmadı; bu parametreyi geçirmeyen bir çağrı DERLENMEZ. Yetki kapısı
   * SERVİS SINIRINDA authority'dir — `ClientController.create()` de çağırır (defense-in-depth),
   * ama artık tek geçit orası değildir: `case.service` (POST /cases inline müvekkil) ve
   * `export-import` (POST /export-import/clients/import) yolları da bu kapıdan geçer.
   */
  async create(
    tenantId: string,
    data: any,
    actor: ClientMutationActorContext,
    // DAR ATOMİKLİK (owner GO 2026-09-12): POST /cases satır içi müvekkili, dosya yazmalarıyla AYNI
    // transaction'a katılır. VERİLMEZSE davranış BİREBİR eskisi gibidir (kendi $transaction'ı).
    txCtx?: PartyWriteTxContext,
    options: { requireName?: boolean } = {},
  ) {
    // Yazma yolundaki İLGİLİ okuma/yazmalar ortak transaction client'ından yapılır.
    const db = partyDb(this.prisma, txCtx);

    // OWN-13 I02-R1: hiçbir sorgu/yazma yapılmadan ÖNCE — tenant eşitliği, sonra D01 kapısı.
    this.assertActorTenantMatches(tenantId, actor);
    this.assertCanCreateClient(actor);
    f03.checkChannels(data);
    // C3-B01 (§13/5 K5.5): create anında rıza kaydı henüz VAR OLAMAZ → isteğe bağlı
    // iletişim bayrağını açık isteyen create RED (önce oluştur, sonra rıza kaydet).
    await assertClientConsentGateForWrite(db, tenantId, null, data, null);
    // Mevcut checksum, duplicate ve audit kapıları DEĞİŞMEDİ.
    // C1-B04 (FIND-C5): dedup probe artık `tckn || vkn` TEK değere çökmez. Her gönderilen
    // kimlik alanı KENDİ kolonu + identityNo (mixed-legacy kolon) üzerinden BAĞIMSIZ
    // problanır (PR-U4 update-guard deseniyle simetrik). İki alan birlikte geldiğinde vkn
    // duplicate'i artık atlanmaz; bir alanın değeri diğer alanın kolonunda aranmaz.
    // Dedup yalnız GENİŞLER. Yarış penceresi (eşzamanlı iki create) servis katmanında KAPANMAZ —
    // DB-seviyesi tekillik (B05, partial unique index) aynı DUPLICATE_IDENTITY sözleşmesine çevrilir.
    const dedupConds: any[] = [];
    if (data.tckn) dedupConds.push({ tckn: data.tckn }, { identityNo: data.tckn });
    if (data.vkn) dedupConds.push({ vkn: data.vkn }, { identityNo: data.vkn });
    if (dedupConds.length > 0) {
      const existing = await db.client.findFirst({
        where: {
          tenantId,
          OR: dedupConds,
        },
      });
      
      if (existing) {
        // CL-R04 (owner kararı 2026-10-29/30; K16 Seçim 2 ile tutarlı): dedup dönüşü aktörün K16 OKUMA KAPSAMINA tabidir ve
        // create ÜZERİNDEN REAKTİVASYON YOKTUR — lifecycle yalnız mevcut yetkili uç (PUT /clients/:id isActive →
        // assertCanManageLifecycle). ~~FIX A (PR-1) reactivate-via-create~~ ve ~~OWN-13 I02-R1A create-yolu lifecycle kapısı~~
        // bu kararla SUPERSEDED: create yolu hiçbir bayrak çevirmez, audit yazmaz.
        //  - Kapsam DIŞI (aktif YA DA pasif): genel 409 DUPLICATE_IDENTITY — DB tekillik yolunun (P2002) MEVCUT sözleşmesi;
        //    profil, id ve aktiflik bilgisi DÖNMEZ (varlık bilgisi dedup'ın doğasında; daha fazlası yok).
        //  - Kapsam İÇİ pasif: 409 DUPLICATE_IDENTITY_INACTIVE (profil/id yok).
        //  - Kapsam İÇİ aktif: GET /clients/:id ile AYNI alan sözleşmesi (K16 CONTACT_DETAIL maskeli presenter) +
        //    `_existingReturned:true` (UX sinyali "zaten kayıtlı"); `_reactivated` şekil uyumu için daima false.
        // SERVİS SINIRINDADIR: direct POST /clients, POST /cases satır içi taraf (ret → dava transaction'ı geri alınır,
        // hiçbir dava/bağ/iş kaydı yazılmaz), import ve seed AYNI kapıdan geçer. Mevcut müvekkili bağlama yetkisi =
        // işlem yetkisi (D01 create) ∧ K16 müvekkil kapsamı; görev/masraf view_all izinleri (F02-B) müvekkil kapsamı ÜRETMEZ.
        const inScope = await this.isClientWithinInternalReadScope(db, tenantId, actor?.userId, existing.id);
        if (!inScope) {
          throw new ConflictException({
            code: 'DUPLICATE_IDENTITY',
            message: 'Bu kimlik numarasına sahip başka bir müvekkil mevcut',
          });
        }
        // Kapsam içi pasif: aktiflik bilgisi yalnız kapsamı olan aktöre; yine profil/id YOK.
        // `findOne` varsayılan olarak pasifi dışlar → eşzamanlı pasifleştirmede de (null) aynı sözleşme.
        const result = existing.isActive === false ? null : await this.findOne(existing.id, tenantId, {}, db);
        if (!result) {
          throw new ConflictException({
            code: 'DUPLICATE_IDENTITY_INACTIVE',
            message: 'Bu kimlik numarasına sahip pasif bir müvekkil mevcut; yeniden etkinleştirme yalnız yetkili yaşam döngüsü işlemiyle yapılır',
          });
        }
        this.logger.debug(`CLIENT_EXISTING_RETURNED clientId=${existing.id}`);
        return { ...presentInternalClient(result as any, 'CONTACT_DETAIL'), _existingReturned: true, _reactivated: false };
      }
    }

    // Dedup'tan SONRA: vekaletname taraması kayıtlı müvekkili adsız, yalnız kimlik numarasıyla arayabilir.
    if (options.requireName) assertNewClientName(data);

    // Task A/Faz 1 (owner-locked 2026-06-30): GERÇEKTEN YENİ kayıt için TCKN/VKN mod-10/11 checksum zorunlu.
    // Dedup/reactivate'TEN SONRA → legacy (geçersiz-checksum) müvekkilin yeniden-eklenmesi/reactivate'i
    // KİLİTLENMEZ (eski veri dokunulmaz). Domain katmanı → tüm create yolları (modal·cases/new·Excel·seed)
    // tutarlı. update() ETKİLENMEZ (Faz 4). Boş kimlik serbest; identityNo doğrulanmaz (util'e bkz).
    assertCreateIdentityChecksum(data);

    const displayName = data.type === 'COMPANY' || data.type === 'PUBLIC'
      ? data.companyName
      : `${data.firstName || ''} ${data.lastName || ''}`.trim();

    // Birincil telefon ve email (geriye uyumluluk)
    const primaryPhone = data.phones?.find((p: any) => p.isPrimary)?.value || data.phones?.[0]?.value || data.phone;
    const primaryEmail = data.emails?.find((e: any) => e.isPrimary)?.value || data.emails?.[0]?.value || data.email;
    
    // C2-I08 E1 (owner disposition 2026-08-06): flat adres kolonları ARTIK YAZILMAZ.
    // Legacy flat-only payload (addresses[] yok, data.address/city/... var) veri kaybına
    // uğramasın diye VER-02 bloğunda relational ClientAddress girdisine SENTEZLENİR.

    // C0-a: client + contact yazımı + audit AYNI transaction (audit yazılamazsa create rollback).
    // C1-B05: DB-seviyesi partial unique index (aktif kimlik tekilliği) B04'te profillenen
    // yarış penceresini kapatır; ihlal, probe'un bulduğu duplicate ile AYNI sözleşmeye çevrilir.
    let client: Awaited<ReturnType<ClientService['mutationResult']>>;
    try {
      client = await runPartyWrite(this.prisma, txCtx, async (tx) => {
      const createdClient = await tx.client.create({
      data: {
        tenantId,
        type: data.type || 'PERSON',
        displayName: displayName,
        name: displayName || data.name,
        firstName: data.firstName,
        lastName: data.lastName,
        tckn: data.tckn,
        companyName: data.companyName,
        vkn: data.vkn,
        // K-EK-20: birleşik kimlik kaydın türüne göre kurulur (şirket / kamu → VKN, şahıs → TCKN).
        identityNo: effectiveClientIdentityNo({ ...data, type: data.type || 'PERSON' }) ?? undefined,
        taxOffice: data.taxOffice,
        email: primaryEmail,
        phone: primaryPhone,
        // C2-I08 E1: address/city/district/region/postalCode flat kolonları bilinçli
        // olarak YAZILMIYOR (P1 writer kapatma); adres tek kaynağı ClientAddress.
        isForeigner: data.isForeigner ?? undefined,
        nationality: data.nationality,
        companyType: data.companyType,
        mersisNo: data.mersisNo,
        ticaretSicilNo: data.ticaretSicilNo,
        // P0.7: gender (Excel import row 5 gönderiyor) + detsisNo create'te map'lenmiyordu → sessiz veri kaybı.
        gender: data.gender,
        detsisNo: data.detsisNo,
        // C3-B05 (§13/9 K9.4): POA'sız kayıtta ahzu kabza varsayılanı FALSE — efektif
        // yetki her durumda geçerli POA'ya bağlıdır (client-poa-capability).
        canCollect: data.canCollect ?? false,
        canWaive: data.canWaive ?? false,
        canSettle: data.canSettle ?? false,
        canRelease: data.canRelease ?? false,
        notes: data.notes,
        // Tebrik alanları
        birthDate: dayInput(data.birthDate, "Doğum tarihi") ?? undefined,
        foundingDate: dayInput(data.foundingDate, "Kuruluş tarihi") ?? undefined,
        poaStartDate: dayInput(data.poaStartDate, "Vekâlet başlangıç tarihi") ?? undefined,
        // C3-B01 (§13/5 K5.3): açık rıza faaliyeti — varsayılan FALSE; true talebi yukarıdaki
        // rıza kapısından geçemediyse buraya zaten ulaşamaz.
        sendBirthdayGreeting: data.sendBirthdayGreeting ?? false,
        sendAnniversaryGreeting: data.sendAnniversaryGreeting ?? false,
        sendHolidayGreeting: data.sendHolidayGreeting ?? false,
        greetingChannel: data.greetingChannel || 'EMAIL',
      },
    });

    // Çoklu telefon kaydet
    if (data.phones?.length > 0) {
      await tx.clientContact.createMany({
        data: data.phones.map((p: any, idx: number) => ({
          clientId: createdClient.id,
          type: p.type || 'MOBILE',
          value: p.value,
          label: p.label,
          isPrimary: p.isPrimary || idx === 0,
        })),
      });
    }

    // Çoklu email kaydet
    if (data.emails?.length > 0) {
      await tx.clientContact.createMany({
        data: data.emails.map((e: any, idx: number) => ({
          clientId: createdClient.id,
          type: 'EMAIL',
          value: e.value,
          label: e.label,
          isPrimary: e.isPrimary || idx === 0,
        })),
      });
    }

    // VER-02 + C2-I08 E1: adresin TEK yazım hedefi ClientAddress. Flat kolonlar artık
    // YAZILMAZ (E1); legacy flat-only payload relational girdiye sentezlenir ki
    // geriye uyumluluk korunur (mevcut satırlardaki flat veri DOKUNULMADAN kalır —
    // azaltım I08 apply'ın işi).
    const legacyFlatEntry =
      (!data.addresses || data.addresses.length === 0) &&
      (data.address?.trim() || data.city?.trim())
        ? [{
            street: data.address,
            city: data.city,
            district: data.district,
            region: data.region,
            postalCode: data.postalCode,
            isPrimary: true,
          }]
        : [];
    const validAddressEntries = [...(data.addresses || []), ...legacyFlatEntry]
      .filter((a: any) => a.street?.trim() || a.city?.trim());
    if (validAddressEntries.length > 0) {
      await tx.clientAddress.createMany({
        data: validAddressEntries.map((a: any, idx: number) => ({
          clientId: createdClient.id,
          type: a.type,
          street: a.street,
          city: a.city,
          district: a.district,
          region: a.region,
          postalCode: a.postalCode,
          isPrimary: a.isPrimary || idx === 0,
        })),
      });
    }

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_CREATE',
        entityType: 'CLIENT',
        entityId: createdClient.id,
        userId: actor?.userId,
        metadata: {
          fieldDiff: buildClientFieldDiff(null, createdClient),
          contactsDiff: buildContactsDiff([], data.phones, data.emails),
        },
      });

      return this.mutationResult(tx, createdClient.id, tenantId);
      });
    } catch (e) {
      this.throwDuplicateIdentityOnUniqueViolation(e);
      throw e;
    }

    // PR-1: operasyonel iletişim eksiği görevini senkronla (YAN ETKİ → transaction DIŞINDA).
    // DAR ATOMİKLİK: bu MEVCUT commit-sonrası iştir; transaction'a TAŞINMAZ (owner kısıtı). Ortak
    // transaction altında ANINDA da çalıştırılmaz — dosya oluşturma geri alınırsa sahipsiz görev
    // satırı kalırdı; dış transaction commit edildikten SONRA çalışsın diye kuyruğa alınır.
    const syncContactFollowUp = () =>
      this.syncContactFollowUpTaskSafe(tenantId, {
        id: client.id,
        phone: primaryPhone,
        email: primaryEmail,
        contactFollowUpStatus: null,
      }, txCtx ? undefined : client).then(() => undefined);
    if (txCtx) {
      txCtx.afterCommit(syncContactFollowUp);
    } else {
      await syncContactFollowUp();
    }

    return client;
  }

  /**
   * Müvekkil güncelle.
   *
   * OWN-13 I02-R1: `actor` ZORUNLU (`ClientMutationActorContext`). Kapı SERVİS SINIRINDA
   * authority'dir; `ClientController.update()` de çağırır (defense-in-depth, aynı merkezi
   * policy — iş mantığı tekrarlanmaz). Şu an `update()`'in tek üretim çağıranı bu route'tur.
   */
  async update(id: string, tenantId: string, data: any, actor: ClientMutationActorContext) {
    // OWN-13 I02-R1: hiçbir okuma/yazma yapılmadan ÖNCE — tenant eşitliği, sonra D02 kapısı.
    this.assertActorTenantMatches(tenantId, actor);
    await this.assertCanUpdateClient(tenantId, data, actor);
    await assertClientObjectScope(this.prisma, tenantId, actor?.userId, id);
    const expectedVersion = requireClientUpdateVersion(data);
    data = clientUpdateBusinessPayload(data);
    // F08 R03 PR-9 (§3.17): maskeli gösterim değeri (kimlik / telefon / e-posta) kaynağı ezemez.
    assertNoMaskedClientWrite(data);
    // Lifecycle kapısı (assertCanManageLifecycle) AŞAĞIDA, kendi yerinde AYNEN korunur;
    // OWN-13 onu ne gevşetir ne değiştirir.
    // C0-a (acceptance #2): contacts diff için old snapshot CONTACTS ile alınır.
    const existing = await this.prisma.client.findFirst({
      where: { id, tenantId },
      include: { contacts: true },
    });
    if (!existing) throw new NotFoundException('Müvekkil bulunamadı');

    if (existing.version !== expectedVersion) throw clientVersionConflict();

    // C3-B01 (§13/5 K5.5): rıza-kapılı tercih bayrağını AÇAN update, geçerli opt-in kaydı
    // yoksa RED — transaction'dan ÖNCE (yetkisiz/dayanaksız istek hiçbir şey yazmaz).
    // Kapatma (true→false) her zaman serbesttir (ek kısıtlama yönü).
    await assertClientConsentGateForWrite(this.prisma, tenantId, id, data, existing);

    // CBND-6 (H5): isActive değişimi generic update ile yan-kapıdan geçemez. remove() ile AYNI
    // lifecycle capability gate (assertCanManageLifecycle) — hem deaktivasyon (true→false) hem
    // reaktivasyon (false→true) buraya tabi; aynı değer/eksik alan → no-op, gate çalışmaz.
    // Transaction'dan ÖNCE (yetkisiz aktör hiçbir yazma yapmaz), remove()'daki desenle birebir.
    // CBND-6 + LIFECYCLE YARIS DUZELTMESI (2026-09-06): `isActive` YALNIZ GERCEK GECISTE
    // yazilir. Ayni degerin tekrar gonderilmesi (no-op) kabul edilir ama lifecycle alanina
    // DOKUNMAZ — aksi halde su yaris kaydi geri getiriyordu: istek A kaydi AKTIF okur, bu
    // sirada istek B kaydi pasiflestirir, gecikmis A `isActive:true` yazarak pasiflestirmeyi
    // SESSIZCE geri alirdi (yetki ve kimlik kapilari da calismazdi, cunku "gecis yok"
    // goruluyordu).
    const lifecycleTransition = data.isActive !== undefined && data.isActive !== existing.isActive;
    if (lifecycleTransition) {
      await this.assertCanManageLifecycle(actor?.userId, tenantId);
    }

    // D-1b (owner GO 2026-09-06) — BİLİNÇLİ SIKILAŞTIRMA, transaction'dan ÖNCE:
    //  (1) DEĞİŞEN ve DOLU kimlik değeri checksum'dan geçer (değişmeyen legacy değer DOKUNULMAZ);
    //  (2) aktifleştirme (false→true) varsa YAZILACAK SON kimlik (yeni ?? mevcut) geçerli olmalı —
    //      kimlik düzeltmesi ile aktivasyon AYNI istekte gelirse son değerler esas alınır.
    // Boş kimlik ve `identityNo` sözleşmesi DEĞİŞMEDİ.
    assertChangedIdentityChecksum(data, existing);
    const reactivating = lifecycleTransition && data.isActive === true;
    const effectiveIdentity = resolveEffectiveIdentity(data, existing);
    if (reactivating) {
      assertReactivationIdentityChecksum(effectiveIdentity);
    }

    // FINAL-R01 B06-b: birleşik kimlik (`identityNo`) GELEN değil YAZILACAK SON değerlerden hesaplanır.
    // Şahıs kaydında kural AYNI kalır (tckn → vkn → serbest değer); istek tckn, vkn ya da tür değişimi taşımıyorsa
    // davranış aynen korunur. İki kimlikli kayıtta yalnız biri boşaltılınca / değişince eski ifade (`data.tckn ||
    // data.vkn || data.identityNo`) mevcut öteki kimliği görmüyor ve alan bayat kalıyordu.
    // Son iki kimlik de boşsa: gönderilen serbest değer yazılır; gönderilmemişse mevcut değer yalnız
    // eski tckn / vkn'den türemişse boşaltılır, serbest (pasaport benzeri) değer DOKUNULMADAN kalır.
    // İnceleme sonrası (P-01): numara ETKİN TÜRE göre seçilir (etkin tür = istekteki tür, yoksa kayıttaki tür).
    // K-EK-20 (owner kararı, seçenek 2): şirket / kamu kaydında eski TCKN kolonda kalır ama birleşik kimliğe
    // YAZILMAZ (VKN boşsa alan boş kalır). Yalnız tür değişen istek de türemiş birleşik kimliği yeniden kurar;
    // serbest (pasaport benzeri) değere dokunmaz.
    const identityFieldSent = data.tckn !== undefined || data.vkn !== undefined;
    const identityNoDerivedFromExisting =
      !!existing.identityNo && (existing.identityNo === existing.tckn || existing.identityNo === existing.vkn);
    const identityEffectiveType = data.type ?? existing.type;
    const identityTypeChanged = identityEffectiveType !== existing.type;
    const rederiveIdentityNo =
      identityFieldSent || (identityTypeChanged && (identityNoDerivedFromExisting || !existing.identityNo));
    const effectiveTypedIdentity = effectiveClientIdentityNo({ type: identityEffectiveType, ...effectiveIdentity });
    const nextIdentityNo: string | undefined = !rederiveIdentityNo
      ? (data.tckn || data.vkn || data.identityNo)
      : (effectiveTypedIdentity
        || (data.identityNo !== undefined ? data.identityNo : identityNoDerivedFromExisting ? '' : undefined));

    // PR-U4: UPDATE-PATH kimlik-block (önce guard YOKTU). Müvekkilde TCKN zorunlu/kesin ayrıştırıcı →
    // isim-review YOK (false-positive riski); yalnız kesin kimlik (TCKN/VKN) collision block.
    // Self (id) HARİÇ, yalnız AKTİF kayıtlar, yalnız kimlik GERÇEKTEN değişince.
    const tcknChanged = data.tckn !== undefined && data.tckn !== existing.tckn;
    const vknChanged = data.vkn !== undefined && data.vkn !== existing.vkn;
    if (tcknChanged || vknChanged) {
      const orConds: any[] = [];
      if (data.tckn) orConds.push({ tckn: data.tckn }, { identityNo: data.tckn });
      if (data.vkn) orConds.push({ vkn: data.vkn }, { identityNo: data.vkn });
      if (orConds.length > 0) {
        const dup = await this.prisma.client.findFirst({
          where: { tenantId, isActive: true, id: { not: id }, OR: orConds },
        });
        if (dup) {
          throw new ConflictException({
            code: 'DUPLICATE_IDENTITY',
            message: 'Bu kimlik numarasına sahip başka bir müvekkil mevcut',
            ...(await isClientObjectInScope(this.prisma, tenantId, actor?.userId, dup.id)
              ? { existingClient: { id: dup.id, name: (dup as any).displayName || (dup as any).name } }
              : {}),
          });
        }
      }
    }

    // C1-B02 (FIND-C1): displayName SENSITIVE'dir ve yalnız kimlik-türeten alanlardan biri
    // GERÇEKTEN gönderildiğinde (undefined değil — classifyClientPayload semantiğiyle aynı)
    // yeniden hesaplanır. Standart-only (ör. {phone}) veya lifecycle-only ({isActive})
    // update'in `data.type`'ı undefined bırakması displayName'i '' ile EZEMEZ. Kısmi kimlik
    // payload'unda eksik bileşenler MEVCUT kayıttan tamamlanır (boş bileşenle silme de
    // aynı veri kaybıdır).
    const identityTouched =
      data.type !== undefined ||
      data.companyName !== undefined ||
      data.firstName !== undefined ||
      data.lastName !== undefined;
    const effectiveType = data.type ?? existing.type;
    let displayName = !identityTouched
      ? undefined
      : effectiveType === 'COMPANY' || effectiveType === 'PUBLIC'
        ? (data.companyName ?? existing.companyName)
        : `${data.firstName ?? existing.firstName ?? ''} ${data.lastName ?? existing.lastName ?? ''}`.trim();

    // R06b S2: ad alanı gönderilmiş ve sonuç ad boşsa kayıt adsız kalırdı. Ad göndermeyen düzenleme reddedilmez, eldeki adı da silmez.
    if (identityTouched && !displayName?.trim()) {
      if (data.companyName !== undefined || data.firstName !== undefined || data.lastName !== undefined) {
        throw new BadRequestException('Müvekkilin adı boş bırakılamaz');
      }
      displayName = undefined;
    }

    // Birincil telefon ve email
    f03.checkChannels(data);
    const primaryPhone = data.phones?.find((p: any) => p.isPrimary)?.value || data.phones?.[0]?.value || (data.phones?.length === 0 ? null : data.phone);
    const primaryEmail = data.emails?.find((e: any) => e.isPrimary)?.value || data.emails?.[0]?.value || (data.emails?.length === 0 ? null : data.email);
    
    // C2-I08 E1 (owner disposition 2026-08-06): update() flat adres kolonlarını ARTIK
    // YAZMAZ; adres mutasyonunun kanonik yolu ClientAddress (client-address.service).

    // VER-02: yapısal ClientAddress satırı olduğu için gönderilen adreslerin UYGULANMADIĞINI
    // çağırana bildiren transient sinyal (create()'teki _existingReturned/_reactivated deseni).
    let addressesSkipped = false;

    // C0-a: client + contact yazımı + audit AYNI transaction.
    // B-1: SAF NO-OP bayrağı. Transaction DIŞINDA tanımlanır çünkü transaction'dan SONRA
    // çalışan yan etkileri (iletişim görevi senkronu) de kapsar. Yalnız gerçekten hiçbir şey
    // yazılmayan istekte true olur; ilişkisel yazma NİYETİ (phones/emails/addresses) varsa
    // ASLA true olmaz — normal akış aynen korunur.
    let pureNoOpDetected = false;

    // C1-B05: kimlik yazımı partial unique index'e takılırsa (PR-U4 probe'unu geçen yarış)
    // aynı DUPLICATE_IDENTITY sözleşmesine çevrilir.
    let result: Awaited<ReturnType<ClientService['mutationResult']>>;
    try {
    result = await this.prisma.$transaction(async (tx) => {
      // Soru 17 (B): ekstre müvekkilin kayıtlı e-postasına gider. E-posta alanı taşıyan istekte mali izin işlemin başında (izin uçlarıyla
      // aynı kilit sırası) okunur; ret yalnız ekstrenin gideceği adres ya da kayıtlı adresler GERÇEKTEN değişince, yazımlardan sonra aşağıda verilir ve hepsi geri alınır.
      const emailSent = data.email !== undefined || data.emails !== undefined || !!data.phones?.some((p: any) => p?.type === 'EMAIL');
      const financeHidden = emailSent && (await clientFinanceHiddenInTx(tx, tenantId, actor?.userId, { clientIds: [id] }));
      const objectScope = await clientObjectScope(tx, tenantId, actor?.userId);
      await assertClientObjectScope(tx, tenantId, actor?.userId, id);
      // P0.5: tenant-scoped write — update() whereUnique tenantId taşıyamaz; updateMany {id,tenantId} guard.
      // D-1b TOCTOU: aktifleştirme, DOĞRULADIĞIMIZ duruma koşulludur — kayıt bu arada
      // değiştiyse (başka bir yazma kimliği veya isActive'i çevirdiyse) yazma GERÇEKLEŞMEZ.
      // Yalnız reaktivasyon dalında ek koşul; normal update davranışı DEĞİŞMEZ.
      // Gecis yaziminin TOCTOU koruması: yazma, OKUDUGUMUZ lifecycle durumuna kosulludur.
      // Kayit bu arada degistiyse (baska bir istek pasiflestirdi/aktiflestirdi) yazma
      // GERCEKLESMEZ. Reaktivasyonda ayrica dogruladigimiz kimlik degerleri de kosula girer.
      const lifecycleGuard = lifecycleTransition
        ? {
            isActive: existing.isActive,
            ...(reactivating && data.tckn === undefined ? { tckn: existing.tckn } : {}),
            ...(reactivating && data.vkn === undefined ? { vkn: existing.vkn } : {}),
          }
        : {};
      // B-1: Prisma'ya VERILECEK etkin guncelleme verisi. Ayri degiskene alinir cunku
      // `count === 0` sonucunun nedeni ("yazacak alan yoktu" mu, "satir yoktu" mu) yalnizca
      // bu nesneye bakarak ayirt edilebilir. Davranis DEGISMEZ: ayni nesne aynen gecirilir.
      const clientUpdateData: Record<string, unknown> = {
        type: data.type === existing.type ? undefined : data.type,
        displayName: displayName,
        // C1-B02: kimlik alanı gönderilmediyse ve data.name da yoksa name'e DOKUNULMAZ
        // (undefined → Prisma "dokunma"); kimlik gönderildiğinde eski fallback zinciri AYNEN.
        name: identityTouched || data.name !== undefined
          ? (displayName || data.name || existing.name)
          : undefined,
        firstName: data.firstName,
        lastName: data.lastName,
        tckn: data.tckn,
        companyName: data.companyName,
        vkn: data.vkn,
        identityNo: nextIdentityNo,
        taxOffice: data.taxOffice,
        email: primaryEmail,
        phone: primaryPhone,
        // C2-I08 E1: address/city/district/region/postalCode flat kolonları bilinçli
        // olarak YAZILMIYOR (P1 writer kapatma); mevcut satır değeri DOKUNULMADAN kalır.
        canCollect: data.canCollect === existing.canCollect ? undefined : data.canCollect,
        canWaive: data.canWaive === existing.canWaive ? undefined : data.canWaive,
        canSettle: data.canSettle === existing.canSettle ? undefined : data.canSettle,
        canRelease: data.canRelease === existing.canRelease ? undefined : data.canRelease,
        notes: data.notes,
        // Yalniz GERCEK gecişte yazilir; no-op istek lifecycle alanina DOKUNMAZ (yaris kapatildi).
        isActive: lifecycleTransition ? data.isActive : undefined,
        // P0.7: create paritesi — create'te map'lenip update'te DÜŞEN alanlar (sessiz veri kaybı önlenir).
        isForeigner: data.isForeigner ?? undefined,
        nationality: data.nationality,
        companyType: data.companyType,
        mersisNo: data.mersisNo,
        ticaretSicilNo: data.ticaretSicilNo,
        gender: data.gender,
        detsisNo: data.detsisNo,
        // Tebrik alanları
        birthDate: dayInput(data.birthDate, "Doğum tarihi") ?? undefined,
        foundingDate: dayInput(data.foundingDate, "Kuruluş tarihi") ?? undefined,
        poaStartDate: dayInput(data.poaStartDate, "Vekâlet başlangıç tarihi") ?? undefined,
        sendBirthdayGreeting: data.sendBirthdayGreeting,
        sendAnniversaryGreeting: data.sendAnniversaryGreeting,
        sendHolidayGreeting: data.sendHolidayGreeting,
        greetingChannel: data.greetingChannel,
      };
      // B-1: "etkin alan var mi" testi SADECE `undefined` uzerinden yapilir. Prisma'da
      // `undefined` = DOKUNMA; `null`, `false`, `0` ve `''` ise GERCEK yazilacak degerlerdir
      // ve bu testte VAR sayilirlar (owner: gercek degerleri undefined ile karistirma).
      const hasEffectiveUpdateField = Object.values(clientUpdateData).some((v) => v !== undefined);
      const hasRelatedWriteIntent = data.phones !== undefined || data.emails !== undefined || data.addresses !== undefined;
      let count = 0;
      if (hasEffectiveUpdateField || hasRelatedWriteIntent) {
        const write = await tx.client.updateMany({
          where: { id, tenantId, AND: [objectScope], ...lifecycleGuard, version: expectedVersion },
          data: { ...clientUpdateData, version: { increment: 1 } },
        });
        count = write.count;
        if (count === 0) {
          const current = await tx.client.findFirst({
            where: { id, tenantId, AND: [objectScope] }, select: { version: true },
          });
          if (current && current.version !== expectedVersion) throw clientVersionConflict();
        }
      } else {
        // A genuine no-op validates and locks its snapshot without a synthetic UPDATE.
        const rows = await tx.$queryRaw<Array<{ version: number }>>(Prisma.sql`
          SELECT "version" FROM "Client" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`);
        if (rows[0] && rows[0].version !== expectedVersion) throw clientVersionConflict();
      }
      if (count === 0) {
        // Lifecycle gecişinde sıfır sonuç, kaydın eşzamanlı değiştiği anlamına gelir
        // (kayıt yok değil) → doğrulama/yetki geçersiz kılınamaz; istek çakışma ile reddedilir.
        if (lifecycleTransition) {
          throw new ConflictException({
            code: 'CLIENT_STATE_CHANGED',
            message: 'Kayıt bu sırada değişti; işlemi yeniden deneyin (aktifleştirme uygulanmadı)',
          });
        }
        // B-1 (İ9 kabul bulgusu): `count === 0` İKİ AYRI DURUMDAN doğar ve bunlar
        // AYRIŞTIRILMALIDIR:
        //   (a) hedef satır GERÇEKTEN yok (silinmiş / başka tenant) → 404 doğrudur;
        //   (b) satır DURUYOR **ve** yazılacak ETKİN ALAN yok — Prisma `updateMany`'yi tüm
        //       alanları `undefined` olan bir `data` ile çağırdığımızda 0 sayar (ölçüldü:
        //       `data={hepsi undefined}` → count 0, `data={name: AYNI değer}` → count 1).
        //       Bu, geçerli bir NO-OP isteğidir; kayıt "bulunamadı" DEĞİLDİR.
        // Eskiden ikisi de 404 üretiyordu: aynı değerle `isActive:true` gönderen istemci,
        // var olan kaydı "bulunamadı" olarak görüyordu (kabul ölçütü A-8: 200 bekler).
        //
        // BAŞARIYA DEVAM İKİ KOŞULUN BİRLİKTE sağlanmasına bağlıdır:
        //   1) `hasEffectiveUpdateField === false` — Prisma'ya verilen veri GERÇEKTEN boş.
        //      Yazılacak bir alan VARDI ama satır güncellenmediyse bu no-op DEĞİLDİR
        //      (satır kayboldu veya yüklem eşleşmedi) → 404 KALIR.
        //   2) satır AYNI TENANT ve canonical aktör kapsamında hâlâ mevcut. Yalnız varlık YETMEZ; (1) olmadan
        //      varlık başarı üretmez.
        // Ayrım AYNI TRANSACTION İÇİNDE ölçülür (dışarıdaki `existing` okuması bayat olabilir).
        // Yetki, tenant, kimlik ve lifecycle kapıları YUKARIDA çalıştı ve DEĞİŞMEDİ; burada
        // yalnız ret nedeni doğrulanır. `count = 1` üretmek için `isActive`, `updatedAt` veya
        // audit'e YAPAY YAZMA EKLENMEZ — no-op gerçekten hiçbir alanı yazmaz.
        if (hasEffectiveUpdateField) throw new NotFoundException('Müvekkil bulunamadı');
        const stillPresent = await tx.client.findFirst({
          where: { id, tenantId, AND: [objectScope], version: expectedVersion },
          select: { id: true },
        });
        if (!stillPresent) throw new NotFoundException('Müvekkil bulunamadı');
        // (b) → akış devam eder: `updated` geri okunur, mevcut yanıt sözleşmesi korunur.
        //
        // SAF NO-OP: ana Client verisi boş OLMASININ YANINDA ilişkisel yazma NİYETİ de yoksa
        // (contacts/addresses gönderilmemişse) bu istek hiçbir şey yazmamalıdır. Aksi hâlde
        // aşağıdaki contacts/addresses blokları ve transaction SONRASI iletişim-görevi senkronu
        // (`contactFollowUpStatus` yazar → `updatedAt` ilerler, yeni Task açılır) devreye girer
        // ve "hiçbir alan yazılmaz" ölçütü ÇİĞNENİR. Bu yan etki yamadan ÖNCE görünmüyordu,
        // çünkü akış 404 ile kesiliyor ve transaction geri alınıyordu; yani ayrımı yapmak
        // BU YAMANIN sorumluluğudur.
        pureNoOpDetected =
          data.phones === undefined &&
          data.emails === undefined &&
          data.addresses === undefined;
      }
      if (lifecycleTransition && data.isActive === false) {
        await disableClientPortalAccessInTx(tx, this.audit, tenantId, id, actor?.userId, 'CLIENT_DEACTIVATION');
      }

    // Yalnız gönderilen iletişim gruplarını değiştir.
    if (data.phones || data.emails) {
      await f03.clearChannels(tx, tenantId, id, actor?.userId, expectedVersion + 1, data);
      
      const contacts: any[] = [];
      if (data.phones?.length > 0) {
        data.phones.forEach((p: any, idx: number) => {
          contacts.push({
            clientId: id,
            type: p.type || 'MOBILE',
            value: p.value,
            label: p.label,
            isPrimary: p.isPrimary || idx === 0,
          });
        });
      }
      if (data.emails?.length > 0) {
        data.emails.forEach((e: any, idx: number) => {
          contacts.push({
            clientId: id,
            type: 'EMAIL',
            value: e.value,
            label: e.label,
            isPrimary: e.isPrimary || idx === 0,
          });
        });
      }
      if (contacts.length > 0) {
        await tx.clientContact.createMany({ data: contacts });
      }
    }

    if (financeHidden) {
      const stored = await tx.client.findFirst({ where: { id, tenantId }, select: { email: true, contacts: { select: { type: true, isPrimary: true, value: true } } } });
      // `existing` sürüm koşuluyla yazılan satırın eski hâlidir (`version: expectedVersion`).
      if (!stored || clientEmailDestinationChanged(existing, stored)) throw new ForbiddenException(STATEMENT_ADDRESS_FINANCE_DENIED);
    }

    // VER-02: data.addresses[] yalnız bu müvekkilin HENÜZ hiç ClientAddress satırı yoksa
    // (Workspace'te henüz yönetilmiyorsa) gerçek tabloya yazılır. Mevcut satır varsa (Workspace
    // yönetimli) dokunulmaz — bu legacy form onların varlığından habersiz, contacts'taki
    // "sil ve yeniden oluştur" deseni burada UYGULANMAZ (Workspace verisini sessizce silerdi).
    if (data.addresses) {
      const existingAddressCount = await tx.clientAddress.count({ where: { clientId: id } });
      const submittedAddressEntries = data.addresses.filter((a: any) => a.street?.trim() || a.city?.trim());
      if (existingAddressCount === 0) {
        if (submittedAddressEntries.length > 0) {
          await tx.clientAddress.createMany({
            data: submittedAddressEntries.map((a: any, idx: number) => ({
              clientId: id,
              type: a.type,
              street: a.street,
              city: a.city,
              district: a.district,
              region: a.region,
              postalCode: a.postalCode,
              isPrimary: a.isPrimary || idx === 0,
            })),
          });
        }
      } else if (submittedAddressEntries.length > 0) {
        // VER-02: yapısal satır VAR → legacy payload UYGULANMADI (yukarıdaki gerekçe). Bu SESSİZ
        // kalmamalı: çağıran (legacy form) yanıltıcı "kaydedildi" göstermesin. Düz kolonlar bu
        // update'te DEĞİŞMİŞ olabilir, yapısal adres ise DEĞİŞMEDİ — iki farklı gerçek.
        addressesSkipped = true;
      }
    }

      // FINAL-R01 B06-d1 (CLIENT-PORTAL-DEACTIVATION-4A-SA01 / Charter §50.3): müvekkilin yeniden
      // etkinleştirilmesi portal erişimini kendiliğinden AÇMAZ. 4a'dan önce pasifleşmiş kayıtta hesap
      // satırı açık kalmış olabilir; GERÇEK pasif → aktif geçişinde o hesap AYNI işlemde mevcut kapatma
      // mekanizmasıyla kapatılır (hesap pasif, belirteç sürümü artar, sıfırlama bağı silinir, bayrak
      // kapanır, ayrı kaynak etiketli denetim kaydı). Yalnız bu kayıt; toplu kapatma / geri doldurma YOK.
      // Değişmeyen `isActive:true` yankısı buraya girmez; hesabı olmayan kayıtta hesap oluşturulmaz.
      // Portal sonrasında yalnız mevcut yetkili açma işlemiyle (portal/admin/create-user) açılır.
      // İletişim / adres yazımlarından SONRA çağrılır: bayrak kapanırken sürüm bir kez daha artar.
      if (reactivating) {
        await disableClientPortalAccessInTx(tx, this.audit, tenantId, id, actor?.userId, 'CLIENT_REACTIVATION');
      }

      const updated = await this.mutationResult(tx, id, tenantId);
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_UPDATE',
        entityType: 'CLIENT',
        entityId: id,
        userId: actor?.userId,
        metadata: {
          fieldDiff: buildClientFieldDiff(existing, updated),
          contactsDiff: (data.phones || data.emails)
            ? buildContactsDiff((existing as any).contacts, data.phones, data.emails)
            : { changed: false },
        },
      });
      return updated;
    });
    } catch (e) {
      this.throwDuplicateIdentityOnUniqueViolation(e);
      throw e;
    }

    // PR-1: Kısmi güncellemede gönderilmeyen iletişim alanları kayıttan gelir.
    // B-1: SAF NO-OP'ta ATLANIR. Bu senkron `Client.contactFollowUpStatus` yazabilir ve yeni
    // `Task` açabilir; hiçbir alan yazmayan bir istekte bunlar İSTENMEYEN YAN ETKİDİR
    // (`updatedAt` ilerler, ölçüt "lifecycle/kayıt korunur" der). Gerçek iletişim
    // güncellemelerinde (phone/email/phones/emails gönderildiğinde) `pureNoOpDetected` false
    // kalır ve mevcut senkron AYNEN çalışır — davranış DEĞİŞMEZ.
    if (!pureNoOpDetected) {
      await this.syncContactFollowUpTaskSafe(tenantId, {
        id,
        phone: result.phone,
        email: result.email,
        contactFollowUpStatus: result.contactFollowUpStatus,
      }, result);
    }

    // VER-02: transient alan (persist EDİLMEZ, kontrat bozulmaz) — yalnız yapısal adres
    // uygulanmadığında eklenir; normal update yanıtı DEĞİŞMEZ.
    return addressesSkipped ? { ...result, _addressesSkipped: true } : result;
  }

  /**
   * Operasyonel iletişim eksiği görevini müvekkilin GERÇEK alan durumuna göre senkronlar.
   * Hata client akışını BOZMAZ (safe wrapper).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientService.create() → vekalet "Bilgileri Kullan" + Manuel Ekle (POST /clients)
   * - ClientService.update() → müvekkil düzenleme (PUT /clients/:id)
   * NOT: Excel import (prisma.client.create, service bypass) çağırmaz (bilinçli).
   * </remarks>
   */
  /**
   * OWN-13 I02-R3 (owner D07/D08): dönüş değeri artık `boolean` — çağıran (özellikle
   * `backfillContactFollowUp`) gerçek başarı/hata ayrımını sayabilsin diye. `create()`/
   * `update()` çağıranları dönüş değerini KULLANMAZ (yan etki, mevcut davranış DEĞİŞMEDİ).
   */
  private async syncContactFollowUpTaskSafe(
    tenantId: string,
    client: { id: string; phone?: string | null; email?: string | null; contactFollowUpStatus?: string | null; backfillActorId?: string },
    response?: ContactSyncResult,
  ): Promise<boolean> {
    try {
      const change = await this.syncContactFollowUpTask(tenantId, client);
      // Reuse the follow-up write result, never re-read relations after commit.
      // With an intervening edit retain our snapshot and its stale-write protection.
      if (change && response && change.id === response.id && change.tenantId === tenantId &&
          response.tenantId === tenantId && change.version === response.version + 1) {
        response.version = change.version;
        response.updatedAt = change.updatedAt;
        response.contactFollowUpStatus = change.contactFollowUpStatus;
      }
      return true;
    } catch {
      this.logger.error(`CONTACT_FOLLOWUP_SYNC_FAILED tenantId=${tenantId} clientId=${client.id}`);
      return false;
    }
  }

  /** Çağrıldığı yer: syncContactFollowUpTaskSafe. */
  private async syncContactFollowUpTask(
    tenantId: string,
    source: { id: string; phone?: string | null; email?: string | null; contactFollowUpStatus?: string | null; backfillActorId?: string }
  ): Promise<ContactSyncResult | void> {
    const dedupeKey = contactTaskDedupeKey(source.id);
    return this.prisma.$transaction(async tx => {
      const existing = await lockProducerTask(tx, tenantId, dedupeKey, { clientId: source.id });
      // Commit sonrasındaki eski eksiklik bilgisi daha yeni bir tamamlama veya muafiyeti geri çeviremez.
      const bulk = source.backfillActorId;
      const client = await tx.client.findFirstOrThrow({
        where: { id: source.id, tenantId,
          ...(bulk ? { isActive: true, contactFollowUpStatus: null, AND: [await clientObjectScope(tx, tenantId, bulk)] } : {}),
        },
        select: { id: true, phone: true, email: true, contactFollowUpStatus: true },
      });
      if (bulk && (source.phone !== client.phone || source.email !== client.email)) {
        throw new ConflictException('İletişim bilgisi tarama sırasında değişti.');
      }

      // WAIVED: kalıcı karar → görev üretme; açık görev varsa iptal et.
      if (client.contactFollowUpStatus === 'WAIVED') {
        if (existing && existing.status !== 'CANCELLED' && existing.status !== 'COMPLETED') {
          await tx.task.update({
            where: { id: existing.id, tenantId, clientId: client.id, dedupeKey, status: existing.status },
            data: { status: 'CANCELLED', historyEvents: systemTransition(existing, TASK_HISTORY_PRODUCER_CLIENT_CONTACT, 'CANCELLED') },
          });
        }
        return;
      }

      const missing = computeMissingContactFields(client);

      // Eksik yok → tamamlandı.
      if (missing.length === 0) {
        if (existing && existing.status !== 'COMPLETED' && existing.status !== 'CANCELLED') {
          await tx.task.update({
            where: { id: existing.id, tenantId, clientId: client.id, dedupeKey, status: existing.status },
            // PR-PERF-1: sistem kapanışı → AUTO_SYSTEM + completedByUserId null (insan kapanışından ayrılır).
            data: {
              status: 'COMPLETED', completedAt: new Date(), resolutionType: 'AUTO_SYSTEM', completedByUserId: null,
              historyEvents: systemTransition(existing, TASK_HISTORY_PRODUCER_CLIENT_CONTACT, 'COMPLETED'),
            },
          });
        }
        if (client.contactFollowUpStatus === 'ACTIVE') {
          return tx.client.update({
            where: { id: client.id },
            data: { contactFollowUpStatus: 'COMPLETED', version: { increment: 1 } },
          });
        }
        return;
      }

      // Eksik var, WAIVED değil → tek satır upsert (dedupe ile tek aktif görev).
      const now = new Date();
      const due = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000); // +3 gün SLA
      const description = `Eksik iletişim bilgisi: ${missing.join(', ')}`;
      const reopening = !!existing && (existing.status === 'COMPLETED' || existing.status === 'CANCELLED');

      if (existing && reopening) {
        await reopenOperationalTask(tx, this.audit, existing, TASK_HISTORY_PRODUCER_CLIENT_CONTACT, due,
          { missingFields: missing, description });
      } else if (existing) {
        await tx.task.update({
          where: { id: existing.id, tenantId, clientId: client.id, dedupeKey, status: existing.status },
          data: { missingFields: missing, description },
        });
      } else {
        await tx.task.create({
          data: withSystemCreation({
            tenantId,
            clientId: client.id,
            title: 'Müvekkil iletişim bilgilerini tamamla',
            description,
            status: 'PENDING',
            priority: 'MEDIUM',
            taskCategory: 'OPERATIONAL_COMPLETENESS',
            dedupeKey,
            missingFields: missing,
            dueDate: due,
            escalationLevel: 'STAFF',
            nextFollowUpAt: due,
          }, TASK_HISTORY_PRODUCER_CLIENT_CONTACT),
        });
      }

      if (client.contactFollowUpStatus !== 'ACTIVE') {
        return tx.client.update({
          where: { id: client.id },
          data: { contactFollowUpStatus: 'ACTIVE', version: { increment: 1 } },
        });
      }
    });
  }

  /**
   * TEK SEFERLİK BAKIM: özellik canlıya inmeden ÖNCE oluşmuş, iletişim bilgisi eksik
   * müvekkiller için görev/rozet üretir (yeni kayıtlar sync'ten geçiyor; eskiler geçmedi).
   * - WAIVED'a DOKUNMAZ · ACTIVE zaten var · COMPLETED'ı yeniden aktive ETMEZ (şimdilik)
   * - Yalnız contactFollowUpStatus=null & eksik olanlara görev üretir (dedupeKey ile mükerrer yok)
   * Idempotent: tekrar çalıştırmak güvenli.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientController.backfillContactFollowUp() → POST /clients/backfill-contact-followup
   *
   * OWN-13 I02-R3 (owner D06/D07/D08, RATIFIED): `actor` ZORUNLU
   * (`ClientMutationActorContext`); yetki kararı artık controller'daki elle yazılmış
   * `role==='ADMIN'` kontrolü DEĞİL, `assertCanRunElevatedClientBulkOperation` (D04 ile AYNI
   * elevated eşiği) üzerinden servis sınırında verilir. Satır-bazlı devam KORUNUR (D07) —
   * tek bir görev senkronu başarısız olursa yalnız o satır `failed` sayılır, önceki
   * başarılar geri alınmaz. Başarılı satır audit üretir; no-op/hata üretmez (D08).
   */
  async backfillContactFollowUp(
    tenantId: string,
    actor: ClientMutationActorContext,
  ): Promise<{ scanned: number; createdOrUpdated: number; skippedWaived: number; alreadyActive: number; failed: number }> {
    await this.assertCanRunElevatedClientBulkOperation(tenantId, actor);

    const objectScope = await clientObjectScope(this.prisma, tenantId, actor?.userId);
    const clients = await this.prisma.client.findMany({
      where: { tenantId, isActive: true, AND: [objectScope] },
      select: { id: true, phone: true, email: true, contactFollowUpStatus: true },
    });

    let scanned = 0;
    let createdOrUpdated = 0;
    let skippedWaived = 0;
    let alreadyActive = 0;
    let failed = 0;

    for (const c of clients) {
      scanned++;
      const missing = computeMissingContactFields(c);
      if (missing.length === 0) continue; // tam → dokunma
      if (c.contactFollowUpStatus === 'WAIVED') { skippedWaived++; continue; }
      if (c.contactFollowUpStatus === 'ACTIVE') { alreadyActive++; continue; }
      if (c.contactFollowUpStatus === 'COMPLETED') continue; // şimdilik dokunma
      // status === null & eksik → görev üret + ACTIVE (dedupe'lu)
      const ok = await this.syncContactFollowUpTaskSafe(tenantId, {
        id: c.id,
        phone: c.phone,
        email: c.email,
        contactFollowUpStatus: null,
        backfillActorId: actor.userId,
      });
      if (!ok) { failed++; continue; }
      createdOrUpdated++;
      // D08: yalnız GERÇEKTEN başarılı satır audit üretir — PII YOK, yalnız alan ADLARI.
      await this.audit.log({
        tenantId,
        action: 'CLIENT_CONTACT_FOLLOWUP_BACKFILL',
        entityType: 'CLIENT',
        entityId: c.id,
        userId: actor.userId,
        metadata: { missingFields: missing },
      });
    }

    return { scanned, createdOrUpdated, skippedWaived, alreadyActive, failed };
  }

  // Müvekkil sil (soft delete)
  async remove(id: string, tenantId: string, actor?: AuditActor) {
    await assertClientObjectScope(this.prisma, tenantId, actor?.userId, id);
    const existing = await this.prisma.client.findFirst({ where: { id, tenantId } });
    if (!existing) throw new NotFoundException('Müvekkil bulunamadı');
    // Task 8A: lifecycle capability gate — transaction'dan ÖNCE (yetkisiz aktör hiçbir yazma yapmaz).
    await this.assertCanManageLifecycle(actor?.userId, tenantId);
    // C0-a: soft-delete + audit AYNI transaction (old snapshot delete ÖNCESİ alındı).
    return this.prisma.$transaction(async (tx) => {
      await assertClientObjectScope(tx, tenantId, actor?.userId, id);
      // P0.5: tenant-scoped soft-delete (updateMany {id,tenantId}).
      const { count } = await tx.client.updateMany({ where: { id, tenantId }, data: { isActive: false, version: { increment: 1 } } });
      if (count === 0) throw new NotFoundException('Müvekkil bulunamadı');
      await disableClientPortalAccessInTx(tx, this.audit, tenantId, id, actor?.userId, 'CLIENT_DEACTIVATION');
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_DELETE',
        entityType: 'CLIENT',
        entityId: id,
        userId: actor?.userId,
        metadata: { softDelete: true, oldSnapshot: buildClientRemoveSnapshot(existing) },
      });
      return { ...existing, isActive: false, hasPortalAccess: false };
    });
  }

  // Arama
  async search(tenantId: string, query: string, readScope?: Prisma.ClientWhereInput, actorUserId?: string) {
    const matches = searchSpellings(query)?.flatMap((value): Prisma.ClientWhereInput[] => [
      { name: { contains: value, mode: 'insensitive' } },
      { displayName: { contains: value, mode: 'insensitive' } },
      { firstName: { contains: value, mode: 'insensitive' } },
      { lastName: { contains: value, mode: 'insensitive' } },
      { companyName: { contains: value, mode: 'insensitive' } },
      { tckn: { contains: value } },
      { vkn: { contains: value } },
      { identityNo: { contains: value } },
      { email: { contains: value, mode: 'insensitive' } },
    ]);
    const clients = await this.prisma.client.findMany({
      where: {
        tenantId,
        isActive: true,
        ...(readScope && { AND: [readScope] }),
        ...(matches && { OR: matches }),
      },
      include: { contacts: true, powerOfAttorneys: { where: { isActive: true }, orderBy: { createdAt: 'desc' } } },
      orderBy: { name: 'asc' },
      take: 20,
    });
    // F06 R03 PR-6 (CL-R06): findAll ile aynı kural ve aynı yanıt biçimi (`_count.cases`).
    return withClientCaseCounts(this.prisma, tenantId, clients, await this.caseCountScope(tenantId, actorUserId));
  }
}

function compareTimelineItems(a: ClientTimelineItem, b: ClientTimelineItem): number {
  const byDate = new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime();
  if (byDate !== 0) return byDate;
  const bySource = a.source.localeCompare(b.source);
  if (bySource !== 0) return bySource;
  return b.id.localeCompare(a.id);
}

function isAfterCursor(item: ClientTimelineItem, cursor: ClientTimelineCursor): boolean {
  return compareTimelineItems(item, {
    id: cursor.id,
    source: cursor.source,
    occurredAt: cursor.occurredAt,
    eventType: '',
    title: '',
    summary: '',
    status: '',
  }) > 0;
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString();
}

function notificationTypeLabel(type?: string | null): string | null {
  const labels: Record<string, string> = {
    CLIENT_INFO: 'Client information',
    INTAKE_LINK: 'Intake link notification',
    MASRAF_ISTEK: 'Expense request',
    GENEL_BILGILENDIRME: 'Information',
    RAPOR: 'Report',
    HATIRLATMA: 'Reminder',
    TEST: 'Test notification',
    DIGER: 'Notification',
  };
  return type ? labels[type] ?? type : null;
}

function notificationChannelLabel(channel?: string | null): string {
  const labels: Record<string, string> = { EMAIL: 'Email', SMS: 'SMS', WHATSAPP: 'WhatsApp' };
  return channel ? labels[channel] ?? channel : 'Notification';
}

function notificationStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    PENDING: 'pending',
    SENT: 'sent',
    DELIVERED: 'delivered',
    FAILED: 'failed',
  };
  return labels[status] ?? status;
}

function deliveryStatusLabel(status: string): string {
  if (status === 'SENDING') return 'sending';
  if (status === 'SENT') return 'sent';
  if (status === 'FAILED') return 'failed';
  return 'pending';
}

function safeCount(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

function safeStringList(value: unknown): string | null {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).join(',') || null : null;
}

function intakeEventType(status: string): string {
  const map: Record<string, string> = {
    CLIENT_SUBMITTED: 'INTAKE_SUBMITTED',
    IN_REVIEW: 'INTAKE_CLAIMED',
    PARTIALLY_PROMOTED: 'INTAKE_PARTIALLY_PROMOTED',
    COMPLETED: 'INTAKE_COMPLETED',
    REJECTED: 'INTAKE_REJECTED',
  };
  return map[status] ?? 'INTAKE_UPDATED';
}

function intakeTitle(status: string): string {
  const map: Record<string, string> = {
    CLIENT_SUBMITTED: 'Intake submission received',
    IN_REVIEW: 'Intake review started',
    PARTIALLY_PROMOTED: 'Intake partially processed',
    COMPLETED: 'Intake completed',
    REJECTED: 'Intake rejected',
  };
  return map[status] ?? 'Intake updated';
}

function intakeSummary(status: string): string {
  const map: Record<string, string> = {
    CLIENT_SUBMITTED: 'Client submitted the canonical intake form.',
    IN_REVIEW: 'Intake submission entered review.',
    PARTIALLY_PROMOTED: 'Some intake fields were promoted to canonical records.',
    COMPLETED: 'Intake review completed.',
    REJECTED: 'Intake submission rejected.',
  };
  return map[status] ?? 'Intake lifecycle status changed.';
}

interface ClientActionCatalogClientState {
  id: string;
  phone?: string | null;
  email?: string | null;
  contactFollowUpStatus?: string | null;
  caseClients?: Array<{ caseId: string | null }> | null;
  powerOfAttorneys?: Array<{ id?: string | null; status?: string | null; isLimited?: boolean | null; validUntil?: Date | string | null }> | null;
}

type ClientPoaReminderDeliveryStatus =
  | 'none'
  | 'sent'
  | 'pending_fresh'
  | 'retry_available'
  | 'retry_waiting'
  | 'max_attempts';

interface ClientPoaReminderDeliveryState {
  status: ClientPoaReminderDeliveryStatus;
}

interface ClientPoaReminderDeliveryRow {
  status?: string | null;
  attempts?: number | null;
  reservedAt?: Date | string | null;
  nextRetryAt?: Date | string | null;
  sentAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

interface ClientTemplateNotificationFollowUpRow {
  id?: string | null;
  status?: string | null;
  caseId?: string | null;
  updatedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

interface ClientDocumentRequestFollowUpRow extends ClientTemplateNotificationFollowUpRow {
  sentAt?: Date | string | null;
}

interface ClientActionCatalogContext {
  actorRole: ClientActionRole;
  client: ClientActionCatalogClientState;
  poaReminderDelivery: ClientPoaReminderDeliveryState;
  templateNotificationAction: { enabled: boolean; requiredState: string; disabledReason?: string };
  documentRequestAction: { enabled: boolean; requiredState: string; disabledReason?: string };
}

const CLIENT_ACTION_ROLE_RANK: Record<ClientActionRole, number> = {
  VIEWER: 0,
  USER: 1,
  ADMIN: 2,
};

function normalizeClientActionRole(rawRole?: string | null): ClientActionRole {
  const role = String(rawRole ?? 'USER').toUpperCase();
  if (role === 'ADMIN' || role === 'USER' || role === 'VIEWER') return role;
  return 'USER';
}

function buildClientActionCatalog(context: ClientActionCatalogContext): ClientActionCatalogItem[] {
  const clientId = context.client.id;
  const target = { clientId };
  const relatedCaseIds = (context.client.caseClients ?? [])
    .map((caseClient) => caseClient.caseId)
    .filter((caseId): caseId is string => !!caseId);
  const hasRelatedCase = relatedCaseIds.length > 0;
  const singleRelatedCaseId = relatedCaseIds.length === 1 ? relatedCaseIds[0] : undefined;
  const intakeCreateEnabled = !!singleRelatedCaseId;
  const intakeCreateDisabledReason = intakeCreateEnabled
    ? undefined
    : hasRelatedCase
      ? 'Intake bağlantısı oluşturmadan önce bağlı bir dosya seçin.'
      : 'Bu müvekkile bağlı dosya henüz yok.';
  const missingContactFields = computeMissingContactFields(context.client);
  const poaReminderBaseEnabled = hasPoaReminderEligiblePowerOfAttorney(context.client.powerOfAttorneys);
  const poaReminderAction = buildPoaReminderActionAvailability(poaReminderBaseEnabled, context.poaReminderDelivery);
  const templateNotificationAction = context.templateNotificationAction;
  const documentCaseReady = !!singleRelatedCaseId;
  const documentRequestAction = documentCaseReady
    ? context.documentRequestAction
    : {
        enabled: false,
        requiredState: hasRelatedCase ? 'DOCUMENT_REQUEST_CASE_SELECTION_REQUIRED' : 'RELATED_CASE_EMPTY',
        disabledReason: hasRelatedCase
          ? 'Belge talebi göndermeden önce bağlı bir dosya seçin.'
          : 'Bu müvekkile bağlı dosya henüz yok.',
      };
  const contactState = context.client.contactFollowUpStatus === 'WAIVED'
    ? 'CONTACT_FOLLOW_UP_WAIVED'
    : missingContactFields.length > 0
      ? 'CONTACT_INFO_MISSING'
      : 'CONTACT_INFO_COMPLETE';

  const candidates: ClientActionCatalogItem[] = [
    {
      key: 'contact.update_missing_info',
      label: 'İletişim bilgilerini güncelle',
      description: 'Müvekkil kimlik ve iletişim bilgileri ekranını açar.',
      category: 'contact',
      enabled: true,
      visibility: 'visible',
      dangerLevel: 'low',
      requiredRole: 'USER',
      requiredState: contactState,
      target,
      href: `/clients/${clientId}`,
      order: 10,
    },
    {
      key: 'case.open_related',
      label: 'Bağlı dosyaları aç',
      description: 'Bu müvekkilin dosyalar sekmesini açar.',
      category: 'case',
      enabled: hasRelatedCase,
      disabledReason: hasRelatedCase ? undefined : 'Bu müvekkile bağlı dosya henüz yok.',
      visibility: 'visible',
      dangerLevel: 'low',
      requiredRole: 'VIEWER',
      requiredState: hasRelatedCase ? 'RELATED_CASE_AVAILABLE' : 'RELATED_CASE_EMPTY',
      target,
      href: hasRelatedCase ? `/clients/${clientId}` : undefined,
      order: 20,
    },
    {
      key: 'activity.view_timeline',
      label: 'Aktivite zaman çizelgesini görüntüle',
      description: 'Güvenli müvekkil aktivite zaman çizelgesini açar.',
      category: 'activity',
      enabled: true,
      visibility: 'visible',
      dangerLevel: 'low',
      requiredRole: 'VIEWER',
      requiredState: 'TIMELINE_READ_AVAILABLE',
      target,
      href: `/clients/${clientId}`,
      order: 30,
    },
    {
      key: 'intake.link.create',
      label: 'Intake bağlantısı oluştur',
      description: 'Seçili bağlı dosya için müvekkil intake bağlantısı oluşturur.',
      category: 'intake',
      enabled: intakeCreateEnabled,
      disabledReason: intakeCreateDisabledReason,
      visibility: 'visible',
      dangerLevel: 'medium',
      requiredRole: 'USER',
      requiredState: intakeCreateEnabled
        ? 'INTAKE_CREATE_AVAILABLE'
        : hasRelatedCase
          ? 'INTAKE_CASE_SELECTION_REQUIRED'
          : 'RELATED_CASE_EMPTY',
      target: singleRelatedCaseId ? { ...target, caseId: singleRelatedCaseId } : target,
      order: 40,
    },
    {
      key: 'intake.link.send',
      label: 'Intake bağlantısı gönder',
      description: 'Gelecekteki typed komut; gerçek gönderim V1 katalog kapsamı dışındadır.',
      category: 'intake',
      enabled: false,
      disabledReason: 'Intake bağlantısı gönderimi dispatch ve idempotency sözleşmelerini gerektirir.',
      visibility: 'visible',
      dangerLevel: 'medium',
      requiredRole: 'USER',
      requiredState: 'INTAKE_DISPATCH_CONTRACT_READY',
      target,
      order: 50,
    },
    {
      key: 'poa.reminder.send',
      label: 'Vekâlet hatırlatması gönder',
      description: 'Süresi yaklaşan aktif vekâletler için dedupe-uyumlu dahili vekâlet hatırlatması gönderir.',
      category: 'poa',
      enabled: poaReminderAction.enabled,
      disabledReason: poaReminderAction.disabledReason,
      visibility: 'visible',
      dangerLevel: 'medium',
      requiredRole: 'USER',
      requiredState: poaReminderAction.requiredState,
      target,
      order: 60,
    },
    {
      key: 'notification.template.send',
      label: 'Şablon bildirimi gönder',
      description: 'Gelecekteki typed komut; V1 katalog bildirim oluşturmaz veya göndermez.',
      category: 'notification',
      enabled: templateNotificationAction.enabled,
      disabledReason: templateNotificationAction.disabledReason,
      visibility: 'visible',
      dangerLevel: 'medium',
      requiredRole: 'USER',
      requiredState: templateNotificationAction.requiredState,
      target: singleRelatedCaseId ? { ...target, caseId: singleRelatedCaseId } : target,
      order: 70,
    },
    {
      key: 'document.request.send',
      label: 'Belge talebi gönder',
      description: 'V1 allowlist ile idempotent müvekkil belge talebi gönderir.',
      category: 'document',
      enabled: documentRequestAction.enabled,
      disabledReason: documentRequestAction.disabledReason,
      visibility: 'visible',
      dangerLevel: 'medium',
      requiredRole: 'USER',
      requiredState: documentRequestAction.requiredState,
      target: singleRelatedCaseId ? { ...target, caseId: singleRelatedCaseId } : target,
      order: 80,
    },
  ];

  return candidates
    .map((item) => applyClientActionPolicy(item, context.actorRole))
    .filter((item): item is ClientActionCatalogItem => item !== null)
    .sort((a, b) => a.order - b.order);
}

function currentPoaReminderCandidateIds(
  poas?: Array<{ id?: string | null; status?: string | null; isLimited?: boolean | null; validUntil?: Date | string | null }> | null,
  now: Date = new Date(),
): string[] {
  const until = new Date(now);
  until.setDate(until.getDate() + 30);
  return (poas ?? [])
    .filter((poa) => {
      if (!poa.id || String(poa.status ?? '').toUpperCase() !== 'ACTIVE') return false;
      if (poa.isLimited !== true || !poa.validUntil) return false;
      const validUntil = new Date(poa.validUntil);
      if (Number.isNaN(validUntil.getTime())) return false;
      return validUntil >= now && validUntil <= until;
    })
    .map((poa) => poa.id!);
}

function hasPoaReminderEligiblePowerOfAttorney(
  poas?: Array<{ id?: string | null; status?: string | null; isLimited?: boolean | null; validUntil?: Date | string | null }> | null,
  now: Date = new Date(),
): boolean {
  return currentPoaReminderCandidateIds(poas, now).length > 0;
}

function buildPoaReminderDeliveryState(
  rows: ClientPoaReminderDeliveryRow[],
  now: Date = new Date(),
): ClientPoaReminderDeliveryState {
  const staleCutoff = new Date(now.getTime() - CLIENT_POA_DELIVERY_LOCK_TIMEOUT_MS);
  const normalized = rows.map((row) => ({
    ...row,
    status: String(row.status ?? '').toUpperCase(),
    attempts: Number(row.attempts ?? 0),
    reservedAt: toDateOrNull(row.reservedAt),
    nextRetryAt: toDateOrNull(row.nextRetryAt),
  }));

  if (normalized.some((row) => row.status === 'PENDING' && !!row.reservedAt && row.reservedAt >= staleCutoff)) {
    return { status: 'pending_fresh' };
  }
  if (normalized.some((row) => row.status === 'PENDING' && (!row.reservedAt || row.reservedAt < staleCutoff))) {
    return { status: 'retry_available' };
  }
  if (normalized.some((row) => row.status === 'FAILED' && row.attempts < CLIENT_POA_DELIVERY_MAX_ATTEMPTS && (!row.nextRetryAt || row.nextRetryAt <= now))) {
    return { status: 'retry_available' };
  }
  if (normalized.some((row) => row.status === 'FAILED' && row.attempts >= CLIENT_POA_DELIVERY_MAX_ATTEMPTS)) {
    return { status: 'max_attempts' };
  }
  if (normalized.some((row) => row.status === 'FAILED')) {
    return { status: 'retry_waiting' };
  }
  if (normalized.some((row) => row.status === 'SENT')) {
    return { status: 'sent' };
  }
  return { status: 'none' };
}

function buildPoaReminderActionAvailability(
  hasEligiblePoa: boolean,
  delivery: ClientPoaReminderDeliveryState,
): { enabled: boolean; requiredState: string; disabledReason?: string } {
  if (!hasEligiblePoa) {
    return {
      enabled: false,
      requiredState: 'POA_REMINDER_NOT_ELIGIBLE',
      disabledReason: 'Vekâlet hatırlatması yalnız 30 gün içinde süresi dolacak aktif sınırlı vekâletler için kullanılabilir.',
    };
  }

  if (delivery.status === 'pending_fresh') {
    return {
      enabled: false,
      requiredState: 'POA_REMINDER_DELIVERY_PENDING',
      disabledReason: 'Mevcut bitiş penceresi için bekleyen bir vekâlet hatırlatma teslimi zaten var.',
    };
  }
  if (delivery.status === 'sent') {
    return {
      enabled: false,
      requiredState: 'POA_REMINDER_SENT_CURRENT_WINDOW',
      disabledReason: 'Mevcut bitiş penceresi için vekâlet hatırlatması zaten gönderildi; yenileme hâlâ gerekli.',
    };
  }
  if (delivery.status === 'retry_waiting') {
    return {
      enabled: false,
      requiredState: 'POA_REMINDER_RETRY_WAITING',
      disabledReason: 'Vekâlet hatırlatma teslimi başarısız oldu ve yeniden deneme zamanı henüz gelmedi.',
    };
  }
  if (delivery.status === 'max_attempts') {
    return {
      enabled: false,
      requiredState: 'POA_REMINDER_MAX_ATTEMPTS_REACHED',
      disabledReason: 'Vekâlet hatırlatma teslimi yeniden deneme sınırına ulaştı ve operasyonel müdahale gerektiriyor.',
    };
  }
  if (delivery.status === 'retry_available') {
    return { enabled: true, requiredState: 'POA_REMINDER_RETRY_AVAILABLE' };
  }

  return { enabled: true, requiredState: 'POA_EXPIRING_ACTIVE' };
}

function poaReminderCommandStatus(result: PoaExpiryDeliveryRunResult): ClientPoaReminderSendStatus {
  if (result.sent > 0 && result.failed === 0) return 'sent';
  if (result.sent > 0 && result.failed > 0) return 'partial';
  if (result.sent === 0 && result.failed > 0) return 'failed';
  return 'skipped';
}


const CLIENT_DOCUMENT_REQUEST_LABELS: Record<ClientDocumentRequestCode, string> = {
  GENEL_BELGE: 'Genel belge',
  DOSYA_EVRAKI: 'Dosya evraki',
};

function normalizeDocumentRequestCodes(rawCodes: readonly ClientDocumentRequestCode[] | undefined): ClientDocumentRequestCode[] {
  if (!Array.isArray(rawCodes) || rawCodes.length === 0) throw new BadRequestException('documentCodes must contain at least one V1 document request code.');
  const codes: ClientDocumentRequestCode[] = [];
  for (const raw of rawCodes) {
    if (!CLIENT_DOCUMENT_REQUEST_CODES.includes(raw as ClientDocumentRequestCode)) throw new BadRequestException('Unsupported document request code.');
    if (!codes.includes(raw as ClientDocumentRequestCode)) codes.push(raw as ClientDocumentRequestCode);
  }
  return codes;
}

function sameDocumentRequestCodes(left: readonly string[] | null | undefined, right: readonly ClientDocumentRequestCode[]): boolean {
  return JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...right].sort());
}

function buildDocumentRequestTokens(
  client: { name?: string | null; firstName?: string | null; lastName?: string | null },
  relatedCase: { fileNumber?: string | null; executionFileNumber?: string | null; executionOffice?: { name?: string | null } | null } | null,
  documentCodes: ClientDocumentRequestCode[],
): Record<string, string> {
  const clientName = client.name || [client.firstName, client.lastName].filter(Boolean).join(' ') || 'M\u00fcvekkil';
  return {
    clientName,
    caseFileNumber: relatedCase?.fileNumber ?? '',
    executionFileNumber: relatedCase?.executionFileNumber ?? '',
    executionOfficeName: relatedCase?.executionOffice?.name ?? '',
    requestedDocumentCodes: documentCodes.join(','),
    requestedDocumentLabels: documentCodes.map((code) => CLIENT_DOCUMENT_REQUEST_LABELS[code]).join(', '),
  };
}

function documentRequestResultStatus(artifactStatus: string, dispatchStatus?: DispatchResult['status']): ClientDocumentRequestSendStatus {
  if (dispatchStatus === 'skipped') return 'skipped';
  return artifactStatus === 'FAILED' ? 'failed' : 'sent';
}

function buildDocumentRequestCommandResult(
  clientId: string,
  caseId: string,
  documentCodes: ClientDocumentRequestCode[],
  artifactStatus: string,
  documentRequestId: string,
  notificationId?: string,
  dispatchStatus?: DispatchResult['status'],
): ClientDocumentRequestSendResult {
  return {
    clientId,
    caseId,
    documentCodes,
    status: documentRequestResultStatus(artifactStatus, dispatchStatus),
    documentRequestId,
    ...(notificationId ? { notificationId } : {}),
  };
}
function templateNotificationType(templateCode: ClientTemplateNotificationCode): string {
  if (templateCode === 'DOSYA_DURUMU') return 'DOSYA_DURUMU';
  return 'GENEL_BILGILENDIRME';
}

function buildTemplateNotificationCommandResult(
  clientId: string,
  caseId: string | null,
  templateCode: ClientTemplateNotificationCode,
  dispatch: DispatchResult,
): ClientTemplateNotificationSendResult {
  return {
    clientId,
    caseId,
    templateCode,
    status: dispatch.status,
    ...(dispatch.notificationId ? { notificationId: dispatch.notificationId } : {}),
  };
}
function applyClientActionPolicy(item: ClientActionCatalogItem, actorRole: ClientActionRole): ClientActionCatalogItem | null {
  if (item.visibility !== 'visible') return null;
  const requiredRole = normalizeClientActionRole(item.requiredRole);
  if (CLIENT_ACTION_ROLE_RANK[actorRole] < CLIENT_ACTION_ROLE_RANK[requiredRole]) return null;

  if (item.enabled) {
    const { disabledReason, ...enabledItem } = item;
    return enabledItem;
  }

  return {
    ...item,
    disabledReason: item.disabledReason?.trim() || 'Action is disabled by current client workspace policy.',
    href: undefined,
  };
}
function buildClientOperatingSnapshot(
  clientId: string,
  client: { phone?: string | null; email?: string | null; contactFollowUpStatus?: string | null },
  poas: Array<{ id?: string | null; status?: string | null; isLimited?: boolean | null; validUntil?: Date | string | null }>,
  poaReminderDelivery: ClientPoaReminderDeliveryState,
  latestSubmission: any | null,
  latestLink: any | null,
  latestNotification: any | null,
  latestTemplateNotification: ClientTemplateNotificationFollowUpRow | null,
  latestDocumentRequest: ClientDocumentRequestFollowUpRow | null,
  latestDeliveryIssue: any | null,
  openTasks: Array<{ dueDate?: Date | string | null; escalationLevel?: string | null; nextFollowUpAt?: Date | string | null }>,
): ClientOperatingSnapshot {
  const now = new Date();
  const target = { clientId };
  const signals: ClientOperatingSignal[] = [];
  const missingContactFields = computeMissingContactFields(client);
  const overdueTasks = openTasks.filter((task) => isPastDate(task.dueDate, now));
  const nextFollowUpAt = earliestDate(openTasks.map((task) => task.nextFollowUpAt ?? task.dueDate));
  const escalationLevel = openTasks.find((task) => task.escalationLevel)?.escalationLevel ?? null;
  const contactStatus = client.contactFollowUpStatus === 'WAIVED'
    ? 'waived'
    : missingContactFields.length > 0
      ? 'missing'
      : 'complete';

  if (contactStatus === 'missing') {
    signals.push({
      key: 'contact.missing_info',
      label: 'Contact information is incomplete',
      description: `Missing contact fields: ${missingContactFields.join(', ')}`,
      severity: 'warning',
      actionKey: 'contact.update_missing_info',
      target,
    });
  }
  if (overdueTasks.length > 0) {
    signals.push({
      key: 'contact.follow_up_overdue',
      label: 'Contact follow-up is overdue',
      description: 'At least one operational completeness task is past due.',
      severity: 'critical',
      actionKey: 'contact.update_missing_info',
      target,
    });
  }

  const { active: activePoas, nearestValidUntil, expiring: poaExpiring } = activePoaWindow(poas, now);
  const poaStatus = activePoas.length === 0
    ? poas.length > 0
      ? 'expired_or_inactive'
      : 'missing'
    : poaExpiring
      ? 'expiring'
      : 'active';

  if (poaStatus === 'missing' || poaStatus === 'expired_or_inactive') {
    signals.push({
      key: 'poa.missing_or_inactive',
      label: 'Active POA is missing',
      description: 'No active power of attorney is available for this client.',
      severity: 'warning',
      actionKey: 'poa.reminder.send',
      target,
    });
  } else if (poaStatus === 'expiring') {
    signals.push({
      key: 'poa.expiring',
      label: 'POA is expiring soon',
      description: 'The nearest active power of attorney expires within 30 days.',
      severity: 'warning',
      actionKey: 'poa.reminder.send',
      target,
    });

    const followUpSignal = buildPoaReminderFollowUpSignal(poaReminderDelivery, target);
    if (followUpSignal) signals.push(followUpSignal);
  }

  const intakeStatus = computeIntakeStatus(latestSubmission, latestLink, now);
  if (intakeStatus === 'submitted' || intakeStatus === 'in_review') {
    signals.push({
      key: 'intake.pending_review',
      label: 'Intake needs review',
      description: 'Latest intake submission is not completed yet.',
      severity: 'warning',
      target: { clientId, caseId: latestSubmission?.caseId ?? null },
    });
  }

  const deliveryIssueStatus = String(latestDeliveryIssue?.status ?? '').toUpperCase();
  if (deliveryIssueStatus === 'FAILED') {
    signals.push({
      key: 'intake.delivery_failed',
      label: 'Intake link delivery failed',
      description: 'Latest intake link delivery failed and needs manual attention.',
      severity: 'warning',
      actionKey: 'intake.link.create',
      target: { clientId, caseId: latestDeliveryIssue?.caseId ?? null },
    });
  } else if (deliveryIssueStatus === 'PENDING' || deliveryIssueStatus === 'SENDING') {
    signals.push({
      key: 'intake.delivery_stuck',
      label: 'Intake link delivery is stuck',
      description: 'Latest intake link delivery is not finalized after the safe processing window.',
      severity: 'warning',
      actionKey: 'intake.link.create',
      target: { clientId, caseId: latestDeliveryIssue?.caseId ?? null },
    });
  }

  const notificationStatus = computeNotificationStatus(latestNotification);
  const templateFollowUpSignal = buildTemplateNotificationFollowUpSignal(latestTemplateNotification, target, now);
  if (templateFollowUpSignal) signals.push(templateFollowUpSignal);

  const documentFollowUpSignal = buildDocumentRequestFollowUpSignal(latestDocumentRequest, target, now);
  if (documentFollowUpSignal) signals.push(documentFollowUpSignal);

  if (notificationStatus === 'failed' && latestNotification?.id !== latestTemplateNotification?.id) {
    signals.push({
      key: 'notification.failed',
      label: 'Latest notification failed',
      description: 'The latest client notification has failed status.',
      severity: 'warning',
      actionKey: 'notification.template.send',
      target: { clientId, caseId: latestNotification?.caseId ?? null },
    });
  }

  const riskLevel = signals.some((signal) => signal.severity === 'critical')
    ? 'high'
    : signals.some((signal) => signal.severity === 'warning')
      ? 'medium'
      : 'low';
  const health = riskLevel === 'high' ? 'blocked' : riskLevel === 'medium' ? 'attention' : 'healthy';

  return {
    clientId,
    health,
    riskLevel,
    contact: {
      status: contactStatus,
      missingFields: contactStatus === 'missing' ? missingContactFields : [],
      followUpStatus: client.contactFollowUpStatus ?? null,
      openTaskCount: openTasks.length,
      overdueTaskCount: overdueTasks.length,
      nextFollowUpAt,
      escalationLevel,
    },
    poa: {
      status: poaStatus,
      activeCount: activePoas.length,
      nearestValidUntil,
    },
    intake: {
      status: intakeStatus,
      latestSubmission: latestSubmission
        ? {
            id: latestSubmission.id,
            status: latestSubmission.status,
            caseId: latestSubmission.caseId ?? null,
            occurredAt: toIso(latestSubmission.reviewedAt ?? latestSubmission.claimedAt ?? latestSubmission.submittedAt ?? latestSubmission.createdAt),
          }
        : null,
      latestLink: latestLink
        ? {
            id: latestLink.id,
            status: latestLink.status,
            caseId: latestLink.caseId ?? null,
            expiresAt: toIsoOrNull(latestLink.expiresAt),
          }
        : null,
    },
    notification: {
      status: notificationStatus,
      latest: latestNotification
        ? {
            id: latestNotification.id,
            status: latestNotification.status,
            type: latestNotification.type ?? null,
            channel: latestNotification.channel ?? null,
            caseId: latestNotification.caseId ?? null,
            occurredAt: toIso(latestNotification.deliveredAt ?? latestNotification.sentAt ?? latestNotification.createdAt),
          }
        : null,
    },
    signals,
  };
}

function buildPoaReminderFollowUpSignal(
  delivery: ClientPoaReminderDeliveryState,
  target: { clientId: string },
): ClientOperatingSignal | null {
  if (delivery.status === 'sent') {
    return {
      key: 'poa.reminder_sent',
      label: 'POA reminder was sent',
      description: 'A POA reminder was sent for the current expiry window; renewal is still needed.',
      severity: 'info',
      actionKey: 'poa.reminder.send',
      target,
    };
  }
  if (delivery.status === 'pending_fresh') {
    return {
      key: 'poa.reminder_delivery_pending',
      label: 'POA reminder delivery is pending',
      description: 'A POA reminder delivery is already pending for the current expiry window.',
      severity: 'info',
      actionKey: 'poa.reminder.send',
      target,
    };
  }
  if (delivery.status === 'retry_waiting' || delivery.status === 'max_attempts') {
    return {
      key: 'poa.reminder_delivery_failed',
      label: 'POA reminder delivery needs attention',
      description: delivery.status === 'max_attempts'
        ? 'Vekâlet hatırlatma teslimi yeniden deneme sınırına ulaştı ve operasyonel müdahale gerektiriyor.'
        : 'Vekâlet hatırlatma teslimi başarısız oldu ve yeniden deneme zamanı henüz gelmedi.',
      severity: 'warning',
      actionKey: 'poa.reminder.send',
      target,
    };
  }
  return null;
}

function buildTemplateNotificationFollowUpSignal(
  notification: ClientTemplateNotificationFollowUpRow | null,
  target: { clientId: string },
  now: Date,
): ClientOperatingSignal | null {
  const status = String(notification?.status ?? '').toUpperCase();
  if (!notification || !status) return null;
  const signalTarget = { ...target, caseId: notification.caseId ?? null };

  if (status === 'SENT' || status === 'DELIVERED') {
    return {
      key: 'notification.template_sent',
      label: 'Template notification was sent',
      description: 'The latest workspace template notification was sent; additional sends still require a fresh request.',
      severity: 'info',
      actionKey: 'notification.template.send',
      target: signalTarget,
    };
  }
  if (status === 'PENDING') {
    const fresh = isFreshFollowUp(notification, now);
    return {
      key: 'notification.template_pending',
      label: fresh ? 'Template notification delivery is pending' : 'Template notification delivery is not finalized',
      description: fresh
        ? 'Bu müvekkil için bekleyen bir şablon bildirimi teslimi zaten var.'
        : 'The latest template notification delivery is still pending after the safe processing window.',
      severity: fresh ? 'info' : 'warning',
      actionKey: 'notification.template.send',
      target: signalTarget,
    };
  }
  if (status === 'FAILED') {
    return {
      key: 'notification.template_failed',
      label: 'Template notification delivery failed',
      description: 'The latest template notification delivery failed and can be retried with a fresh request.',
      severity: 'warning',
      actionKey: 'notification.template.send',
      target: signalTarget,
    };
  }
  return null;
}

function buildDocumentRequestFollowUpSignal(
  request: ClientDocumentRequestFollowUpRow | null,
  target: { clientId: string },
  now: Date,
): ClientOperatingSignal | null {
  const status = String(request?.status ?? '').toUpperCase();
  if (!request || !status) return null;
  const signalTarget = { ...target, caseId: request.caseId ?? null };

  if (status === 'SENT') {
    return {
      key: 'document.request_sent',
      label: 'Document request was sent',
      description: 'A document request was sent; document fulfillment may still be needed.',
      severity: 'info',
      actionKey: 'document.request.send',
      target: signalTarget,
    };
  }
  if (status === 'PENDING' || status === 'SENDING') {
    const fresh = isFreshFollowUp(request, now);
    return {
      key: fresh ? 'document.request_pending' : 'document.request_stuck',
      label: fresh ? 'Document request delivery is pending' : 'Document request delivery is not finalized',
      description: fresh
        ? 'Bu müvekkil ve dosya için bekleyen bir belge talebi teslimi zaten var.'
        : 'The latest document request delivery is still pending after the safe processing window.',
      severity: fresh ? 'info' : 'warning',
      actionKey: 'document.request.send',
      target: signalTarget,
    };
  }
  if (status === 'FAILED') {
    return {
      key: 'document.request_failed',
      label: 'Document request delivery failed',
      description: 'The latest document request delivery failed and can be retried with a fresh request.',
      severity: 'warning',
      actionKey: 'document.request.send',
      target: signalTarget,
    };
  }
  return null;
}

function isFreshFollowUp(row: { updatedAt?: Date | string | null; createdAt?: Date | string | null }, now: Date): boolean {
  const updatedAt = toDateOrNull(row.updatedAt ?? row.createdAt);
  return !!updatedAt && now.getTime() - updatedAt.getTime() <= CLIENT_FOLLOW_UP_FRESH_MS;
}

/**
 * F08 R03 PR-6 (§3.14): "aktif link" yalnız müvekkilin bugün gerçekten kullanabileceği bağlantıdır.
 * Kayıt durumu ACTIVE olsa da süresi dolmuş ya da kullanım hakkı tükenmiş bağlantı aktif sayılmaz
 * (herkese açık form bu ikisini zaten reddeder).
 *
 * @remarks Çağrıldığı yerler: buildClientOperatingSnapshot().
 */
export function computeIntakeStatus(latestSubmission: any | null, latestLink: any | null, now: Date = new Date()): ClientOperatingSnapshot['intake']['status'] {
  if (latestSubmission) {
    const status = String(latestSubmission.status ?? '').toUpperCase();
    if (status === 'CLIENT_SUBMITTED') return 'submitted';
    if (status === 'IN_REVIEW' || status === 'PARTIALLY_PROMOTED') return 'in_review';
    if (status === 'COMPLETED') return 'completed';
    if (status === 'REJECTED') return 'rejected';
  }
  if (String(latestLink?.status ?? '').toUpperCase() === 'ACTIVE') {
    const expired = !!latestLink.expiresAt && new Date(latestLink.expiresAt).getTime() <= now.getTime();
    const exhausted = typeof latestLink.useCount === 'number' && typeof latestLink.maxUses === 'number'
      && latestLink.useCount >= latestLink.maxUses;
    if (!expired && !exhausted) return 'link_active';
  }
  return 'none';
}

function computeNotificationStatus(latestNotification: any | null): ClientOperatingSnapshot['notification']['status'] {
  if (!latestNotification) return 'none';
  const status = String(latestNotification.status ?? '').toUpperCase();
  if (status === 'FAILED') return 'failed';
  if (status === 'PENDING') return 'pending';
  return 'healthy';
}

function earliestDate(values: Array<Date | string | null | undefined>): string | null {
  const dates = values
    .filter((value): value is Date | string => !!value)
    .map((value) => new Date(value))
    .filter((value) => !Number.isNaN(value.getTime()))
    .sort((a, b) => a.getTime() - b.getTime());
  return dates[0] ? dates[0].toISOString() : null;
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isPastDate(value: Date | string | null | undefined, now: Date): boolean {
  if (!value) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.getTime() < now.getTime();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  return value ? toIso(value) : null;
}
