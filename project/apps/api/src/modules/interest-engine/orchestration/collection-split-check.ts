import type { Prisma } from '@prisma/client';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import { toCents } from '../allocation/minor-unit';
import { classifyClaimItemType } from '../classification/claim-item-classifier';
import { LIVE_LEDGER_PAYMENT, readAccruedInterest, type CaseBalanceReader } from './accrued-interest-coverage';
import type { CaseBalanceResult } from './case-balance.service';
import { isConvertedToTry } from './fx-claim-conversion';

/** YR-4: ayrımı doğrulanamayan tahsilat varken kalan borç yazılmaz; bütün uçlar aynı cümleyi söyler. */
export const UNVERIFIED_SPLIT_REASON = 'Tahsilatın anapara / faiz ayrımı doğrulanamadı; kalan borç gösterilmiyor.';

/**
 * YR-4 / YR-4b (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): kayıtlı mahsubun anapara / faiz ayrımı ana faiz motorunun
 * ölçtüğü faizle kuruşu kuruşuna uyuşuyor mu? Yalnız okur; ölçülemeyen ayrım doğrulanmamıştır. Mahsup kaydı değiştirilmez.
 */
export interface CollectionSplit {
  readonly matches: boolean;
  /** Tahsilatın en son mahsup kaydının yazıldığı an; kayıt yoksa null. */
  readonly recordedAt: Date | null;
}

