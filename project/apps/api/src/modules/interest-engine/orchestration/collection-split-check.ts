import type { Prisma } from '@prisma/client';
import { debtSideAmount, DEBT_SIDE_LEDGER } from '../../../common/collection-confirmed.util';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import { toCents } from '../allocation/minor-unit';
import { classifyClaimItemType } from '../classification/claim-item-classifier';
import { hasOpenDebt, LIVE_LEDGER_PAYMENT, readAccruedInterest, type CaseBalanceReader } from './accrued-interest-coverage';
import type { CaseBalanceResult } from './case-balance.service';
import { resolveAttributedCaseDebtorId } from '../../claim-liability/claim-liability.domain';
import { amountInDebt, debtShareOf, readConvertedDebt } from './converted-debt';
import { readAllocationDirective } from './ledger-debt-shares';
import { withRepeatedReads } from './repeated-reads';
import { readsLedgerShares } from '../../../common/f03-read-fields';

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
  /** Ödemenin borca sayılan toplamı motorla defterde aynı mı? Yalnız kalan borcu gösteren çıktılar bakar. */
  readonly debtMatches?: boolean;
  /** Fark yalnız anapara / faiz ayrımındadır ve hiçbir kaleme faiz işlemiyordur: ekstreyi durdurur, kalan borcu durdurmaz. */
  readonly splitOnly?: boolean;
}

