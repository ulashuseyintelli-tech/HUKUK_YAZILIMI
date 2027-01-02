/**
 * Dosya raporlarının faizi: hesap motorunun dosya bakiyesinden (`CaseBalanceService.computeCaseBalance`) okunur. Raporda
 * ayrı bir faiz formülü ya da oran YOKTUR; `Case.interestRate` kullanılmaz. Hesaplanamayan faiz 0 değildir: tutar null
 * döner ve nedeni yazılır. Belge gününe kadar hesaplanan dosya belgeleri işlemiş faizi aynı yerden okur.
 *
 * <remarks>Çağrıldığı yerler: readCaseDebt() → ReportService, CollectionService.calculateCover(), AiService, CasePaymentPreviewService, SummaryEngineService; readCaseInterest() → ReportService, document/case-document-amounts.ts; readPrincipalFreeInterest() → document/case-document-amounts.ts.</remarks>
 */
import { BadRequestException } from '@nestjs/common';
import { roleRefusal } from '../../common/f03-role-refusal';
import { toTurkeyCalendarDay } from '../../common/turkey-calendar';
import { buildEngineAccount, type EngineAccountCurrency } from '../interest-engine/engine-account/engine-account';
import type { CaseBalanceResult, CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import type { PrincipalFreeInterestResult } from '../interest-engine/orchestration/principal-free-interest';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import { AncillaryType, type Segment } from '../interest-engine/types/domain.types';
import { rateToPercent } from '@shared/types';

export interface ReportInterestPeriod {
  startDate: string;
  /** Hariç. */
  endDate: string;
  days: number;
  /** Yıllık yüzde. */
  rate: number;
  principal: number;
  interest: number;
}

/** `principal`: motor hesabının asıl alacağı; faiz hesaplanamasa da kalemlerden bilinir. Kalem yoksa yazılmaz. */
export type ReportInterest = { principal?: number } & (
  | {
      available: true;
      total: number;
      /** Takip gününden sonra işleyen bölüm. */
      sinceFiling: number;
      /** null: dosyada faiz istenmiyor. */
      interestType: string | null;
      segments: Segment[];
      /** Motorun aynı para birimindeki toplamları; faiz henüz başlamadıysa ya da istenmiyorsa olmayabilir. */
      totals?: ReportEngineTotals;
    }
  /** `convertedToTry`: bu para birimindeki alacağın tamamı Türk Lirasına çevrildi; borç TRY satırındadır (S52-A). */
  | { available: false; reason: string; convertedToTry?: true });

/** Tutar gruplarının ödemelerden önceki (`claimed`) ve kalan (`remaining`) toplamı. */
export interface ReportComponentTotals { expense: number; fee: number; attorneyFee: number; other: number }
export interface ReportEngineTotals {
  principal: number;
  totalClaim: number | null;
  remainingDebt: number | null;
  remainingPrincipal: number | null;
  remainingInterest: number | null;
  claimed: ReportComponentTotals;
  remaining: ReportComponentTotals;
}

export interface ReportOtherCurrency {
  currency: string;
  totalClaim: number | null;
  /** null: hesaplanamadı; neden `reason`da. */
  remainingDebt: number | null;
  reason?: string;
}

const RATE_MISSING = 'Faiz hesaplanamadı: faiz döneminin tamamı için büronun oran tablosunda oran yok. Oranı büronun mali yetki sahibi, resmî kaynak belgesiyle onaylamalıdır (Ayarlar > Faiz Oranları).';
const DAY_MS = 86_400_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const percent = (rate: number): number => Number(rateToPercent(rate).toFixed(4));
const daysBetween = (from: string, to: string): number => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS));
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Kalem adları burada okunmaz; gerekçe metninde kayıt kimliği yerine genel ad yazılır. */
const accountRows = (balance: CaseBalanceResult): EngineAccountCurrency[] =>
  buildEngineAccount({ balance, itemLabels: new Map((balance.unsimulatedPrincipals ?? []).map((item) => [item.claimItemId, 'Alacak kalemi'])) }).paraBirimleri;

const groupOf = (code: string): keyof ReportComponentTotals =>
  code === AncillaryType.HARC ? 'fee'
    : code === AncillaryType.VEKALET_UCRETI ? 'attorneyFee'
      : code === AncillaryType.TEBLIGAT_MASRAFI || code === AncillaryType.YARGILAMA_GIDERI ? 'expense' : 'other';

