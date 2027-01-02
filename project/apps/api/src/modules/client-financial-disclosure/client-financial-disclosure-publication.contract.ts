import { ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CLIENT_INACTIVE, CLIENT_REACTIVATION_UNAVAILABLE } from '../client-notification/inactive-client';

/**
 * CLIENT-P2-U03-TRACK-B-I04 — SEND, PUBLICATION AND REVERSAL RUNTIME
 *
 * Canonical sözleşme: `CLIENT-GOVERNANCE-CHARTER.md` §35.7 / §35.10 / §35.11 / §35.13.
 * Bu dosya yalnız tip/sözleşme taşır; IO yoktur.
 *
 * SINIRLAR:
 *   PROVIDER ACCEPTED != DELIVERED TO INBOX
 *   SENT              != PUBLISHED
 *   PUBLISHED         != EVERY CLIENT MAY VIEW   (I05 yetki projeksiyonu)
 */

/**
 * §35.10 ZORUNLU PRODUCTION INVARIANT'I: "Mock provider production yayınlamayı ASLA
 * yetkilendiremez." Yayınlama yalnız bu onaylı gerçek provider'larla mümkündür; `mock`,
 * boş değer veya listede olmayan herhangi bir değer fail-closed reddedilir. Sessiz mock
 * fallback'i Financial Disclosure gate'ini tatmin EDEMEZ.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS = ['smtp', 'sendgrid', 'ses'] as const;

export type ClientFinancialDisclosureApprovedProvider =
  (typeof CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS)[number];

/**
 * Provider kimligi EXACT eslesir. Case-folding veya whitespace normalizasyonu yapilmaz:
 * `EmailProviderService` de yalniz bu exact degerleri gercek adapter'a yonlendirir; yaklasik
 * eslesmenin composition'da kabul edilip altta mock fallback'e dusmesi engellenir.
 */
export function isClientFinancialDisclosureApprovedProvider(
  value: unknown,
): value is ClientFinancialDisclosureApprovedProvider {
  return (
    typeof value === 'string' &&
    (CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS as readonly string[]).includes(value)
  );
}

/** Gercek provider kabul kaniti, yapilandirilan exact provider ile ayni kimligi tasimalidir. */
export function isClientFinancialDisclosureApprovedDispatchReceipt(
  configuredProvider: unknown,
  reportedProvider: unknown,
): boolean {
  return (
    isClientFinancialDisclosureApprovedProvider(configuredProvider) &&
    reportedProvider === configuredProvider
  );
}

/** §35.11 (6): provider kabulü ve yayınlama olayları ayrı ayrı kaydedilir. */
export const CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY = 'ClientFinancialDisclosureVersion';
export const CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS = {
  SENT: 'CLIENT_FINANCIAL_DISCLOSURE_SENT',
  SEND_FAILED: 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED',
  PUBLISHED: 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED',
  REVERSED: 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED',
  SUPERSEDED: 'CLIENT_FINANCIAL_DISCLOSURE_SUPERSEDED',
} as const;

/**
 * F09 R03 PR-3 (tercih 1) — gerekçeli iptalin denetim eylemi. BİLEREK yukarıdaki nesnenin dışında tutulur:
 * ofis zaman çizelgesi o nesnenin değerlerini denetim süzgeci olarak kullanır ve `CANCELLED` olayını zaten
 * sürümün `cancelledAt` damgasından üretir; eylem oraya eklenseydi aynı olay iki kez görünürdü.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_CANCELLED_AUDIT_ACTION = 'CLIENT_FINANCIAL_DISCLOSURE_CANCELLED';

/**
 * F09 K1 — gönderimin gerekçeyle kapatılmasının denetim eylemi. Sürümün son durumu iptal ile aynıdır (`CANCELLED`);
 * "hiç gönderilmedi" (iptal) ile "gönderim denendi, sonucu kapatıldı" ayrımını BU eylem taşır. Yukarıdaki nesnenin
 * dışındadır: gönderim kanıtı okuyan süzgeçler onu sağlayıcı sonucu saymamalıdır; ofis çizelgesi ayrıca okur.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION = 'CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED';

/**
 * F09 R03 PR-3 — bu düzeltmeden önce geri alınmış sürüme hâlâ bağlı kalmış SEND_FAILED düzeltmenin, geri alma
 * isteğinin tekrarında bağdan çözülmesinin denetim eylemi (geri alınan sürüme yazılır; `releasedCorrectionVersionId`).
 * Aynı nedenle yukarıdaki nesnenin dışındadır: ikinci bir `REVERSED` olayı zaman çizelgesinde görünmemelidir.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_RELEASED_AUDIT_ACTION = 'CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_RELEASED';

/**
 * F09 R03 PR-3 (tercih 1) — iptal edilebilen durumlar. `SEND_PENDING` yalnız gönderimi HİÇ sahiplenilmemişse
 * iptal edilir (servis ayrıca denetler); `SEND_FAILED` ve sonrası hiçbir zaman iptal edilmez (tercih 3). Gönderimi bir
 * kez sahiplenilmiş sürümün yolu kapatmadır (F09 K1, aşağıda).
 */
