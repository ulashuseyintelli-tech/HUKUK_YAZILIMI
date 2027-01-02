import type { Prisma } from '@prisma/client';
import { debtSideAmount, DEBT_SIDE_LEDGER } from '../../../common/collection-confirmed.util';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import { toCents } from '../allocation/minor-unit';
import { classifyClaimItemType } from '../classification/claim-item-classifier';
import { LIVE_LEDGER_PAYMENT, readAccruedInterest, type CaseBalanceReader } from './accrued-interest-coverage';
import type { CaseBalanceResult } from './case-balance.service';
import { debtShareOf } from './converted-debt';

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
 * fer'iden artan kısmıyla sınırlıdır. Alacak başına anapara da motorla karşılaştırılır: motor ödemeyi başka kaleme sayarsa ödenmiş
 * anaparaya faiz işlerdi.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - statementSplitVerified() → ekstre üretimi, indirme, gönderim ve etkilenen ekstre listesi
 * - caseAllocationVerified() → dosya borç raporu, kapak hesabı, borçlu bakiyesi
 * </remarks>
 */
export async function measureCollectionSplit(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, tenantId: string, collectionId: string): Promise<CollectionSplit> {
  const collection = await db.collection.findFirst({ where: { id: collectionId, tenantId }, select: { id: true, caseId: true, amount: true, currency: true, date: true, status: true, ledgerEntries: DEBT_SIDE_LEDGER } });
  if (!collection || collection.status !== 'CONFIRMED') return { matches: false, recordedAt: null };
  const entries = await db.ledgerEntry.findMany({
    where: { tenantId, caseId: collection.caseId, ...LIVE_LEDGER_PAYMENT },
    select: {
      id: true, collectionId: true, createdAt: true, entryDate: true, effectiveDate: true, collection: { select: { date: true } },
      allocations: { select: { amount: true, debtAmount: true, claimItemId: true, claimItem: { select: { itemType: true, metadata: true } } } },
    },
  });
  // S7-A, S52-A: kurla sayılan ödeme borca, borcun para birimindeki tutarıyla sayılmıştır
  const paid = debtSideAmount(collection, 'TRY');
  const day = turkeyCalendarDate(collection.date);
  // Tahsilata bağlı olmayan eski defter ödemesi de faizi karşılar; günü kendi tarihidir.
  const rows = entries.map((entry) => ({ ...entry, own: entry.collectionId === collectionId, day: turkeyCalendarDate(entry.collection?.date ?? entry.effectiveDate ?? entry.entryDate) }))
    .sort(allocationOrder);
  const last = rows.map((row) => row.own).lastIndexOf(true);
  const recordedAt = rows[last]?.createdAt ?? null;
  // Soru 50-A: defterde karşılığı olmayan tahsilat, işlemiş faiz sıfır olsa da doğrulanmış sayılmaz
  if (last < 0) return { matches: false, recordedAt };
  let recorded = 0n;
  let beforeInterest = 0n; // masraf ve fer'i: faizden önce gelir
  let paidEarlier = 0n;
  for (const [index, entry] of rows.entries()) {
    const { own } = entry;
    if (!own && index > last) continue;
    for (const allocation of entry.allocations) {
      const cents = toCents(debtShareOf(allocation));
      const { category } = classifyClaimItemType(allocation.claimItem.itemType);
      // Faize bağlı vergi faiz kademesindedir ama ekstrede faiz satırı olmaz; ana motor da saymaz → fer'i gibi düşülür.
      const taxOnPrincipal = category === 'TAX' && (allocation.claimItem.metadata as { taxParentCategory?: unknown } | null)?.taxParentCategory === 'PRINCIPAL';
      if (category === 'INTEREST') { if (own) recorded += cents; else paidEarlier += cents; }
      else if (own && category !== 'PRINCIPAL' && !taxOnPrincipal) beforeInterest += cents;
    }
  }
  const interest = await readAccruedInterest(balances, db, { tenantId, caseId: collection.caseId, day, excludeCollectionId: collectionId });
  if (!interest.resolved) return { matches: false, recordedAt };
  const own = rows.filter((row) => row.own);
  const principals = await db.claimItem.count({ where: { tenantId, caseId: collection.caseId, itemType: 'PRINCIPAL', status: { notIn: ['CANCELLED', 'WAIVED'] } } });
  const steps = () => matchesEngineSteps(db, balances, { tenantId, caseId: collection.caseId, day, currency: paid.currency }, own);
  if (principals > 1 && interest.interestBearing) return { matches: (await steps()) === true, recordedAt };
  const outstanding = interest.accruedCents > paidEarlier ? interest.accruedCents - paidEarlier : 0n;
  const available = toCents(Number(paid.amount)) - beforeInterest;
  if (recorded !== (outstanding < available ? outstanding : available)) return { matches: false, recordedAt };
  // Anaparaya sayılmış ödemede motor da aynı tutarı anaparadan düşmüş olmalı. Motor sonuç vermiyorsa kalan borç zaten yazılmaz.
  const paysPrincipal = own.some((entry) => entry.allocations.some((row) => classifyClaimItemType(row.claimItem.itemType).category === 'PRINCIPAL'));
  // Faizsiz dosyada sıra farkı kalan toplamı değiştirmez; borçluya özel tutarı readCaseDocumentAmounts() ayrıca denetler.
  return { matches: principals !== 1 || !interest.interestBearing || !paysPrincipal || (await steps()) !== false, recordedAt };
}