type EngineResult = NonNullable<CaseBalanceResult['currencyResults'][number]['result']>;

/**
 * Motorun seçilen kalemlerdeki kalan borcu.
 * <remarks>Çağrıldığı yerler: engineTotals() (bütün kalemler); readCaseDocumentAmounts() (borçlunun sorumlu olduğu kalemler).</remarks>
 */
export function remainingByItem(states: EngineResult['finalDebtStates']): { principal: number; interest: number; parts: ReportComponentTotals; total: number } {
  const parts: ReportComponentTotals = { expense: 0, fee: 0, attorneyFee: 0, other: 0 };
  let principal = 0;
  let interest = 0;
  const add = (code: string, amount: number): void => { parts[groupOf(code)] = round2(parts[groupOf(code)] + amount); };
  for (const state of states ?? []) {
    principal = round2(principal + state.principal);
    interest = round2(interest + state.accruedInterest);
    // `DIGER` masraf kaynağından geliyorsa masraftır; yan alacaktan geliyorsa değildir
    for (const [code, amount] of Object.entries(state.costs ?? {})) add(code === AncillaryType.DIGER ? AncillaryType.TEBLIGAT_MASRAFI : code, amount ?? 0);
    for (const [code, amount] of Object.entries(state.ancillaries ?? {})) add(code, amount ?? 0);
  }
  return { principal, interest, parts, total: round2(principal + interest + parts.expense + parts.fee + parts.attorneyFee + parts.other) };
}

/** Masraf ve yan alacakların motor hesabındaki toplamları: kalan + ödenen = istenen. */
function engineTotals(account: EngineAccountCurrency, result: EngineResult): ReportEngineTotals {
  const remaining = remainingByItem(result.finalDebtStates).parts;
  const claimed: ReportComponentTotals = { ...remaining };
  const add = (to: ReportComponentTotals, code: string, amount: number): void => {
    to[groupOf(code)] = round2(to[groupOf(code)] + amount);
  };
  const isCost = new Set((result.finalDebtStates ?? []).filter((state) => Object.keys(state.costs ?? {}).length > 0).map((state) => state.claimId));
  for (const step of result.allocations ?? []) {
    for (const { category, amountAllocated } of step.allocations) {
      if (category === 'INTEREST' || category === 'PRINCIPAL') continue;
      add(claimed, category === AncillaryType.DIGER && isCost.has(step.claimBucketId) ? AncillaryType.TEBLIGAT_MASRAFI : category, amountAllocated);
    }
  }
  return {
    principal: account.asilAlacak, totalClaim: account.toplamBorc, remainingDebt: account.kalanBorc, remainingPrincipal: account.kalanAnapara,
    remainingInterest: account.kalanFaiz, claimed, remaining,
  };
}

/**
 * Raporun ana parası: motor toplamı, o yoksa motor hesabının asıl alacağı, o da yoksa dosya satırı. Hiçbiri bilinmiyorsa null (0 DEĞİL).
 * <remarks>Çağrıldığı yerler: ReportService.getCaseDebtReport(), getInterestReport().</remarks>
 */
export function reportPrincipal(interest: ReportInterest, casePrincipal: unknown): number | null {
  const engine = (interest.available ? interest.totals?.principal : undefined) ?? interest.principal;
  return engine ?? (Number(casePrincipal ?? 0) || null);
}

/** Faiz sonucuna, hesap dursa da bilinen asıl alacağı ekler. Alacak TL'ye çevrildiyse döviz satırı boştur, eklenmez. */
function withPrincipal(balance: CaseBalanceResult, currency: string): ReportInterest {
  const interest = reportInterestOf(balance, currency);
  if (interest.available && interest.totals) return interest;
  const principal = accountRows(balance).find((row) => row.paraBirimi === currency)?.asilAlacak;
  return principal ? { ...interest, principal } : interest;
}

/** Raporun para birimi dışındaki borçlar; sessizce dışarıda kalmaz. */
export function otherCurrenciesOf(balance: CaseBalanceResult, currency: string): ReportOtherCurrency[] {
  return accountRows(balance).filter((row) => row.paraBirimi !== currency).map((row) => ({
    currency: row.paraBirimi, totalClaim: row.toplamBorc, remainingDebt: row.kalanBorc, ...(row.gerekceler.length > 0 ? { reason: row.gerekceler.join(' ') } : {}),
  }));
}

