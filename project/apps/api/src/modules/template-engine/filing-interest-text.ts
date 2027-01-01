/**
 * Dosya kaydından faiz isteğinin yazılacağı kalemler ve metin (owner kararları 31.12.2026, sorular 6-B, 11, 19-A, 43). Faiz türü, oran,
 * başlangıç ve işlemiş faiz burada SEÇİLMEZ: asıl alacakta `filingInterestLines`, yan alacakta motorun kovası, dönemlerde motorun
 * segmentleri okunur. Motorun faiz işletmediği yan alacağa belge faiz istemez, durur.
 */
import { BadRequestException } from '@nestjs/common';
import { rateToPercent, requiresFixedRate } from '@shared/types';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { withAccruedInterest, withFxAccruedInterest, type FiledClaim } from './accrued-interest';
import type { DocumentTextKey } from './document-text-registry';
import { filingInterestStartOf, type FilingInterestLine } from './filing-claims';
import { agreedPeriodsOf, ratePeriods, type FilingEngine } from './filing-output-gates';
import { itemDemandsInterest, type InterestDemandItem } from './interest-rate-gate';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { ItemInterestDemand } from './template-interest-info';
import { planInterestText, type AccruedPeriods, type InterestLine, type InterestTextPlan } from './interest-text-plan';
import type { SplitInterestDemand } from './split-interest-sentence';
import { getClaimItemTypeLabel, isTemplateEligibleClaimItem } from './template-case-classification';
import { interestCodeOf } from './uyap-line-rates';
import { toISO } from '../interest-engine/orchestration/claim-item-input';

/** Takip talebine giren ham kayıtlar; sırası `filingClaimsOf()` satırlarıyla aynıdır. */
export const filingRows = (caseRecord: { claimItems?: any[] | null; dues?: any[] | null }): any[] =>
  caseRecord.claimItems?.length ? caseRecord.claimItems.filter((item) => isTemplateEligibleClaimItem(item)) : (caseRecord.dues ?? []);

/** Kalemin ham faiz isteği; eski satırın (Due) "faiz işlemez" kaydını `declinesInterest` okur. */
export const demandItemOf = (item: any): InterestDemandItem => ({
  type: item.type || item.itemType || 'PRINCIPAL',
  interestAccrualStatus: item.interestAccrualStatus,
  interestType: item.interestType,
  interestTypeCode: item.interestTypeCode,
  accruesInterest: item.accruesInterest,
  interestRate: item.interestRate,
  interestStartDate: item.interestStartDate,
});

/** Belgeye giren ham kayıt ve ona verilen faiz isteği. */
export interface FiledRow {
  readonly record: any;
  readonly demand: InterestDemandItem;
}

export const filedRowsOf = (caseRecord: any): FiledRow[] => filingRows(caseRecord).map((record) => ({ record, demand: demandItemOf(record) }));

const sideStop = (name: string): BadRequestException =>
  new BadRequestException({
    code: 'YAN_ALACAK_FAIZI_HESAPLANMIYOR',
    message: `Belge üretilmedi: "${name}" kalemine faiz isteniyor ama kaydı eksik olduğu için hesap motoru bu kaleme faiz işletmiyor. Alacak kaleminde "faiz işler" durumunu, faiz türünü, başlangıç gününü ve başlangıcın dayanağını seçin.`,
  });