type OwnEntry = { id: string; allocations: Array<{ amount: Prisma.Decimal; debtAmount: Prisma.Decimal | null; claimItemId: string; claimItem: { itemType: string } }> };

/** S22-A: defterdeki faiz ve alacak başına anapara, motorun aynı ödemeyi dağıtımıyla kuruşu kuruşuna aynı mı? Motor sonuç vermediyse null. */
async function matchesEngineSteps(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: { tenantId: string; caseId: string; day: string; currency: string | null }, own: readonly OwnEntry[]): Promise<boolean | null> {
  const balance = await balances?.computeCaseBalance(scope.tenantId, scope.caseId, scope.day, db);
  // Dosyaya sonradan başka para biriminde alacak eklenmiş olabilir; ödeme kendi para birimindeki borçlara sayılmıştır
  const lines = balance?.currencyResults ?? [];
  const result = (lines.length === 1 ? lines[0] : lines.find((line) => line.currency === scope.currency))?.result;
  if (!result) return null;
  const ids = new Set(own.map((entry) => entry.id));
  const sums = new Map<string, bigint>();
  const add = (key: string, cents: bigint) => sums.set(key, (sums.get(key) ?? 0n) + cents);
  for (const step of (result.allocations ?? []).filter((candidate) => ids.has(candidate.paymentId))) {
    for (const part of step.allocations) {
      if (part.category === 'INTEREST') add('INTEREST', toCents(part.amountAllocated));
      if (part.category === 'PRINCIPAL') add(step.claimBucketId, toCents(part.amountAllocated));
    }
  }
  for (const row of own.flatMap((entry) => entry.allocations)) {
    const { category } = classifyClaimItemType(row.claimItem.itemType);
    if (category === 'INTEREST') add('INTEREST', -toCents(debtShareOf(row)));
    if (category === 'PRINCIPAL') add(row.claimItemId, -toCents(debtShareOf(row)));
  }
  return [...sums.values()].every((difference) => difference === 0n);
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
 * tahsilatı olmayan dosya doğrulanmış sayılır; mahsup kaydı olmayan onaylı tahsilat ise doğrulanmamıştır (soru 50-A). `until`: geçmiş bir güne kadar yapılan hesapta o günden sonraki tahsilat aranmaz.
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