/** Ödeme günü; aynı günde mahsup kaydının yazıldığı an. Tahsilatın kayıt anı kullanılmaz: bekletilen ödeme sonradan mahsup edilebilir. */
const allocationOrder = (a: { day: string; createdAt: Date; id: string }, b: { day: string; createdAt: Date; id: string }) =>
  a.day.localeCompare(b.day) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/**
 * Tek tahsilat. Ölçülen faiz payı: ödeme gününe kadar işlemiş faizden önceki ödemelerin karşıladığı düşülür; ödemenin masraf ve
 * fer'iden artan kısmıyla sınırlıdır. Alacak başına anapara da motorla karşılaştırılır: motor ödemeyi başka kaleme sayarsa ödenmiş
 * anaparaya faiz işlerdi. Ödemenin borca sayılan toplamı da karşılaştırılır (`debtMatches`): ödenmiş kalem sonradan iptal ya da feragat edilirse
 * motor o parayı başka alacağa, başka borçlunun borcuna bile sayardı; nereye sayılacağına avukat karar verir.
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
      id: true, amount: true, collectionId: true, createdAt: true, entryDate: true, metadata: true, effectiveDate: true, collection: PAYER_COLLECTION,
      allocations: { select: { amount: true, debtAmount: true, claimItemId: true, claimItem: { select: { itemType: true, status: true, metadata: true, isAllDebtorsLiable: true, liableDebtorIds: true } } } },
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
  const paidBefore = new Map<string, bigint>();
  for (const [index, entry] of rows.entries()) {
    const { own } = entry;
    if (!own && index > last) continue;
    for (const allocation of entry.allocations) {
      const { category } = classifyClaimItemType(allocation.claimItem.itemType);
      if (!own && category !== 'INTEREST') continue;
      const cents = toCents(debtShareOf(allocation));
      // Faize bağlı vergi faiz kademesindedir ama ekstrede faiz satırı olmaz; ana motor da saymaz → fer'i gibi düşülür.
      const taxOnPrincipal = category === 'TAX' && (allocation.claimItem.metadata as { taxParentCategory?: unknown } | null)?.taxParentCategory === 'PRINCIPAL';
      if (category === 'INTEREST') {
        if (own) recorded += cents;
        else {
          paidEarlier += cents;
          paidBefore.set(allocation.claimItemId, (paidBefore.get(allocation.claimItemId) ?? 0n) + cents);
        }
      }
      else if (own && category !== 'PRINCIPAL' && !taxOnPrincipal) beforeInterest += cents;
    }
  }
  const interest = await readAccruedInterest(balances, db, { tenantId, caseId: collection.caseId, day, excludeCollectionId: collectionId });
  if (!interest.resolved) return { matches: false, recordedAt };
  const own = rows.filter((row) => row.own);
  const statuses = (await db.claimItem.findMany({
    where: { tenantId, caseId: collection.caseId, itemType: 'PRINCIPAL', status: { notIn: ['CANCELLED', 'WAIVED'] } }, select: { interestAccrualStatus: true },
  })).map((item) => item.interestAccrualStatus);
  const principals = statuses.length;
  // Hiçbir asıl alacağa faiz işlemiyorsa sıra toplamı değiştirmez; kayıtlı takip öncesi faiz bunu bozmaz (`interestBearing` onu da sayar)
  const accrues = interest.interestBearing && !(principals > 0 && statuses.every((status) => status === 'NO_INTEREST'));
  // Dosya düzeyinde bekleyen fazla ödeme varken borç yeniden açıldıysa (önceki ödeme iptal edildi, kalem eklendi) o paranın borca
  // sayılıp sayılmayacağına avukat karar verir. Borçlunun payını / tavanını aşan tutar ise zaten ona aittir, borcu azaltmaz.
  const surplus = await db.collectionOverpayment?.findFirst({ where: { tenantId, collectionId, status: 'HELD', remainingAmount: { gt: 0 } }, select: { caseDebtorId: true } }) ?? null;
  if (surplus && surplus.caseDebtorId === null && await hasOpenDebt(db, { tenantId, caseId: collection.caseId })) return { matches: false, recordedAt };
  if ((accrues || surplus) && await limitsAreStale(db, { tenantId, caseId: collection.caseId }, own)) return { matches: false, recordedAt };
  const steps = await compareEngineSteps(db, balances, { tenantId, caseId: collection.caseId, day, currency: paid.currency, singlePrincipal: principals === 1 }, own);
  // Kalan borcu ilgilendirir, ekstredeki anapara / faiz ayrımını değil: yalnız caseAllocationVerified() bakar
  // Defter anaparaya yazmamışken motor anaparadan düştüyse o anaparanın faizi eksik işler.
  // İptal ya da feragat edilmiş kaleme ödenen paranın hangi borca sayılacağı bilinmez.
  const paysClosed = own.some((entry) => entry.allocations.some((row) => ['CANCELLED', 'WAIVED'].includes(row.claimItem.status) && Number(row.amount) > 0));
  const debtMatches = !paysClosed && steps?.total !== false && (!accrues || steps?.principal !== false);
  const splitOnly = !accrues && steps !== null;
  if (principals > 1 && interest.interestBearing) return { matches: steps?.items === true, recordedAt, debtMatches, splitOnly };
  const owed = interest.accruedCents - await recordedInterestBeyondPayer(db, { tenantId, caseId: collection.caseId }, own, paidBefore);
  const outstanding = owed > paidEarlier ? owed - paidEarlier : 0n;
  // Payı / tavanı aşan kısım hiçbir borca sayılmaz
  const written = own.flatMap((entry) => entry.allocations).reduce((sum, row) => sum + toCents(debtShareOf(row)), 0n);
  const overpaid = own.some((entry) => readAllocationDirective(entry.metadata)?.appliesTo) ? toCents(Number(paid.amount)) - written : 0n;
  const available = toCents(Number(paid.amount)) - beforeInterest - (overpaid > 0n ? overpaid : 0n);
  if (recorded !== (outstanding < available ? outstanding : available)) return { matches: false, recordedAt, debtMatches, splitOnly };
  // Anaparaya sayılmış ödemede motor da aynı tutarı anaparadan düşmüş olmalı. Motor sonuç vermiyorsa kalan borç zaten yazılmaz.
  const paysPrincipal = own.some((entry) => entry.allocations.some((row) => classifyClaimItemType(row.claimItem.itemType).category === 'PRINCIPAL'));
  // Faizsiz dosyada motor defterin dağılımını izler (followLedger); sıra farkı kalan toplamı da değiştirmez.
  return { matches: principals !== 1 || !interest.interestBearing || !paysPrincipal || steps?.items !== false, recordedAt, debtMatches, splitOnly };
}

const PAYER_COLLECTION = { select: { date: true, caseDebtorId: true, allocationHold: { select: { releasedOnBehalfCaseDebtorId: true } } } } as const;
type PayerSource = { collection: { caseDebtorId: string | null; allocationHold: { releasedOnBehalfCaseDebtorId: string | null } | null } | null };
const payerOf = (entry: PayerSource) => resolveAttributedCaseDebtorId({
  releasedOnBehalfCaseDebtorId: entry.collection?.allocationHold?.releasedOnBehalfCaseDebtorId, collectionCaseDebtorId: entry.collection?.caseDebtorId,
});
type OwnEntry = PayerSource & { id: string; amount: Prisma.Decimal; createdAt: Date; metadata: Prisma.JsonValue; allocations: Array<{ amount: Prisma.Decimal; debtAmount: Prisma.Decimal | null; claimItemId: string; claimItem: { itemType: string; status: string; isAllDebtorsLiable: boolean; liableDebtorIds: string[] } }> };

/**
 * Borçlunun payı ya da tavanı, kendi önceki ödemeleri kadar eksik yazılmıştır. O ödeme bu kayıttan SONRA iptal edildiyse ve ödeme yazılı
 * sınıra dayandıysa fazlası yanlış kaleme sayılmıştır. İptalden sonra girilen ödemenin sınırı güncel, başka borçlunun ödemesi ise
 * etkisizdir; hiç sorumlu olmadığı kalemin sıfır sınırı eskimez. Caller: measureCollectionSplit().
 */
