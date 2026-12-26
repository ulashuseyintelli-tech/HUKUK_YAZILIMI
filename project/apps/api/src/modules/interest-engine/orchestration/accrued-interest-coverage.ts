import { ClaimItemStatus, type Prisma } from '@prisma/client';
import { fromCents, toCents } from '../allocation/minor-unit';
import { claimedInterestAmount } from '../assembler/claim-bucket-assembler';
import { classifyClaimItemType } from '../classification/claim-item-classifier';
import type { CaseBalanceResult, CaseBalanceService } from './case-balance.service';

/**
 * YR-4 / YR-4b (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): ödeme gününe kadar işlemiş faiz alacak kalemlerinde
 * karşılanıyor mu, ana faiz motoruyla ölçülür. Yalnız okur. Karşılandığı kanıtlanamayan dosyada mahsup bekletilir; tahmin ya da
 * "faiz sıfır" kabulü üretilmez.
 *
 * Kurallar:
 * - Faizsiz dosya (faiz kalemi dışındaki bütün kalemler kayıtlı faizsiz) sıfır faizle geçer.
 * - Motorun hesaplayamadığı, kısmen hesapladığı ya da faizini hiç hesaplamadığı (faiz işleyen masraf / fer'i) dosya BİLİNMEYENDİR.
 * - Motor masraf ve fer'i kalemlerine yapılan mahsubu görmez; önceki ödemelerden sonra motorun anapara tabanı defterden
 *   farklıysa işlemiş faiz de güvenilir değildir.
 */
export type AccruedInterestUnresolvedReason =
  | 'BALANCE_SERVICE_UNAVAILABLE'
  | 'NO_CLAIM_ITEMS'
  | 'INTEREST_NOT_COMPUTABLE'
  | 'ANCILLARY_INTEREST_NOT_COMPUTED'
  | 'PRINCIPAL_BASE_MISMATCH';

export type AccruedInterest =
  | { readonly resolved: true; readonly accruedCents: bigint; readonly claimedCents: bigint }
  | { readonly resolved: false; readonly reason: AccruedInterestUnresolvedReason };

export interface AccruedInterestCoverage {
  readonly covered: boolean;
  readonly reason: AccruedInterestUnresolvedReason | 'ACCRUED_EXCEEDS_CLAIMED' | null;
  readonly asOfDate: string;
  /** Yalnız hesaplanabildiyse dolu. */
  readonly accruedInterest: number | null;
  readonly claimedInterest: number | null;
}

export type CaseBalanceReader = Pick<CaseBalanceService, 'computeCaseBalance'>;
type Db = Prisma.TransactionClient;

const unresolved = (reason: AccruedInterestUnresolvedReason): AccruedInterest => ({ resolved: false, reason });

/** Taşınan (motora girmeyen) anapara dışında engel var mı? Hepsi kayıtlı faizsiz anaparada tek başına engel değildir. */
const NON_BLOCKING_FATAL = 'NON_ACCRUING_NOT_SIMULATED';

function engineInterestCents(balance: CaseBalanceResult): bigint | null {
  if (balance.diagnostics.fatal.some((item) => item.code !== NON_BLOCKING_FATAL)) return null;
  if (balance.currencyResults.length !== 1) return null; // farklı para birimleri toplanmaz; satır yoksa ölçüm de yok
  const [row] = balance.currencyResults;
  if (row.result) return toCents(row.result.totalInterest);
  if (row.skippedReason !== 'NO_PRINCIPAL_BASIS') return null;
  let total = 0n;
  for (const item of (balance.principalFreeBasis ?? []).flatMap((basis) => basis.items)) {
    if (item.interest?.status === 'NO_INTEREST') continue;
    if (item.interest?.status !== 'COMPUTED' || item.interest.totalInterest === null) return null;
    total += toCents(item.interest.totalInterest);
  }
  return total;
}

