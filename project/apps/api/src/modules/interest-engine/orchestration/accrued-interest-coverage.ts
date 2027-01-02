import type { DebtOrderHold } from './ledger-debt-shares';
import { ClaimItemStatus, type Prisma } from '@prisma/client';
import { fromCents, toCents } from '../allocation/minor-unit';
import { claimedInterestAmount } from '../assembler/claim-bucket-assembler';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import { classifyClaimItemType } from '../classification/claim-item-classifier';
import { isPaymentRatePending } from '../../collection/collection-allocation-hold';
import type { CaseBalanceResult, CaseBalanceService } from './case-balance.service';
import { amountInDebt, debtShareOf, isViewable, readConvertedDebt, viewItemsInDebt, type ConvertedDebt } from './converted-debt';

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
 * - Talep edilen faizin yalnız KALANI yeni ödemeyi karşılar; başka ödemenin tükettiği faiz ikinci kez sayılmaz.
 * - Birden çok asıl alacakta borçların sırası kurulamıyorsa (motor alacağı hesaba katmıyor ya da vadesi gelmiş borç yok ve güvence
 *   sırası bilinmiyor; TBK 102/3) mahsup bekletilir.
 * - Faiz işleyen dosyada daha geç tarihli bir ödeme mahsup edilmişse geriye tarihli ödeme onun ayrımını da değiştirirdi: bekletilir.
 * - Türk Lirasına çevrilmiş alacakta (S52-A) kalemler ve mahsuplar TL karşılıklarıyla ölçülür; motorun hesabı da TL'dir.
 * - Daha önceki tarihli bir ödeme kur bekliyorsa sonraki ödeme borca sayılmaz (S7-A, TBK 100): bekletilir.
 * - Geri alınmış eski ödemenin kalem satırları eksikse defter kalemin tahsil edilen tutarıyla uyuşmaz; o kaleme düşen mahsup yazılamaz: bekletilir (M-3).
 */
export type AccruedInterestUnresolvedReason =
  | 'BALANCE_SERVICE_UNAVAILABLE'
  | 'NO_CLAIM_ITEMS'
  | 'INTEREST_NOT_COMPUTABLE'
  | 'ANCILLARY_INTEREST_NOT_COMPUTED'
  | 'PRINCIPAL_BASE_MISMATCH';

export type AccruedInterest =
  /** `interestBearing` false: bütün kalemler kayıtlı faizsiz; ödemelerin sırası ayrımı değiştirmez. */
  | { readonly resolved: true; readonly accruedCents: bigint; readonly claimedCents: bigint; readonly interestBearing: boolean }
  | { readonly resolved: false; readonly reason: AccruedInterestUnresolvedReason };

export interface AccruedInterestCoverage {
  readonly covered: boolean;
  readonly reason: AccruedInterestUnresolvedReason | 'ACCRUED_EXCEEDS_CLAIMED' | 'LATER_PAYMENT_ALLOCATED' | 'EARLIER_PAYMENT_RATE_PENDING' | 'REVERSAL_ALLOCATION_MISSING' | DebtOrderHold | null;
  readonly asOfDate: string;
  /** Yalnız hesaplanabildiyse dolu. */
  readonly accruedInterest: number | null;
  readonly claimedInterest: number | null;
}

export type CaseBalanceReader = Pick<CaseBalanceService, 'computeCaseBalance'>;
type Db = Prisma.TransactionClient;