async function limitsAreStale(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, own: readonly OwnEntry[]): Promise<boolean> {
  for (const entry of own) {
    const limits = readAllocationDirective(entry.metadata)?.appliesTo;
    const binding = Object.entries({ ...limits?.principalLimits, ...limits?.feeLimits, ...limits?.interestLimits }).filter(([id, limit]) => {
      const rows = entry.allocations.filter((row) => row.claimItemId === id);
      const sum = (values: readonly number[]) => values.reduce((total, value) => total + toCents(value), 0n);
      // Sınır ancak ödemenin artanı başka yere gittiyse sonucu değiştirmiştir
      return sum(rows.map(debtShareOf)) >= toCents(limit) && sum(rows.map((row) => Number(row.amount))) < toCents(Number(entry.amount));
    }).map(([id]) => id);
    if (binding.length === 0) continue;
    const voided = await db.ledgerEntry.findMany({
      where: {
        ...scope, entryType: 'PAYMENT', createdAt: { lt: entry.createdAt }, allocations: { some: { claimItemId: { in: binding }, amount: { gt: 0 } } },
        reversedByLedgerEntry: { is: { status: 'CONFIRMED', createdAt: { gt: entry.createdAt } } },
      },
      select: { collection: PAYER_COLLECTION },
    });
    if (voided.some((row) => payerOf(row) !== null && payerOf(row) === payerOf(entry))) return true;
  }
  return false;
}

/**
 * Paylı / tutarla sınırlı kalemlerin sorumluları: bu kalemlerde sorumlu listesi boştur, taraflar etkin seçim kaydındadır.
 * Caller: itemsNotOwedByPayer(), compareEngineSteps().
 */
async function sharedItemDebtors(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }): Promise<Map<string, string[]>> {
  const sets = await db.claimItemLiabilitySet?.findMany({
    where: { tenantId: scope.tenantId, caseId: scope.caseId, status: 'ACTIVE' }, select: { claimItemId: true, parties: { select: { caseDebtor: { select: { debtorId: true } } } } },
  }) ?? [];
  return new Map(sets.map((set) => [set.claimItemId, set.parties.map((party) => party.caseDebtor.debtorId)]));
}

/**
 * Ödeyenin sorumlu olmadığı, motorda faizi olabilen kalemler: asıl alacak ve kayıtlı takip öncesi faiz. Sorumlusu hiç yazılmamış kalem
 * yabancı sayılmaz. Caller: recordedInterestBeyondPayer(), compareEngineSteps().
 */
