import { ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/**
 * CLIENT-P2-U03-TRACK-B-I03 — APPROVAL WORKFLOW AND INTEGRITY GATES
 *
 * Canonical sözleşme: `CLIENT-GOVERNANCE-CHARTER.md` §35 (mimari) + §41 (owner approval
 * policy kararları, PR #1761 ile ratifiye). Bu dosya yalnız tip/sözleşme taşır; IO yoktur.
 *
 * SINIRLAR (§41.9):
 *   POLICY RATIFIED   != POLICY IMPLEMENTED
 *   APPROVAL ELIGIBLE != APPROVAL GRANTED
 *   APPROVED          != PUBLISHED
 */

/** Ofis onay talebinin `savedIntent` sözleşmesinin sürümü (payloadHash domain'i). */
export const CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_INTENT_CONTRACT_VERSION =
  'ClientFinancialDisclosureApprovalIntentV1';

/** Bildirim içeriği canonical hash sözleşmesinin sürümü (§35.9 içerik bağlaması). */
export const CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION =
  'ClientFinancialDisclosureNotificationContentV1';

/**
 * §41.2 KARAR 5 — ofis onayı `OfficeApprovalRequest` substrate'i üzerinden yürür.
 * Değer `ActionCode.CLIENT_FINANCIAL_DISCLOSURE_APPROVE` ile BİREBİR aynı olmalıdır;
 * dormant servis policy-engine'e bağımlı olmasın diye burada sabit olarak tutulur ve
 * `client-financial-disclosure-approval.policy.ts` içindeki compile-time eşitlik
 * kontrolü ikisinin ayrışmasını engeller.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE =
  'CLIENT_FINANCIAL_DISCLOSURE_APPROVE' as const;

/** `OfficeApprovalRequest.targetType` — hedef, disclosure aggregate'i değil VERSİYONUDUR (§35.8). */
export const CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE =
  'ClientFinancialDisclosureVersion';

/** 403 — yetkilendirme reddi (§41.2 KARAR 1/2/3/4). */
export const CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_AUTHORIZATION_ERROR_CODES = [
  'DISCLOSURE_APPROVAL_NOT_ELIGIBLE',
  'DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN',
  'DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION',
  'DISCLOSURE_APPROVAL_TENANT_MISMATCH',
  // K-A1 SINIR (bayrak OFFICE_APPROVAL_IDENTITY_PROOF_REQUIRED): taraflardan birinin kişi kimliği kanıtı yok.
  'DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN',
  // S34 (A): iki onaydan hiçbiri stajyer olmayan etkin avukattan gelmiyor.
  'DISCLOSURE_APPROVAL_LAWYER_REQUIRED',
] as const;

/**
 * 409 — yaşam döngüsü / bütünlük ihlali (§41.4/§41.5). Tek istisna `DISCLOSURE_APPROVAL_VERSION_NOT_FOUND`: 404
 * (F09 K10 — sürüm yok, başka büroda ya da işlemi yapanın göremediği dosyada; üçü ayırt edilemez).
 */
export const CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_INVARIANT_ERROR_CODES = [
  'DISCLOSURE_APPROVAL_VERSION_NOT_FOUND',
  'DISCLOSURE_APPROVAL_STATUS_INVALID',
  'DISCLOSURE_APPROVAL_VERSION_TERMINAL',
  'DISCLOSURE_APPROVAL_STALE_SNAPSHOT',
  'DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND',
  'DISCLOSURE_APPROVAL_REQUEST_MISMATCH',
  'DISCLOSURE_APPROVAL_REQUEST_CONSUMED',
  'DISCLOSURE_APPROVAL_CONTENT_REQUIRED',
  'DISCLOSURE_APPROVAL_CONTENT_HASH_MISMATCH',
  'DISCLOSURE_APPROVAL_CONCURRENT_TRANSITION',
  // PR-1.3: generic yuzey tarafindan tuketilmis fakat FD yasam dongusune
  // RECONCILE EDILEMEYEN karar (REJECTED / APPROVED_WITH_CHANGES / eksik karar kaydi).
  'DISCLOSURE_APPROVAL_UNSUPPORTED_CONSUMED_DECISION',
  // F09 R03 PR-1 (tercih 4): onay tamamlanırken kaynak (POSTED dağıtım + CONFIRMED tahsilat + parmak izi)
  // işlem anında yeniden okundu ve sürümün kayıtlı kaynağıyla tutmadı.
  'DISCLOSURE_APPROVAL_SOURCE_CHANGED',
] as const;

export type ClientFinancialDisclosureApprovalAuthorizationErrorCode =
  (typeof CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_AUTHORIZATION_ERROR_CODES)[number];

export type ClientFinancialDisclosureApprovalInvariantErrorCode =
  (typeof CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_INVARIANT_ERROR_CODES)[number];

export type ClientFinancialDisclosureApprovalErrorCode =
  | ClientFinancialDisclosureApprovalAuthorizationErrorCode
  | ClientFinancialDisclosureApprovalInvariantErrorCode;

/**
 * Yetkilendirme reddi (403). Ham Prisma hatası, SQLSTATE veya stack trace ASLA sızdırılmaz;
 * finansal payload, alıcı e-postası veya bildirim içeriği hata gövdesine YAZILMAZ.
 */
export class ClientFinancialDisclosureApprovalAuthorizationError extends ForbiddenException {
  constructor(readonly code: ClientFinancialDisclosureApprovalAuthorizationErrorCode) {
    super({
      statusCode: 403,
      error: 'Client Financial Disclosure Approval Authorization Denied',
      code,
      message: approvalMessage(code),
    });
    this.name = 'ClientFinancialDisclosureApprovalAuthorizationError';
  }
}

/** Yaşam döngüsü / bütünlük ihlali (409; bulunamayan sürüm 404). Sızıntı sınırı yukarıdakiyle aynıdır. */
export class ClientFinancialDisclosureApprovalError extends HttpException {
  constructor(readonly code: ClientFinancialDisclosureApprovalInvariantErrorCode) {
    const statusCode = code === 'DISCLOSURE_APPROVAL_VERSION_NOT_FOUND' ? HttpStatus.NOT_FOUND : HttpStatus.CONFLICT;
    super({
      statusCode,
      error: 'Client Financial Disclosure Approval Invariant Violation',
      code,
      message: approvalMessage(code),
    }, statusCode);
    this.name = 'ClientFinancialDisclosureApprovalError';
  }
}

/**
 * §41.3 canonical rol eşlemesi için gereken MİNİMUM okuma şekli. Yeni role enum'u veya
 * paralel yetki modeli ÜRETİLMEZ — mevcut `User` + `Lawyer` alanları okunur.
 */
export interface DisclosureApproverCandidate {
  readonly id: string;
  readonly isActive: boolean;
  readonly tenantId: string | null;
  readonly lawyer: {
    /** Okunduysa kartın bürosu da denetlenir; `isActive` zorunludur (alanı okumayan çağıran derlenmez). */
    readonly tenantId?: string | null;
    readonly isActive: boolean;
    readonly lawyerRank: string | null;
    readonly canApproveOfficeActions: boolean | null;
  } | null;
}

/** Ofis onay talebinin `savedIntent`i — finansal tutar TAŞIMAZ (§35.14 sızıntı sınırı). */
export interface DisclosureApprovalIntentV1 {
  readonly contractVersion: string;
  readonly tenantId: string;
  readonly disclosureId: string;
  readonly disclosureVersionId: string;
  readonly version: number;
  readonly snapshotHash: string;
}

/** §35.9 bildirim içeriği canonical hash payload'ı. */
export interface DisclosureNotificationContentPayloadV1 {
  readonly contractVersion: string;
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly snapshotHash: string;
  readonly notificationContent: string;
  readonly approvedRecipientEmail: string;
  readonly approvedRecipientPortalUserId: string | null;
}

export interface RequestOfficeApprovalInput {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly requesterUserId: string;
  /** F09 K10: işlemi yapanın dosya görünüm süzgeci (bayrak kapalı → yok); sürüm bu süzgeçle okunur. */
  readonly caseFilter?: Prisma.CaseWhereInput;
}

export interface CompleteOfficeApprovalInput {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  /**
   * F09 R03 PR-4 — İSTEĞE BAĞLI. Verilmezse talep, sürümün kendi bağından sunucuda çözülür; verilirse bu sürüme
   * ait olduğu aynen doğrulanır.
   */
  readonly approvalRequestId?: string;
  readonly approverUserId: string;
  /** F09 K10: işlemi yapanın dosya görünüm süzgeci (bayrak kapalı → yok); sürüm bu süzgeçle okunur. */
  readonly caseFilter?: Prisma.CaseWhereInput;
}

export interface RequestContentApprovalInput {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly requesterUserId: string;
  readonly approvedRecipientEmail: string;
  readonly approvedRecipientPortalUserId?: string | null;
  /** F09 K10: işlemi yapanın dosya görünüm süzgeci (bayrak kapalı → yok); sürüm bu süzgeçle okunur. */
  readonly caseFilter?: Prisma.CaseWhereInput;
}

export interface CompleteContentApprovalInput {
  readonly tenantId: string;
  readonly disclosureVersionId: string;
  readonly contentApproverUserId: string;
  /** F09 K10: işlemi yapanın dosya görünüm süzgeci (bayrak kapalı → yok); sürüm bu süzgeçle okunur. */
  readonly caseFilter?: Prisma.CaseWhereInput;
}

export interface DisclosureApprovalTransitionResult {
  readonly disclosureVersionId: string;
  /** Geçiş öncesi canonical statü. */
  readonly previousStatus: string;
  /** Geçiş sonrası canonical statü. */
  readonly status: string;
  /** Bu çağrı canonical geçişi ÜRETTİ mi, yoksa mevcut canonical sonucu mu döndürdü. */
  readonly replayed: boolean;
  /** Yalnız ofis onayı adımlarında dolu. */
  readonly approvalRequestId?: string;
  /**
   * Ofis onayı talebi ve içerik onayı talebi sonucunda dolu (talep edenden bağımsız onaycı sayısı; yalnız bilgi).
   * İki talepte de ofis onayını isteyenin kişi anahtarı yoksa sayım yapılamaz ve alan DÖNMEZ (0 uydurulmaz).
   * F09 K10: dosya görünüm kapsamı açıkken yalnız bu dosyayı görebilen onaycılar sayılır. Soru 51 (B) ve 17 (B): yalnız dosyanın mali
   * iznini taşıyan mali yetki sahibi ve ikinci mali yetkili sayılır; onay kutusuyla aynı sayıdır.
   */
  readonly independentApproverCount?: number;
  /**
   * F09 K10 — onay yeterliliği olduğu hâlde bu dosyayı göremediği için yukarıdaki sayıma GİRMEYEN kişi sayısı: eşik
   * altındaki sonucun nedeni. Yalnız sıfırdan büyükse döner (kapsam bayrağı kapalıyken hiç dönmez); yalnız bilgidir.
   */
  readonly approversWithoutCaseAccess?: number;
  /** Soru 51 (B), 17 (B) — sayının 0 olmasının nedeni; onay kutusunun koduyla aynıdır, metni ekran yazar. */
  readonly blockedReason?: 'NO_SECOND_FINANCE_APPROVER' | 'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS';
}

function approvalMessage(code: ClientFinancialDisclosureApprovalErrorCode): string {
  const messages: Record<ClientFinancialDisclosureApprovalErrorCode, string> = {
    DISCLOSURE_APPROVAL_NOT_ELIGIBLE:
      'Actor is not eligible to approve a client financial disclosure.',
    DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN:
      'The requester of a disclosure may not approve any of its approval stages.',
    DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN:
      'Onay verilmedi: bildirimi isteyenin ya da onaylayanlardan birinin kişi kartı veya kartında tek ve geçerli TCKN yok. Kart tamamlanınca onay verilebilir.',
    DISCLOSURE_APPROVAL_LAWYER_REQUIRED:
      'Onay verilmedi: bildirimi onaylayanlardan en az biri stajyer olmayan, etkin bir avukat olmalıdır.',
    DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION:
      'Office approver and content approver must be two distinct actors.',
    DISCLOSURE_APPROVAL_TENANT_MISMATCH: 'Approval actor is outside the disclosure tenant scope.',
    DISCLOSURE_APPROVAL_VERSION_NOT_FOUND:
      'Disclosure version was not found in the requested tenant scope.',
    DISCLOSURE_APPROVAL_STATUS_INVALID:
      'Disclosure version is not in the exact lifecycle state this transition requires.',
    DISCLOSURE_APPROVAL_VERSION_TERMINAL:
      'Disclosure version is superseded, cancelled or reversed and may not be approved.',
    DISCLOSURE_APPROVAL_STALE_SNAPSHOT:
      'Disclosure snapshot changed after the approval was requested; the approval is stale.',
    DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND: 'Office approval request was not found.',
    DISCLOSURE_APPROVAL_REQUEST_MISMATCH:
      'Office approval request does not belong to this disclosure version.',
    DISCLOSURE_APPROVAL_REQUEST_CONSUMED: 'Office approval request was already decided.',
    DISCLOSURE_APPROVAL_CONTENT_REQUIRED:
      'Notification content and approved recipient binding are required.',
    DISCLOSURE_APPROVAL_CONTENT_HASH_MISMATCH:
      'Persisted notification content failed hash re-verification.',
    DISCLOSURE_APPROVAL_UNSUPPORTED_CONSUMED_DECISION:
      'The approval request was consumed with a decision that cannot be reconciled into the disclosure lifecycle.',
    DISCLOSURE_APPROVAL_SOURCE_CHANGED:
      'The collection or distribution record this disclosure is based on has changed; this version may not be approved.',
    DISCLOSURE_APPROVAL_CONCURRENT_TRANSITION:
      'A concurrent lifecycle transition already advanced this disclosure version.',
  };
  return messages[code];
}