/**
 * Faizi istenen bütün kalemler, belgedeki sırayla. `principals`: `filingInterestLines` sonucu; onda olmayan ve faiz isteyen kayıt yan
 * alacaktır (masraf, vekâlet ücreti, cezai şart).
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), readCaseDocumentAmounts() → faizi ayrı ayrı yazılan belge.</remarks>
export async function interestLinesOf(
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  caseRecord: any,
  rows: readonly FiledRow[],
  principals: readonly FilingInterestLine[],
  engine: FilingEngine | null,
  filingDate: string,
): Promise<FilingInterestLine[]> {
  if (rows.length === 0) return [...principals];
  const startOf = filingInterestStartOf(caseRecord);
  const lines: FilingInterestLine[] = [];
  for (const { record, demand } of rows) {
    const principal = principals.find(({ claimItemId }) => claimItemId === record.id);
    if (principal || !itemDemandsInterest(demand)) {
      if (principal) lines.push(principal);
      continue;
    }
    const name = record.description || getClaimItemTypeLabel(demand.type);
    const code = interestCodeOf(String(record.interestTypeCode ?? record.interestType ?? ''));
    const startDate = startOf(record);
    if (!engine || engine.stop || !code || !startDate || engine.sideInterestMissing?.has(record.id)) throw sideStop(name);
    const used = engine.sideRates?.get(record.id);
    const rate = used ? used.rate : requiresFixedRate(code) ? Number(record.interestRate) / 100
      : (await rates.requireRateOnDate({ tenantId, interestType: code, currency: record.currency || 'TRY', date: filingDate })).annualRate;
    if (!(rate > 0)) throw sideStop(name);
    lines.push({
      claimItemId: record.id, interestTypeCode: code, rate: Number(rateToPercent(rate).toFixed(4)), startDate, variableRate: !requiresFixedRate(code),
      amount: Number(record.demandedAmount ?? record.amount) || 0, currency: record.currency || 'TRY',
    });
  }
  return lines;
}

/**
 * UYAP dosyasıyla kalem kalem karşılaştırılacak faiz isteği: yan alacağın kendi türü, oranı ya da günü asıl alacağınkinden farklıysa ve
 * alacak takip kuruyla çevriliyorsa bütün kalemler, kayıttaki ham günüyle. Yan alacağın kaydı eksikse eski karşılaştırma (`own`) kalır.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() → takip talebi ve UYAP yollarının fark kapısı.</remarks>
export async function comparedDemands(
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
  tenantId: string,
  caseRecord: any,
  rows: readonly FiledRow[],
  principals: readonly FilingInterestLine[],
  filingDate: string,
  own: ItemInterestDemand[] | undefined,
  converted: boolean,
): Promise<ItemInterestDemand[] | undefined> {
  const startOf = filingInterestStartOf(caseRecord);
  const sides: ItemInterestDemand[] = [];
  for (const { record, demand } of rows) {
    if (!itemDemandsInterest(demand) || principals.some(({ claimItemId }) => claimItemId === record.id)) continue;
    const code = interestCodeOf(String(record.interestTypeCode ?? record.interestType ?? ''));
    const startDate = startOf(record);
    if (!code || !startDate) return own;
    try {
      const rate = requiresFixedRate(code) ? Number(record.interestRate)
        : rateToPercent((await rates.requireRateOnDate({ tenantId, interestType: code, currency: record.currency || 'TRY', date: filingDate })).annualRate);
      if (!(rate > 0)) return own;
      sides.push({ claimItemId: record.id, interestTypeCode: code, rate: Number(rate.toFixed(4)), startDate });
    } catch (error) {
      if (error instanceof InterestRateUnavailableError) return own;
      throw error;
    }
  }
  const all = [...principals.map(({ claimItemId, interestTypeCode, rate, startDate }) => ({ claimItemId, interestTypeCode, rate, startDate })), ...sides];
  if (converted) return all;
  return sides.length > 0 && new Set(all.map(({ interestTypeCode, rate, startDate }) => `${interestTypeCode}|${rate}|${startDate}`)).size > 1 ? all : own;
}

/** İşlemiş faiz satırı eklenmiş talep; çevrilen döviz alacağında döviz faizi, karma dosyada yan alacağın faizi de satır olur. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), readCaseDocumentAmounts().</remarks>
export function withFiledInterest(filed: FiledClaim, lines: readonly FilingInterestLine[], engine: FilingEngine | null, split: SplitInterestDemand | null): FiledClaim {
  const { claims, interestInfo } = filed;
  if (interestInfo.fxInterestBeforeFiling) return withFxAccruedInterest(filed, engine?.fxInterest, lines);
  if (!split || !lines.some(({ startDate }) => startDate !== null && startDate < claims.filingDate)) return withAccruedInterest(filed, engine?.accrued);
  const itemStarts = lines.map(({ claimItemId, amount, currency, startDate }) => ({ claimItemId, amount, currency, date: startDate ?? claims.filingDate }));
  return withAccruedInterest({ claims, interestInfo: { ...interestInfo, itemStarts } }, engine?.accruedWithSides);
}

/** Belgenin faiz metni ve dayandığı onay metinleri. `filed`: `withFiledInterest` sonucu; `raw`: işlemiş faiz eklenmeden önceki kalemler. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData().</remarks>
export function filedInterestText(
  input: { filed: FiledClaim; raw: FiledClaim; lines: readonly FilingInterestLine[]; rows: readonly FiledRow[]; engine: FilingEngine | null; split: SplitInterestDemand | null },
  texts: ReadonlySet<DocumentTextKey>,
): InterestTextPlan & { split: SplitInterestDemand | null } {
  const { filed, raw, rows, engine } = input;
  const { filingDate } = filed.claims;
  const recordOf = (id: string) => rows.find(({ record }) => record.id === id)?.record;
  const labelOf = (id: string) => {
    const row = rows.find(({ record }) => record.id === id);
    return row ? row.record.description || getClaimItemTypeLabel(row.demand.type) : 'Asıl Alacak';
  };
  const lines = input.lines.map((line): InterestLine => {
    const record = recordOf(line.claimItemId);
    const agreed = record && requiresFixedRate(line.interestTypeCode) ? agreedPeriodsOf(record, filingDate) : null;
    return {
      ...line, label: labelOf(line.claimItemId), startDate: line.startDate !== null && line.startDate < filingDate ? filingDate : line.startDate,
      endDate: toISO(record?.interestEndDate), ...(agreed && agreed.periods.length > 1 ? { agreedPeriods: agreed.periods } : {}),
    };
  });
  const endedBefore = (id: string) => {
    const end = toISO(recordOf(id)?.interestEndDate);
    return end && end < filingDate ? { endDate: end } : {};
  };
  const early = input.lines.filter(({ startDate }) => startDate !== null && startDate < filingDate);
  const fx = raw.interestInfo.fxInterestBeforeFiling !== undefined;
  const added = filed.claims.claimItems.slice(raw.claims.claimItems.length);
  const accrued = added.length === 0 || fx ? [] : early.flatMap((line): AccruedPeriods[] => {
    const periods = engine?.periods?.get(line.claimItemId);
    const fromRateTable = line.variableRate && !recordOf(line.claimItemId)?.interestRateSchedule;
    return periods ? [{ claimItemId: line.claimItemId, amount: line.amount, currency: line.currency, label: labelOf(line.claimItemId), fromRateTable, ...endedBefore(line.claimItemId), periods }] : [];
  });
  const fxAccrued = fx ? (engine?.fxInterest ?? []).map((row): AccruedPeriods => ({ ...row, principal: Number(recordOf(row.claimItemId)?.demandedAmount ?? recordOf(row.claimItemId)?.amount) || 0, label: labelOf(row.claimItemId), ...endedBefore(row.claimItemId), periods: ratePeriods(row.periods) })) : [];
  const interestFree = [
    ...rows.map(({ record, demand }) => ({ demand, amount: Number(record.demandedAmount ?? record.amount) || 0, currency: record.currency || 'TRY', label: record.description || getClaimItemTypeLabel(demand.type) }))
      .filter(({ demand }) => !itemDemandsInterest(demand)),
    ...added.map(({ amount, currency, description }) => ({ amount, currency, label: description })),
  ];
  const addedTotal = added.reduce((sum, { amount }) => sum + amount * 100, 0);
  const split = input.split && added.length > 0
    ? {
        ...input.split,
        withoutInterest: {
          amount: Math.round(input.split.withoutInterest.amount * 100 + addedTotal) / 100,
          labels: [...new Set([...input.split.withoutInterest.labels, getClaimItemTypeLabel('INTEREST')])],
        },
      }
    : input.split;
  const plan = planInterestText({ info: filed.interestInfo, lines, filingDate, split, withoutInterest: interestFree, accrued, fxAccrued }, texts);
  // İşlemiş faiz satırının sözü de onaylı metindir; dövizde satır DOVIZ_TL_IKI_DONEM metninin parçasıdır
  return { ...plan, required: [...(added.length > 0 && !fx ? (['ISLEMIS_FAIZ'] as const) : []), ...plan.required], split };
}