export const CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES = [
  'DRAFT',
  'OFFICE_APPROVAL_PENDING',
  'OFFICE_APPROVED',
  'CONTENT_APPROVAL_PENDING',
  'CONTENT_APPROVED',
  'SEND_PENDING',
] as const;

export type ClientFinancialDisclosureCancellableStatus =
  (typeof CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES)[number];

/**
 * F09 K1 — gönderimi kapatılabilen durumlar. Son kararı `loadDisclosureSendClosure` verir: sağlayıcının kabul ettiği
 * (K2), hiç gönderilmemiş ya da çağrısı hâlâ sürüyor olabilecek sürüm bu durumlarda da kapatılamaz.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSABLE_STATUSES = ['SEND_PENDING', 'SEND_FAILED'] as const;

/** İptal ve gönderim kapatma gerekçesi büro içidir (yalnız denetim kaydına yazılır); üst sınır. */
export const CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH = 500;

/**
 * F09 R03 PR-4 (tercih 7) — MÜVEKKİLE GÖSTERİLEN gerekçenin (düzeltme gerekçesi ve geri alma gerekçesi; ikisi de
 * `correctionReason` alanına yazılır ve portalda görünür) üst sınırı. TEK tanım: HTTP doğrulaması ve servis savunması
 * bu sabiti kullanır; ofis ekranındaki sınır aynı değerdir. İptal gerekçesinden (büro içi) ayrı tutulur.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH = 500;

/**
 * F09 R03 PR-4 — ONAY ZİNCİRİ denetim eylemleri (kim hazırladı / kim onaya gönderdi / kim onayladı / alıcıyı kim seçti).
 * BİLEREK `CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS` nesnesinin dışındadır: ofis zaman çizelgesi ofis onayı talebi,
 * ofis onayı ve içerik onayı olaylarını sürümün / talebin kendi damgalarından üretir; bu eylemler o süzgece girseydi
 * aynı olay iki kez görünürdü. Çizelge bu nesneden yalnız aşağıdaki `..._TIMELINE_AUDIT_ACTIONS` alt kümesini okur.
 * `CORRECTION_CREATED` ve `REISSUE_CREATED` değerleri yazar servisinin öteden beri yazdığı dizelerle AYNIDIR.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS = {
  VERSION_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_VERSION_CREATED',
  CORRECTION_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_CREATED',
  REISSUE_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_REISSUE_CREATED',
  OFFICE_APPROVAL_REQUESTED: 'CLIENT_FINANCIAL_DISCLOSURE_OFFICE_APPROVAL_REQUESTED',
  OFFICE_APPROVED: 'CLIENT_FINANCIAL_DISCLOSURE_OFFICE_APPROVED',
  CONTENT_APPROVAL_REQUESTED: 'CLIENT_FINANCIAL_DISCLOSURE_CONTENT_APPROVAL_REQUESTED',
  CONTENT_APPROVED: 'CLIENT_FINANCIAL_DISCLOSURE_CONTENT_APPROVED',
} as const;

/** Zaman çizelgesinin okuduğu zincir eylemleri: sürümü / taslağı açan kişi sınıfı ve içerik onayı talebi. */
export const CLIENT_FINANCIAL_DISCLOSURE_CHAIN_TIMELINE_AUDIT_ACTIONS = [
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.VERSION_CREATED,
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.CORRECTION_CREATED,
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.REISSUE_CREATED,
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.CONTENT_APPROVAL_REQUESTED,
] as const;

/** 403 — yetkilendirme / production-hazırlık reddi. */
export const CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_AUTHORIZATION_ERROR_CODES = [
  'DISCLOSURE_PUBLICATION_NOT_ELIGIBLE',
  'DISCLOSURE_PUBLICATION_TENANT_MISMATCH',
  'DISCLOSURE_PUBLICATION_PROVIDER_NOT_PRODUCTION',
  // OFF/OD-11: talep eden, ofis onaylayıcısı ve içerik onaylayıcısı üç ayrı kişi değil; e-posta gönderilmez.
  'DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL',
  // R06 / S34: üç taraftan birinin kişi kimliği kanıtsız; e-posta gönderilmez, kart tamamlanınca gönderilebilir.
  'DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN',
  // S34 (A): iki onaydan hiçbiri stajyer olmayan etkin avukattan gelmiyor.
  'DISCLOSURE_PUBLICATION_LAWYER_REQUIRED',
] as const;