/** Geçerli defter ödemesi; geçerli ters kaydı olan ödeme (motor da saymaz) faizi karşılamış sayılmaz. */
export const LIVE_LEDGER_PAYMENT = { entryType: 'PAYMENT', status: 'CONFIRMED', reversedByLedgerEntry: { isNot: { status: 'CONFIRMED' } } } as const satisfies Prisma.LedgerEntryWhereInput;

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
async function samePrincipalBase(balances: CaseBalanceReader, db: Db, scope: AccruedInterestScope, debt: ConvertedDebt | null): Promise<boolean> {
  const before = await balances.computeCaseBalance(scope.tenantId, scope.caseId, previousDay(scope.day), db, { excludeCollectionId: scope.excludeCollectionId });
  const payments = before.paymentsInScope ?? [];
  if (payments.length === 0) return true;
  const [row] = before.currencyResults;
  if (before.currencyResults.length !== 1 || !row.result?.finalDebtStates) return false;
  const allocations = before.source !== 'LEDGER' ? [] : await db.ledgerAllocation.findMany({
    where: { ledgerEntryId: { in: payments.map((payment) => payment.id) }, ledgerEntry: { tenantId: scope.tenantId, caseId: scope.caseId } },
    select: { amount: true, debtAmount: true, claimItemId: true, claimItem: { select: { itemType: true, amount: true, demandedAmount: true, currency: true } } },
  });
  const principalRows = allocations.filter((allocation) => classifyClaimItemType(allocation.claimItem.itemType).category === 'PRINCIPAL');
  const paid = principalRows.reduce((sum, allocation) => sum + toCents(debtShareOf(allocation)), 0n);
  const engineRemaining = row.result.finalDebtStates.reduce((sum, state) => sum + toCents(state.principal), 0n);
  if (toCents(row.grossPrincipal) - paid !== engineRemaining) return false;
  // Birden çok alacakta toplamın tutması yetmez: başka alacağa sayılmış ödeme sonraki faizi değiştirir (S22-A)
  const states = row.result.finalDebtStates;
  return states.length < 2 || principalRows.every(({ claimItemId, claimItem }) => {
    const paidHere = principalRows.filter((other) => other.claimItemId === claimItemId).reduce((sum, other) => sum + toCents(debtShareOf(other)), 0n);
    const state = states.find((candidate) => candidate.claimId === claimItemId);
    const demanded = Number(claimItem.demandedAmount ?? claimItem.amount);
    return state !== undefined && toCents(debt ? amountInDebt(debt, demanded, claimItem.currency) : demanded) - paidHere === toCents(state.principal);
  });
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
    select: { itemType: true, status: true, amount: true, demandedAmount: true, interestAccrualStatus: true, interestStartDate: true, currency: true },
  });
  if (items.length === 0) return unresolved('NO_CLAIM_ITEMS');
  const debt = await readConvertedDebt(db, scope);
  // Kur ya da kalem para birimi eksikse TL borç bilinmez
  if (debt && !isViewable(debt, items)) return unresolved('INTEREST_NOT_COMPUTABLE');
  const claimedCents = items.reduce((sum, item) => {
    const claimed = claimedInterestAmount({
      itemType: item.itemType, status: item.status, amount: Number(item.amount), demandedAmount: item.demandedAmount === null ? null : Number(item.demandedAmount),
    }) ?? 0;
    return sum + toCents(debt ? amountInDebt(debt, claimed, item.currency) : claimed);
  }, 0n);
  const bases = items.map((item) => ({ category: classifyClaimItemType(item.itemType).category, status: item.interestAccrualStatus as string | null }))
    .filter((item) => item.category !== 'INTEREST');
  const hasPrincipal = bases.some((item) => item.category === 'PRINCIPAL');
  // Anaparasız dosyada motor ödemeden sonra çalışmaz; bütün kalemler kayıtlı faizsizse yine de işleyen faiz yoktur.
  if (!hasPrincipal && bases.every((item) => item.status === 'NO_INTEREST')) return { resolved: true, accruedCents: 0n, claimedCents, interestBearing: false };
  if (hasPrincipal && bases.some((item) => item.category !== 'PRINCIPAL' &&
    (item.status === 'ACCRUES' || (item.category === 'UNKNOWN' && item.status !== 'NO_INTEREST')))) return unresolved('ANCILLARY_INTEREST_NOT_COMPUTED');

  const balanceOnDay = () => balances.computeCaseBalance(scope.tenantId, scope.caseId, scope.day, db, { excludeCollectionId: scope.excludeCollectionId });
  // Motor, faizi henüz başlamamış kalemi hesaplamayı reddeder. Bütün anaparanın kayıtlı başlangıcı ödeme gününde ya da sonraysa işleyen faiz yoktur.
  if (hasPrincipal && items.every((item) => classifyClaimItemType(item.itemType).category !== 'PRINCIPAL' || (item.interestAccrualStatus === 'ACCRUES' &&
    item.interestStartDate !== null && turkeyCalendarDate(item.interestStartDate) >= scope.day))) {
    // Kayıtlı takip öncesi faiz takip gününde borçtur; takipten önceki günde motor sonuç vermez
    const recorded = items.some((item) => ['INTEREST', 'PRE_INTEREST'].includes(item.itemType));
    return { resolved: true, accruedCents: (recorded ? engineInterestCents(await balanceOnDay()) : null) ?? 0n, claimedCents, interestBearing: true };
  }

  const balance = await balanceOnDay();
  // Anaparanın tamamı kayıtlı ve denetimi tam faizsizlik beyanı taşıyor: motor çalışmaz, işleyen faiz yoktur.
  const carried = balance.unsimulatedPrincipals ?? [];
  if (hasPrincipal && carried.length > 0 && carried.every((item) => item.kind === 'NON_ACCRUING') &&
    balance.currencyResults.every((row) => row.skippedReason === 'NON_ACCRUING_NOT_SIMULATED' && row.grossPrincipal === 0) &&
    balance.diagnostics.fatal.every((item) => item.code === NON_BLOCKING_FATAL)) return { resolved: true, accruedCents: 0n, claimedCents, interestBearing: false };

  const accruedCents = engineInterestCents(balance);
  if (accruedCents === null) return unresolved('INTEREST_NOT_COMPUTABLE');
  // Motor faizsiz anaparayı da hesaba katar: bütün anapara kayıtlı ve denetimi tam faizsiz (eksik beyanda motor durur), işleyen faiz sıfırsa
  // dosya faizsizdir; ödemelerin sırası ve masrafa düşen kısmı ayrımı değiştirmez.
  if (hasPrincipal && accruedCents === 0n && bases.every((item) => item.category !== 'PRINCIPAL' || item.status === 'NO_INTEREST')) {
    return { resolved: true, accruedCents, claimedCents, interestBearing: false };
  }
  if (hasPrincipal && !(await samePrincipalBase(balances, db, scope, debt))) return unresolved('PRINCIPAL_BASE_MISMATCH');
  return { resolved: true, accruedCents, claimedCents, interestBearing: true };
}

