/**
 * K-26: oranın kendisine ilişkin kayıtlı uyarılar. SAF; hiçbiri hesabı durdurmaz ve oranı değiştirmez.
 *
 * - TBK m.88 (akdi faiz, kanuni oranın bir buçuk katı) ve m.120 (temerrüt, iki katı): karşılaştırma borcun doğduğu gündeki
 *   kanuni orandır. Dosyada işin ticari olup olmadığı kayıtlı değildir; metin bunu açıkça söyler.
 * - TTK m.1530 oranı o gün geçerli avans oranının altındaysa ve alacağın niteliği doğrulanmalıysa.
 * - Banka yazısı oranı faiz başlangıcından işleyen bir yıllık dönemin ortasında değişiyorsa (3095 m.4/a).
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance() → motor çağrısından önce.</remarks>
 */
import { rateToPercent, requiresFixedRate } from '@shared/types';
import type { RateEntry } from '../rates/rate-entry.entity';
import { InterestTypeCode, type ClaimBucket } from '../types/domain.types';
import { midYearRateChange } from './claim-rate-records';
import { rateRowOn } from '../rates/rate-selection';
import { accrualPeriodOf, buildRateLine } from './rate-coverage';

export interface RateWarning {
  claimItemId: string;
  currency: string;
  code: 'CONTRACT_RATE_ABOVE_LIMIT' | 'CONTRACT_RATE_LIMIT_NOT_CHECKED' | 'TTK_1530_BELOW_AVANS' | 'TTK_1530_NATURE_UNCONFIRMED' | 'BANK_RATE_CHANGED_MID_YEAR';
  message: string;
}

/** Karşılaştırma için okunması gereken oran: tür ve gün aralığı. */
export interface ComparisonNeed {
  interestType: InterestTypeCode.LEGAL_3095 | InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
  startDate: string;
  endDate: string;
}

const percent = (rate: number): string => `%${Number(rateToPercent(rate).toFixed(4)).toString().replace('.', ',')}`;
const trDate = (iso: string): string => iso.split('-').reverse().join('.');
const contractRates = (bucket: ClaimBucket): Array<{ kind: 'AKDI' | 'TEMERRUT'; annualRate: number }> => {
  const rows = (bucket.rateSchedule ?? []).flatMap((row) => (row.kind === 'DOVIZ_BANKA' ? [] : [{ kind: row.kind, annualRate: row.annualRate }]));
  if (rows.length > 0) return rows;
  return requiresFixedRate(bucket.interestType) && bucket.fixedRate !== undefined ? [{ kind: 'AKDI', annualRate: bucket.fixedRate }] : [];
};
const checked = (bucket: ClaimBucket): boolean => !bucket.nonAccruing && bucket.currency === 'TRY';

export function comparisonNeeds(buckets: readonly ClaimBucket[], bornOn: (id: string) => string | null, asOfDate: string): ComparisonNeed[] {
  return buckets.filter(checked).flatMap((bucket): ComparisonNeed[] => {
    const needs: ComparisonNeed[] = [];
    if (contractRates(bucket).length > 0) {
      const day = bornOn(bucket.id) ?? bucket.startDate;
      needs.push({ interestType: InterestTypeCode.LEGAL_3095, startDate: day, endDate: day });
    }
    if (bucket.interestType === InterestTypeCode.TTK_1530) {
      needs.push({ interestType: InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, startDate: accrualPeriodOf(bucket, asOfDate).start, endDate: asOfDate });
    }
    return needs;
  });
}

export function rateWarnings(
  buckets: readonly ClaimBucket[],
  rates: readonly RateEntry[],
  comparison: readonly RateEntry[],
  bornOn: (id: string) => string | null,
  asOfDate: string,
): RateWarning[] {
  const out: RateWarning[] = [];
  for (const bucket of buckets) {
    if (bucket.nonAccruing) continue;
    const add = (code: RateWarning['code'], message: string) => out.push({ claimItemId: bucket.id, currency: bucket.currency, code, message });
    const { start, end } = accrualPeriodOf(bucket, asOfDate);
    const { pieces } = buildRateLine(bucket, [...rates], start, end);

    if ((bucket.rateSchedule ?? []).some((row) => row.kind === 'DOVIZ_BANKA')) {
      const changed = midYearRateChange(start, pieces.map((piece) => piece.from));
      if (changed) {
        add('BANK_RATE_CHANGED_MID_YEAR', `Banka yazısındaki oran ${trDate(changed)} gününde, faiz başlangıcından işleyen bir yıllık dönemin ortasında değişiyor; oranın dönem başında belirlenip dönem boyunca sabit kalması gerekip gerekmediğini doğrulayın.`);
      }
    }
    if (!checked(bucket)) continue;

    const agreed = contractRates(bucket);
    if (agreed.length > 0) {
      const day = bornOn(bucket.id) ?? bucket.startDate;
      const legal = rateRowOn(day, comparison.filter((rate) => rate.interestType === InterestTypeCode.LEGAL_3095));
      if (!legal) {
        add('CONTRACT_RATE_LIMIT_NOT_CHECKED', `Sözleşme oranının üst sınırı denetlenemedi: ${trDate(day)} günü için kanuni oran kayıtlı değil.`);
      } else {
        for (const [kind, factor, article] of [['AKDI', 1.5, 'm.88'], ['TEMERRUT', 2, 'm.120']] as const) {
          const highest = Math.max(0, ...agreed.filter((row) => row.kind === kind).map((row) => row.annualRate));
          const limit = legal.annualRate * factor;
          if (highest <= limit + 1e-9) continue;
          add(
            'CONTRACT_RATE_ABOVE_LIMIT',
            `Sözleşmedeki ${kind === 'AKDI' ? 'akdi' : 'temerrüt'} faiz oranı (${percent(highest)}), ${trDate(day)} günündeki kanuni oranın (${percent(legal.annualRate)}) ` +
              `Türk Borçlar Kanunu ${article} sınırını (${percent(limit)}) aşıyor. İş ticari değilse sınır uygulanır; oran kendiliğinden düşürülmedi, avukat incelemesi gerekir.`,
          );
        }
      }
    }

    if (bucket.interestType === InterestTypeCode.TTK_1530) {
      add('TTK_1530_NATURE_UNCONFIRMED', 'TTK m.1530 temerrüt faizi seçildi; alacağın bu maddeye giren mal ya da hizmet tedarikinden doğduğunu doğrulayın (hizmet ve eser sözleşmesinde uygulanması tartışmalıdır).');
      const avans = comparison.filter((rate) => rate.interestType === InterestTypeCode.COMMERCIAL_AVANS_3095_2_2);
      const cuts = [...new Set([...pieces.map((piece) => piece.from), ...avans.map((row) => row.validFrom).filter((from) => from > start && from < end)])].sort();
      const lower = cuts.find((day) => {
        const own = pieces.find((piece) => piece.from <= day && day < piece.toExclusive);
        const other = rateRowOn(day, avans);
        return own && other && own.annualRate < other.annualRate;
      });
      if (lower) add('TTK_1530_BELOW_AVANS', `TTK m.1530 oranı ${trDate(lower)} gününden itibaren avans faizi oranının altında; avans faizi istenmesi alacaklı lehine olabilir.`);
    }
  }
  return out;
}