/**
 * 409 — yaşam döngüsü / bütünlük / gönderim kanıtı ihlali. Tek istisna `DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND`: 404
 * (F09 K10 — sürüm yok, başka büroda ya da işlemi yapanın göremediği dosyada; üçü ayırt edilemez).
 */
export const CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_INVARIANT_ERROR_CODES = [
  'DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND',
  'DISCLOSURE_PUBLICATION_STATUS_INVALID',
  'DISCLOSURE_PUBLICATION_VERSION_TERMINAL',
  'DISCLOSURE_PUBLICATION_STALE_SNAPSHOT',
  'DISCLOSURE_PUBLICATION_CONTENT_HASH_MISMATCH',
  'DISCLOSURE_PUBLICATION_RECIPIENT_CHANGED',
  'DISCLOSURE_PUBLICATION_RECIPIENT_MISSING',
  'DISCLOSURE_PUBLICATION_SEND_ALREADY_CLAIMED',
  'DISCLOSURE_PUBLICATION_SEND_PROOF_MISSING',
  'DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED',
  'DISCLOSURE_PUBLICATION_ALREADY_PUBLISHED',
  'DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID',
  'DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION',
  // F09 R03 PR-1 (tercih 4): gönderim / yayın kapısında kaynak (POSTED dağıtım + CONFIRMED tahsilat + parmak izi)
  // işlem anında yeniden okundu ve sürümün kayıtlı kaynağıyla tutmadı.
  'DISCLOSURE_PUBLICATION_SOURCE_CHANGED',
  // Owner kararı 3 (24.12.2026): pasif müvekkile mali bildirim gönderilmez ve yayımlanmaz.
  'DISCLOSURE_PUBLICATION_CLIENT_INACTIVE',
  // Aynı kural, sağlayıcı kabulünden SONRA: e-posta gitmiştir, yalnız portal yayımı durur.
  'DISCLOSURE_PUBLICATION_ACCEPTED_CLIENT_INACTIVE',
  // F09 R03 PR-3 (tercih 1 / 3): sürüm iptal edilebilir durumda değil — gönderimi sahiplenilmiş, sağlayıcı
  // kanıtı taşıyor, yayımlanmış ya da gerekçe geçersiz.
  'DISCLOSURE_PUBLICATION_CANCEL_NOT_ALLOWED',
  // F09 K1 / K2: gönderim kapatılamaz — hiç gönderilmemiş, sağlayıcı kabul etmiş, yayımlanmış ya da gerekçe geçersiz.
  'DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED',
  // F09 K1: sağlayıcı çağrısı hâlâ sürüyor olabilir; güvenlik süresi dolmadan kapatılmaz.
  'DISCLOSURE_PUBLICATION_SEND_IN_PROGRESS',
] as const;

export type ClientFinancialDisclosurePublicationAuthorizationErrorCode =
  (typeof CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_AUTHORIZATION_ERROR_CODES)[number];

export type ClientFinancialDisclosurePublicationInvariantErrorCode =
  (typeof CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_INVARIANT_ERROR_CODES)[number];

export type ClientFinancialDisclosurePublicationErrorCode =
  | ClientFinancialDisclosurePublicationAuthorizationErrorCode
  | ClientFinancialDisclosurePublicationInvariantErrorCode;

/**
 * 403. Ham provider hatası, SQLSTATE, stack trace, finansal payload ve alıcı e-postası
 * ASLA hata gövdesine YAZILMAZ (§35.14).
 */
export class ClientFinancialDisclosurePublicationAuthorizationError extends ForbiddenException {
  constructor(readonly code: ClientFinancialDisclosurePublicationAuthorizationErrorCode) {
    super({
      statusCode: 403,
      error: 'Client Financial Disclosure Publication Authorization Denied',
      code,
      message: publicationMessage(code),
    });
    this.name = 'ClientFinancialDisclosurePublicationAuthorizationError';
  }
}

