import type { Prisma } from "@prisma/client";
import { COLLECTION_VOID_ACTION_CODE, COLLECTION_VOID_TARGET_TYPE } from "./collection-cancel-executor";

export const PENDING_VOID_REASON = "Dosyada bir tahsilatın iptali onay bekliyor; iptal kesinleşirse borç yeniden doğar. Kapatma, iptal talebi sonuçlanınca değerlendirilir.";

/**
 * Dosyanın onaylı tahsilatlarından birinin iptali sonuçlanmamış mı? Onaylanmış ama henüz işlenmemiş iptal de beklemededir: işlenince
 * tahsilat zaten iptal durumuna geçer ve burada sayılmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CollectionService.checkCaseCompletion() → GET /collections/check-completion/:caseId
 * - readCaseDebtMetrics() → GET /policy-engine/cases/:caseId/next-actions
 * </remarks>
 */
export async function hasPendingCollectionVoid(db: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<boolean> {
  const collections = await db.collection.findMany({ where: { tenantId, caseId, status: "CONFIRMED" }, select: { id: true } });
  if (collections.length === 0) return false;
  const pending = await db.officeApprovalRequest.findFirst({
    where: {
      tenantId, actionCode: COLLECTION_VOID_ACTION_CODE, targetType: COLLECTION_VOID_TARGET_TYPE, targetRef: { in: collections.map(({ id }) => id) },
      status: { in: ["PENDING_APPROVAL", "APPROVED", "APPROVED_WITH_CHANGES", "REVISION_REQUESTED"] },
    },
    select: { id: true },
  });
  return pending !== null;
}
