import { apiClient } from './client';

/**
 * X1 office workspace'in PRE01 curated read contract'i.
 *
 * Bu katman Prisma entity'lerini response modeli yapmaz. Office read projeksiyonlarını
 * ve mevcut bounded lifecycle komutlarını tüketir; tenant ve actor scope'u JWT üzerinden
 * backend tarafında uygulanır. Approval request kimliği yalnız command binding girdisidir,
 * office response/UI projeksiyonuna eklenmez.
 */
export const OFFICE_DISCLOSURE_STATUSES = [
  'DRAFT',
  'OFFICE_APPROVAL_PENDING',
  'OFFICE_APPROVED',
  'CONTENT_APPROVAL_PENDING',
  'CONTENT_APPROVED',
  'SEND_PENDING',
  'SEND_FAILED',
  'PUBLISHED',
  'CANCELLED',
  'SUPERSEDED',
  'REVERSED',
] as const;

export type OfficeDisclosureStatus = (typeof OFFICE_DISCLOSURE_STATUSES)[number];

export interface OfficeDisclosureActionCapabilities {
  readonly canRequestOfficeApproval: boolean;
  readonly canCompleteOfficeApproval: boolean;
  readonly canRequestContentApproval: boolean;
  readonly canCompleteContentApproval: boolean;
  /** PR-1.3 — tüketilmiş onay kararını bildirime uygulama komutu. */
  readonly canReconcileConsumedApproval: boolean;
  readonly canPublish: boolean;
  readonly canRetryPublication: boolean;
  readonly canReverse: boolean;
  readonly canSupersede: boolean;
  readonly canCreateCorrection?: boolean;
  /** F09 R03 PR-3 — gönderimi başlamamış bildirimin gerekçeli iptali (görünürlük; nihai kapı sunucuda). */
  readonly canCancel?: boolean;
  /** F09 R03 PR-3 — iptal / geri alma sonrası aynı tahsilat için yeni bildirim taslağı (görünürlük). */
  readonly canPrepareNew?: boolean;
}

export interface OfficeDisclosureRecipientSelection {
  readonly surface: 'OFFICE_RECIPIENT_SELECTION';
  readonly options: readonly { readonly email: string; readonly label: string }[];
  readonly selectedRecipient: { readonly email: string } | null;
}

export interface OfficeDisclosureSummary {
  readonly disclosureId: string;
  readonly versionId: string;
  readonly version: number;
  readonly status: OfficeDisclosureStatus;
  readonly clientName: string;
  /** Etiket: "Büro dosya no"; canonical kaynak yalnız Case.fileNumber. */
  readonly officeFileNumber: string;
  readonly currency: string;
  readonly totalCollected: string;
  readonly clientNetAmount: string;
  readonly updatedAt: string;
  readonly publishedAt: string | null;
  readonly isCurrentEffective: boolean;
  readonly actions: OfficeDisclosureActionCapabilities;
  /** F09 K1 — `CANCELLED` sürüm iptal edilmedi, gönderimi kapatıldı. Yalnız doğruyken bulunur. */
  readonly sendClosed?: true;
}

export const OFFICE_DISCLOSURE_SEND_CLOSURE_STATES = ['AVAILABLE', 'SEND_IN_PROGRESS', 'PROVIDER_ACCEPTED', 'CLOSED'] as const;

/** F09 K1 / K2 — gönderimin kapatılma durumu; yalnız büro detayında. */
export interface OfficeDisclosureSendClosure {
  readonly state: (typeof OFFICE_DISCLOSURE_SEND_CLOSURE_STATES)[number];
  /** Görünürlük bayrağı; nihai kapı sunucudadır. */
  readonly canClose: boolean;
  /** `SEND_IN_PROGRESS` durumunda kapatmanın mümkün olacağı an. */
  readonly availableAt: string | null;
  /** Yalnız kesin reddi kanıtlı gönderimde `false`. */
  readonly mayHaveReachedClient: boolean;
}

export interface OfficeDisclosureListSurface {
  readonly surface: 'OFFICE_LIST';
  readonly items: readonly OfficeDisclosureSummary[];
}

