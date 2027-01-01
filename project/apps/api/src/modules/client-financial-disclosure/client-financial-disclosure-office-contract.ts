import type { Prisma } from '@prisma/client';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ClientFinancialDisclosureStatus } from '@prisma/client';
import type { ClientFinancialDisclosureRenderOutputV1 } from './client-financial-disclosure-renderer.contract';

/**
 * CODEX-X1-FD-OFFICE-CONTRACT-PRE01-R01 — curated office read contract.
 *
 * Bu yüzey, office UI'ın yaşam döngüsünü tahmin etmesini engeller. Statü ve aksiyon
 * yeterliliği server-side canonical kaynaklardan gelir; UI yalnız bu projeksiyonu sunar.
 */
export const OFFICE_DISCLOSURE_STATUSES = [
  ClientFinancialDisclosureStatus.DRAFT,
  ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING,
  ClientFinancialDisclosureStatus.OFFICE_APPROVED,
  ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING,
  ClientFinancialDisclosureStatus.CONTENT_APPROVED,
  ClientFinancialDisclosureStatus.SEND_PENDING,
  ClientFinancialDisclosureStatus.SEND_FAILED,
  ClientFinancialDisclosureStatus.PUBLISHED,
  ClientFinancialDisclosureStatus.CANCELLED,
  ClientFinancialDisclosureStatus.SUPERSEDED,
  ClientFinancialDisclosureStatus.REVERSED,
] as const;

export type OfficeDisclosureStatus = (typeof OFFICE_DISCLOSURE_STATUSES)[number];

/** Ayrı bir kalıcı SENT durumu yoktur; provider kabulü yalnız türetilmiş kanıttır. */
export type OfficeDisclosureDeliveryState =
  | 'NOT_REQUESTED'
  | 'PENDING'
  | 'FAILED_RETRY_AVAILABLE'
  | 'RECONCILIATION_REQUIRED'
  | 'PROVIDER_ACCEPTED'
  | 'PUBLISHED'
  // F09 K1: gönderim denendi ve gerekçeyle kapatıldı. `NOT_REQUESTED` (hiç gönderilmedi) ile karışmaz.
  | 'SEND_CLOSED';

export interface OfficeDisclosureActionCapabilities {
  readonly canRequestOfficeApproval: boolean;
  readonly canCompleteOfficeApproval: boolean;
  readonly canRequestContentApproval: boolean;
  readonly canCompleteContentApproval: boolean;
  /** PR-1.3 — generic yüzeyde tüketilmiş kararı bildirime uygulama komutu. */
  readonly canReconcileConsumedApproval: boolean;
  readonly canPublish: boolean;
  readonly canRetryPublication: boolean;
  readonly canReverse: boolean;
  readonly canSupersede: boolean;
  readonly canCreateCorrection?: boolean;
  /**
   * F09 R03 PR-3 (tercih 1) — "Vazgeç / iptal et" GÖRÜNÜRLÜK bayrağı: onaycı yeterliliği + iptal edilebilir durum
   * + gönderimi sahiplenilmemiş. Nihai kapı komut yolundadır (kesin retten sonra yeniden deneme için serbest
   * bırakılmış gönderim liste ve geçmişte ayırt edilmez; komut onu 409 ile reddeder. Detayda ayırt edilir: `false`).
   */
  readonly canCancel?: boolean;
  /**
   * F09 R03 PR-3 (tercih 2) — "Yeni bildirim hazırla" GÖRÜNÜRLÜK bayrağı: hazırlama yeterliliği + sürüm kökün
   * kapanmış (iptal / geri alınmış) SON sürümü + kökte açık ya da yayımlanmış sürüm yok.
   */
  readonly canPrepareNew?: boolean;
}