export { UNVERIFIED_SPLIT_REASON } from '../interest-engine/orchestration/collection-split-check';

/** Toplam ve kalan borç yazılamıyorsa nedeni. Faiz bilinse de tutarı ya da para birimi eksik kalem toplamı boş bırakabilir. */
export function debtUnavailableReason(interest: ReportInterest): string | undefined {
  if (!interest.available) return interest.reason;
  return (interest.totals?.remainingDebt ?? null) === null ? 'Alacak kalemlerinden birinin tutarı ya da para birimi eksik; toplam hesap yapılamadı.' : undefined;
}

/** Rapor günü: takvimde olmayan gün (30 Şubat) sonraki aya kaydırılmaz. */
export function reportDay(value: string): string {
  const day = toTurkeyCalendarDay(value);
  if (!day) throw new BadRequestException('Girilen gün takvimde yok ya da biçimi yanlış. Tarihi YYYY-AA-GG biçiminde yazın.');
  return day;
}

export function reportInterestOf(balance: CaseBalanceResult, currency: string): ReportInterest {
  const row = balance.currencyResults.find((r) => r.currency === currency);
  if (row?.result) {
    const { totalInterest, postEnforcementInterest, interestType, segments } = row.result;
    const account = accountRows(balance).find((item) => item.paraBirimi === currency);
    // Motor tek tür bildirir (ilk kalemin); aynı günde farklı oran işliyorsa raporda tek tür yazılmaz
    const mixed = segments.some((a) => segments.some((b) => a.rate !== b.rate && a.periodStart < b.periodEnd && b.periodStart < a.periodEnd));
    return { available: true, total: totalInterest, sinceFiling: postEnforcementInterest ?? 0, interestType: mixed ? 'KARMA' : interestType, segments, ...(account ? { totals: engineTotals(account, row.result) } : {}) };
  }
  const unresolved = (balance.unsimulatedPrincipals ?? []).filter((p) => p.currency === currency);
  // Bütün asıl alacakta "faiz istenmiyor" beyanı var: faiz bilinen sıfırdır
  if (row?.skippedReason === 'NON_ACCRUING_NOT_SIMULATED' && unresolved.every((p) => p.kind === 'NON_ACCRUING') && row.grossPrincipal === 0) {
    return { available: true, total: 0, sinceFiling: 0, interestType: null, segments: [] };
  }
  if (row?.interestStartsAfterAsOf === 'ALL') {
    return { available: true, total: 0, sinceFiling: 0, interestType: row.pendingInterestType ?? null, segments: [] };
  }
  if (row?.interestStartsAfterAsOf === 'SOME') {
    return { available: false, reason: 'Faiz hesaplanamadı: asıl alacak kalemlerinden en az birinin faizi hesap gününden sonra başlıyor. Daha sonraki bir hesap günü seçin.' };
  }
  if (row?.skippedReason === 'NON_ACCRUING_NOT_SIMULATED') {
    return { available: false, reason: 'Faiz hesaplanamadı: dosyada hem faiz işleyen hem faiz istenmeyen asıl alacak kalemi var; hesap motoru ikisini birlikte henüz hesaplamıyor.' };
  }
  if (balance.diagnostics.perCurrency.some((d) => d.currency === currency && d.code === 'RATE_CURRENCY_UNSUPPORTED')) {
    return { available: false, reason: `Faiz hesaplanamadı: ${new InterestRateUnavailableError('UNSUPPORTED_CURRENCY', { currency }).message}` };
  }
  if (balance.diagnostics.perCurrency.some((d) => d.currency === currency && d.code === 'RATE_COVERAGE_MISSING')) {
    return { available: false, reason: RATE_MISSING };
  }
  // Dövizle alınan ödeme, çevrilen alacağın döviz satırını boş olarak geri getirir: neden yine çevrilmedir
  if ((!row || row.skippedReason === 'NO_BUCKETS') && currency !== 'TRY' && balance.diagnostics.perCurrency.some((d) => d.code === 'FX_CLAIM_CONVERTED')) {
    const converted = reportInterestOf(balance, 'TRY');
    const outcome = converted.available ? 'Faiz ve borç Türk Lirası üzerinden hesaplandı; tutarlar dosya borç raporunun "TRY borcu" bölümündedir.' : converted.reason;
    return { available: false, reason: `Bu dosyada ${currency} üzerinden faiz hesaplanmaz: alacak, seçilen talep biçimine göre Türk Lirasına çevrildi. ${outcome}`, ...(unresolved.length === 0 ? { convertedToTry: true as const } : {}) };
  }
  if (!row || row.skippedReason === 'NO_BUCKETS' || row.skippedReason === 'NO_PRINCIPAL_BASIS') {
    return { available: false, reason: 'Faiz hesaplanamadı: dosyada bu para biriminde faiz işleyecek asıl alacak kalemi kayıtlı değil.' };
  }
  if (row.skippedReason === 'INTEREST_UNRESOLVED') {
    // Genel neden (INTEREST_UNRESOLVED) dışındakiler motorun kendi gerekçeleridir
    const reasons = accountRows(balance).find((item) => item.paraBirimi === currency)?.nedenler.filter((item) => item.kod !== row.skippedReason).map((item) => item.metin) ?? [];
    if (reasons.length > 0) return { available: false, reason: `Faiz hesaplanamadı: ${reasons.join(' ')}` };
    return { available: false, reason: 'Faiz hesaplanamadı: asıl alacak kaleminde faiz türü, oranı ya da başlangıç tarihi eksik. Alacak kalemini tamamlayın ya da "faiz istenmiyor" olarak işaretleyin.' };
  }
  return { available: false, reason: 'Faiz hesaplanamadı. Ayrıntı için dosyanın hesap özetine bakın.' };
}