/** 409; bulunamayan sürüm 404. Sızıntı sınırı yukarıdakiyle aynıdır. */
export class ClientFinancialDisclosurePublicationError extends HttpException {
  constructor(readonly code: ClientFinancialDisclosurePublicationInvariantErrorCode) {
    const statusCode = code === 'DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND' ? HttpStatus.NOT_FOUND : HttpStatus.CONFLICT;
    super({
      statusCode,
      error: 'Client Financial Disclosure Publication Invariant Violation',
      code,
      message: publicationMessage(code),
    }, statusCode);
    this.name = 'ClientFinancialDisclosurePublicationError';
  }
}

/** Provider sonucu — repository'nin `EmailResult` şekliyle yapısal olarak uyumludur. */
export interface DisclosureDispatchResult {
  readonly success: boolean;
  readonly messageId?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly provider: string;
  /** Acceptance certainty, independent of transient/permanent retry telemetry. Absent is unknown on failure. */
  readonly deliveryOutcome?: 'ACCEPTED' | 'REJECTED' | 'INDETERMINATE';
  /**
   * CLIENT-FD-ACT-R01-I04 — OPSIYONEL basarisizlik siniflandirmasi (geriye donuk uyumlu).
   * `true`  : gecici hata, ayni versiyon icin `retrySend()` anlamlidir.
   * `false` : kalici hata, yeniden deneme AYNI sonucu verir (alici gecersiz, kimlik reddi vb.).
   * `undefined`: siniflandirma yok (eski adaptorler). Publication state machine bu alani
   * TUKETMEZ — kalici durum yine `SEND_FAILED`'dir; alan operatore ve teleme tri icindir.
   */
  readonly retryable?: boolean;
}

/**
 * Gönderim portu (hexagonal sınır). Dormant servis Nest'in `EmailProviderService`'ine
 * DOĞRUDAN bağlanmaz; ileride owner-gated bir adaptör bu portu sağlar. `providerName`
 * §35.10 production guard'ı için ZORUNLUDUR.
 */
export interface DisclosureNotificationDispatcher {
  readonly providerName: string;
  send(input: {
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }): Promise<DisclosureDispatchResult>;
}

/** F09 K10 — yayın servisinin aktör komutlarının ortak kapsam alanı. */
export interface DisclosureActorScope {
  /** F09 K10: işlemi yapanın dosya görünüm süzgeci (bayrak kapalı → yok); sürüm bu süzgeçle okunur. */
  readonly caseFilter?: Prisma.CaseWhereInput;
}

export interface BeginDisclosureSendInput extends DisclosureActorScope {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly actorUserId: string;
}

export interface DispatchDisclosureInput extends DisclosureActorScope {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly actorUserId: string;
}

export interface RetryDisclosureSendInput extends DisclosureActorScope {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly actorUserId: string;
}

export interface ReverseDisclosureInput extends DisclosureActorScope {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly actorUserId: string;
  /** §35.14 izinli client-safe alan. */
  readonly correctionReason: string;
}

/** F09 R03 PR-3 (tercih 1) — gönderimi hiç sahiplenilmemiş sürümün gerekçeli iptali. */
export interface CancelDisclosureInput extends DisclosureActorScope {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly actorUserId: string;
  /** Büro içi gerekçe; zorunlu. Müvekkile gösterilmez, yalnız denetim kaydına yazılır. */
  readonly reason: string;
  /** Ekranın gördüğü durum; kayıttaki durumla tutmazsa işlem yapılmaz (409). */
  readonly expectedStatus: string;
}

/** F09 K1 — gönderimin gerekçeyle kapatılması. Alanların anlamı iptal girdisiyle aynıdır. */
export type CloseDisclosureSendInput = CancelDisclosureInput;

export interface SupersedeDisclosureInput extends DisclosureActorScope {
  readonly tenantId: string;
  /** Yayınlanmış, yerine geçilecek versiyon. */
  readonly supersededVersionId: string;
  /** Yeni, içerik onayı tamamlanmış versiyon. */
  readonly supersedingVersionId: string;
  readonly actorUserId: string;
  readonly correctionReason: string;
}

export interface DisclosurePublicationTransitionResult {
  readonly disclosureVersionId: string;
  readonly previousStatus: string;
  readonly status: string;
  readonly replayed: boolean;
  /** Yalnız başarılı gönderimde dolu — §35.10 kalıcı provider kanıtı. */
  readonly providerMessageId?: string;
  /** Gönderim başarısızsa provider'ın KOD'u (detay client'a ASLA gitmez). */
  readonly sendFailureCode?: string;
}

/** F09 K1 — kapatma sonucu; denetim kaydındaki "müvekkile ulaşmış olabilir" işaretini de taşır. */
export interface DisclosureSendClosureResult extends DisclosurePublicationTransitionResult {
  readonly mayHaveReachedClient: boolean;
}

