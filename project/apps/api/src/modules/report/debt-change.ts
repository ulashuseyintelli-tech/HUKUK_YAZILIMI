/**
 * İki gün arasındaki borç değişiminin kalem kalem açıklaması (owner 31.12.2026, bölüm 7: "farklı tarihlerdeki tutarların değişimi kalem
 * kalem açıklanabilir"). Takip talebi takip gününün, 89 ihbarnamesi ise belge gününün borcunu yazar; aradaki fark burada görünür.
 *
 * SAF; hesap yapmaz. İki günün motor sonucunu karşılaştırır: işleyen faiz alacak ve dönem bazında, tahsilat tek tek, borca sonradan giren
 * kalem kendi adıyla yazılır. Satırların toplamı farkı vermiyorsa fark açıklanmış gibi gösterilmez (`ACIKLANAMADI`).
 *
 * <remarks>Çağrıldığı yerler: ReportService.getDebtChange() → GET /reports/debt-change/:caseId.</remarks>
 */
import type { EngineAccount, EngineAccountCurrency, EngineAccountPeriod } from '../interest-engine/engine-account/engine-account';
import type { CaseBalanceResult } from '../interest-engine/orchestration/case-balance.service';
import { PRE_FILING_SUFFIX } from '../interest-engine/orchestration/fx-claim-conversion';

export interface DebtChangeInterestLine {
  alacak: string;
  /** `KAYITLI_FAIZ`: gün ve oranla hesaplanmamış, kayıttan gelen tutar. */
  bolum: EngineAccountPeriod['bolum'];
  baslangic: string;
  /** Bu gün faize dahil değildir. */
  bitis: string;
  gun: number;
  oranYuzde: number;
  matrah: number;
  tutar: number;
}

export interface DebtChangePaymentLine {
  odemeId: string;
  gun: string;
  /** Ödemenin borca sayılan kısmı. */
  dusulen: number;
  /** Borcu aşan, hiçbir kaleme sayılmayan kısım. */
  artan: number;
  masraf: number;
  faiz: number;
  anapara: number;
}

export interface DebtChangeClaimLine {
  alacak: string;
  tutar: number;
}

export interface DebtChangeCurrency {
  paraBirimi: string;
  durum: 'ACIKLANDI' | 'HESAPLANMADI' | 'ACIKLANAMADI';
  /** Tutar ya da açıklama yoksa nedeni. */
  neden?: string;
  ilkBorc: number | null;
  sonBorc: number | null;
  /** Son borç eksi ilk borç. */
  fark: number | null;
  faizler: DebtChangeInterestLine[];
  tahsilatlar: DebtChangePaymentLine[];
  kalemler: DebtChangeClaimLine[];
  /** Bu aralıkta alınmış, mahsubu bekleyen tahsilatlar: borçtan düşülmedi. */
  bekleyenTahsilatlar: Array<{ gun: string; tutar: number }>;
}

export interface DebtChange {
  ilkGun: string;
  sonGun: string;
  paraBirimleri: DebtChangeCurrency[];
}

/** Bir günün motor sonucu ve kullanıcı adlarıyla dökümü. */
export interface DebtDay {
  balance: CaseBalanceResult;
  account: EngineAccount;
}

const cents = (n: number): number => Math.round((n + Number.EPSILON) * 100);
const toAmount = (n: number): number => n / 100;
const trDay = (iso: string): string => iso.split('-').reverse().join('.');
const laterOf = (a: string, b: string): string => (a > b ? a : b);

type Result = NonNullable<CaseBalanceResult['currencyResults'][number]['result']>;
const resultOf = (day: DebtDay, currency: string): Result | null => day.balance.currencyResults.find((row) => row.currency === currency)?.result ?? null;
const accountOf = (day: DebtDay, currency: string): EngineAccountCurrency | undefined => day.account.paraBirimleri.find((row) => row.paraBirimi === currency);

const periodKey = (p: EngineAccountPeriod): string => JSON.stringify([p.alacakId, p.bolum, p.asama, p.baslangic, p.oranSatiriId, p.oranYuzde, p.matrah]);

