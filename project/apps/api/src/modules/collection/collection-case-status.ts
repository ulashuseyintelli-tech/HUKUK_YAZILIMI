import type { Prisma } from '@prisma/client';
import { lockCaseOrderForChange } from '../../common/case-task-order';
import { limited } from '../../common/f03-boundary';
import { FINANCIAL_CASE_CLOSE_STATUSES, INTEREST_GATED_CLOSE_STATUSES } from '../case-status/financial-case-close.constants';

/** Tahsilat yazılamayan dosya durumları. */
const CLOSED_STATUSES = ['HITAM', 'INFAZ'];

export const isClosedForCollection = (status: unknown): boolean => CLOSED_STATUSES.includes(String(status));

export const CASE_CLOSURE_FIELDS = { caseStatus: true, status: true, isArchived: true } as const;
type CaseClosure = { caseStatus?: unknown; status?: unknown; isArchived?: boolean | null };

/**
 * İptal borcu yeniden doğurur; dosyayı kapatan HER durumda (mali kapanış, sulh / feragat / azil, eski durum alanı, arşiv) durur. Tahsilat
 * yazımı daha dardır (`isClosedForCollection`): aciz, temlik ve benzeri dosyaya para gelebilir.
 */
export const isClosedForCancel = (file: CaseClosure | null | undefined): boolean =>
  FINANCIAL_CASE_CLOSE_STATUSES.has(String(file?.caseStatus)) || INTEREST_GATED_CLOSE_STATUSES.has(String(file?.caseStatus))
  || ['CLOSED', 'ARCHIVED'].includes(String(file?.status)) || file?.isArchived === true;

export const COLLECTION_CANCEL_CASE_CLOSED = {
  code: 'COLLECTION_CANCEL_CASE_CLOSED',
  message: 'Tahsilat iptal edilemez: dosya kapalı ya da arşivde ve iptal borcu yeniden doğurur. Önce dosyayı yeniden açın (arşivdeyse arşivden çıkarın), sonra iptali isteyin.',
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
export async function isCaseClosedUnderLock(
  tx: Prisma.TransactionClient, tenantId: string, caseId: string,
  isClosed: (file: CaseClosure | null | undefined) => boolean = (file) => isClosedForCollection(file?.caseStatus),
): Promise<boolean> {
  if (limited) return isClosed(await tx.case.findFirst({ where: { id: caseId, tenantId }, select: CASE_CLOSURE_FIELDS }));
  await lockCaseOrderForChange(tx, [caseId]);
  const rows = await tx.$queryRaw<{ caseStatus: string; status: string; isArchived: boolean }[]>`
    SELECT "caseStatus"::text AS "caseStatus", "status"::text AS "status", "isArchived" FROM "Case" WHERE "id" = ${caseId} AND "tenantId" = ${tenantId} FOR SHARE`;
  return isClosed(rows[0]);
}
