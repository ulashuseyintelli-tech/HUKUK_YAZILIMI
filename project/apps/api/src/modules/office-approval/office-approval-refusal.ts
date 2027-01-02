import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';

/**
 * FINAL R03 / K-EK-11 (S04-B1) — onay kararı ve onay devri retlerinin makine okunur neden kodları.
 *
 * Gövde: `{ statusCode, error, code, message }`. HTTP durumu, `error` ve istisna sınıfı önceki kodsuz retle aynıdır;
 * istemci nedeni iletiden ÇIKARMAZ, `code` okur. Bulunamayan TALEP kod taşımaz (`approvalRequestNotFound`).
 * Zaten kodlu retler (APPROVAL_IDENTITY_UNPROVEN, OFFICE_APPROVAL_DECISION_DENIED_VIEWER, DOMAIN_ACTION_REQUIRED,
 * APPROVAL_AUTHORITY_CONFLICT) kendi tanımlarında kalır.
 */
export const OFFICE_APPROVAL_REFUSAL_CODES = [
  // Onay talebi: okuma, karar, geri çekme
  'OFFICE_APPROVAL_STATUS_FILTER_INVALID',
  'OFFICE_APPROVAL_STATUS_CONFLICT',
  'OFFICE_APPROVAL_CONCURRENT_CHANGE',
  'OFFICE_APPROVAL_REQUEST_STALE',
  'OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED',
  'OFFICE_APPROVAL_TARGET_CONFLICT',
  'OFFICE_APPROVAL_NOT_ELIGIBLE',
  'OFFICE_APPROVAL_LAWYER_CARD_REQUIRED',
  'OFFICE_APPROVAL_EFFECT_HIDDEN',
  'OFFICE_APPROVAL_NOT_REQUESTER',
  'OFFICE_APPROVAL_NOTE_REQUIRED',
  'OFFICE_APPROVAL_REPLACEMENT_REQUIRED',
  'OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED',
  'SELF_APPROVAL_FORBIDDEN',
  'OFFICE_APPROVAL_IDENTITY_CHANGED',
  'EXPENSE_NOT_FOUND',
  // Süreli onay devri: devralanın kararı
  'APPROVAL_DELEGATION_NOT_STARTED',
  'APPROVAL_DELEGATION_EXPIRED',
  'APPROVAL_DELEGATION_REVOKED',
  'APPROVAL_DELEGATION_NOT_APPLICABLE',
  'APPROVAL_DELEGATION_CHANGES_NOT_ALLOWED',
  // Süreli onay devri: oluşturma, listeleme, geri alma
  'APPROVAL_DELEGATION_ACTOR_NOT_ELIGIBLE',
  'APPROVAL_DELEGATION_DELEGATE_NOT_ELIGIBLE',
  'APPROVAL_DELEGATION_DELEGATE_NOT_FOUND',
  'APPROVAL_DELEGATION_TO_SELF',
  'APPROVAL_DELEGATION_SCOPE_INVALID',
  'APPROVAL_DELEGATION_TIME_INVALID',
  'APPROVAL_DELEGATION_PERIOD_INVALID',
  'APPROVAL_DELEGATION_PERIOD_PAST',
  'APPROVAL_DELEGATION_OVERLAP',
  'APPROVAL_DELEGATION_OFFICE_NOT_FOUND',
  'APPROVAL_DELEGATION_NOT_FOUND',
  'APPROVAL_DELEGATION_NOT_OWNER',
] as const;
export type OfficeApprovalRefusalCode = (typeof OFFICE_APPROVAL_REFUSAL_CODES)[number];

const REFUSALS = {
  400: { Exception: BadRequestException, error: 'Bad Request' },
  403: { Exception: ForbiddenException, error: 'Forbidden' },
  404: { Exception: NotFoundException, error: 'Not Found' },
  409: { Exception: ConflictException, error: 'Conflict' },
} as const;
type RefusalStatus = keyof typeof REFUSALS;

export function approvalRefusal(statusCode: RefusalStatus, code: OfficeApprovalRefusalCode, message: string): HttpException {
  const { Exception, error } = REFUSALS[statusCode];
  return new Exception({ statusCode, error, code, message });
}

/**
 * Var olmayan, başka bürodaki ve görme yetkisi olmayan talep AYNI yanıtı alır: gizli kaydın depo genelindeki üç alanlı
 * 404'ü. Neden kodu bilerek YOKTUR; dosya kapsamı kapıları ve öteki modüller gizli talebi düz 404 ile reddeder, fazladan
 * bir alan "yok" ile "var ama görünmüyor" durumlarını ayırt ettirirdi.
 */
export const approvalRequestNotFound = () => new NotFoundException('Onay talebi bulunamadı.');

/**
 * Karar transaction'ında hedef kaydın kendi kuralından gelen KODSUZ ret (ör. dağıtım artık beklenen durumda değil) karar
 * yüzeyinin koduyla döner; sınıf, durum ve ileti aynı kalır. Kodlu ret ve HTTP reddi olmayan hata aynen geçer.
 */
export function withTargetRefusalCode(error: unknown): unknown {
  if (!(error instanceof HttpException)) return error;
  const status = error.getStatus();
  const body = error.getResponse();
  if (!(status in REFUSALS) || (typeof body === 'object' && 'code' in body)) return error;
  return approvalRefusal(status as RefusalStatus, 'OFFICE_APPROVAL_TARGET_CONFLICT', error.message);
}