/** Dosyada tamamı kapanmamış kalem var mı? Takip sonrası faiz kaydı sayılmaz: o faizi motor kendisi hesaplar. Caller: measureCollectionSplit(). */
export async function hasOpenDebt(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }): Promise<boolean> {
  const items = await db.claimItem.findMany({ where: { ...scope, status: { notIn: ['CANCELLED', 'WAIVED'] } }, select: { itemType: true, amount: true, demandedAmount: true, collectedAmount: true } });
  return items.some((item) => item.itemType !== 'POST_INTEREST' && toCents(Number(item.demandedAmount ?? item.amount)) > toCents(Number(item.collectedAmount ?? 0)));
}

/**
 * Mahsubu bekletilmeyen gerçekleşmiş ödemelerin en geç günü; ödeme yoksa null.
 * Callers: hasLaterAllocatedPayment(), CasePaymentPreviewService.readCurrentOutstanding().
 */
export async function latestAllocatedPaymentDay(db: Db, { tenantId, caseId, excludeCollectionId }: Omit<AccruedInterestScope, 'day'>): Promise<string | null> {
  const collections = await db.collection.findMany({
    where: { tenantId, caseId, status: 'CONFIRMED', ...(excludeCollectionId ? { id: { not: excludeCollectionId } } : {}), NOT: { allocationHold: { is: { status: 'HELD' } } } },
    select: { date: true },
  });
  // Tahsilata bağlı olmayan eski defter ödemesi; geçerli ters kaydı olan sayılmaz (M-3).
  const entries = await db.ledgerEntry.findMany({
    where: { tenantId, caseId, collectionId: null, ...LIVE_LEDGER_PAYMENT }, select: { entryDate: true, effectiveDate: true },
  });
  return [...collections.map((row) => row.date), ...entries.map((row) => row.effectiveDate ?? row.entryDate)].map((date) => turkeyCalendarDate(date)).sort().pop() ?? null;
}

