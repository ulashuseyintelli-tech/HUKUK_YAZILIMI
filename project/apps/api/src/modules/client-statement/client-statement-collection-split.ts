import type { Prisma } from '@prisma/client';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { toCents } from '../interest-engine/allocation/minor-unit';
import { classifyClaimItemType } from '../interest-engine/classification/claim-item-classifier';
import { readAccruedInterest, type CaseBalanceReader } from '../interest-engine/orchestration/accrued-interest-coverage';

/**
 * YR-4b (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak) — ekstrenin "tahsilattan müvekkile ayrılan" ve "tahsil edilmiş faiz"
 * satırları mahsup kaydından gelir. Kayıt eksik ya da ana faiz motorunun ölçtüğü faizle uyuşmuyorsa ayrım yanlıştır: böyle bir
 * tahsilatı taşıyan ekstre kesinleşmez, dışa aktarılmaz. Yalnız okur; mahsup ve ekstre kaydı değişmez.
 */
export const COLLECTION_SPLIT_UNVERIFIED_CODE = 'CLIENT_STATEMENT_COLLECTION_SPLIT_UNVERIFIED';
/** Aylık koşu sonucu: ekstre bu nedenle üretilmedi ya da gönderilmedi. */
export const STATEMENT_SPLIT_UNVERIFIED = 'statement-collection-split-unverified';

const CHECK = 'Dosyanın faiz bilgilerini ve tahsilatın mahsubunu kontrol edin.';
export const COLLECTION_SPLIT_CREATE_REFUSAL = {
  code: COLLECTION_SPLIT_UNVERIFIED_CODE,
  message: `Bu dönemdeki bir tahsilatın anapara ve faiz ayrımı doğrulanamadı; ekstre oluşturulmadı ve hiçbir kayıt değişmedi. ${CHECK}`,
};
export const COLLECTION_SPLIT_EXPORT_REFUSAL = {
  code: COLLECTION_SPLIT_UNVERIFIED_CODE,
  message: `Bu ekstredeki bir tahsilatın anapara ve faiz ayrımı doğrulanamadı; belge indirilemez ve gönderilemez. ${CHECK} Ardından ekstreyi yenileyin.`,
};
/** Callers: ClientStatementMonthlyDeliveryService.processClient(), ClientStatementNativeMonthlyService.process(). */
export const isCollectionSplitRefusal = (error: unknown): boolean =>
  (error as { response?: { code?: unknown } } | null)?.response?.code === COLLECTION_SPLIT_UNVERIFIED_CODE;

export interface StatementSplitScope {
  readonly tenantId: string;
  readonly clientId: string;
  /** Dosya ekstresinde dosya; genel ekstrede ve para birimi başına belgede null. */
  readonly caseId: string | null;
  readonly periodStart: Date;
  readonly periodEnd: Date;
  /** Üretilmiş belgede: belgenin kaynaklarını okuduğu an. Sonradan paylaştırılan tahsilat belgede yoktur; sonradan yapılan mahsup belgeyi bayatlatır. */
  readonly documentAt?: Date;
  /** Satırları kayıtlı ekstrede ekstrenin kendisi: dağıtımlar satırların gösterdiği kayıttan da bulunur. */
  readonly statementId?: string;
}

const paymentOrder = (a: { day: string; createdAt: Date; id: string }, b: { day: string; createdAt: Date; id: string }) =>
  a.day.localeCompare(b.day) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/**
 * Üretilmiş belgenin taşıdığı tahsilatlar; belgedeki bir dağıtım artık geçerli değilse (ters çevrilmiş, iptal edilmiş, elle düzeltmeye
 * bırakılmış ya da kaydı bulunamayan) null. Belgeden önce geçersiz kalmış dağıtım belgeye girmemiştir, sayılmaz.
 * Caller: statementSplitVerified().
 */