async function itemsNotOwedByPayer(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, own: readonly OwnEntry[]) {
  const payer = own.map(payerOf).find((id) => id !== null);
  const debtor = payer ? await db.caseDebtor.findFirst({ where: { id: payer, caseId: scope.caseId }, select: { debtorId: true } }) : null;
  if (!debtor) return [];
  const shared = await sharedItemDebtors(db, scope);
  const items = (await db.claimItem.findMany({
    where: { tenantId: scope.tenantId, caseId: scope.caseId, itemType: { in: ['PRINCIPAL', 'INTEREST', 'PRE_INTEREST'] }, isAllDebtorsLiable: false, status: { notIn: ['CANCELLED', 'WAIVED'] } },
    select: { id: true, itemType: true, liableDebtorIds: true },
  })).map((item) => ({ ...item, liableDebtorIds: item.liableDebtorIds.length > 0 ? item.liableDebtorIds : shared.get(item.id) ?? [] }));
  // Defterin bu ödemeyi yazdığı kalemden ödeyen o gün sorumluydu; sorumlusu sonradan değişmiş olabilir
  const written = new Set(own.flatMap((entry) => entry.allocations).filter((row) => Number(row.amount) > 0).map((row) => row.claimItemId));
  return items.filter((item) => item.liableDebtorIds.length > 0 && !item.liableDebtorIds.includes(debtor.debtorId) && !written.has(item.id));
}

/**
 * Açık kayıtlı takip öncesi faizin bu ödemeyle kapanamayacak kısmı: yalnız öteki borçludan istenen kayıt ve ödeyenin payını / tavanını aşan
 * kısım. Sınır ödeme anındaki yönergeden okunur; yönergesi olmayan eski ödemede kalemin sorumlularına bakılır. Caller: measureCollectionSplit().
 */
async function recordedInterestBeyondPayer(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, own: readonly OwnEntry[], paidBefore: ReadonlyMap<string, bigint>): Promise<bigint> {
  const limits = own.length > 0 ? readAllocationDirective(own[0].metadata)?.appliesTo?.interestLimits ?? {} : {};
  const notOwed = new Set((await itemsNotOwedByPayer(db, scope, own)).map(({ id }) => id));
  if (notOwed.size === 0 && Object.keys(limits).length === 0) return 0n;
  const debt = await readConvertedDebt(db, scope);
  const items = await db.claimItem.findMany({
    where: { ...scope, itemType: { in: ['INTEREST', 'PRE_INTEREST'] }, status: { notIn: ['CANCELLED', 'WAIVED'] } }, select: { id: true, amount: true, demandedAmount: true, currency: true },
  });
  return items.reduce((sum, item) => {
    const limit = limits[item.id] ?? (notOwed.has(item.id) ? 0 : undefined);
    if (limit === undefined) return sum;
    const amount = Number(item.demandedAmount ?? item.amount);
    const beyond = toCents(debt ? amountInDebt(debt, amount, item.currency) : amount) - (paidBefore.get(item.id) ?? 0n) - toCents(limit);
    return beyond > 0n ? sum + beyond : sum;
  }, 0n);
}

/**
 * S22-A: defterdeki kayıt, motorun aynı ödemeyi dağıtımıyla kuruşu kuruşuna aynı mı? `items`: faiz ve alacak başına anapara; `principal`: yalnız anapara, ayrıca
 * ödeyenin sorumlu olmadığı alacağın faizine para sayılmamış olması. `total`: borca
 * sayılan toplam; iptal ya da feragat edilmiş kaleme yazılan para borca sayılmış değildir. Motor sonuç vermediyse null.
 */