/** İki günün faiz dönemleri: ortak dönemin farkı alınır, yeni dönem bütünüyle yazılır, kalkan dönem eksi yazılır. */
function interestLines(from: EngineAccountCurrency, to: EngineAccountCurrency, ilkGun: string): DebtChangeInterestLine[] {
  const before = new Map<string, EngineAccountPeriod[]>();
  for (const period of from.donemler) before.set(periodKey(period), [...(before.get(periodKey(period)) ?? []), period]);
  const line = (p: EngineAccountPeriod, baslangic: string, gun: number, tutar: number): DebtChangeInterestLine => ({
    alacak: p.alacak ?? 'Alacak kalemi', bolum: p.bolum, baslangic, bitis: p.bitis, gun, oranYuzde: p.oranYuzde, matrah: p.matrah, tutar: toAmount(tutar),
  });
  const lines = to.donemler.map((period) => {
    const old = before.get(periodKey(period))?.shift();
    return old
      ? line(period, laterOf(period.baslangic, ilkGun), period.gun - old.gun, cents(period.tutar) - cents(old.tutar))
      : line(period, period.baslangic, period.gun, cents(period.tutar));
  });
  const gone = [...before.values()].flat().map((period) => line(period, period.baslangic, -period.gun, -cents(period.tutar)));
  return [...lines, ...gone].filter((row) => cents(row.tutar) !== 0).sort((a, b) => a.baslangic.localeCompare(b.baslangic) || a.alacak.localeCompare(b.alacak, 'tr'));
}

type Split = Pick<DebtChangePaymentLine, 'masraf' | 'faiz' | 'anapara'>;
/** Ödemenin hangi bölüme ne kadar sayıldığı (kuruş). */
function appliedByPayment(result: Result): Map<string, Split> {
  const rows = new Map<string, Split>();
  for (const step of result.allocations ?? []) {
    const row = rows.get(step.paymentId) ?? { masraf: 0, faiz: 0, anapara: 0 };
    for (const { category, amountAllocated } of step.allocations) {
      row[category === 'INTEREST' ? 'faiz' : category === 'PRINCIPAL' ? 'anapara' : 'masraf'] += cents(amountAllocated);
    }
    rows.set(step.paymentId, row);
  }
  return rows;
}

function paymentLines(from: Result, to: Result, balance: CaseBalanceResult): DebtChangePaymentLine[] {
  const [before, after] = [appliedByPayment(from), appliedByPayment(to)];
  const payments = new Map((balance.paymentsInScope ?? []).map((payment) => [payment.id, payment]));
  const dayOf = (id: string): string => payments.get(id)?.date ?? to.allocations?.find((step) => step.paymentId === id)?.paymentDate ?? '';
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((odemeId): DebtChangePaymentLine[] => {
    const [old, now] = [before.get(odemeId), after.get(odemeId)];
    const part = (name: keyof Split): number => (now?.[name] ?? 0) - (old?.[name] ?? 0);
    const [masraf, faiz, anapara] = [part('masraf'), part('faiz'), part('anapara')];
    if (masraf === 0 && faiz === 0 && anapara === 0) return [];
    const applied = now ? now.masraf + now.faiz + now.anapara : 0;
    const amount = payments.get(odemeId)?.amount;
    return [{
      odemeId, gun: dayOf(odemeId), dusulen: toAmount(masraf + faiz + anapara), artan: amount === undefined ? 0 : Math.max(0, toAmount(cents(amount) - applied)),
      masraf: toAmount(masraf), faiz: toAmount(faiz), anapara: toAmount(anapara),
    }];
  }).sort((a, b) => a.gun.localeCompare(b.gun) || a.odemeId.localeCompare(b.odemeId));
}

/** Ödemelerden önceki kalem tutarları (kuruş): kalan artı o kaleme sayılan; faiz ayrı satırdır. */
function claimedByItem(result: Result): Map<string, number> {
  const rows = new Map<string, number>();
  const add = (id: string, amount: number): void => void rows.set(id, (rows.get(id) ?? 0) + amount);
  for (const state of result.finalDebtStates ?? []) {
    add(state.claimId, cents(state.principal));
    for (const amount of [...Object.values(state.costs ?? {}), ...Object.values(state.ancillaries ?? {})]) add(state.claimId, cents(amount ?? 0));
  }
  for (const step of result.allocations ?? []) {
    for (const { category, amountAllocated } of step.allocations) if (category !== 'INTEREST') add(step.claimBucketId, cents(amountAllocated));
  }
  return rows;
}

