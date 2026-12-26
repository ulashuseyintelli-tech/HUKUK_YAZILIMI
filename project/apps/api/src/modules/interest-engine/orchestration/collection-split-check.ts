import type { Prisma } from '@prisma/client';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import { toCents } from '../allocation/minor-unit';
import { classifyClaimItemType } from '../classification/claim-item-classifier';
import { readAccruedInterest, type CaseBalanceReader } from './accrued-interest-coverage';

/**
 * YR-4 / YR-4b (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): kayıtlı mahsubun anapara / faiz ayrımı ana faiz motorunun
 * ölçtüğü faizle kuruşu kuruşuna uyuşuyor mu? Yalnız okur; ölçülemeyen ayrım doğrulanmamıştır. Mahsup kaydı değiştirilmez.
 */
export interface CollectionSplit {
  readonly matches: boolean;
  /** Tahsilatın en son mahsup kaydının yazıldığı an; kayıt yoksa null. */
  readonly recordedAt: Date | null;
}

const paymentOrder = (a: { day: string; createdAt: Date; id: string }, b: { day: string; createdAt: Date; id: string }) =>
  a.day.localeCompare(b.day) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/**
 * Tek tahsilat. Ölçülen faiz payı: ödeme gününe kadar işlemiş faizden önceki ödemelerin karşıladığı düşülür; ödemenin masraf ve
 * fer'iden artan kısmıyla sınırlıdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - statementSplitVerified() → ekstre üretimi, indirme, gönderim ve etkilenen ekstre listesi
 * - caseAllocationVerified() → dosya borç raporu, kapak hesabı, borçlu bakiyesi
 * </remarks>
 */
export async function measureCollectionSplit(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, tenantId: string, collectionId: string): Promise<CollectionSplit> {
  const collection = await db.collection.findFirst({ where: { id: collectionId, tenantId }, select: { id: true, caseId: true, amount: true, date: true, createdAt: true, status: true } });
  if (!collection || collection.status !== 'CONFIRMED') return { matches: false, recordedAt: null };
  const entries = await db.ledgerEntry.findMany({
    where: { tenantId, caseId: collection.caseId, entryType: 'PAYMENT', status: 'CONFIRMED', collectionId: { not: null } },
    select: {
      collectionId: true, createdAt: true, collection: { select: { id: true, date: true, createdAt: true } },
      allocations: { select: { amount: true, claimItem: { select: { itemType: true, metadata: true } } } },
    },
  });
  const day = turkeyCalendarDate(collection.date);
  const self = { day, createdAt: collection.createdAt, id: collection.id };
  let recordedAt: Date | null = null;
  let recorded = 0n;
  let beforeInterest = 0n; // masraf ve fer'i: faizden önce gelir
  let paidEarlier = 0n;
  for (const entry of entries) {
    if (!entry.collection) continue;
    const own = entry.collectionId === collectionId;
    if (own && (!recordedAt || entry.createdAt > recordedAt)) recordedAt = entry.createdAt;
    if (!own && paymentOrder({ ...entry.collection, day: turkeyCalendarDate(entry.collection.date) }, self) > 0) continue;
    for (const allocation of entry.allocations) {
      const cents = toCents(Number(allocation.amount));
      const { category } = classifyClaimItemType(allocation.claimItem.itemType);
      // Faize bağlı vergi faiz kademesindedir ama ekstrede faiz satırı olmaz; ana motor da saymaz → fer'i gibi düşülür.
      const taxOnPrincipal = category === 'TAX' && (allocation.claimItem.metadata as { taxParentCategory?: unknown } | null)?.taxParentCategory === 'PRINCIPAL';
      if (category === 'INTEREST') { if (own) recorded += cents; else paidEarlier += cents; }
      else if (own && category !== 'PRINCIPAL' && !taxOnPrincipal) beforeInterest += cents;
    }
  }
  const interest = await readAccruedInterest(balances, db, { tenantId, caseId: collection.caseId, day, excludeCollectionId: collectionId });
  if (!interest.resolved) return { matches: false, recordedAt };
  const outstanding = interest.accruedCents > paidEarlier ? interest.accruedCents - paidEarlier : 0n;
  const available = toCents(Number(collection.amount)) - beforeInterest;
  return { matches: recorded === (outstanding < available ? outstanding : available), recordedAt };
}

/**
 * Dosyada mahsup edilmiş bütün tahsilatların ayrımı doğrulanıyor mu? Mahsubu bekletilen tahsilat borçtan düşülmediği için sayılmaz;
 * mahsup edilmiş tahsilatı olmayan dosya doğrulanmış sayılır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - SummaryEngineService.caseAllocationVerified() → dosya borç raporu, kapak hesabı, borçlu bakiyesi
 * </remarks>
 */
export async function caseAllocationVerified(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: { tenantId: string; caseId: string }): Promise<boolean> {
  const collections = await db.collection.findMany({
    where: { ...scope, status: 'CONFIRMED', NOT: { allocationHold: { is: { status: 'HELD' } } } }, select: { id: true }, orderBy: [{ date: 'asc' }, { id: 'asc' }],
  });
  for (const { id } of collections) if (!(await measureCollectionSplit(db, balances, scope.tenantId, id)).matches) return false;
  return true;
}