async function compareEngineSteps(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: { tenantId: string; caseId: string; day: string; currency: string | null; singlePrincipal: boolean }, own: readonly OwnEntry[]): Promise<{ items: boolean; principal: boolean; total: boolean } | null> {
  const balance = await balances?.computeCaseBalance(scope.tenantId, scope.caseId, scope.day, db);
  // Dosyaya sonradan başka para biriminde alacak eklenmiş olabilir; ödeme kendi para birimindeki borçlara sayılmıştır
  const lines = balance?.currencyResults ?? [];
  const result = (lines.length === 1 ? lines[0] : lines.find((line) => line.currency === scope.currency))?.result;
  if (!result) return null;
  const ids = new Set(own.map((entry) => entry.id));
  const sums = new Map<string, bigint>();
  const add = (key: string, cents: bigint) => sums.set(key, (sums.get(key) ?? 0n) + cents);
  let total = 0n;
  // Defter bu parayı ödeyenin kendi faiz kalemine yazmıştır; faiz toplamı tutsa da iki borçlunun borcu yanlış çıkar
  // Dosyadaki tek asıl alacağın faizi onun borçlusundan da istenen bir kayda yazılmışsa kayıt ödeyeni de sorumlu gösteriyordur. Birden çok
  // asıl alacakta kaydın hangi alacağın faizi olduğu bilinmez: fazla ödenen para öteki borçlunun faizinden düşülmüş olabilir.
  const paidInterest = own.flatMap((entry) => entry.allocations).filter((row) => classifyClaimItemType(row.claimItem.itemType).category === 'INTEREST' && !row.claimItem.isAllDebtorsLiable);
  const shared = paidInterest.some((row) => row.claimItem.liableDebtorIds.length === 0) ? await sharedItemDebtors(db, scope) : new Map<string, string[]>();
  const debtorsOf = (row: (typeof paidInterest)[number]) => (row.claimItem.liableDebtorIds.length > 0 ? row.claimItem.liableDebtorIds : shared.get(row.claimItemId) ?? []);
  const foreign = new Set((await itemsNotOwedByPayer(db, scope, own)).filter((item) => item.itemType !== 'PRINCIPAL' || !scope.singlePrincipal ||
    paidInterest.some((row) => !debtorsOf(row).some((id) => item.liableDebtorIds.includes(id)))).map(({ id }) => id));
  let foreignInterest = false;
  for (const step of (result.allocations ?? []).filter((candidate) => ids.has(candidate.paymentId))) {
    for (const part of step.allocations) {
      total += toCents(part.amountAllocated);
      if (part.category === 'INTEREST') add('INTEREST', toCents(part.amountAllocated));
      if (part.category === 'INTEREST' && part.amountAllocated > 0) foreignInterest ||= foreign.has(step.claimBucketId);
      if (part.category === 'PRINCIPAL') add(step.claimBucketId, toCents(part.amountAllocated));
    }
  }
  for (const row of own.flatMap((entry) => entry.allocations)) {
    const { category } = classifyClaimItemType(row.claimItem.itemType);
    if (!['CANCELLED', 'WAIVED'].includes(row.claimItem.status)) total -= toCents(debtShareOf(row));
    if (category === 'INTEREST') add('INTEREST', -toCents(debtShareOf(row)));
    if (category === 'PRINCIPAL') add(row.claimItemId, -toCents(debtShareOf(row)));
  }
  const same = (keys: readonly string[]) => keys.every((key) => sums.get(key) === 0n);
  return { items: same([...sums.keys()]), principal: !foreignInterest && same([...sums.keys()].filter((key) => key !== 'INTEREST')), total: total === 0n };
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
  // Kısıtlı profilde kalem dağılımı okunamaz: tahsilata bağlı olmayan eski ödemenin ne kadarının borca sayıldığı bilinmez
  if (!(await readsLedgerShares(db)) && (await db.ledgerEntry.findFirst({ where: { tenantId: scope.tenantId, caseId: scope.caseId, collectionId: null, ...LIVE_LEDGER_PAYMENT }, select: { id: true } }))) return false;
  const collections = await countedCollections(db, scope, until);
  const reads = withRepeatedReads(db);
  for (const { id } of collections) {
    const split = await measureCollectionSplit(reads, balances, scope.tenantId, id);
    if ((!split.matches && !split.splitOnly) || split.debtMatches === false) return false;
  }
  return true;
}

/**
 * Tahsilata bağlı olmayan, hiçbir kaleme yazılmamış eski defter ödemesi var mı? Dosya toplamı onu düşer, kalem kalanları düşmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.debtorSplitVerified() → borçlu bakiyesi ve kalem sorumluluğu
 * - ClaimLiabilitySelectionService.withVerifiedAmounts() → sorumluluk seçimi önizlemesi
 * - readCaseDocumentAmounts() → tek borçluya yazılan icra yazısının tutarı
 * - CasePaymentPreviewService.preview() → ödeme önizlemesinin kalan borcu
 * - CaseService.getCalculationSummary() → hesap özetindeki çek tazminatının kalanı
 * </remarks>
 */
export async function hasUnallocatedPayment(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }): Promise<boolean> {
  return (await db.ledgerEntry.findFirst({ where: { tenantId: scope.tenantId, caseId: scope.caseId, collectionId: null, ...LIVE_LEDGER_PAYMENT, allocations: { none: {} } }, select: { id: true } })) !== null;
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