function claimLines(from: Result, to: Result, labels: ReadonlyMap<string, string>): DebtChangeClaimLine[] {
  const [before, after] = [claimedByItem(from), claimedByItem(to)];
  return [...new Set([...before.keys(), ...after.keys()])]
    .map((id) => ({ alacak: labels.get(id.replace(PRE_FILING_SUFFIX, '')) ?? 'Alacak kalemi', tutar: toAmount((after.get(id) ?? 0) - (before.get(id) ?? 0)) }))
    .filter((row) => row.tutar !== 0)
    .sort((a, b) => a.alacak.localeCompare(b.alacak, 'tr'));
}

/** O gün neden borç yazılamadığı; borç yazılıyorsa undefined. */
function stopReason(day: DebtDay, currency: string): string | undefined {
  const row = accountOf(day, currency);
  if (row && row.kalanBorc !== null) return undefined;
  const reasons = row?.gerekceler.length ? row.gerekceler : day.account.gerekceler;
  return `${trDay(day.balance.asOfDate)}: ${reasons.length > 0 ? reasons.join(' ') : row ? 'Toplam hesap yapılamadı; alacak kalemlerinden birinin tutarı ya da para birimi eksik.' : 'Bu para biriminde borç yok.'}`;
}

/**
 * <remarks>Çağrıldığı yerler: ReportService.getDebtChange().</remarks>
 */
export function explainDebtChange(from: DebtDay, to: DebtDay, labels: ReadonlyMap<string, string>): DebtChange {
  const [ilkGun, sonGun] = [from.balance.asOfDate, to.balance.asOfDate];
  const currencies = [...new Set([...from.account.paraBirimleri, ...to.account.paraBirimleri].map((row) => row.paraBirimi))];
  return {
    ilkGun,
    sonGun,
    paraBirimleri: currencies.map((paraBirimi): DebtChangeCurrency => {
      const ilkBorc = accountOf(from, paraBirimi)?.kalanBorc ?? null;
      const sonBorc = accountOf(to, paraBirimi)?.kalanBorc ?? null;
      const bekleyenTahsilatlar = (to.balance.allocationHolds ?? [])
        .filter((hold) => hold.currency === paraBirimi && Boolean(hold.collectionDate) && hold.collectionDate! > ilkGun && hold.collectionDate! <= sonGun)
        .map((hold) => ({ gun: hold.collectionDate!, tutar: hold.amount }));
      const empty = { faizler: [], tahsilatlar: [], kalemler: [], bekleyenTahsilatlar };
      const [first, last] = [resultOf(from, paraBirimi), resultOf(to, paraBirimi)];
      if (ilkBorc === null || sonBorc === null || !first || !last) {
        const neden = [stopReason(from, paraBirimi), stopReason(to, paraBirimi)].filter(Boolean).join(' ');
        return { paraBirimi, durum: 'HESAPLANMADI', neden, ilkBorc, sonBorc, fark: null, ...empty };
      }
      const faizler = interestLines(accountOf(from, paraBirimi)!, accountOf(to, paraBirimi)!, ilkGun);
      const tahsilatlar = paymentLines(first, last, to.balance);
      const kalemler = claimLines(first, last, labels);
      const total = (rows: readonly number[]): number => rows.reduce((sum, amount) => sum + cents(amount), 0);
      const explained = total(faizler.map((row) => row.tutar)) + total(kalemler.map((row) => row.tutar)) - total(tahsilatlar.map((row) => row.dusulen));
      const fark = cents(sonBorc) - cents(ilkBorc);
      const matches = explained === fark;
      return {
        paraBirimi, durum: matches ? 'ACIKLANDI' : 'ACIKLANAMADI', ilkBorc, sonBorc, fark: toAmount(fark), faizler, tahsilatlar, kalemler, bekleyenTahsilatlar,
        ...(matches ? {} : { neden: `Satırların toplamı (${toAmount(explained).toLocaleString('tr-TR', { minimumFractionDigits: 2 })}) borç farkını tutmuyor; bu dökümü belgeye ya da yazışmaya taşımayın.` }),
      };
    }),
  };
}