export interface OfficeDisclosureSummary {
  readonly disclosureId: string;
  readonly versionId: string;
  readonly version: number;
  readonly status: OfficeDisclosureStatus;
  readonly clientName: string;
  /** Client-visible dosya referansı; etiketi "Büro dosya no" ve kaynağı yalnız Case.fileNumber. */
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
  /** F09 Y-37 — `SEND_FAILED` ama teslim edilmediği kanıtlı değil (`RECONCILIATION_REQUIRED`). Yalnız doğruyken bulunur. */
  readonly deliveryUnverified?: true;
}

export interface OfficeDisclosureListSurface {
  readonly surface: 'OFFICE_LIST';
  readonly items: readonly OfficeDisclosureSummary[];
}

export interface OfficeDisclosureLine {
  readonly type: string;
  readonly amount: string;
}

export interface OfficeDisclosureApprovalState {
  readonly officeRequestedAt: string | null;
  readonly officeApprovedAt: string | null;
  readonly contentApprovedAt: string | null;
}

export interface OfficeDisclosureDeliveryEvidence {
  readonly state: OfficeDisclosureDeliveryState;
  readonly sendRequestedAt: string | null;
  readonly providerAcceptedAt: string | null;
  readonly publishedAt: string | null;
}

/**
 * F09 R03 PR-1 (tercih 5) — sürümün dayandığı kaynağın OKUMA ANINDAKİ hâli. Kalıcı bir alan DEĞİLDİR; her
 * okumada yeniden türetilir. `CHANGED`: dağıtım artık POSTED değil, tahsilat artık CONFIRMED değil ya da kaynak
 * parmak izi sürümde kayıtlı değerden farklı. Kaynak kimliği, durumu ve parmak izi yüzeye ÇIKMAZ.
 */
export type OfficeDisclosureSourceStatus = 'CURRENT' | 'CHANGED';

/**
 * F09 K1 / K2 — gönderimin kapatılma durumu (yalnız ofis detayında). Kapatma yayın işlemlerinden ayrı bir karar olduğu
 * için `actions` içinde DEĞİLDİR. Hata kodu, sağlayıcı kimliği ve kapatma gerekçesi yüzeye çıkmaz.
 */
export interface OfficeDisclosureSendClosure {
  /**
   * `AVAILABLE`: gerekçeyle kapatılabilir. `SEND_IN_PROGRESS`: sağlayıcı çağrısı sürüyor olabilir; `availableAt` anından
   * sonra kapatılabilir. `PROVIDER_ACCEPTED`: sağlayıcı kabul etti, kapatılamaz (K2). `CLOSED`: kapatıldı.
   */
  readonly state: 'AVAILABLE' | 'SEND_IN_PROGRESS' | 'PROVIDER_ACCEPTED' | 'CLOSED';
  /** GÖRÜNÜRLÜK bayrağı (onaycı yeterliliği + yazım kapısı); nihai kapı komut yolundadır. */
  readonly canClose: boolean;
  readonly availableAt: string | null;
  /** E-posta müvekkile ulaşmış olabilir mi? Yalnız kesin reddi kanıtlı gönderimde `false`. */
  readonly mayHaveReachedClient: boolean;
}