const previousDay = (day: string): string => new Date(Date.parse(`${day}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10);

/** Ödeme gününden ÖNCEKİ mahsuplardan sonra motorun kalan anaparası defterinkiyle kuruşu kuruşuna aynı mı? */
async function samePrincipalBase(balances: CaseBalanceReader, db: Db, scope: AccruedInterestScope): Promise<boolean> {
  const before = await balances.computeCaseBalance(scope.tenantId, scope.caseId, previousDay(scope.day), db, { excludeCollectionId: scope.excludeCollectionId });
  const payments = before.paymentsInScope ?? [];
  if (payments.length === 0) return true;
  const [row] = before.currencyResults;
  if (before.currencyResults.length !== 1 || !row.result?.finalDebtStates) return false;
  const allocations = before.source !== 'LEDGER' ? [] : await db.ledgerAllocation.findMany({
    where: { ledgerEntryId: { in: payments.map((payment) => payment.id) }, ledgerEntry: { tenantId: scope.tenantId, caseId: scope.caseId } },
    select: { amount: true, claimItem: { select: { itemType: true } } },
  });
  const paid = allocations
    .filter((allocation) => classifyClaimItemType(allocation.claimItem.itemType).category === 'PRINCIPAL')
    .reduce((sum, allocation) => sum + toCents(Number(allocation.amount)), 0n);
  const engineRemaining = row.result.finalDebtStates.reduce((sum, state) => sum + toCents(state.principal), 0n);
  return toCents(row.grossPrincipal) - paid === engineRemaining;
}

export interface AccruedInterestScope {
  readonly tenantId: string;
  readonly caseId: string;
  /** Ödemenin Türkiye takvimindeki günü (YYYY-MM-DD). */
  readonly day: string;
  /** Ölçülen ödemenin kendisi: kendi faiz tabanını etkilemez. */
  readonly excludeCollectionId?: string;
}

/**
 * Dosyanın verilen güne kadar işlemiş (ödemelerden bağımsız, brüt) faizi ve kalemlerde talep edilmiş işlemiş faiz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - assessAccruedInterestCoverage() → mahsup kararı (YR-4)
 * </remarks>
 */
export async function readAccruedInterest(balances: CaseBalanceReader | undefined, db: Db, scope: AccruedInterestScope): Promise<AccruedInterest> {
  if (!balances) return unresolved('BALANCE_SERVICE_UNAVAILABLE');
  const items = await db.claimItem.findMany({
    where: { tenantId: scope.tenantId, caseId: scope.caseId, status: { notIn: [ClaimItemStatus.CANCELLED, ClaimItemStatus.WAIVED] } },
    select: { itemType: true, status: true, amount: true, demandedAmount: true, interestAccrualStatus: true, interestStartDate: true },
  });
  if (items.length === 0) return unresolved('NO_CLAIM_ITEMS');
  const claimedCents = items.reduce((sum, item) => sum + toCents(claimedInterestAmount({
    itemType: item.itemType, status: item.status, amount: Number(item.amount), demandedAmount: item.demandedAmount === null ? null : Number(item.demandedAmount),
  }) ?? 0), 0n);
  const bases = items.map((item) => ({ category: classifyClaimItemType(item.itemType).category, status: item.interestAccrualStatus as string | null }))
    .filter((item) => item.category !== 'INTEREST');
  const hasPrincipal = bases.some((item) => item.category === 'PRINCIPAL');
  // Anaparasız dosyada motor ödemeden sonra çalışmaz; bütün kalemler kayıtlı faizsizse yine de işleyen faiz yoktur.
  if (!hasPrincipal && bases.every((item) => item.status === 'NO_INTEREST')) return { resolved: true, accruedCents: 0n, claimedCents };
  if (hasPrincipal && bases.some((item) => item.category !== 'PRINCIPAL' &&
    (item.status === 'ACCRUES' || (item.category === 'UNKNOWN' && item.status !== 'NO_INTEREST')))) return unresolved('ANCILLARY_INTEREST_NOT_COMPUTED');

  // Motor, faizi henüz başlamamış kalemi hesaplamayı reddeder. Bütün anaparanın kayıtlı başlangıcı ödeme gününde ya da sonraysa faiz yoktur.
  if (hasPrincipal && items.every((item) => classifyClaimItemType(item.itemType).category !== 'PRINCIPAL' || (item.interestAccrualStatus === 'ACCRUES' &&
    item.interestStartDate !== null && item.interestStartDate.toISOString().slice(0, 10) >= scope.day))) return { resolved: true, accruedCents: 0n, claimedCents };

  const balance = await balances.computeCaseBalance(scope.tenantId, scope.caseId, scope.day, db, { excludeCollectionId: scope.excludeCollectionId });
  // Anaparanın tamamı kayıtlı ve denetimi tam faizsizlik beyanı taşıyor: motor çalışmaz, işleyen faiz yoktur.
  const carried = balance.unsimulatedPrincipals ?? [];
  if (hasPrincipal && carried.length > 0 && carried.every((item) => item.kind === 'NON_ACCRUING') &&
    balance.currencyResults.every((row) => row.skippedReason === 'NON_ACCRUING_NOT_SIMULATED' && row.grossPrincipal === 0) &&
    balance.diagnostics.fatal.every((item) => item.code === NON_BLOCKING_FATAL)) return { resolved: true, accruedCents: 0n, claimedCents };

  const accruedCents = engineInterestCents(balance);
  if (accruedCents === null) return unresolved('INTEREST_NOT_COMPUTABLE');
  if (hasPrincipal && !(await samePrincipalBase(balances, db, scope))) return unresolved('PRINCIPAL_BASE_MISMATCH');
  return { resolved: true, accruedCents, claimedCents };
}

/**
 * YR-4: ödeme gününe kadar işlemiş faiz, kalemlerde talep edilmiş işlemiş faizle karşılanıyor mu?
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - SummaryEngineService.assessAccruedInterestCoverage() → kalıcı mahsup, bekletilen mahsubun tamamlanması, ödeme önizlemesi
 * </remarks>
 */
export async function assessAccruedInterestCoverage(balances: CaseBalanceReader | undefined, db: Db, scope: AccruedInterestScope): Promise<AccruedInterestCoverage> {
  const interest = await readAccruedInterest(balances, db, scope);
  if (!interest.resolved) return { covered: false, reason: interest.reason, asOfDate: scope.day, accruedInterest: null, claimedInterest: null };
  const covered = interest.accruedCents <= interest.claimedCents;
  return {
    covered, reason: covered ? null : 'ACCRUED_EXCEEDS_CLAIMED', asOfDate: scope.day,
    accruedInterest: fromCents(interest.accruedCents), claimedInterest: fromCents(interest.claimedCents),
  };
}