async function documentCollections(db: Prisma.TransactionClient, scope: StatementSplitScope, documentAt: Date, where: Prisma.CollectionDispositionWhereInput): Promise<string[] | null> {
  const select = { id: true, collectionId: true, status: true, manualReversalRequiredAt: true, updatedAt: true } as const;
  const invalid = (row: { status: string; manualReversalRequiredAt: Date | null }) => row.status !== 'POSTED' || row.manualReversalRequiredAt !== null;
  const rows = (await db.collectionDisposition.findMany({ where, select }))
    .filter((row) => !(invalid(row) && (row.manualReversalRequiredAt ?? row.updatedAt) <= documentAt));
  if (scope.statementId) {
    const refs = await db.clientStatementLine.findMany({
      where: { statementId: scope.statementId, statement: { tenantId: scope.tenantId }, refType: 'CollectionDispositionLine' }, select: { refId: true, sourceDispositionLineId: true },
    });
    const ids = [...new Set(refs.map((ref) => ref.sourceDispositionLineId ?? ref.refId))];
    const lines = await db.collectionDispositionLine.findMany({
      where: { id: { in: ids.filter((id): id is string => !!id) }, disposition: { tenantId: scope.tenantId } }, select: { type: true, disposition: { select } },
    });
    if (lines.length !== ids.length) return null;
    rows.push(...lines.filter((line) => line.type === 'CLIENT_PAYABLE').map((line) => line.disposition));
  }
  return rows.some(invalid) ? null : rows.map((row) => row.collectionId);
}

/**
 * Dönemde müvekkile pay ayrılmış her tahsilatta kayıtlı faiz payı ölçülen paya kuruşu kuruşuna eşit mi? Ölçülen pay: ödeme gününe
 * kadar işlemiş faizden önceki ödemelerin karşıladığı düşülür; ödemenin masraf ve fer'iden artan kısmıyla sınırlıdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientStatementService.collect() / collectClientLevel() / collectNativeClientLevel() → üretim ve yenileme
 * - ClientStatementNativeService.download(), ClientStatementNativeMonthlyService.deliver() → para birimi başına belge
 * - ClientStatementMonthlyDeliveryService.deliverStatement() → genel ekstrenin gönderimi
 * </remarks>
 */
export async function statementSplitVerified(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: StatementSplitScope): Promise<boolean> {
  const until = scope.documentAt && scope.documentAt < scope.periodEnd ? scope.documentAt : scope.periodEnd;
  const links = await db.caseClient.findMany({
    where: { clientId: scope.clientId, client: { tenantId: scope.tenantId }, ...(scope.caseId ? { caseId: scope.caseId } : {}) }, select: { id: true },
  });
  if (links.length === 0 && !scope.statementId) return true;
  const where: Prisma.CollectionDispositionWhereInput = {
    tenantId: scope.tenantId, postedAt: { gte: scope.periodStart, lte: until },
    ...(scope.caseId ? { caseId: scope.caseId } : {}),
    lines: { some: { type: 'CLIENT_PAYABLE', caseClientId: { in: links.map((link) => link.id) } } },
  };
  // Üretimde yalnız bugün geçerli dağıtımlar okunur; üretilmiş belgede belgenin KENDİ dağıtımları.
  const collections = scope.documentAt
    ? await documentCollections(db, scope, scope.documentAt, where)
    : (await db.collectionDisposition.findMany({ where: { ...where, status: 'POSTED', manualReversalRequiredAt: null }, select: { collectionId: true } })).map((d) => d.collectionId);
  if (collections === null) return false;
  for (const collectionId of [...new Set(collections)].sort()) {
    if (!(await splitVerified(db, balances, scope, collectionId))) return false;
  }
  return true;
}

async function splitVerified(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: StatementSplitScope, collectionId: string): Promise<boolean> {
  const { tenantId, documentAt } = scope;
  const collection = await db.collection.findFirst({ where: { id: collectionId, tenantId }, select: { id: true, caseId: true, amount: true, date: true, createdAt: true, status: true } });
  if (!collection || collection.status !== 'CONFIRMED') return false;
  const entries = await db.ledgerEntry.findMany({
    where: { tenantId, caseId: collection.caseId, entryType: 'PAYMENT', status: 'CONFIRMED', collectionId: { not: null } },
    select: {
      collectionId: true, createdAt: true, collection: { select: { id: true, date: true, createdAt: true } },
      allocations: { select: { amount: true, claimItem: { select: { itemType: true, metadata: true } } } },
    },
  });
  const day = turkeyCalendarDate(collection.date);
  const self = { day, createdAt: collection.createdAt, id: collection.id };
  let recorded = 0n;
  let beforeInterest = 0n; // masraf ve fer'i: faizden önce gelir
  let paidEarlier = 0n;
  for (const entry of entries) {
    if (!entry.collection) continue;
    const own = entry.collectionId === collectionId;
    if (own && documentAt && entry.createdAt > documentAt) return false;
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
  if (!interest.resolved) return false;
  const outstanding = interest.accruedCents > paidEarlier ? interest.accruedCents - paidEarlier : 0n;
  const available = toCents(Number(collection.amount)) - beforeInterest;
  return recorded === (outstanding < available ? outstanding : available);
}
