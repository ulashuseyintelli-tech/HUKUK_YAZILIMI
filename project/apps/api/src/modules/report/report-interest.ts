/**
 * Dosya raporlarının faizi: hesap motorunun dosya bakiyesinden (`CaseBalanceService.computeCaseBalance`) okunur. Raporda
 * ayrı bir faiz formülü ya da oran YOKTUR; `Case.interestRate` kullanılmaz. Hesaplanamayan faiz 0 değildir: tutar null
 * döner ve nedeni yazılır. Belge gününe kadar hesaplanan dosya belgeleri işlemiş faizi aynı yerden okur.
 *
 * <remarks>Çağrıldığı yerler: readCaseInterest() → ReportService, document/case-document-amounts.ts; readPrincipalFreeInterest() → document/case-document-amounts.ts.</remarks>
 */
import { roleRefusal } from '../../common/f03-role-refusal';
import type { CaseBalanceResult, CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import type { PrincipalFreeInterestResult } from '../interest-engine/orchestration/principal-free-interest';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { Segment } from '../interest-engine/types/domain.types';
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

export type ReportInterest =
  | {
      available: true;
      total: number;
      /** Takip gününden sonra işleyen bölüm. */
      sinceFiling: number;
      /** null: dosyada faiz istenmiyor. */
      interestType: string | null;
      segments: Segment[];
    }
  | { available: false; reason: string };

const RATE_MISSING = 'Faiz hesaplanamadı: faiz döneminin tamamı için büronun oran tablosunda oran yok. Oranın resmî kaynaktan tabloya eklenmesi için sistem yöneticinize başvurun.';
const DAY_MS = 86_400_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const percent = (rate: number): number => Number(rateToPercent(rate).toFixed(4));
const daysBetween = (from: string, to: string): number => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS));
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function reportInterestOf(balance: CaseBalanceResult, currency: string): ReportInterest {
  const row = balance.currencyResults.find((r) => r.currency === currency);
  if (row?.result) {
    const { totalInterest, postEnforcementInterest, interestType, segments } = row.result;
    // Motor tek tür bildirir (ilk kalemin); aynı günde farklı oran işliyorsa raporda tek tür yazılmaz
    const mixed = segments.some((a) => segments.some((b) => a.rate !== b.rate && a.periodStart < b.periodEnd && b.periodStart < a.periodEnd));
    return { available: true, total: totalInterest, sinceFiling: postEnforcementInterest ?? 0, interestType: mixed ? 'KARMA' : interestType, segments };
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
  if (!row || row.skippedReason === 'NO_BUCKETS' || row.skippedReason === 'NO_PRINCIPAL_BASIS') {
    return { available: false, reason: 'Faiz hesaplanamadı: dosyada bu para biriminde faiz işleyecek asıl alacak kalemi kayıtlı değil.' };
  }
  if (row.skippedReason === 'INTEREST_UNRESOLVED') {
    return { available: false, reason: 'Faiz hesaplanamadı: asıl alacak kaleminde faiz türü, oranı ya da başlangıç tarihi eksik. Alacak kalemini tamamlayın ya da "faiz istenmiyor" olarak işaretleyin.' };
  }
  return { available: false, reason: 'Faiz hesaplanamadı. Ayrıntı için dosyanın hesap özetine bakın.' };
}

/**
 * Dosyanın `asOfDate` gününe kadar işlemiş faizi; okunamıyorsa 0 değil "hesaplanamadı".
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ReportService.getCaseDebtReport() / getInterestReport()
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
  return readBalance(caseBalance, tenantId, caseId, asOfDate, (balance) => reportInterestOf(balance, currency));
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