function publicationMessage(code: ClientFinancialDisclosurePublicationErrorCode): string {
  const messages: Record<ClientFinancialDisclosurePublicationErrorCode, string> = {
    DISCLOSURE_PUBLICATION_NOT_ELIGIBLE:
      'Actor is not eligible to send or publish a client financial disclosure.',
    DISCLOSURE_PUBLICATION_TENANT_MISMATCH:
      'Publication actor is outside the disclosure tenant scope.',
    DISCLOSURE_PUBLICATION_PROVIDER_NOT_PRODUCTION:
      'Configured notification provider is not an approved production provider.',
    DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL:
      'Bildirimi isteyen ile onaylayanlar üç ayrı kişi değil; e-posta gönderilmedi. Gönderim daha önce denendiyse “Gönderimi kapat”, hiç denenmediyse “Vazgeç / iptal et” ile kapatın; sonra yeni bildirim hazırlayıp ayrı kişilere onaylatın.',
    DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN:
      'E-posta gönderilmedi: bildirimi isteyenin ya da onaylayanlardan birinin kişi kartı veya kartında tek ve geçerli TCKN yok. Kart tamamlanınca yeniden deneyin.',
    DISCLOSURE_PUBLICATION_LAWYER_REQUIRED:
      'E-posta gönderilmedi: bildirimi onaylayanlardan en az biri stajyer olmayan, etkin bir avukat olmalıdır. Gönderim daha önce denendiyse “Gönderimi kapat”, hiç denenmediyse “Vazgeç / iptal et” ile kapatıp yeni bildirim hazırlayın.',
    DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND:
      'Disclosure version was not found in the requested tenant scope.',
    DISCLOSURE_PUBLICATION_STATUS_INVALID:
      'Disclosure version is not in the exact lifecycle state this transition requires.',
    DISCLOSURE_PUBLICATION_VERSION_TERMINAL:
      'Disclosure version is superseded, cancelled or reversed and may not be published.',
    DISCLOSURE_PUBLICATION_STALE_SNAPSHOT:
      'Disclosure snapshot changed after approval; publication is refused.',
    DISCLOSURE_PUBLICATION_CONTENT_HASH_MISMATCH:
      'Persisted notification content failed hash re-verification.',
    DISCLOSURE_PUBLICATION_RECIPIENT_CHANGED:
      'Approved recipient binding changed after approval; publication is refused.',
    DISCLOSURE_PUBLICATION_RECIPIENT_MISSING:
      'Approved recipient binding is absent; nothing may be dispatched.',
    DISCLOSURE_PUBLICATION_SEND_ALREADY_CLAIMED:
      'Another dispatcher already claimed the send for this disclosure version.',
    DISCLOSURE_PUBLICATION_SEND_PROOF_MISSING:
      'Publication requires a persistent provider message id; none is present.',
    DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED:
      'Delivery evidence is uncertain; resending is blocked pending reconciliation.',
    DISCLOSURE_PUBLICATION_ALREADY_PUBLISHED:
      'Disclosure version is already published; a second publication is refused.',
    DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID:
      'Supersession pair is not a valid published-to-approved succession within one disclosure.',
    DISCLOSURE_PUBLICATION_SOURCE_CHANGED:
      'The collection or distribution record this disclosure is based on has changed; this version may not be sent or published.',
    DISCLOSURE_PUBLICATION_CLIENT_INACTIVE: CLIENT_INACTIVE.message,
    DISCLOSURE_PUBLICATION_ACCEPTED_CLIENT_INACTIVE:
      `E-posta sağlayıcı tarafından kabul edildi; müvekkil pasif olduğu için portalda yayımlanmadı. Müvekkil etkinleştirilince yayın, e-posta yeniden gönderilmeden tamamlanabilir. ${CLIENT_REACTIVATION_UNAVAILABLE}`,
    DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION:
      'A concurrent lifecycle transition already advanced this disclosure version.',
    DISCLOSURE_PUBLICATION_CANCEL_NOT_ALLOWED:
      'Disclosure version may not be cancelled: its send was already claimed, it carries provider evidence, it is published, or the reason is invalid.',
    DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED:
      'Disclosure send may not be closed: it was never attempted, the provider accepted it, the version is published, or the reason is invalid.',
    DISCLOSURE_PUBLICATION_SEND_IN_PROGRESS:
      'The provider call for this send may still be in progress; it may not be closed before the safety period ends.',
  };
  return messages[code];
}
