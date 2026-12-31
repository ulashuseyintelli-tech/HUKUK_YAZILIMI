/**
 * Takip gününe kadar işlemiş faizin ayrı alacak kalemi olarak yazılması (owner kararı 31.12.2026, soru 13-A). SAF kurallar.
 *
 * Tutar hesap motorunun takip günü sonucundan okunur; burada faiz hesaplanmaz ve alacak kaydına yazılmaz. Faiz cümlesi takip gününden
 * başlar: aynı dönem hem tutar hem işleyecek faiz olarak istenmez. İşlemiş faiz AYRICA kayıtlıysa (iptal ya da feragat edilmiş
 * olsa da) kayıt belirleyicidir, ikinci kalem türetilmez.
 */
import { BadRequestException } from '@nestjs/common';
import { RoundingMode } from '../interest-engine/types/common.types';
import { roundMoney } from '../interest-engine/segments/interest-formula';
import type { CaseBalanceResult } from '../interest-engine/orchestration/case-balance.service';
import { filingRecordsOf, hasRecordedInterestBeforeFiling, type FilingClaims } from './filing-claims';
import { itemDemandsInterest } from './interest-rate-gate';
import { computeTemplateTotals, isTemplateEligibleClaimItem, templateTotalsBucket } from './template-case-classification';
import type { TemplateInterestInfo } from './template-interest-info';

export const ACCRUED_INTEREST_REQUIRED_CODE = 'ISLEMIS_FAIZ_KALEMI_GEREKLI';
export const INTEREST_ON_INTEREST_CODE = 'FAIZE_FAIZ_ISTENIYOR';

/** Kaydedilmemiş taslakta hesap motoru çalışmaz: tutar yazılmadığı açıkça söylenir. */
export const DRAFT_ACCRUED_INTEREST_NOTICE = 'Taslakta vadeden takip gününe kadar işlemiş faizin tutarı yoktur; dosya kaydedilince belgeye ayrı alacak kalemi olarak yazılır.';

/** Bir asıl alacağın motorda takip gününe kadar işlemiş faizi. */
export interface AccruedBeforeFiling {
  readonly from: string;
  readonly amount: number;
  readonly currency: string;
}

const trDate = (iso: string): string => iso.split('-').reverse().join('.');
const cents = (value: number): number => Math.round(value * 100);

/**
 * Motorun kalem başına takip öncesi faizi. Tutar tahmin gerektiriyorsa null: ödeme kümesi bilinmiyor, takipten önce ödeme var ya da
 * kalemlerin toplamı motorun kendi takip öncesi toplamını tutmuyor (yan alacağın faizi de işlemiş).
 */
/// <remarks>
/// Çağrıldığı yerler: readFilingEngine() → takip belgeleri ve /documents ödeme emri.
/// </remarks>
export function accruedBeforeFiling(balance: Pick<CaseBalanceResult, 'currencyResults' | 'paymentsInScope'>, filingDate: string): ReadonlyMap<string, AccruedBeforeFiling> | null {
  if (!balance.paymentsInScope || balance.paymentsInScope.some(({ date }) => date < filingDate)) return null;
  const accrued = new Map<string, AccruedBeforeFiling>();
  for (const { currency, result } of balance.currencyResults) {
    const raw = new Map<string, { from: string; sum: number }>();
    for (const segment of result?.segments ?? []) {
      if (segment.phase !== 'PRE_ENFORCEMENT' || (segment.component ?? 'PRINCIPAL') !== 'PRINCIPAL' || !(segment.days > 0)) continue;
      const known = raw.get(segment.claimBucketId);
      raw.set(segment.claimBucketId, {
        from: known && known.from < segment.periodStart ? known.from : segment.periodStart,
        sum: (known?.sum ?? 0) + segment.segmentInterest,
      });
    }
    let total = 0;
    for (const [id, { from, sum }] of raw) {
      const amount = roundMoney(sum, RoundingMode.HALF_UP);
      total += cents(amount);
      accrued.set(id, { from, amount, currency });
    }
    if (total !== cents(result?.preEnforcementInterest ?? 0)) return null;
  }
  return accrued;
}

