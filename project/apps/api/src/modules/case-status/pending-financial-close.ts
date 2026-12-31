import { ConflictException, NotFoundException } from '@nestjs/common';
import type { LegalCaseStatus, Prisma } from '@prisma/client';
import { lockCaseOrderForChange } from '../../common/case-task-order';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import type { AuditService } from '../audit/audit.service';
import {
  FINANCIAL_CASE_CLOSE_ACTION_CODE,
  FINANCIAL_CASE_CLOSE_TARGET_TYPE,
  type FinancialCaseCloseSavedIntent,
} from './financial-case-close.constants';

/**
 * K-EK-04 (owner kararı FINAL R03 §3, 23.12.2026): "mali kapanış onayı beklerken başka statü üzerinden kapanışa izin verme;
 * meşru onay yolunu koru, anlaşılır ret ve kayıt sağla."
 *
 * Bekleyen `FINANCIAL_CASE_CLOSE` talebi olan dosyanın statüsü, talep sonuçlanana kadar (onay, ret, revizyon, geri çekme)
 * yalnız o talebin onayıyla değişir. Onayın kendisi (`approveFinancialCaseClose`) bu denetimden geçmez.
 *
 * Onaylanan kapanış da, ondan ÖNCE onaylanmış bir statü talebiyle geri açılmaz (`assertApprovalNotOlderThanFinancialClose`).
 *
 * Yarış: talebi açan da statüyü değiştiren de önce dosya satırını kilitler (`lockCaseStatus`), denetim kilit ALTINDA yapılır.
 * Böylece biri ötekinin yazdığını görmeden ilerleyemez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseStatusService.changeStatus() / assertNoPendingFinancialClose() → POST /case-status/:caseId/change ve onaylı statü
 *   talebinin yürütücüsü (OfficeApprovalExecutorService)
 * - CaseService.update() → PUT /cases/:id (eski `Case.status` alanı)
 * - ActionHandlerService `update_case_status` → icrabot v28 eylemleri (eski `Case.status` alanı; Y-27)
 * - FinancialCaseCloseApprovalService.requestApproval() → kilit; kapanış beklerken gelen başka kapanış isteğinin ret kaydı
 * </remarks>
 */
export const CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE = 'CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE';
export const CASE_STATUS_APPROVAL_OLDER_THAN_FINANCIAL_CLOSE = 'CASE_STATUS_APPROVAL_OLDER_THAN_FINANCIAL_CLOSE';
export const PENDING_FINANCIAL_CLOSE_REFUSAL = 'Statü değişikliği reddedildi: dosya mali kapanış onayı bekliyor';

const CLOSE_STATUS_LABELS: Readonly<Record<string, string>> = {
  HITAM: 'Hitam',
  INFAZ: 'İnfaz',
  MUVEKKILE_IADE: 'Müvekkile İade',
  ACIZ: 'Aciz',
  BATAK: 'Batak',
  MAHSUP: 'Mahsup',
  TEMLIK: 'Temlik',
  SULH: 'Sulh',
  FERAGAT: 'Feragat',
  AZIL: 'Azil',
};

/** Mali kapanış onayına takılan statü değişikliği (409). `approvalRequestId` kapanış talebidir; `refusal` ret kaydının açıklaması. */
export class FinancialCloseStatusRefusal extends ConflictException {
  constructor(readonly code: string, readonly approvalRequestId: string, message: string, readonly refusal: string) {
    super({ code, message, approvalRequestId });
  }
}

