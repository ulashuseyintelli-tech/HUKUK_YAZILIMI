import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { lockCaseOrderForChange } from '../../common/case-task-order';
import { limited } from '../../common/f03-boundary';
import { readsLedgerShares } from '../../common/f03-read-fields';
import { caseRecoveryHidden } from '../work-scope-permission/case-recovery-scope';
import { LIVE_LEDGER_PAYMENT } from '../interest-engine/orchestration/accrued-interest-coverage';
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
 * Kapalı dosyada ödeme sayılmış alacak kalemi değiştirilmez, iptal ya da feragat edilmez: kapanışta doğrulanan hesap sonradan bozulurdu
 * (soru 49-A). Kural tahsilat iptaliyle aynıdır. Ödeme sayılmamış kalem ve yalnız "tahsil edildi" işareti bunun dışındadır.
 * Tahsilatı göremeyen kişiye kaleme ödeme sayılıp sayılmadığı söylenmez: kapalı dosyada her kalem için aynı yanıtı alır.
 *
 * <remarks>
 * Çağrıldığı yerler: ClaimItemService.createHighImpactApprovalRequest() (dosya kilitsiz okunur), OfficeApprovalDomainSyncService.applyClaimItemUpdateOrDelete().
 * </remarks>
 */
export async function assertPaidItemCaseOpen(
  tx: Prisma.TransactionClient, actor: { tenantId: string; userId: string | null }, item: { id: string; caseId: string }, patch: Readonly<Record<string, unknown>>, lock: boolean,
): Promise<void> {
  if (Object.keys(patch).every((key) => key === 'status') && patch.status === 'COLLECTED') return;
  const { tenantId, userId } = actor;
  const file = lock ? await readCaseClosureUnderLock(tx, tenantId, item.caseId)
    : await tx.case.findFirst({ where: { id: item.caseId, tenantId }, select: CASE_CLOSURE_FIELDS });
  if (!isClosedForCancel(file)) return;
  const hidden = !userId || (await caseRecoveryHidden(tx, tenantId, userId, item.caseId));
  if (!hidden) {
    const shares = (await readsLedgerShares(tx)) ? [{ ledgerAllocations: { some: { ledgerEntry: LIVE_LEDGER_PAYMENT } } }] : [];
    if (!(await tx.claimItem.findFirst({ where: { id: item.id, tenantId, OR: [{ collectedAmount: { gt: 0 } }, ...shares] }, select: { id: true } }))) return;
  }
  throw new ConflictException({
    code: 'CLAIM_ITEM_CASE_CLOSED',
    message: `Alacak kalemi değiştirilemez ya da iptal edilemez: dosya kapalı ya da arşivde${hidden ? '' : ' ve bu kaleme ödeme sayılmış'}. Önce dosyayı yeniden açın (arşivdeyse arşivden çıkarın); statü açık görünüyorsa yeniden kaydedin, sonra isteyin.`,
  });
}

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

/** `isCaseClosedUnderLock` ile aynı kilit ve okuma; satırın kendisi. Çağrıldığı yerler: assertPaidItemCaseOpen(), CollectionService.requestCancel(), executeCollectionCancelInTransaction(). */
export async function readCaseClosureUnderLock(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<CaseClosure | null> {
  if (limited) return tx.case.findFirst({ where: { id: caseId, tenantId }, select: CASE_CLOSURE_FIELDS });
  await lockCaseOrderForChange(tx, [caseId]);
  const rows = await tx.$queryRaw<{ caseStatus: string; status: string; isArchived: boolean }[]>`
    SELECT "caseStatus"::text AS "caseStatus", "status"::text AS "status", "isArchived" FROM "Case" WHERE "id" = ${caseId} AND "tenantId" = ${tenantId} FOR SHARE`;
  return rows[0] ?? null;
}