/**
 * Dosyanın `asOfDate` gününe kadar işlemiş faizi; okunamıyorsa 0 değil "hesaplanamadı".
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ReportService.getInterestReport()
 * - readCaseDocumentAmounts() → belge gününe kadar hesaplanan belgeler (müzekkere, satış talebi, 89 ihbarnameleri)
 * </remarks>
 */
export async function readCaseInterest(
  caseBalance: CaseBalanceService | undefined,
  tenantId: string,
  caseId: string,
  currency: string,
  asOfDate: string,
): Promise<ReportInterest> {
  return readBalance(caseBalance, tenantId, caseId, asOfDate, (balance) => withPrincipal(balance, currency));
}

/** Borç raporu: faizle birlikte öteki para birimlerindeki borçlar da aynı hesaptan okunur. */
export async function readCaseDebt(caseBalance: CaseBalanceService | undefined, tenantId: string, caseId: string, currency: string, asOfDate: string): Promise<{ interest: ReportInterest; others: ReportOtherCurrency[]; allSegments: Segment[] }> {
  const read = await readBalance(caseBalance, tenantId, caseId, asOfDate, (balance) => ({ interest: withPrincipal(balance, currency), others: otherCurrenciesOf(balance, currency), allSegments: balance.currencyResults.flatMap((row) => row.result?.segments ?? []) }));
  return 'interest' in read ? read : { interest: read, others: [], allSegments: [] };
}

/**
 * Asıl alacağı olmayan dosyada (ör. ilam vekâlet ücreti) verilen kalemlerin faizi. Motorun kalem
 * bazındaki sonucudur (`principalFreeBasis`); kalemlerden biri bile hesaplanamadıysa tutar yazılmaz.
 *
 * <remarks>Çağrıldığı yerler: readCaseDocumentAmounts() → belge gününe kadar hesaplanan belgeler.</remarks>
 */
export async function readPrincipalFreeInterest(
  caseBalance: CaseBalanceService | undefined,
  tenantId: string,
  caseId: string,
  currency: string,
  asOfDate: string,
  claimItemIds: readonly string[],
): Promise<Pick<Extract<ReportInterest, { available: true }>, 'available' | 'total' | 'sinceFiling'> | { available: false; reason: string }> {
  return readBalance(caseBalance, tenantId, caseId, asOfDate, (balance) => {
    const rows = balance.principalFreeBasis?.find((basis) => basis.currency === currency)?.items ?? [];
    let total = 0;
    let sinceFiling = 0;
    for (const id of claimItemIds) {
      const interest = rows.find((row) => row.claimItemId === id)?.interest;
      if (interest?.reasonCode === 'START_DATE_AFTER_AS_OF') continue; // faiz henüz başlamadı: bilinen sıfır
      if (interest?.status !== 'COMPUTED' || interest.postEnforcementInterest === null || interest.totalInterest === null) {
        return { available: false, reason: principalFreeReason(interest) };
      }
      total += interest.totalInterest;
      sinceFiling += interest.postEnforcementInterest;
    }
    return { available: true, total, sinceFiling };
  });
}