/** Bekleyen mali kapanış talebi varsa 409. Kesin karar kilit altındaki çağrıdır; kilitsiz çağrı yalnız erken rettir. */
export async function assertNoPendingFinancialClose(db: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<void> {
  const pending = await db.officeApprovalRequest.findFirst({
    where: {
      tenantId,
      actionCode: FINANCIAL_CASE_CLOSE_ACTION_CODE,
      targetType: FINANCIAL_CASE_CLOSE_TARGET_TYPE,
      targetRef: caseId,
      status: 'PENDING_APPROVAL',
    },
    select: { id: true, savedIntent: true, createdAt: true },
  });
  if (!pending) return;
  const label = CLOSE_STATUS_LABELS[(pending.savedIntent as Partial<FinancialCaseCloseSavedIntent> | null)?.status ?? ''];
  const day = turkeyCalendarDate(pending.createdAt).split('-').reverse().join('.');
  throw new FinancialCloseStatusRefusal(
    CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE,
    pending.id,
    `Bu dosya ${label ? `"${label}" statüsüyle ` : ''}mali kapanış onayı bekliyor (talep tarihi ${day}). ` +
      'Onay sonuçlanana kadar dosyanın statüsü değiştirilemez. ' +
      "Onay yetkilisi talebi Onay Kutusu'nda onaylayabilir ya da reddedebilir; talebi açan kişi Onay Kutusu'nun Taleplerim sekmesinden geri çekebilir. " +
      'Talep sonuçlandıktan sonra değişikliği yeniden yapın.',
    PENDING_FINANCIAL_CLOSE_REFUSAL,
  );
}

/**
 * Onaylı statü talebini zamanlayıcı sonradan yürütür; bekleyen kapanış yüzünden reddedileni de yeniden dener. Kapanış bu arada
 * onaylandıysa son karar kapanıştır: ondan önce onaylanmış talep kapanmış dosyayı geri açamaz. Kapanıştan sonra onaylanan talep
 * etkilenmez. Dosya kilidi altında çağrılır (karar anı okunamazsa kısıtlayıcı davranır).
 */
export async function assertApprovalNotOlderThanFinancialClose(
  db: Prisma.TransactionClient,
  tenantId: string,
  caseId: string,
  approvalRequestId: string,
): Promise<void> {
  const change = await db.officeApprovalRequest.findFirst({ where: { id: approvalRequestId, tenantId }, select: { decidedAt: true } });
  const close = await db.officeApprovalRequest.findFirst({
    where: {
      tenantId,
      actionCode: FINANCIAL_CASE_CLOSE_ACTION_CODE,
      targetType: FINANCIAL_CASE_CLOSE_TARGET_TYPE,
      targetRef: caseId,
      status: 'APPROVED',
      decidedAt: { gt: change?.decidedAt ?? new Date(0) },
    },
    select: { id: true },
  });
  if (!close) return;
  throw new FinancialCloseStatusRefusal(
    CASE_STATUS_APPROVAL_OLDER_THAN_FINANCIAL_CLOSE,
    close.id,
    'Dosya, bu statü talebinin onayından sonra mali kapanış onayıyla kapandı; eski onay uygulanmaz. Statü yine de değişecekse yeni talep açın.',
    'Onaylı statü talebi uygulanmadı: dosya bu onaydan sonra mali kapanış onayıyla kapandı',
  );
}

/** Dosya satırını işlem sonuna kadar kilitler ve kilit altındaki GÜNCEL statüyü döner (alt kayıtların bağları engellenmez). */
export async function lockCaseStatus(
  tx: Prisma.TransactionClient,
  tenantId: string,
  caseId: string,
): Promise<{ caseStatus: LegalCaseStatus; isAutomationEnabled: boolean; status: string }> {
  await lockCaseOrderForChange(tx, [caseId]);
  const [row] = await tx.$queryRaw<Array<{ caseStatus: LegalCaseStatus; isAutomationEnabled: boolean; status: string }>>`
    SELECT "caseStatus"::text AS "caseStatus", "isAutomationEnabled", "status"::text AS "status" FROM "Case"
    WHERE "id" = ${caseId} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
  if (!row) throw new NotFoundException('Dosya bulunamadı');
  return row;
}

/** `actorUserId` yoksa istek otomatik eylemden gelmiştir (icrabot `update_case_status`). */
type StatusAttempt = { tenantId: string; caseId: string; actorUserId?: string; refusedStatus: string };

/** Mali kapanışa takılan statü isteğinin denetim kaydı. Gerekçe metni yazılmaz. */
export async function recordFinancialCloseRefusal(
  audit: AuditService | undefined,
  attempt: StatusAttempt,
  { code, approvalRequestId, refusal }: Pick<FinancialCloseStatusRefusal, 'code' | 'approvalRequestId' | 'refusal'>,
): Promise<void> {
  await audit?.log({
    tenantId: attempt.tenantId,
    action: 'CASE_STATUS_CHANGE_REFUSED',
    entityType: 'CASE',
    entityId: attempt.caseId,
    userId: attempt.actorUserId,
    description: refusal,
    decisionResult: 'DENY',
    reasonCode: code,
    metadata: { approvalRequestId, refusedStatus: attempt.refusedStatus },
  });
}

/** Mali kapanış reddini denetime yazar (geri alınan işlemin DIŞINDA) ve hatayı olduğu gibi iletir. */
export async function auditPendingFinancialCloseRefusal<T>(
  audit: AuditService | undefined,
  attempt: StatusAttempt,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof FinancialCloseStatusRefusal) await recordFinancialCloseRefusal(audit, attempt, error);
    throw error;
  }
}