export interface OfficeDisclosureDetail extends OfficeDisclosureSummary {
  readonly lines: readonly OfficeDisclosureLine[];
  readonly approval: OfficeDisclosureApprovalState;
  readonly delivery: OfficeDisclosureDeliveryEvidence;
  readonly supersedesVersionId: string | null;
  readonly supersededByVersionId: string | null;
  readonly correctionReason: string | null;
  readonly reversedAt: string | null;
  readonly cancelledAt: string | null;
  /**
   * Yalnız ofis detayında; liste, geçmiş ve portal yüzeylerinde YOKTUR. Yerine geçilmiş, geri alınmış ya da
   * iptal edilmiş sürümde hesaplanmaz (`null`).
   */
  readonly sourceStatus: OfficeDisclosureSourceStatus | null;
  /** Müvekkil pasif olduğu için bu açık sürüm gönderilemez / yayımlanamaz. Yalnız doğruyken bulunur. */
  readonly clientInactive?: true;
  /** OFF/OD-11: onaylar ayrı kişilerden gelmediği için bu sürüm gönderilemez. Yalnız doğruyken bulunur; kişi bilgisi taşımaz. */
  readonly samePersonApproval?: true;
  /** R06 / S34: taraflardan birinin kişi kartı ya da tek geçerli TCKN'si yok; kart tamamlanana dek gönderilemez. Kişi bilgisi taşımaz. */
  readonly approvalIdentityUnproven?: true;
  /** Soru 51 (B): ikinci mali yetkili yok ya da onayı verenin mali yetkisi artık yok; sürüm onaylanamaz / gönderilemez. Kişi bilgisi taşımaz. */
  readonly financeAuthorityBlock?: 'SECOND_APPROVER_MISSING' | 'APPROVAL_SUPERSEDED';
  /** S34 (A): iki onaydan hiçbiri stajyer olmayan etkin avukattan gelmiyor; sürüm gönderilemez. Yalnız doğruyken bulunur; kişi bilgisi taşımaz. */
  readonly approvalLawyerMissing?: true;
  /** F09 K1 — kapatılacak bir gönderim yoksa (hiç gönderilmemiş, yayımlanmış, iptal edilmiş) `null`. */
  readonly sendClosure: OfficeDisclosureSendClosure | null;
  /**
   * F09 K5 — yayımlanmamış düzeltmenin görünen bütün tutarları, yerine geçeceği sürümle aynı mı? Engellemeyen büro
   * uyarısıdır: hiçbir komut okumaz; önizlemeye, mühre, e-postaya ve portala girmez. Düzeltme olmayan ya da
   * yayımlanmış sürümde `null`.
   */
  readonly correctionAmountsUnchanged: boolean | null;
}

export interface OfficeDisclosureHistorySurface {
  readonly surface: 'OFFICE_HISTORY';
  readonly disclosureId: string;
  readonly currentEffectiveVersionId: string | null;
  readonly items: readonly OfficeDisclosureSummary[];
}

export type OfficeDisclosureTimelineEventType =
  | 'VERSION_CREATED'
  // F09 R03 PR-4: sürüm bir düzeltme taslağı olarak açıldıysa `VERSION_CREATED` yerine bu olay görünür.
  | 'CORRECTION_DRAFT_CREATED'
  | 'OFFICE_APPROVAL_REQUESTED'
  | 'OFFICE_APPROVED'
  // F09 R03 PR-4: içerik ve alıcı onayının istendiği an (alıcının seçildiği adım).
  | 'CONTENT_APPROVAL_REQUESTED'
  | 'CONTENT_APPROVED'
  | 'SEND_REQUESTED'
  | 'PROVIDER_ACCEPTED'
  | 'SEND_FAILED'
  | 'PUBLISHED'
  | 'REVERSED'
  | 'SUPERSEDED'
  | 'CANCELLED'
  // F09 K1: `CANCELLED` yerine görünür (gönderim denenmişti; iptal değil, gerekçeli kapatma).
  | 'SEND_CLOSED';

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

export interface OfficeDisclosurePreparationSource {
  /** Ham collection/disposition kimliği değildir; salt-okunur, tek yönlü bir referanstır. */
  readonly preparationReference: string;
  /**
   * PR-1.2 — SUNUCU TARAFINDA hesaplanan gorunurluk bayragi (nihai yetki DEGIL).
   * Kural: bagli avukat VEYA MUHASEBE + canPrepareCollectionDisposition.
   * UI rol string'i tahmin etmez; enforcement komut yolundadir.
   */
  readonly canCreateFinancialDisclosure: boolean;
  /** Client-visible dosya referansı; executionFileNumber/internal ID fallback'i yoktur. */
  readonly officeFileNumber: string;
  readonly postedAt: string;
  readonly currency: string;
  readonly totalAmount: string;
  readonly existingDisclosure: {
    readonly disclosureId: string;
    readonly currentVersionId: string | null;
    readonly status: OfficeDisclosureStatus | null;
    readonly deliveryUnverified?: true;
  } | null;
}