function principalFreeReason(interest: PrincipalFreeInterestResult | undefined): string {
  if (!interest) return 'Faiz hesaplanamadı: asıl alacağı olmayan bu dosyada (ör. tahsilat işlenmişse) hesap motoru kalem faizini henüz hesaplamıyor.';
  if (interest.status === 'UNKNOWN') return 'Faiz hesaplanamadı: alacak kaleminde faiz işleyip işlemediği belirtilmemiş. Alacak kalemini tamamlayın ya da "faiz istenmiyor" olarak işaretleyin.';
  if (interest.reasonCode === 'RATE_COVERAGE_MISSING') return RATE_MISSING;
  return 'Faiz hesaplanamadı: alacak kaleminde faiz türü, oranı, başlangıç tarihi ya da dayanağı eksik veya desteklenmiyor. Alacak kalemini tamamlayın ya da "faiz istenmiyor" olarak işaretleyin.';
}

async function readBalance<R>(
  caseBalance: CaseBalanceService | undefined,
  tenantId: string,
  caseId: string,
  asOfDate: string,
  read: (balance: CaseBalanceResult) => R,
): Promise<R | { available: false; reason: string }> {
  if (!caseBalance) return { available: false, reason: 'Faiz hesabı şu anda yapılamıyor.' };
  try {
    return read(await caseBalance.computeCaseBalance(tenantId, caseId, asOfDate));
  } catch (error) {
    // Kısıtlı profilde oran tablosu kapalıysa faiz dışı bilgiler okunmaya devam eder
    if (!roleRefusal(error)) throw error;
    return { available: false, reason: 'Faiz hesaplanamadı: faiz oranı tablosu bu kullanım kipinde kapalı.' };
  }
}

/** Gün ve oranla hesaplanmamış, kayıttan gelen takip öncesi faiz (motorda 0 günlük satır); günü istenen aralıktaysa sayılır. */
export const recordedInterestOf = (segments: readonly Segment[], from: string, to: string): number =>
  round2(segments.filter((s) => s.days === 0 && s.periodStart >= from && s.periodStart <= to).reduce((sum, s) => sum + s.segmentInterest, 0));

/** Motor bölümlerinin [from, to) aralığına düşen kısmı; bölüm faizi gün sayısıyla orantılanır. */
export function interestPeriods(segments: readonly Segment[], from: string, to: string): ReportInterestPeriod[] {
  return segments.flatMap((s) => {
    const startDate = s.periodStart > from ? s.periodStart : from;
    const endDate = s.periodEnd < to ? s.periodEnd : to;
    const days = daysBetween(startDate, endDate);
    if (days === 0 || s.days === 0) return [];
    return [{ startDate, endDate, days, rate: percent(s.rate), principal: s.principal, interest: (s.segmentInterest * days) / s.days }];
  });
}

/** Tutar ve güne göre ağırlıklı yıllık yüzde; faiz işlemeyen dönemde null. */
export function averageRate(periods: readonly ReportInterestPeriod[]): number | null {
  const weight = periods.reduce((sum, p) => sum + p.principal * p.days, 0);
  return weight > 0 ? round2(periods.reduce((sum, p) => sum + p.rate * p.principal * p.days, 0) / weight) : null;
}

/** Son `limit` günün günlük faizi (gün bitişi hariç aralık). */
export function dailyInterest(periods: readonly ReportInterestPeriod[], from: string, to: string, limit: number) {
  const count = Math.min(daysBetween(from, to), limit);
  let cumulative = 0;
  return Array.from({ length: count }, (_, i) => {
    const date = isoDay(Date.parse(to) - (count - i) * DAY_MS);
    const active = periods.filter((p) => p.startDate <= date && date < p.endDate).map((p) => ({ ...p, days: 1, interest: p.interest / p.days }));
    const interest = active.reduce((sum, p) => sum + p.interest, 0);
    cumulative += interest;
    return {
      date,
      principal: round2(active.reduce((sum, p) => sum + p.principal, 0)),
      rate: averageRate(active) ?? 0,
      dailyInterest: round2(interest),
      cumulativeInterest: round2(cumulative),
    };
  });
}
