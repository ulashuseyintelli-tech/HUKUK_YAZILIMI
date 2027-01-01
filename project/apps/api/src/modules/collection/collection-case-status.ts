import type { Prisma } from '@prisma/client';
import { lockCaseOrderForChange } from '../../common/case-task-order';
import { limited } from '../../common/f03-boundary';
import { LEGACY_CLOSED } from '../case-status/case-close-interest-gate';
import { FINANCIAL_CASE_CLOSE_STATUSES, INTEREST_GATED_CLOSE_STATUSES } from '../case-status/financial-case-close.constants';

/** Tahsilat yazılamayan dosya durumları. */
const CLOSED_STATUSES = ['HITAM', 'INFAZ'];

export const isClosedForCollection = (status: unknown): boolean => CLOSED_STATUSES.includes(String(status));

const CASE_CLOSURE_FIELDS = { caseStatus: true, status: true, isArchived: true } as const;
type CaseClosure = { caseStatus?: unknown; status?: unknown; isArchived?: boolean | null };

/**
 * İptal borcu yeniden doğurur; dosyayı kapatan HER durumda (mali kapanış, sulh / feragat / azil, eski durum alanı, arşiv) durur. Tahsilat
 * yazımı daha dardır (`isClosedForCollection`): aciz, temlik ve benzeri dosyaya para gelebilir.
 */
export const isClosedForCancel = (file: CaseClosure | null | undefined): boolean =>
  closedByStatus(file) || LEGACY_CLOSED.has(String(file?.status)) || file?.isArchived === true;

const closedByStatus = (file: CaseClosure | null | undefined): boolean =>
  FINANCIAL_CASE_CLOSE_STATUSES.has(String(file?.caseStatus)) || INTEREST_GATED_CLOSE_STATUSES.has(String(file?.caseStatus));

/**
 * Kapalı dosyada iptalin reddi. Yalnız eski durum alanı kapalı kalmışsa ileti bunu ve çıkışını söyler (U-MALI-5): kullanıcı dosyayı
 * açık görür. Statü yeniden kaydedilince o alan da açılır (`applyCaseStatusChange`).
 *
 * <remarks>Çağrıldığı yerler: CollectionService iptal talebi, executeCollectionCancelInTransaction().</remarks>
 */
export const collectionCancelCaseClosed = (file: CaseClosure | null | undefined) => ({
  code: 'COLLECTION_CANCEL_CASE_CLOSED',
  message: closedByStatus(file) || file?.isArchived === true
    ? 'Tahsilat iptal edilemez: dosya kapalı ya da arşivde ve iptal borcu yeniden doğurur. Önce dosyayı yeniden açın (arşivdeyse arşivden çıkarın), sonra iptali isteyin.'
    : 'Tahsilat iptal edilemez: dosyanın statüsü açık görünüyor ama eski durum alanı kapalı kalmış. Dosya statüsünü Derdest, İşlemde ya da Derkenar olarak yeniden kaydedin; o alan da açılır, sonra iptali isteyin.',
});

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
): Promise<boolean> {
  return isClosedForCollection((await readCaseClosureUnderLock(tx, tenantId, caseId))?.caseStatus);
}

/** `isCaseClosedUnderLock` ile aynı kilit ve okuma; satırın kendisi. Çağrıldığı yerler: CollectionService.requestCancel(), executeCollectionCancelInTransaction(). */
export async function readCaseClosureUnderLock(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<CaseClosure | null> {
  if (limited) return tx.case.findFirst({ where: { id: caseId, tenantId }, select: CASE_CLOSURE_FIELDS });
  await lockCaseOrderForChange(tx, [caseId]);
  const rows = await tx.$queryRaw<{ caseStatus: string; status: string; isArchived: boolean }[]>`
    SELECT "caseStatus"::text AS "caseStatus", "status"::text AS "status", "isArchived" FROM "Case" WHERE "id" = ${caseId} AND "tenantId" = ${tenantId} FOR SHARE`;
  return rows[0] ?? null;
}
