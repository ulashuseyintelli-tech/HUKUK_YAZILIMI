import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AccountingJournalWriterService } from '../accounting-journal';
import { sumPayoutRefunds } from '../accounting-journal/client-payout-refund-lines';
import type { AuditService } from '../audit/audit.service';
import { writeClientOffsetReversal } from './client-offset-reversal-entry';
import { ClientSettlementReadService } from './client-settlement-read.service';
import type { DispositionReversalTarget } from './disposition-reversal-entries';
import { clientOffsetLockKey } from './expense-remaining-lock';
import { payoutLockKey } from './payout-lock';

const ZERO = new Prisma.Decimal(0);
export const CANCELLED_COLLECTION_OFFSET_REASON = 'Mahsubun dayandığı tahsilat iptal edildi; mahsup iptalle birlikte geri alındı.';

interface PayableParty { readonly caseClientId: string; readonly clientId: string }

/**
 * İptal edilen dağıtımın ilgilendirdiği bütün masraf ve ödeme kilitlerini, ilk yazımdan ÖNCE ve tek sırayla alır: önce masraf kalanı
 * (anahtar sırası), sonra müvekkile ödeme. Mahsup ve ödeme aynı anahtarları aynı sırayla alır; kilit beklenirken yazılan mahsup görülür.
 *
 * <remarks>Çağrıldığı yerler: executeCollectionCancelInTransaction() → ters kayıtlardan önce.</remarks>
 */
export async function lockCancelledDistribution(tx: Prisma.TransactionClient, target: DispositionReversalTarget): Promise<{ currency: string; parties: PayableParty[] }> {
  const { tenantId, caseId, id } = target;
  const { currency, lines } = await tx.collectionDisposition.findUniqueOrThrow({
    where: { id }, select: { currency: true, lines: { where: { type: 'CLIENT_PAYABLE', caseClientId: { not: null } }, select: { caseClientId: true } } },
  });
  const links = [...new Set(lines.map((line) => line.caseClientId!))].sort();
  const parties = links.length === 0 ? [] : (await tx.caseClient.findMany({ where: { id: { in: links }, caseId }, select: { id: true, clientId: true }, orderBy: { id: 'asc' } }))
    .map((link) => ({ caseClientId: link.id, clientId: link.clientId }));
  const reimbursed = await tx.collectionDispositionExpenseApplication.findMany({ where: { tenantId, collectionDispositionId: id, kind: 'APPLY' }, select: { expenseRequestId: true, currency: true } });
  const requests = reimbursed.length === 0 ? [] : await tx.expenseRequest.findMany({ where: { id: { in: reimbursed.map((row) => row.expenseRequestId) }, tenantId, caseId }, select: { id: true, clientId: true } });
  const clientOf = new Map(requests.map((request) => [request.id, request.clientId]));
  const offsetKeys = new Set([
    ...parties.map((party) => clientOffsetLockKey(tenantId, party.clientId, currency)),
    ...reimbursed.flatMap((row) => { const clientId = clientOf.get(row.expenseRequestId); return clientId ? [clientOffsetLockKey(tenantId, clientId, row.currency)] : []; }),
  ]);
  const payoutKeys = parties.map((party) => payoutLockKey(tenantId, caseId, party.caseClientId, currency)).sort();
  for (const key of [...[...offsetKeys].sort(), ...payoutKeys]) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  return { currency, parties };
}

/**
 * Dayandığı para iptalle geri giden mahsubu geri alır: masraf yeniden açılır, müvekkil büroya olmayan bir parayla borçlu / alacaklı
 * kalmaz. Yalnız açık KALAN kadar mahsup, en yenisinden başlanarak ve bütünüyle geri alınır; dosyanın öteki tahsilatlarının
 * karşıladığı mahsuba dokunulmaz. Müvekkile ödenmiş para mahsup değildir: iade takibinde kalır, açığa sayılmaz.
 *
 * <remarks>Çağrıldığı yerler: executeCollectionCancelInTransaction() → dağıtım işaretlendikten ve kilitler alındıktan sonra.</remarks>
 */
export async function reverseUnfundedOffsets(
  tx: Prisma.TransactionClient,
  deps: { journalWriter: AccountingJournalWriterService; audit?: AuditService },
  target: DispositionReversalTarget,
  locked: { currency: string; parties: readonly PayableParty[] },
  actorUserId: string,
): Promise<number> {
  const { tenantId, caseId, collectionId } = target;
  const { currency } = locked;
  const read = new ClientSettlementReadService(tx as PrismaService);
  let count = 0;
  for (const { caseClientId } of locked.parties) {
    const applied = await tx.clientOffset.findMany({ where: { tenantId, currency, kind: 'APPLY', payableCaseId: caseId, payableCaseClientId: caseClientId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const reversed = new Set((await tx.clientOffset.findMany({ where: { tenantId, reversesOffsetId: { in: applied.map((row) => row.id) } }, select: { reversesOffsetId: true } })).map((row) => row.reversesOffsetId));
    const live = applied.filter((row) => !reversed.has(row.id));
    if (live.length === 0) continue;
    const owed = await tx.clientPayoutAllocation.aggregate({
      _sum: { amount: true },
      where: { tenantId, caseId, caseClientId, currency, clientPayout: { status: 'RECORDED' }, collectionDisposition: { manualReversalRequiredAt: { not: null } } },
    });
    const underRefund = (owed._sum.amount ?? ZERO).minus(await sumPayoutRefunds(tx, { tenantId, caseId, caseClientId, currency }));
    let shortfall = (await read.computeOutstanding(tx, tenantId, caseId, caseClientId, currency)).plus(underRefund).negated();
    for (const original of live) {
      if (shortfall.lte(0)) break;
      if (!deps.audit) throw new ConflictException('Tahsilat iptal edilemedi: mahsubun geri alınması denetim kaydı olmadan yazılamaz.');
      await writeClientOffsetReversal(tx, { journalWriter: deps.journalWriter, audit: deps.audit, read }, {
        tenantId, actorUserId, original, idempotencyKey: `collection-cancel:${collectionId}:offset:${original.id}`,
        reason: CANCELLED_COLLECTION_OFFSET_REASON, authorizationMode: 'COLLECTION_CANCEL', metadata: { collectionId },
      });
      shortfall = shortfall.minus(original.amount);
      count += 1;
    }
  }
  return count;
}