export interface OfficeDisclosureLine {
  readonly type: string;
  readonly amount: string;
}

export interface OfficeDisclosureDetail extends OfficeDisclosureSummary {
  readonly lines: readonly OfficeDisclosureLine[];
  readonly approval: {
    readonly officeRequestedAt: string | null;
    readonly officeApprovedAt: string | null;
    readonly contentApprovedAt: string | null;
  };
  readonly delivery: {
    readonly state: 'NOT_REQUESTED' | 'PENDING' | 'FAILED_RETRY_AVAILABLE' | 'RECONCILIATION_REQUIRED' | 'PROVIDER_ACCEPTED' | 'PUBLISHED' | 'SEND_CLOSED';
    readonly sendRequestedAt: string | null;
    readonly providerAcceptedAt: string | null;
    readonly publishedAt: string | null;
  };
  readonly supersedesVersionId: string | null;
  readonly supersededByVersionId: string | null;
  readonly correctionReason: string | null;
  readonly reversedAt: string | null;
  readonly cancelledAt: string | null;
  /**
   * Sürümün dayandığı tahsilat / dağıtım kaydının OKUMA ANINDAKİ hâli (sunucuda türetilir, kalıcı değildir).
   * `CHANGED`: kaynak artık bu sürümü taşımıyor. Kapanmış sürümlerde `null`; alanı göndermeyen eski yanıtlarda yok.
   */
  readonly sourceStatus?: 'CURRENT' | 'CHANGED' | null;
  /** Müvekkil pasif olduğu için bu açık sürüm gönderilemez / yayımlanamaz; yalnız doğruyken bulunur. */
  readonly clientInactive?: true;
  /** Onaylar ayrı kişilerden gelmediği için bu sürüm gönderilemez; yalnız doğruyken bulunur, eski sunucuda alan yoktur. */
  readonly samePersonApproval?: true;
  /** Taraflardan birinin kişi kimliği kanıtsız olduğu için bu sürüm gönderilemez; yalnız doğruyken bulunur, eski sunucuda alan yoktur. */
  readonly approvalIdentityUnproven?: true;
  /** Soru 51 (B): ikinci mali yetkili yok ya da onayı verenin mali yetkisi artık yok; sürüm onaylanamaz / gönderilemez. Kişi bilgisi taşımaz. */
  readonly financeAuthorityBlock?: 'SECOND_APPROVER_MISSING' | 'APPROVAL_SUPERSEDED';
  /** S34 (A): iki onaydan hiçbiri stajyer olmayan etkin avukattan gelmiyor; sürüm gönderilemez. Yalnız doğruyken bulunur; kişi bilgisi taşımaz. */
  readonly approvalLawyerMissing?: true;
  /** Kapatılacak gönderim yoksa `null`; eski sunucuda alan yoktur. */
  readonly sendClosure?: OfficeDisclosureSendClosure | null;
  /** F09 K5 — yayımlanmamış düzeltmenin tutarları yerine geçeceği sürümle aynı mı? Engellemeyen uyarı; eski sunucuda alan yoktur. */
  readonly correctionAmountsUnchanged?: boolean | null;
}

export interface OfficeDisclosureHistorySurface {
  readonly surface: 'OFFICE_HISTORY';
  readonly disclosureId: string;
  readonly currentEffectiveVersionId: string | null;
  readonly items: readonly OfficeDisclosureSummary[];
}

export interface OfficeDisclosurePreparationSource {
  /** Ham disposition kimliği değildir; PRE01 tarafından üretilen tek yönlü referanstır. */
  readonly preparationReference: string;
  /** PR-1.2 — sunucu tarafinda hesaplanan gorunurluk bayragi; nihai yetki backend'de. */
  readonly canCreateFinancialDisclosure: boolean;
  /** Etiket: "Büro dosya no"; canonical kaynak yalnız Case.fileNumber. */
  readonly officeFileNumber: string;
  readonly postedAt: string;
  readonly currency: string;
  readonly totalAmount: string;
  readonly existingDisclosure: {
    readonly disclosureId: string;
    readonly currentVersionId: string | null;
    readonly status: OfficeDisclosureStatus | null;
  } | null;
}

