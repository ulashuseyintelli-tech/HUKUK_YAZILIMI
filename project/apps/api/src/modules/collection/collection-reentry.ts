import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { CollectionSource, type Collection, type Prisma } from '@prisma/client';
import { LIVE_LEDGER_PAYMENT } from '../interest-engine/orchestration/accrued-interest-coverage';
import type { CreateCollectionDto } from './dto/collection.dto';

export const COLLECTION_REENTRY_CODE = {
  REASON_REQUIRED: 'COLLECTION_REENTRY_REASON_REQUIRED',
  NOT_CANCELLED: 'COLLECTION_REENTRY_NOT_CANCELLED',
  ALREADY_REENTERED: 'COLLECTION_ALREADY_REENTERED',
  REVERSAL_INCOMPLETE: 'COLLECTION_REVERSAL_INCOMPLETE',
  DISTRIBUTION_NOT_REVERSED: 'COLLECTION_REENTRY_DISTRIBUTION_NOT_REVERSED',
} as const;

const REASON_LIMIT = 500;

export function readReentryReason(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || reason.length > REASON_LIMIT) {
    throw new BadRequestException({ code: COLLECTION_REENTRY_CODE.REASON_REQUIRED, message: `Yeniden kayıt için gerekçe yazın (en çok ${REASON_LIMIT} karakter).` });
  }
  return reason;
}

const refuse = (code: string, reason: string) => new ConflictException({ code, message: `Tahsilat yeniden kaydedilmedi: ${reason}` });

/**
 * S32-A: yalnız iptal edilmiş, ters kaydı tamamlanmış ve daha önce yeniden kaydedilmemiş tahsilat yeniden kaydedilebilir. Çağıran
 * dosyanın mahsup kilidini tutar; satır burada kilitlenir.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.reenterCancelled().</remarks>
 */
export async function readReenterableCollectionInTx(tx: Prisma.TransactionClient, scope: { tenantId: string; caseId: string; collectionId: string }): Promise<Collection> {
  const { tenantId, caseId, collectionId } = scope;
  await tx.$queryRaw`SELECT "id" FROM "Collection" WHERE "id" = ${collectionId} AND "tenantId" = ${tenantId} AND "caseId" = ${caseId} FOR UPDATE`;
  const collection = await tx.collection.findFirst({ where: { id: collectionId, tenantId, caseId } });
  if (!collection) throw new NotFoundException('Tahsilat bulunamadı');
  if (collection.status !== 'CANCELLED') throw refuse(COLLECTION_REENTRY_CODE.NOT_CANCELLED, 'yalnız iptal edilmiş tahsilat yeniden kaydedilebilir.');
  if (await tx.collection.findFirst({ where: { tenantId, replacesCollectionId: collectionId }, select: { id: true } })) {
    throw refuse(COLLECTION_REENTRY_CODE.ALREADY_REENTERED, 'bu iptal daha önce yeniden kaydedildi. Yeni kaydı tahsilat listesinde bulabilirsiniz.');
  }
  const open = await tx.collection.count({
    where: { id: collectionId, OR: [{ ledgerEntries: { some: LIVE_LEDGER_PAYMENT } }, { allocationHold: { is: { status: { not: 'REVERSED' } } } }] },
  });
  if (open > 0) throw refuse(COLLECTION_REENTRY_CODE.REVERSAL_INCOMPLETE, 'iptalin ters kaydı tamamlanmamış.');
  // Müvekkile dağıtılmış para geri alınmadan aynı tahsilat ikinci kez dağıtılabilir hâle gelmez
  const marked = await tx.collectionDisposition.count({ where: { tenantId, caseId, collectionId, status: 'POSTED', manualReversalRequiredAt: { not: null } } });
  if (marked > 0) {
    const [open, closed] = await Promise.all((['OPEN', 'CLOSED'] as const).map((status) => tx.clientPayoutManualReversal.count({ where: { tenantId, caseId, collectionId, status } })));
    if (open > 0 || closed === 0) throw refuse(COLLECTION_REENTRY_CODE.DISTRIBUTION_NOT_REVERSED, 'iptal edilen tahsilat dağıtılmıştı ve dağıtımın geri alınması tamamlanmadı.');
  }
  return collection;
}

/** Yeniden kayıt iptal edilen kaydın bilgisini aynen taşır; değişen yalnız anahtar, bağ ve gerekçedir. SAF. */
export function reentryCommandOf(collection: Collection, input: { reason: string; confirmedNotSecurityDeposit?: boolean; payerIsPassive: boolean }): CreateCollectionDto {
  const text = (value: string | null) => value ?? undefined;
  return {
    caseId: collection.caseId,
    idempotencyKey: `reentry:${collection.id}`,
    // Haricî dosyanın pasif borçlusunda ilk giriş de borçluyu yazmaz (doğrulanmış tahsilat reddedilmez)
    ...(collection.caseDebtorId && !(input.payerIsPassive && collection.sourceType === CollectionSource.EXTERNAL_CASE) ? { caseDebtorId: collection.caseDebtorId } : {}),
    amount: Number(collection.amount),
    currency: collection.currency,
    type: collection.type,
    channel: collection.channel,
    date: collection.date.toISOString(),
    valueDate: collection.valueDate?.toISOString(),
    sourceType: collection.sourceType ?? undefined,
    sourceId: text(collection.sourceId),
    description: text(collection.description),
    receiptNo: text(collection.receiptNo),
    bankName: text(collection.bankName),
    accountNo: text(collection.accountNo),
    notes: text(collection.notes),
    ...(collection.payerName ? { payerName: collection.payerName } : {}),
    ...(collection.forwardingOfficeName ? { forwardingOfficeName: collection.forwardingOfficeName } : {}),
    ...(collection.designatedClaimItemId ? {
      debtDesignation: {
        claimItemId: collection.designatedClaimItemId, basis: collection.designationBasis,
        ...(collection.designationNoticeDate ? { noticeDate: collection.designationNoticeDate.toISOString().slice(0, 10) } : { noImmediateObjection: true }),
      },
    } : {}),
    ...(input.confirmedNotSecurityDeposit ? { confirmedNotSecurityDeposit: true } : {}),
  } as CreateCollectionDto;
}