/** Ödeme günü; aynı günde mahsup kaydının yazıldığı an. Tahsilatın kayıt anı kullanılmaz: bekletilen ödeme sonradan mahsup edilebilir. */
const allocationOrder = (a: { day: string; createdAt: Date; id: string }, b: { day: string; createdAt: Date; id: string }) =>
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
  const collection = await db.collection.findFirst({ where: { id: collectionId, tenantId }, select: { id: true, caseId: true, amount: true, date: true, status: true } });
  if (!collection || collection.status !== 'CONFIRMED') return { matches: false, recordedAt: null };
  const entries = await db.ledgerEntry.findMany({
    where: { tenantId, caseId: collection.caseId, ...LIVE_LEDGER_PAYMENT },
    select: {
      id: true, collectionId: true, createdAt: true, entryDate: true, effectiveDate: true, collection: { select: { date: true } },
      allocations: { select: { amount: true, claimItem: { select: { itemType: true, metadata: true } } } },
    },
  });
  const day = turkeyCalendarDate(collection.date);
  // Tahsilata bağlı olmayan eski defter ödemesi de faizi karşılar; günü kendi tarihidir.
  const rows = entries.map((entry) => ({ ...entry, own: entry.collectionId === collectionId, day: turkeyCalendarDate(entry.collection?.date ?? entry.effectiveDate ?? entry.entryDate) }))
    .sort(allocationOrder);
  const last = rows.map((row) => row.own).lastIndexOf(true);
  const recordedAt = rows[last]?.createdAt ?? null;
  let recorded = 0n;
  let beforeInterest = 0n; // masraf ve fer'i: faizden önce gelir
  let paidEarlier = 0n;
  for (const [index, entry] of rows.entries()) {
    const { own } = entry;
    // Mahsup kaydı olmayan ödemenin aynı gündeki sırası bilinmez: yalnız önceki günler sayılır.
    if (!own && (last < 0 ? entry.day >= day : index > last)) continue;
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
 * Defteri olan dosyada motor yalnız defteri okur: başka para biriminden, deftere girmemiş ödeme hesaba sessizce katılmazdı. Bu ödeme
 * çevrilip düşülmez, yok da sayılmaz; kayıt düzeltilene kadar kalan borç yazılmaz. Alacağı Türk Lirasına çevrilen dosyada dosyanın kendi
 * dövizi de başka para birimidir: borç artık Türk Lirasıdır.
 */
async function hasUnledgeredForeignPayment(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, collections: ReadonlyArray<{ id: string; currency: string | null }>): Promise<boolean> {
  if (collections.length === 0) return false;
  const record = await db.case.findFirst({ where: { id: scope.caseId, tenantId: scope.tenantId }, select: { currency: true, fxClaimForm: true } });
  const caseCurrency = record?.currency || 'TRY';
  const foreign = collections.filter((row) => (row.currency || caseCurrency) !== caseCurrency || isConvertedToTry(record?.fxClaimForm, row.currency || caseCurrency));
  if (foreign.length === 0) return false;
  // Motorla aynı kaynak seçimi: iptal edilmiş ödeme ya da ters kayıt da dosyayı defterden okutur
  const usesLedger = await db.ledgerEntry.count({ where: { ...scope, status: 'CONFIRMED', entryType: { in: ['PAYMENT', 'REVERSAL'] } } });
  if (usesLedger === 0) return false;
  const posted = new Set((await db.ledgerEntry.findMany({ where: { ...scope, ...LIVE_LEDGER_PAYMENT }, select: { collectionId: true } })).map((row) => row.collectionId));
  return foreign.some((row) => !posted.has(row.id));
}

/**
 * Borçtan düşülmesi beklenen onaylı tahsilatlar: mahsubu bekletilen ve `until` gününden sonraki sayılmaz.
 *
 * <remarks>Çağrıldığı yerler: caseAllocationVerified(), ClientStatementService.hasPaymentTowards().</remarks>
 */
export async function countedCollections(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, until?: string): Promise<Array<{ id: string; currency: string | null }>> {
  const rows = await db.collection.findMany({
    where: { tenantId: scope.tenantId, caseId: scope.caseId, status: 'CONFIRMED', NOT: { allocationHold: { is: { status: 'HELD' } } } },
    select: { id: true, currency: true, date: true }, orderBy: [{ date: 'asc' }, { id: 'asc' }],
  });
  return until ? rows.filter((row) => turkeyCalendarDate(row.date) <= until) : rows;
}

/**
 * Dosyada mahsup edilmiş bütün tahsilatların ayrımı doğrulanıyor mu? Mahsubu bekletilen tahsilat borçtan düşülmediği için sayılmaz;
 * mahsup edilmiş tahsilatı olmayan dosya doğrulanmış sayılır. `until`: geçmiş bir güne kadar yapılan hesapta o günden sonraki tahsilat aranmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - SummaryEngineService.caseAllocationVerified() → dosya borç raporu, kapak hesabı, borçlu bakiyesi, özet motoru
 * - CasePaymentPreviewService.readCurrentOutstanding() → ödeme ön izlemesi
 * - readCaseDocumentAmounts() → belgelerdeki kalan borç
 * - ClientStatementService.loadAccruedInterest() → ekstredeki ödenmemiş faiz bilgisi
 * </remarks>
 */
export async function caseAllocationVerified(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: { tenantId: string; caseId: string }, until?: string): Promise<boolean> {
  const collections = await countedCollections(db, scope, until);
  if (await hasUnledgeredForeignPayment(db, scope, collections)) return false;
  for (const { id } of collections) if (!(await measureCollectionSplit(db, balances, scope.tenantId, id)).matches) return false;
  return true;
}

/**
 * Ayrımı doğrulanamayan dosyada motorun sonucu verilmez (soru 19-A). Zaten hesaplanamayan para birimi kendi nedenini korur;
 * verilecek sonuç yoksa bakiye aynen döner.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - readVerifiedCaseBalance()
 * - BalanceDisplayShadowDiffService.compare() → gölge karşılaştırma raporu
 * </remarks>
 */
export function withholdUnverifiedSplit(caseId: string, balance: CaseBalanceResult): CaseBalanceResult {
  const computed = balance.currencyResults.filter((row) => row.result !== null).map((row) => row.currency);
  if (computed.length === 0) return balance;
  return {
    ...balance,
    currencyResults: balance.currencyResults.map((row) => (row.result === null ? row : { ...row, result: null, skippedReason: 'COLLECTION_SPLIT_UNVERIFIED' as const })),
    diagnostics: {
      ...balance.diagnostics,
      fatal: [...balance.diagnostics.fatal, { code: 'COLLECTION_SPLIT_UNVERIFIED', caseId }],
      perCurrency: [...balance.diagnostics.perCurrency, ...computed.map((currency) => ({ currency, code: 'COLLECTION_SPLIT_UNVERIFIED', message: UNVERIFIED_SPLIT_REASON }))],
    },
  };
}

/**
 * Dışarı verilecek dosya bakiyesi: ayrım doğrulanamıyorsa ya da denetlenemiyorsa sonuçsuz ve nedeniyle döner.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - InterestEngineController.getCaseBalance() → GET /interest-engine/case/:caseId/balance
 * - InterestEngineController.getCaseBalanceDisplay() → GET /interest-engine/case/:caseId/balance/display
 * </remarks>
 */
export async function readVerifiedCaseBalance(
  db: Prisma.TransactionClient | undefined, balances: CaseBalanceReader, scope: { tenantId: string; caseId: string }, asOfDate: string,
): Promise<CaseBalanceResult> {
  const balance = await balances.computeCaseBalance(scope.tenantId, scope.caseId, asOfDate);
  return db && (await caseAllocationVerified(db, balances, scope)) ? balance : withholdUnverifiedSplit(scope.caseId, balance);
}
