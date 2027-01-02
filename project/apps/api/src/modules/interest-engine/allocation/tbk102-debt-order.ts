/**
 * TBK 100 - 101 - 102: masraf ve fer'iden artan ödemenin borçlar arasında dağılımı (owner kararı 31.12.2026, S22-A). SAF.
 *
 * Sıra:
 * 1. Hangi borca ait olduğu yazılı olmayan faiz (masraf / fer'i faizi, sahibi belirsiz kayıtlı faiz) — TBK 100/1.
 * 2. Borçlunun ödeme günündeki bildirimi ya da itiraz edilmemiş makbuz (`first`) — TBK 101.
 * 3. Muaccel borçlar, vadesi önce gelenden başlayarak; vadesi aynı olanlar kalan borçları oranında — TBK 102/1-2. Aynı dosyadaki
 *    borçlar aynı takipte istendiği için "ilk takip edilen borç" ölçütü eşittir.
 * 4. Vadesi gelmemiş, en sonda vadesi bilinmeyen borçlar. Bu basamakta sıra sonucu değiştiriyorsa mahsup bekletilir (`debtOrderHold`).
 * Her borcun içinde önce faizi, sonra anaparası ödenir; seçim bu sırayı değiştirmez (TBK 100).
 *
 * Kanun metni: https://www.mevzuat.gov.tr/mevzuatmetin/1.5.6098.pdf (okuma 31.12.2026).
 */
export interface OrderedDebt {
  readonly id: string;
  /** Vade (YYYY-AA-GG); bilinmiyorsa null. */
  readonly due: string | null;
  readonly interestCents: bigint;
  /** Bu ödemenin kapatabileceği anapara. */
  readonly principalCents: bigint;
  /** Borca bağlanamayan faiz: bütün borçlardan önce gelir. */
  readonly unassigned?: boolean;
  /** Borca bağlanamayan faizlerin kendi aralarındaki sırası. */
  readonly sequence?: number;
}

export interface DebtShare {
  readonly id: string;
  readonly interestCents: bigint;
  readonly principalCents: bigint;
}

export interface DebtOrderInput {
  readonly availableCents: bigint;
  readonly paymentDay: string;
  readonly debts: readonly OrderedDebt[];
  /** TBK 101: geçerli bildirimin ya da makbuzun gösterdiği borç. */
  readonly first?: string | null;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const openOf = (debt: OrderedDebt): bigint => debt.interestCents + debt.principalCents;
const byId = (a: OrderedDebt, b: OrderedDebt): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Aynı sırada ödenecek borç kümeleri. */
function debtGroups({ debts, paymentDay, first }: DebtOrderInput): OrderedDebt[][] {
  const groups = new Map<string, OrderedDebt[]>();
  for (const debt of debts) {
    if (openOf(debt) <= 0n) continue;
    const key = debt.unassigned ? `0|${String(debt.sequence ?? 0).padStart(6, '0')}|${debt.id}`
      : first != null && debt.id === first ? '1'
        : debt.due === null ? '4' : debt.due <= paymentDay ? `2|${debt.due}` : `3|${debt.due}`;
    groups.set(key, [...(groups.get(key) ?? []), debt]);
  }
  return [...groups.keys()].sort().map((key) => (groups.get(key) as OrderedDebt[]).sort(byId));
}

/** Kümenin tamamına yetmeyen tutar kalan borç oranında bölünür; kuruş artığı en büyük kesirden başlayarak dağıtılır. */
function proportional(amount: bigint, group: readonly OrderedDebt[]): bigint[] {
  const total = group.reduce((sum, debt) => sum + openOf(debt), 0n);
  if (amount >= total) return group.map(openOf);
  const shares = group.map((debt) => (amount * openOf(debt)) / total);
  let left = amount - shares.reduce((sum, share) => sum + share, 0n);
  const rest = group.map((debt, index) => ({ index, rest: (amount * openOf(debt)) % total }))
    .sort((a, b) => (a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1));
  for (const { index } of rest) {
    if (left <= 0n) break;
    shares[index] += 1n;
    left -= 1n;
  }
  return shares;
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - AllocationEngineService.allocateSinglePayment() → motorun kalan borcu
 * - planLedgerDebtShares() → tahsilatın defterdeki kalem dağılımı ve önizlemesi
 * </remarks>
 */
export function orderDebtShares(input: DebtOrderInput): DebtShare[] {
  let left = input.availableCents;
  const shares: DebtShare[] = [];
  for (const group of debtGroups(input)) {
    if (left <= 0n) break;
    const parts = proportional(left, group);
    group.forEach((debt, index) => {
      const interestCents = min(parts[index], debt.interestCents);
      if (parts[index] > 0n) shares.push({ id: debt.id, interestCents, principalCents: parts[index] - interestCents });
      left -= parts[index];
    });
  }
  return shares;
}

/**
 * Ödemenin muaccel (ve seçilen) borçlardan ARTAN kısmı hangi borca gider? Vadesi gelmemiş birden çok borçtan güvencesi en az olan
 * seçilir (TBK 102/2); güvence kayıtlı değildir. Vadesi yazılı olmayan borç kural olarak doğduğu anda muacceldir (TBK 90); vadesi
 * gelmemiş borçla birlikte açıksa hangisinin önce geldiği, vade yazılmadan bilinemez. Artan tutar ikisini de kapatıyorsa ya da bu
 * borçlara hiç ulaşmıyorsa sıra sonucu değiştirmez.
 *
 * <remarks>Çağrıldığı yerler: planLedgerDebtShares() → bekletme nedeni.</remarks>
 */
export function debtOrderHold({ debts, paymentDay, first, availableCents }: DebtOrderInput): 'SECURITY_ORDER_UNKNOWN' | 'DEBT_DUE_DATE_UNKNOWN' | null {
  const sum = (rows: readonly OrderedDebt[]) => rows.reduce((total, debt) => total + openOf(debt), 0n);
  const uncertain = debts.filter((debt) => !debt.unassigned && openOf(debt) > 0n && !(first != null && debt.id === first) && (debt.due === null || debt.due > paymentDay));
  const left = availableCents - (sum(debts) - sum(uncertain));
  if (left <= 0n || left >= sum(uncertain)) return null;
  const upcoming = uncertain.filter((debt) => debt.due !== null).length;
  if (upcoming === 0) return null;
  if (upcoming < uncertain.length) return 'DEBT_DUE_DATE_UNKNOWN';
  return upcoming > 1 ? 'SECURITY_ORDER_UNKNOWN' : null;
}
