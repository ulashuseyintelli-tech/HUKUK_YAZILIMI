import { ConflictException, NotFoundException } from '@nestjs/common';
import type { LegalCaseStatus, Prisma } from '@prisma/client';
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
 * Yarış: talebi açan da statüyü değiştiren de önce dosya satırını kilitler (`lockCaseStatus`), denetim kilit ALTINDA yapılır.
 * Böylece biri ötekinin yazdığını görmeden ilerleyemez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseStatusService.changeStatus() / assertNoPendingFinancialClose() → POST /case-status/:caseId/change ve onaylı statü
 *   talebinin yürütücüsü (OfficeApprovalExecutorService)
 * - CaseService.update() → PUT /cases/:id (eski `Case.status` alanı)
 * - FinancialCaseCloseApprovalService.requestApproval() → yalnız kilit
 * </remarks>
 */
export const CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE = 'CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE';

const CLOSE_STATUS_LABELS: Readonly<Record<string, string>> = {
  HITAM: 'Hitam',
  INFAZ: 'İnfaz',
  MUVEKKILE_IADE: 'Müvekkile İade',
  ACIZ: 'Aciz',
  BATAK: 'Batak',
  MAHSUP: 'Mahsup',
  TEMLIK: 'Temlik',
};

export class PendingFinancialCloseException extends ConflictException {
  constructor(readonly approvalRequestId: string, closeStatus: string | undefined, requestedAt: Date) {
    const label = closeStatus && CLOSE_STATUS_LABELS[closeStatus];
    const day = turkeyCalendarDate(requestedAt).split('-').reverse().join('.');
    super({
      code: CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE,
      message:
        `Bu dosya ${label ? `"${label}" statüsüyle ` : ''}mali kapanış onayı bekliyor (talep tarihi ${day}). ` +
        'Onay sonuçlanana kadar dosyanın statüsü değiştirilemez. ' +
        "Onay yetkilisi talebi Onay Kutusu'nda onaylayabilir ya da reddedebilir; talebi açan kişi Onay Kutusu'nun Taleplerim sekmesinden geri çekebilir. " +
        'Talep sonuçlandıktan sonra değişikliği yeniden yapın.',
      approvalRequestId,
    });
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
  const intent = pending.savedIntent as Partial<FinancialCaseCloseSavedIntent> | null;
  throw new PendingFinancialCloseException(pending.id, intent?.status, pending.createdAt);
}

/** Dosya satırını işlem sonuna kadar kilitler ve kilit altındaki GÜNCEL statüyü döner (alt kayıtların bağları engellenmez). */
export async function lockCaseStatus(
  tx: Prisma.TransactionClient,
  tenantId: string,
  caseId: string,
): Promise<{ caseStatus: LegalCaseStatus; isAutomationEnabled: boolean }> {
  const [row] = await tx.$queryRaw<Array<{ caseStatus: LegalCaseStatus; isAutomationEnabled: boolean }>>`
    SELECT "caseStatus"::text AS "caseStatus", "isAutomationEnabled" FROM "Case"
    WHERE "id" = ${caseId} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
  if (!row) throw new NotFoundException('Dosya bulunamadı');
  return row;
}

/** Bekleyen kapanış reddini denetime yazar (geri alınan işlemin DIŞINDA) ve hatayı olduğu gibi iletir. Gerekçe metni yazılmaz. */
export async function auditPendingFinancialCloseRefusal<T>(
  audit: AuditService | undefined,
  attempt: { tenantId: string; caseId: string; actorUserId: string; refusedStatus: string },
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PendingFinancialCloseException) {
      await audit?.log({
        tenantId: attempt.tenantId,
        action: 'CASE_STATUS_CHANGE_REFUSED',
        entityType: 'CASE',
        entityId: attempt.caseId,
        userId: attempt.actorUserId,
        description: 'Statü değişikliği reddedildi: dosya mali kapanış onayı bekliyor',
        decisionResult: 'DENY',
        reasonCode: CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE,
        metadata: { approvalRequestId: error.approvalRequestId, refusedStatus: attempt.refusedStatus },
      });
    }
    throw error;
  }
}