const accruedInterestRequired = (): BadRequestException =>
  new BadRequestException({
    code: ACCRUED_INTEREST_REQUIRED_CODE,
    message:
      'Belge üretilmedi: faiz takip gününden önce başlıyor; takip gününe kadar işlemiş faizin tutarı bu dosyada otomatik yazılamıyor. ' +
      'İşlemiş faizi dönemi ve tutarıyla ayrı alacak kalemi olarak ekleyin; faiz o zaman takip gününden istenir.',
  });

export interface FiledClaim {
  claims: FilingClaims;
  interestInfo: TemplateInterestInfo;
}

/**
 * Belgeye yazılacak talep: takipten önce başlayan faizin tutarı ayrı satır ve toplam olur, cümle takip gününden başlar. Takipten SONRA
 * başlayan kalem kendi gününde kalır. Tutar motordan okunamıyorsa belge durur (kararın B seçeneği).
 */
/// <remarks>
/// Çağrıldığı yerler:
/// - TemplateEngineService.getCaseData() → takip talebi, ödeme / icra emri (bütün biçimler)
/// - readCaseDocumentAmounts() → /documents ödeme emri ve önizleme
/// </remarks>
export function withAccruedInterest({ claims, interestInfo: info }: FiledClaim, accrued: ReadonlyMap<string, AccruedBeforeFiling> | null | undefined): FiledClaim {
  const { filingDate, totals } = claims;
  const starts = info.itemStarts ?? [];
  const early = starts.filter(({ date }) => date < filingDate);
  if (info.accrual !== 'ACCRUES' || early.length === 0) return { claims, interestInfo: info };
  const added = early.map(({ claimItemId, date }) => {
    const row = accrued?.get(claimItemId);
    if (!row || row.from !== date || row.currency !== totals.currency || !(row.amount > 0)) throw accruedInterestRequired();
    return { type: 'INTEREST', description: `İşlemiş faiz (${trDate(date)} - ${trDate(filingDate)})`, amount: row.amount, currency: row.currency };
  });
  const claimItems = [...claims.claimItems, ...added];
  const { startsFrom: _from, startDates: _dates, itemStarts: _starts, ...rest } = info;
  const later = starts.some(({ date }) => date > filingDate);
  return {
    claims: { ...claims, claimItems, totals: computeTemplateTotals(claimItems, totals.currency) },
    interestInfo: later
      ? { ...rest, startsFrom: 'DATES', startDates: starts.map(({ amount, currency, date }) => ({ amount, currency, date: date < filingDate ? filingDate : date })) }
      : rest,
  };
}

/**
 * İşlemiş faiz kaydına ayrıca faiz isteniyorsa belge durur. Temerrüt faizine temerrüt faizi yürütülmez (6098 s.K. m.121/3); akdi faizin
 * ayrık durumu için kayıt alanı yoktur, bu yüzden istem hangi türde olursa olsun yazılmaz. Asıl alacağın faiz bilgisi eksikse önce
 * o söylenir.
 */
/// <remarks>
/// Çağrıldığı yerler: TemplateEngineService.getCaseData() → UYAP farkı ve faiz cümlesi kapılarından önce.
/// </remarks>
export function assertNoInterestOnInterest(caseRecord: { claimItems?: any[] | null; dues?: any[] | null }): void {
  const typeOf = (item: any) => String(item.itemType || item.type || 'PRINCIPAL');
  const demanding = filingRecordsOf(caseRecord).filter((item: any) => isTemplateEligibleClaimItem(item) && item.accruesInterest !== false && itemDemandsInterest({ ...item, type: typeOf(item) }));
  const typed = (item: any) => Boolean(item.interestType || item.interestTypeCode);
  const principals = demanding.filter((item: any) => templateTotalsBucket(typeOf(item)) === 'principal');
  if (!principals.every(typed)) return;
  const bearing = demanding.find((item: any) => typed(item) && hasRecordedInterestBeforeFiling([item]));
  if (!bearing) return;
  throw new BadRequestException({
    code: INTEREST_ON_INTEREST_CODE,
    message: `Belge üretilmedi: "${bearing.description || 'İşlemiş faiz'}" bir işlemiş faiz kaydı ve üzerine ayrıca faiz isteniyor. Faize faiz istenen belge verilmez. İşlemiş faiz kaydının faiz türünü kaldırın; faiz yalnız asıl alacağa istenir.`,
  });
}