/** PR-1.2 — create komutunun client-safe yanıtı; ham disposition/source ID İÇERMEZ. */
export interface OfficeDisclosureCreateResult {
  readonly disclosureId: string;
  readonly disclosureVersionId: string;
  readonly version: number;
  readonly status: string;
  /** true → aynı kaynak için kök ZATEN vardı; ikinci kök oluşturulmadı. */
  readonly replayed: boolean;
}

export interface OfficeDisclosurePreparationSurface {
  readonly surface: 'OFFICE_PREPARATION_SOURCES';
  readonly items: readonly OfficeDisclosurePreparationSource[];
}

export const CLIENT_FINANCIAL_DISCLOSURE_RENDER_CONTRACT_VERSION =
  'ClientFinancialDisclosureRenderV1' as const;

export interface OfficeDisclosurePreviewSurface {
  readonly surface: 'OFFICE_PREVIEW';
  readonly rendered: {
    readonly contractVersion: typeof CLIENT_FINANCIAL_DISCLOSURE_RENDER_CONTRACT_VERSION;
    readonly subject: string;
    readonly text: string;
  };
}

/**
 * F09 R03 PR-4 (tercih 7) — müvekkile gösterilen gerekçenin (düzeltme ve geri alma) üst sınırı. Ekrandaki TEK tanım;
 * sunucudaki `CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH` ile aynı değerdir (sunucu ayrıca doğrular).
 */
export const CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH = 500;

export const OFFICE_DISCLOSURE_TIMELINE_EVENT_TYPES = [
  'VERSION_CREATED',
  'CORRECTION_DRAFT_CREATED',
  'OFFICE_APPROVAL_REQUESTED',
  'OFFICE_APPROVED',
  'CONTENT_APPROVAL_REQUESTED',
  'CONTENT_APPROVED',
  'SEND_REQUESTED',
  'PROVIDER_ACCEPTED',
  'SEND_FAILED',
  'PUBLISHED',
  'REVERSED',
  'SUPERSEDED',
  'CANCELLED',
  // F09 K1 — gönderimi kapatılan sürümde `CANCELLED` yerine gelir.
  'SEND_CLOSED',
] as const;

export type OfficeDisclosureTimelineEventType =
  (typeof OFFICE_DISCLOSURE_TIMELINE_EVENT_TYPES)[number];

export interface OfficeDisclosureTimelineEvent {
  readonly type: OfficeDisclosureTimelineEventType;
  readonly occurredAt: string;
  readonly actor: 'OFFICE_USER' | 'SYSTEM';
}

export interface OfficeDisclosureTimelineSurface {
  readonly surface: 'OFFICE_TIMELINE';
  readonly versionId: string;
  readonly events: readonly OfficeDisclosureTimelineEvent[];
}

export interface DisclosureApprovalTransitionResult {
  readonly independentApproverCount?: number;
  /** F09 K10 — onay yetkisi olduğu hâlde dosyayı göremediği için sayılmayan kişi sayısı (eski sunucuda yoktur). */
  readonly approversWithoutCaseAccess?: number;
  /** Soru 51 (B), 17 (B) — sayının 0 olmasının nedeni (onay kutusunun kodu; eski sunucuda yoktur). */
  readonly blockedReason?: 'NO_SECOND_FINANCE_APPROVER' | 'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS';
  readonly disclosureVersionId: string;
  readonly previousStatus: OfficeDisclosureStatus;
  readonly status: OfficeDisclosureStatus;
  readonly replayed: boolean;
}

export interface DisclosurePublicationResult {
  readonly disclosureVersionId: string;
  readonly status: 'PUBLISHED' | 'SEND_FAILED';
  readonly replayed: boolean;
}

