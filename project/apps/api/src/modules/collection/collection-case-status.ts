import type { Prisma } from '@prisma/client';
import { lockCaseOrderForChange } from '../../common/case-task-order';
import { limited } from '../../common/f03-boundary';

/** Tahsilat yazılamayan dosya durumları. */
const CLOSED_STATUSES = ['HITAM', 'INFAZ'];

export const isClosedForCollection = (status: unknown): boolean => CLOSED_STATUSES.includes(String(status));

export const COLLECTION_CANCEL_CASE_CLOSED = {
  code: 'COLLECTION_CANCEL_CASE_CLOSED',
  message: 'Tahsilat iptal edilemez: dosya kapalı ve iptal borcu yeniden doğurur. Önce dosyayı yeniden açın, sonra iptali isteyin.',
} as const;

/**
 * Dosyanın mahsup kilidi (COL-LOCK-001) ALINDIKTAN sonraki güncel durumu. Kilit beklenirken onaylanan kapanış burada görülür; satır
 * işlem sonuna kadar paylaşımlı kilitlenir, kapanış da bu para yazımının sonucunu görmeden ilerleyemez. Kısıtlı profilin rolü dosya
 * satırını kilitleyemez; orada durum yalnız yeniden okunur.
 *
 * <remarks>
 * Çağrıldığı yerler: CollectionService.create() / completeHeldAllocation(), executeCollectionCancelInTransaction().
 * </remarks>
 */
export async function isCaseClosedUnderLock(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<boolean> {
  if (limited) {
    const row = await tx.case.findFirst({ where: { id: caseId, tenantId }, select: { caseStatus: true } });
    return isClosedForCollection(row?.caseStatus);
  }
  await lockCaseOrderForChange(tx, [caseId]);
  const rows = await tx.$queryRaw<{ caseStatus: string }[]>`
    SELECT "caseStatus"::text AS "caseStatus" FROM "Case" WHERE "id" = ${caseId} AND "tenantId" = ${tenantId} FOR SHARE`;
  return isClosedForCollection(rows[0]?.caseStatus);
}