/** Ölçülen günden sonraki bir güne kayıtlı ödeme var mı? Caller: assessAccruedInterestCoverage(). */
const hasLaterAllocatedPayment = async (db: Db, scope: AccruedInterestScope): Promise<boolean> => ((await latestAllocatedPaymentDay(db, scope)) ?? '') > scope.day;

/**
 * S7-A: ölçülen ödemeden önce sayılması gereken, kuru yazılmamış bir ödeme var mı? Aynı günde önce kaydedilen önce sayılır; kaydedilmemiş
 * (önizlenen) ödeme aynı günün sonuncusudur. Caller: assessAccruedInterestCoverage().
 */
async function hasEarlierRatePending(db: Db, { tenantId, caseId, day, excludeCollectionId }: AccruedInterestScope): Promise<boolean> {
  if (!db.collectionAllocationHold?.findMany) return false; // kısmi Prisma taklidi
  const holds = (await db.collectionAllocationHold.findMany({
    where: { tenantId, caseId, status: 'HELD' }, select: { collectionId: true, metadata: true, collection: { select: { date: true, createdAt: true } } },
  }) ?? []).filter((hold) => isPaymentRatePending(hold) && hold.collectionId !== excludeCollectionId);
  if (holds.length === 0) return false;
  const own = excludeCollectionId ? await db.collection.findFirst({ where: { id: excludeCollectionId, tenantId }, select: { createdAt: true } }) : null;
  return holds.some(({ collection }) => {
    const pendingDay = turkeyCalendarDate(collection.date);
    return pendingDay < day || (pendingDay === day && (!own || collection.createdAt <= own.createdAt));
  });
}

/**
 * Ödemenin düşeceği kalemlerden (`plannedItemIds`) geri alınmış ödeme taşıyan birinde defter satırları tahsil edilen tutarla uyuşmuyor
 * mu? Ters kaydın kalem satırı yoksa böyledir; mahsup yazım sonrası denetimde (`reconcileLedgerAllocationWithCollectedAmountInTx`)
 * düşerdi. Ödemenin düşmediği kalem mahsubu engellemez.
 * Callers: SummaryEngineService.allocatePaymentToLedgerInTx(), paymentPlanHold().
 */
export async function hasUnsettledReversal(db: Db, { tenantId, caseId }: Pick<AccruedInterestScope, 'tenantId' | 'caseId'>, plannedItemIds: string[]): Promise<boolean> {
  const reversed = await db.ledgerEntry.findMany({
    where: { tenantId, caseId, entryType: 'PAYMENT', status: 'CONFIRMED', reversedByLedgerEntry: { is: { status: 'CONFIRMED' } } },
    select: { allocations: { select: { claimItemId: true } } },
  });
  const planned = new Set(plannedItemIds);
  const claimItemIds = [...new Set(reversed.flatMap((entry) => entry.allocations.map((row) => row.claimItemId)))].filter((id) => planned.has(id));
  if (claimItemIds.length === 0) return false;
  const items = await db.claimItem.findMany({
    where: { id: { in: claimItemIds }, tenantId, caseId, status: ClaimItemStatus.ACTIVE },
    select: { collectedAmount: true, ledgerAllocations: { where: { ledgerEntry: { tenantId, caseId, status: 'CONFIRMED' } }, select: { amount: true } } },
  });
  return items.some((item) => item.ledgerAllocations.reduce((sum, row) => sum + toCents(Number(row.amount)), 0n) !== toCents(Number(item.collectedAmount ?? 0)));
}