function publicationResult(value: unknown, versionId: string): DisclosurePublicationResult {
  if (!value || typeof value !== 'object') throw new Error('Publication result unavailable');
  const result = value as Record<string, unknown>;
  if (result.disclosureVersionId !== versionId ||
      (result.status !== 'PUBLISHED' && result.status !== 'SEND_FAILED') || typeof result.replayed !== 'boolean') {
    throw new Error('Publication result unavailable');
  }
  return { disclosureVersionId: versionId, status: result.status, replayed: result.replayed };
}

export const clientFinancialDisclosureApi = {
  /** Creates a new source-bound draft; never publishes or replaces the current version. */
  async createCorrection(clientId: string, versionId: string, correctionReason: string) {
    const response = await apiClient.post<{
      disclosureId: string; disclosureVersionId: string; version: number; status: OfficeDisclosureStatus; replayed: boolean;
    }>(`/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/versions/${encodeURIComponent(versionId)}/corrections`, { correctionReason });
    const result = response.data;
    if (!result || typeof result.disclosureId !== 'string' || typeof result.disclosureVersionId !== 'string' ||
        result.disclosureVersionId === versionId || !Number.isInteger(result.version) || result.version < 2 ||
        !OFFICE_DISCLOSURE_STATUSES.includes(result.status) || typeof result.replayed !== 'boolean') {
      throw new Error('Disclosure correction result unavailable');
    }
    return result;
  },

  /**
   * F09 R03 PR-3 — gönderimi başlamamış bildirimi gerekçeyle iptal eder. `expectedStatus` ekranın gördüğü
   * durumdur; kayıtla tutmazsa sunucu 409 döner ve hiçbir şey değişmez. Gerekçe büro içidir.
   */
  async cancel(versionId: string, reason: string, expectedStatus: OfficeDisclosureStatus) {
    const response = await apiClient.post<{ disclosureVersionId: string; status: string }>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/cancel`, { reason, expectedStatus });
    const result = response.data;
    if (!result || result.disclosureVersionId !== versionId || result.status !== 'CANCELLED') {
      throw new Error('Disclosure cancellation result unavailable');
    }
    return { disclosureVersionId: versionId, status: 'CANCELLED' as const };
  },

  /**
   * F09 K1 / K2 — yayımlanamayan gönderimi büro içi gerekçeyle kapatır; e-posta yeniden gönderilmez. `expectedStatus`
   * kayıtla tutmazsa sunucu 409 döner ve hiçbir şey değişmez.
   */
  async closeSend(versionId: string, reason: string, expectedStatus: OfficeDisclosureStatus) {
    const response = await apiClient.post<{ disclosureVersionId: string; status: string } | null>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/close-send`, { reason, expectedStatus });
    const result = response.data;
    if (!result || result.disclosureVersionId !== versionId || result.status !== 'CANCELLED') {
      throw new Error('Disclosure send closure result unavailable');
    }
    return { disclosureVersionId: versionId, status: 'CANCELLED' as const };
  },

  /** F09 R03 PR-3 — iptal / geri alma sonrası aynı tahsilat için yeni taslak; onaylar ve alıcı baştan alınır. */
  async reissue(clientId: string, versionId: string) {
    const response = await apiClient.post<{
      disclosureId: string; disclosureVersionId: string; version: number; status: OfficeDisclosureStatus; replayed: boolean;
    }>(`/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/versions/${encodeURIComponent(versionId)}/reissue`);
    const result = response.data;
    if (!result || typeof result.disclosureId !== 'string' || typeof result.disclosureVersionId !== 'string' ||
        result.disclosureVersionId === versionId || !Number.isInteger(result.version) || result.version < 2 ||
        result.status !== 'DRAFT' || typeof result.replayed !== 'boolean') {
      throw new Error('Disclosure reissue result unavailable');
    }
    return result;
  },

  async reverse(versionId: string, correctionReason: string) {
    const response = await apiClient.post<{ disclosureVersionId: string; status: string; replayed: boolean }>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/reverse`, { correctionReason });
    const result = response.data;
    if (!result || result.disclosureVersionId !== versionId || result.status !== 'REVERSED' || typeof result.replayed !== 'boolean') {
      throw new Error('Disclosure reversal result unavailable');
    }
    return { disclosureVersionId: versionId, status: 'REVERSED' as const, replayed: result.replayed };
  },

  /** Office workspace -> GET curated list for the JWT tenant and client scope. */
  async list(clientId: string): Promise<OfficeDisclosureListSurface> {
    const response = await apiClient.get<OfficeDisclosureListSurface>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}`,
    );
    return response.data;
  },

  /** Office workspace -> GET one curated version detail. */
  async getDetail(clientId: string, versionId: string): Promise<OfficeDisclosureDetail> {
    const response = await apiClient.get<OfficeDisclosureDetail>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/versions/${encodeURIComponent(versionId)}`,
    );
    return response.data;
  },

  /** Office workspace -> GET curated root history with current-effective marker. */
  async getHistory(clientId: string, disclosureId: string): Promise<OfficeDisclosureHistorySurface> {
    const response = await apiClient.get<OfficeDisclosureHistorySurface>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/disclosures/${encodeURIComponent(disclosureId)}/history`,
    );
    return response.data;
  },

  /** Office workspace -> GET yalnız server-side POSTED ve single-client kaynaklar. */
  async listPreparationSources(clientId: string): Promise<OfficeDisclosurePreparationSurface> {
    const response = await apiClient.get<OfficeDisclosurePreparationSurface>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/preparation-sources`,
    );
    return response.data;
  },

  /**
   * PR-1.2 — Office workspace: seçili hazırlama kaynağından İLK finansal bildirim kökünü kurar.
   *
   * Ham disposition ID GÖNDERİLMEZ ve GÖRÜLMEZ; yalnız tek yönlü `preparationReference`
   * taşınır. GÖVDE YOKTUR: `caseId`/`caseClientId`/idempotency anahtarı sunucuda
   * dispozisyondan türetilir. Aynı kaynak için tekrar çağrı ikinci kök ÜRETMEZ
   * (`replayed: true` döner) — idempotency backend sözleşmesindedir.
   */
  async createFromPreparationSource(
    clientId: string,
    preparationReference: string,
  ): Promise<OfficeDisclosureCreateResult> {
    const response = await apiClient.post<{ data: OfficeDisclosureCreateResult }>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(
        clientId,
      )}/preparation-sources/${encodeURIComponent(preparationReference)}/financial-disclosure`,
    );
    const created = (response.data as { data?: OfficeDisclosureCreateResult })?.data;
    if (!created || typeof created.disclosureVersionId !== 'string') {
      // Yanıt doğrulanmadan BAŞARI SAYILMAZ (sessiz yalancı başarı engeli).
      throw new Error('DISCLOSURE_CREATE_RESPONSE_INVALID');
    }
    return created;
  },

  /**
   * PR-1.3 — tüketilmiş onay kararını bildirime uygular (AÇIK KOMUT; GET'te asla).
   * Kayıtlı approver/decidedAt korunur; talep yeniden mutate edilmez.
   */
  async reconcileConsumedOfficeApproval(versionId: string): Promise<unknown> {
    const response = await apiClient.post(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/reconcile-consumed-office-approval`,
    );
    return response.data;
  },

  /** Recipient choices and the stored selection are restricted to the existing action scope. */
  async getRecipientSelection(clientId: string, versionId: string): Promise<OfficeDisclosureRecipientSelection> {
    const response = await apiClient.get<OfficeDisclosureRecipientSelection>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/versions/${encodeURIComponent(versionId)}/recipients`,
    );
    const data = response.data;
    if (!data || data.surface !== 'OFFICE_RECIPIENT_SELECTION' || !Array.isArray(data.options) ||
      data.options.some(option => !option || typeof option.email !== 'string' || typeof option.label !== 'string') ||
      (data.selectedRecipient !== null && (!data.selectedRecipient || typeof data.selectedRecipient.email !== 'string'))) {
      throw new Error('DISCLOSURE_RECIPIENT_RESPONSE_INVALID');
    }
    return {
      surface: data.surface,
      options: data.options.map(option => ({ email: option.email, label: option.label })),
      selectedRecipient: data.selectedRecipient === null ? null : { email: data.selectedRecipient.email },
    };
  },

  /** Office workspace -> GET the frozen X2 renderer output for one scoped version. */
  async getPreview(clientId: string, versionId: string): Promise<OfficeDisclosurePreviewSurface> {
    const response = await apiClient.get<OfficeDisclosurePreviewSurface>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/versions/${encodeURIComponent(versionId)}/preview`,
    );
    if (
      response.data.surface !== 'OFFICE_PREVIEW' ||
      response.data.rendered.contractVersion !==
        CLIENT_FINANCIAL_DISCLOSURE_RENDER_CONTRACT_VERSION
    ) {
      throw new Error('Unsupported financial disclosure renderer contract');
    }
    return response.data;
  },

  /** Office workspace -> GET curated audit events; internal actor/event IDs are not projected. */
  async getTimeline(
    clientId: string,
    versionId: string,
  ): Promise<OfficeDisclosureTimelineSurface> {
    const response = await apiClient.get<OfficeDisclosureTimelineSurface>(
      `/client-financial-disclosures/office/clients/${encodeURIComponent(clientId)}/versions/${encodeURIComponent(versionId)}/timeline`,
    );
    if (response.data.surface !== 'OFFICE_TIMELINE') {
      throw new Error('Unsupported financial disclosure timeline contract');
    }
    return response.data;
  },

  /** DRAFT -> OFFICE_APPROVAL_PENDING; eligibility ve lifecycle backend otoritesindedir. */
  async requestOfficeApproval(versionId: string): Promise<DisclosureApprovalTransitionResult> {
    const response = await apiClient.post<DisclosureApprovalTransitionResult>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/request-office-approval`,
      {},
    );
    return response.data;
  },

  /**
   * OFFICE_APPROVED geçişini ister. F09 R03 PR-4: talep kimliği GÖNDERİLMEZ; bekleyen talebi sunucu sürümün kendi
   * kaydından çözer. Böylece kutusunda FD talebi görünmeyen onaycı (ör. MANAGER) da onayı buradan tamamlar ve
   * talep kimliği hiçbir ofis yanıtına / ekranına taşınmaz. Yetki ve kişi ayrılığı sunucuda aynen denetlenir.
   */
  async completeOfficeApproval(versionId: string): Promise<DisclosureApprovalTransitionResult> {
    const response = await apiClient.post<DisclosureApprovalTransitionResult>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/complete-office-approval`,
      {},
    );
    return response.data;
  },

  /** Renderer içeriği ile alıcıyı mevcut canonical hash zincirine mühürler. */
  async requestContentApproval(
    versionId: string,
    approvedRecipientEmail: string,
  ): Promise<DisclosureApprovalTransitionResult> {
    const response = await apiClient.post<DisclosureApprovalTransitionResult>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/request-content-approval`,
      { approvedRecipientEmail },
    );
    return response.data;
  },

  /** CONTENT_APPROVAL_PENDING -> CONTENT_APPROVED; four-eyes backend'de yeniden doğrulanır. */
  async completeContentApproval(versionId: string): Promise<DisclosureApprovalTransitionResult> {
    const response = await apiClient.post<DisclosureApprovalTransitionResult>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/complete-content-approval`,
      {},
    );
    return response.data;
  },

  /** Mühürlü içeriği mevcut publication pipeline'ına teslim eder. */
  async publish(versionId: string): Promise<DisclosurePublicationResult> {
    const response = await apiClient.post<unknown>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/publish`,
      {},
    );
    return publicationResult(response.data, versionId);
  },

  /** Proven rejection retries transport; durable acceptance completes publication without resend. */
  async retryPublication(versionId: string): Promise<DisclosurePublicationResult> {
    const response = await apiClient.post<unknown>(
      `/client-financial-disclosures/${encodeURIComponent(versionId)}/retry-publication`,
      {},
    );
    return publicationResult(response.data, versionId);
  },
};