export interface OfficeDisclosurePreparationSurface {
  readonly surface: 'OFFICE_PREPARATION_SOURCES';
  readonly items: readonly OfficeDisclosurePreparationSource[];
}

/** X1-B03, X2'nin dondurulmus renderer output'unu degistirmeden tuketir. */
export interface OfficeDisclosurePreviewSurface {
  readonly surface: 'OFFICE_PREVIEW';
  readonly rendered: ClientFinancialDisclosureRenderOutputV1;
}

export interface OfficeDisclosureReadScope {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly clientId: string;
  readonly caseId?: string;
  /** F02 P3 tarama S3: verilirse yalnız bu dosya süzgecine uyan dosyaların bildirimleri okunur (bayrak kapalı → undefined). */
  readonly caseFilter?: Prisma.CaseWhereInput;
}

/** Purpose-bound selection for the existing content approval/send actions; not a generic read DTO. */
export interface OfficeDisclosureRecipientSelection {
  readonly surface: 'OFFICE_RECIPIENT_SELECTION';
  readonly options: readonly { readonly email: string; readonly label: string }[];
  readonly selectedRecipient: { readonly email: string } | null;
}

export const OFFICE_DISCLOSURE_FORBIDDEN_FIELDS = [
  'tenantId',
  'clientId',
  'caseId',
  'caseClientId',
  'collectionDispositionId',
  'sourceCollectionId',
  'sourceDispositionLineId',
  'officeApprovedById',
  'contentApprovedById',
  'officeApprovalRequestId',
  'requesterUserId',
  'approverUserId',
  'notificationContent',
  'notificationContentHash',
  'approvedRecipientEmail',
  'approvedRecipientPortalUserId',
  'providerMessageId',
  'sendFailureCode',
  'sendFailureDetail',
  'sendIdempotencyKey',
  'snapshotHash',
  'sourceFingerprint',
  'metadata',
  'oldValues',
  'newValues',
] as const;

const FORBIDDEN_KEYS = new Set<string>(
  OFFICE_DISCLOSURE_FORBIDDEN_FIELDS.map((field) => field.toLowerCase()),
);

/** Test ve runtime tarafında geniş entity spread/regresyonunu fail-closed yakalar. */
export function assertOfficeDisclosureProjectionSafe(value: unknown): void {
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) {
      candidate.forEach(visit);
      return;
    }
    if (candidate === null || typeof candidate !== 'object') return;
    for (const [key, nested] of Object.entries(candidate)) {
      if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
        throw new OfficeDisclosureProjectionForbiddenError();
      }
      visit(nested);
    }
  };
  visit(value);
}

export class OfficeDisclosureProjectionForbiddenError extends ForbiddenException {
  constructor() {
    super({
      statusCode: 403,
      error: 'Client Financial Disclosure Office Access Denied',
      code: 'DISCLOSURE_OFFICE_ACCESS_DENIED',
      message: 'The requested financial disclosure office surface is not available.',
    });
    this.name = 'OfficeDisclosureProjectionForbiddenError';
  }
}

/** Var olmayan ve object-scope dışı kayıtlar aynı cevapla döner; varlık bilgisi sızmaz. */
export class OfficeDisclosureProjectionNotFoundError extends NotFoundException {
  constructor() {
    super({
      statusCode: 404,
      error: 'Client Financial Disclosure Office Surface Not Found',
      code: 'DISCLOSURE_OFFICE_NOT_FOUND',
      message: 'The requested financial disclosure office surface is not available.',
    });
    this.name = 'OfficeDisclosureProjectionNotFoundError';
  }
}