/** `NOT` / `not` süzgeci tahsilatı boş eski defter ödemesini de düşürür; o yüzden boş bağ ayrıca yazılır. */
const otherPayments = (collectionId: string): Prisma.LedgerEntryWhereInput => ({ OR: [{ collectionId: null }, { collectionId: { not: collectionId } }] });

/** Ölçülen güne kadarki öteki ödemelerin karşıladığı faiz ve kalemlerde kalan (henüz tahsil edilmemiş) talep edilmiş faiz. */
async function readInterestRemainder(db: Db, scope: AccruedInterestScope): Promise<{ paidCents: bigint; remainingCents: bigint }> {
  const { tenantId, caseId, excludeCollectionId } = scope;
  const isInterest = (itemType: string) => classifyClaimItemType(itemType).category === 'INTEREST';
  const stored = await db.claimItem.findMany({
    where: { tenantId, caseId, status: ClaimItemStatus.ACTIVE }, select: { id: true, itemType: true, currency: true, amount: true, demandedAmount: true, collectedAmount: true },
  });
  const debt = await readConvertedDebt(db, scope);
  const items = debt ? await viewItemsInDebt(db, { tenantId, caseId }, debt, stored) : stored;
  const remainingCents = items.filter((item) => isInterest(item.itemType)).reduce((sum, item) => {
    const left = toCents(Number(item.demandedAmount ?? item.amount)) - toCents(Number(item.collectedAmount ?? 0));
    return left > 0n ? sum + left : sum;
  }, 0n);
  // Daha geç tarihli mahsup bu noktaya gelmeden bekletilmiştir; buradaki bütün satırlar ölçülen güne kadardır.
  const allocations = await db.ledgerAllocation.findMany({
    where: { ledgerEntry: { tenantId, caseId, ...LIVE_LEDGER_PAYMENT, ...(excludeCollectionId ? otherPayments(excludeCollectionId) : {}) } },
    select: { amount: true, debtAmount: true, claimItem: { select: { itemType: true } } },
  });
  const paidCents = allocations.filter((row) => isInterest(row.claimItem.itemType)).reduce((sum, row) => sum + toCents(debtShareOf(row)), 0n);
  return { paidCents, remainingCents };
}

/**
 * YR-4: ödeme gününe kadar işlemiş ve henüz ödenmemiş faiz, kalemlerde KALAN talep edilmiş faizle karşılanıyor mu? Faiz işleyen dosyada
 * daha geç tarihli bir ödeme mahsup edilmişse sonuç hesaplanmaz, ödeme bekletilir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - SummaryEngineService.assessAccruedInterestCoverage() → kalıcı mahsup, bekletilen mahsubun tamamlanması, ödeme önizlemesi
 * </remarks>
 */
export async function assessAccruedInterestCoverage(balances: CaseBalanceReader | undefined, db: Db, scope: AccruedInterestScope): Promise<AccruedInterestCoverage> {
  if (await hasEarlierRatePending(db, scope)) return { covered: false, reason: 'EARLIER_PAYMENT_RATE_PENDING', asOfDate: scope.day, accruedInterest: null, claimedInterest: null };
  const interest = await readAccruedInterest(balances, db, scope);
  if (!interest.resolved) return { covered: false, reason: interest.reason, asOfDate: scope.day, accruedInterest: null, claimedInterest: null };
  let reason: AccruedInterestCoverage['reason'] = null;
  if (interest.interestBearing) {
    if (await hasLaterAllocatedPayment(db, scope)) reason = 'LATER_PAYMENT_ALLOCATED';
    else {
      const { paidCents, remainingCents } = await readInterestRemainder(db, scope);
      if (interest.accruedCents - paidCents > remainingCents) reason = 'ACCRUED_EXCEEDS_CLAIMED';
    }
  }
  return {
    covered: reason === null, reason, asOfDate: scope.day,
    accruedInterest: fromCents(interest.accruedCents), claimedInterest: fromCents(interest.claimedCents),
  };
}
