/**
 * K-26: oranın kendisine ilişkin kayıtlı uyarılar. SAF; hiçbiri hesabı durdurmaz ve oranı değiştirmez.
 *
 * - TBK m.88 (akdi faiz, kanuni oranın bir buçuk katı) ve m.120 (temerrüt, iki katı): karşılaştırma borcun doğduğu gündeki
 *   kanuni orandır. Dosyada işin ticari olup olmadığı kayıtlı değildir; metin bunu açıkça söyler.
 * - TTK m.1530 oranı o gün geçerli avans oranının altındaysa ve alacağın niteliği doğrulanmalıysa.
 * - Yazılı akdi oran seçilen türün oranından düşük olduğu için uygulanmamışsa; akdi dönem bittikten sonra işleyen oran akdi
 *   orandan düşükse (3095 m.2/3). Akdi ve temerrüt dönemlerinin çakışması hesabı durdurur (`contractPeriodOverlap`).
 * - Yazılı temerrüt oranı varken başka tür seçilmişse; temerrüt oranı yazılı değilken akdi oran o günkü kanuni oranın
 *   altındaysa; döviz alacağında TL faiz türünün adı seçilmişse.
 * - Kanuni faiz 7589 sayılı Kanunun yürürlüğünü (31.07.2026) aşıyorsa geçiş istisnaları (3095 geçici m.1).
 * - Banka yazısı oranı faiz başlangıcından işleyen bir yıllık dönemin ortasında değişiyorsa (3095 m.4/a).
 * - TL mevduat oranının yıllık dönemi, işlemiş faiz kaydının hangi alacağa ait olduğu bilinmediği için denetlenemediyse.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance() → motor çağrısından önce.</remarks>
 */
import { rateToPercent, requiresFixedRate } from '@shared/types';
import type { RateEntry } from '../rates/rate-entry.entity';
import { InterestTypeCode, type ClaimBucket } from '../types/domain.types';
import { DEPOSIT_START_NOTE, midYearRateChange } from './claim-rate-records';
import { COMMERCIAL_LIMIT_CHAMBERS, COMMERCIAL_LIMIT_NOTE, contractRates, limitChoiceOf, writtenRateDeclared } from './interest-choice';
import { MAX_PAYMENT_TERM_DAYS, paymentTermDays } from './ttk1530-terms';
import { rateAppliesToCurrency } from '../rates/rate-provider.service';
import { rateRowOn } from '../rates/rate-selection';
import { accrualPeriodOf, buildRateLine, closedContractPeriod, isTlDeposit } from './rate-coverage';

export interface RateWarning {
  claimItemId: string;
  currency: string;
  code: 'CONTRACT_RATE_ABOVE_LIMIT' | 'CONTRACT_RATE_LIMIT_NOT_CHECKED' | 'TTK_1530_BELOW_AVANS' | 'TTK_1530_NATURE_UNCONFIRMED' | 'BANK_RATE_CHANGED_MID_YEAR' | 'DEPOSIT_RATE_PERIOD_NOT_CHECKED'
    | 'CONTRACT_DEFAULT_RATE_NOT_APPLIED' | 'CONTRACT_RATE_NOT_APPLIED' | 'CONTRACT_RATE_FLOOR_AFTER_PERIOD' | 'CONTRACT_RATE_BELOW_LEGAL' | 'FX_TYPE_NAME_MISMATCH' | 'LEGAL_RATE_TRANSITION' | 'TTK_1530_LONG_TERM' | 'INTEREST_CHOICE_RECORDED';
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
const LIMIT_NOTE =
  `İş ticari değilse sınır uygulanır. ${COMMERCIAL_LIMIT_NOTE} ` +
  'Kredi kartı borcunda bu sınırlar yerine 5464 sayılı Kanun m.26 geçerlidir. Oran kendiliğinden düşürülmedi; alacak kalemindeki "Faiz karşılaştırması" iki tutarı gösterir ve gerekçeli seçim ister.';
/** 7589 sayılı Kanun m.10 ve m.26: 3095 m.1'in yeni hâli yayım gününde yürürlüğe girdi (RG 31.07.2026, 33326). */
export const LEGAL_RATE_CHANGE_DAY = '2026-07-31';
const TRANSITION_NOTE =
  'Kanuni faiz 31.07.2026 gününden önce eski, bu günden itibaren yeni oranla dönem dönem hesaplandı (7589 sayılı Kanun m.10 ve m.26; 3095 sayılı Kanun geçici m.1). ' +
  'Alacak 31.07.2026 gününden önce anlaşmayla ödeme planına bağlandıysa anlaşma günündeki oran istenir; borçlu plana uymadıysa bu istisna kalkar. ' +
  'Bu istisnanın 2026 değişikliğine uygulandığını gösteren bir karar bulunamadı. Dosyada ödeme planı ya da oranı ayrıca belirleyen sözleşme varsa oranı avukat belirlemelidir; hesap istisnayı kendiliğinden uygulamaz.';
const checked = (bucket: ClaimBucket): boolean => !bucket.nonAccruing && bucket.currency === 'TRY';

/** Sözleşme türünde temerrüt oranı ayrıca yazılı değilse akdi oran kanuni oranla karşılaştırılır. */
const belowLegalChecked = (bucket: ClaimBucket): boolean => requiresFixedRate(bucket.interestType) && contractRates(bucket).every((row) => row.kind !== 'TEMERRUT');

export function comparisonNeeds(buckets: readonly ClaimBucket[], bornOn: (id: string) => string | null, asOfDate: string): ComparisonNeed[] {
  return buckets.filter(checked).flatMap((bucket): ComparisonNeed[] => {
    const needs: ComparisonNeed[] = [];
    if (contractRates(bucket).length > 0) {
      const day = bornOn(bucket.id) ?? bucket.startDate;
      const { start } = accrualPeriodOf(bucket, asOfDate);
      const whole = belowLegalChecked(bucket);
      needs.push({ interestType: InterestTypeCode.LEGAL_3095, startDate: whole && start < day ? start : day, endDate: whole && asOfDate > day ? asOfDate : day });
    }
    if (bucket.interestType === InterestTypeCode.TTK_1530) {
      needs.push({ interestType: InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, startDate: accrualPeriodOf(bucket, asOfDate).start, endDate: asOfDate });
    }
    return needs;
  });
}

/**
 * Bitişi yazılı akdi dönemin temerrüt dönemiyle çakıştığı ilk aralık (iki uç dahil); aynı güne iki oran yazılmıştır ve
 * hangisinin geçerli olduğu bilinmez. Bitişi yazılmamış akdi satır çakışma sayılmaz: temerrüt başlayınca yerini temerrüt
 * oranına bırakır.
 *
 * <remarks>Çağrıldığı yerler: checkPrincipalRecords(), CaseBalanceService.computeCaseBalance() (yan alacaklar).</remarks>
 */
export function contractPeriodOverlap(bucket: ClaimBucket, asOfDate: string): { from: string; to: string } | null {
  if (bucket.nonAccruing || !requiresFixedRate(bucket.interestType)) return null;
  const { start, end } = accrualPeriodOf(bucket, asOfDate);
  const rows = bucket.rateSchedule ?? [];
  const defaults = rows.filter((row) => row.kind === 'TEMERRUT');
  return rows
    .flatMap(({ kind, validFrom, validTo }) => (kind !== 'AKDI' || !validTo ? [] : defaults.map((row) => ({
      from: [start, validFrom, row.validFrom].sort()[2], to: row.validTo && row.validTo < validTo ? row.validTo : validTo,
    }))))
    .find(({ from, to }) => from <= to && from < end) ?? null;
}

export const overlapMessage = ({ from, to }: { from: string; to: string }): string =>
  `Akdi faiz ile temerrüt faizi dönemleri çakışıyor (${trDate(from)}–${trDate(to)}); aynı güne iki oran yazılmış. Temerrüt gününü ve oran çizelgesindeki satırların tarihlerini düzeltin.`;

export function rateWarnings(
  buckets: readonly ClaimBucket[],
  rates: readonly RateEntry[],
  comparison: readonly RateEntry[],
  days: { bornOn: (id: string) => string | null; bornUnknown: (id: string) => string | null; startedOn: (id: string) => string | null; startUnknown: (id: string) => string | null },
  asOfDate: string,
): RateWarning[] {
  const out: RateWarning[] = [];
  for (const bucket of buckets) {
    if (bucket.nonAccruing) continue;
    const add = (code: RateWarning['code'], message: string) => out.push({ claimItemId: bucket.id, currency: bucket.currency, code, message });
    const { start, end } = accrualPeriodOf(bucket, asOfDate);
    const { pieces } = buildRateLine(bucket, [...rates], start, end);

    if ((bucket.rateSchedule ?? []).some((row) => row.kind === 'DOVIZ_BANKA')) {
      // İşlemiş faiz ayrı kalemse parçalar takip gününde başlar; değişim günleri faizin asıl başlangıcından aranır
      const since = days.startedOn(bucket.id) ?? start;
      const whole = buildRateLine(bucket, [...rates], since, end).pieces;
      const changed = midYearRateChange(since, whole.filter((piece, i) => whole[i - 1]?.toExclusive === piece.from).map((piece) => piece.from));
      if (changed) {
        add('BANK_RATE_CHANGED_MID_YEAR', `Banka yazısındaki oran ${trDate(changed)} gününde, faiz başlangıcından işleyen bir yıllık dönemin ortasında değişiyor; oranın dönem başında belirlenip dönem boyunca sabit kalması gerekip gerekmediğini doğrulayın.`);
      }
    }
    if (bucket.currency !== 'TRY' && !requiresFixedRate(bucket.interestType) && !rateAppliesToCurrency(bucket.interestType, bucket.currency)) {
      add('FX_TYPE_NAME_MISMATCH', `Alacak ${bucket.currency} cinsinden ama Türk Lirası faiz türü seçilmiş. Hesap banka yazısındaki oranla yapıldı (3095 sayılı Kanun m.4/a); faiz türünü düzeltin.`);
    }
    const startUnknown = isTlDeposit(bucket.interestType) ? days.startUnknown(bucket.id) : null;
    if (startUnknown) {
      add('DEPOSIT_RATE_PERIOD_NOT_CHECKED', `TL mevduat oranının yıllık dönemleri denetlenemedi: ${startUnknown} Hesap, alacağın yazılı faiz başlangıcındaki dönemlerle yapıldı. ${DEPOSIT_START_NOTE}`);
    }
    if (!checked(bucket)) continue;

    if (bucket.interestType === InterestTypeCode.LEGAL_3095 && start < LEGAL_RATE_CHANGE_DAY && end > LEGAL_RATE_CHANGE_DAY) add('LEGAL_RATE_TRANSITION', TRANSITION_NOTE);

    // Tek oranın türü avukat seçiminde yazılıysa sınır o türe göre ölçülür
    const rateKind = limitChoiceOf(bucket.interestChoice)?.rateKind;
    const agreed = contractRates(bucket).map((row) => (row.kind === 'TEK' && rateKind ? { ...row, kind: rateKind } : row));
    const legalRates = comparison.filter((rate) => rate.interestType === InterestTypeCode.LEGAL_3095);
    const defaults = agreed.filter((row) => row.kind === 'TEMERRUT').map((row) => row.annualRate);
    if (defaults.length > 0 && !requiresFixedRate(bucket.interestType)) {
      add('CONTRACT_DEFAULT_RATE_NOT_APPLIED', `Sözleşmede temerrüt faizi oranı yazılı (${percent(Math.max(...defaults))}) ama başka bir faiz türü seçilmiş; hesap seçilen türün oranıyla yapıldı. Sözleşme oranı isteniyorsa faiz türünü sözleşme faizi olarak değiştirin.`);
    }
    const contractRows = (bucket.rateSchedule ?? []).filter((row) => row.kind === 'AKDI');
    if (defaults.length === 0 && !requiresFixedRate(bucket.interestType)) {
      const skipped = contractRows.flatMap((row) =>
        pieces.filter((piece) => piece.annualRate > row.annualRate && piece.toExclusive > row.validFrom && (!row.validTo || piece.from <= row.validTo))
          .map((piece) => ({ row, piece, day: piece.from > row.validFrom ? piece.from : row.validFrom })))[0];
      if (skipped) {
        add('CONTRACT_RATE_NOT_APPLIED', `Sözleşmede akdi faiz oranı yazılı (${percent(skipped.row.annualRate)}) ama ${trDate(skipped.day)} gününden itibaren seçilen türün daha yüksek oranı (${percent(skipped.piece.annualRate)}) uygulandı. Bu günler temerrütten önceyse faiz başlangıcını, türünü ve oranını kontrol edin; oran değiştirilmedi, avukat incelemesi gerekir.`);
      }
    }
    const lastRow = [...closedContractPeriod(bucket)].sort((a, b) => a.validFrom.localeCompare(b.validFrom)).pop();
    const below = lastRow && pieces.find((piece) => piece.from > (lastRow.validTo as string) && piece.annualRate < lastRow.annualRate);
    if (lastRow && below) {
      add('CONTRACT_RATE_FLOOR_AFTER_PERIOD', `Akdi faiz (${percent(lastRow.annualRate)}) ${trDate(lastRow.validTo as string)} gününde bitiyor; ${trDate(below.from)} gününden itibaren seçilen türün daha düşük oranı (${percent(below.annualRate)}) uygulandı. Sözleşmede ayrı temerrüt oranı yoksa temerrüt faizi akdi faizden az olamaz (3095 sayılı Kanun m.2/3); akdi oranın sürmesi isteniyorsa oran çizelgesinde bitiş gününü boş bırakın.`);
    }
    if (belowLegalChecked(bucket) && agreed.length > 0) {
      const cuts = [...new Set([...pieces.map((piece) => piece.from), ...legalRates.map((row) => row.validFrom).filter((from) => from > start && from < end)])].sort();
      const compare = cuts.map((day) => ({ day, own: pieces.find((piece) => piece.from <= day && day < piece.toExclusive), legal: rateRowOn(day, legalRates) }));
      const lower = compare.find(({ own, legal }) => own && legal && own.annualRate < legal.annualRate);
      if (lower?.own && lower.legal) {
        add('CONTRACT_RATE_BELOW_LEGAL', `Yazılı sözleşme oranı (${percent(lower.own.annualRate)}) ${trDate(lower.day)} gününde kanuni faiz oranının (${percent(lower.legal.annualRate)}) altında ve ayrı bir temerrüt oranı yazılı değil. Bu oran temerrüt için kararlaştırılmadıysa kanuni faiz istenebilir; oran değiştirilmedi.`);
      }
    }
    if (agreed.length > 0 && writtenRateDeclared(bucket)) {
      add('INTEREST_CHOICE_RECORDED', `Sözleşme oranı, işin iki tarafın da ticari işletmesiyle ilgili olduğu beyanına dayanan avukat seçimiyle uygulandı (TTK m.8/1). ${COMMERCIAL_LIMIT_NOTE} ${COMMERCIAL_LIMIT_CHAMBERS}`);
    } else if (agreed.length > 0) {
      const day = days.bornOn(bucket.id) ?? bucket.startDate;
      const legal = rateRowOn(day, legalRates);
      const unknown = days.bornUnknown(bucket.id);
      if (unknown) {
        add('CONTRACT_RATE_LIMIT_NOT_CHECKED', `Sözleşme oranının üst sınırı (TBK m.88 ve m.120) ölçülemedi: ${unknown}`);
      } else if (!legal) {
        add('CONTRACT_RATE_LIMIT_NOT_CHECKED', `Sözleşme oranının üst sınırı denetlenemedi: ${trDate(day)} günü için kanuni oran kayıtlı değil.`);
      } else {
        for (const [kind, factor, article] of [['AKDI', 1.5, 'm.88'], ['TEMERRUT', 2, 'm.120']] as const) {
          const highest = Math.max(0, ...agreed.filter((row) => row.kind === kind).map((row) => row.annualRate));
          const limit = legal.annualRate * factor;
          if (highest <= limit + 1e-9) continue;
          add(
            'CONTRACT_RATE_ABOVE_LIMIT',
            `Sözleşmedeki ${kind === 'AKDI' ? 'akdi' : 'temerrüt'} faiz oranı (${percent(highest)}), ${trDate(day)} günündeki kanuni oranın (${percent(legal.annualRate)}) ` +
              `Türk Borçlar Kanunu ${article} sınırını (${percent(limit)}) aşıyor. ${LIMIT_NOTE}`,
          );
        }
        const single = agreed.find((row) => row.kind === 'TEK')?.annualRate ?? 0;
        if (single > legal.annualRate * 1.5 + 1e-9) {
          const second = single > legal.annualRate * 2 + 1e-9 ? 'sınırı da' : 'sınırı';
          add(
            'CONTRACT_RATE_ABOVE_LIMIT',
            `Yazılı sözleşme oranı (${percent(single)}), ${trDate(day)} günündeki kanuni orana (${percent(legal.annualRate)}) göre Türk Borçlar Kanunu m.88 sınırını (${percent(legal.annualRate * 1.5)}) aşıyor. ` +
              `Oran temerrüt faizi olarak kararlaştırıldıysa m.120 ${second} (${percent(legal.annualRate * 2)}) ${second === 'sınırı' ? 'aşılmıyor' : 'aşılıyor'}. ${LIMIT_NOTE}`,
          );
        }
      }
    }

    if (bucket.interestType === InterestTypeCode.TTK_1530) {
      if (bucket.ttk1530?.subject !== 'MAL') add('TTK_1530_NATURE_UNCONFIRMED', 'TTK m.1530 temerrüt faizi seçildi; alacağın bu maddeye giren mal ya da hizmet tedarikinden doğduğunu doğrulayın (hizmet ve eser sözleşmesinde uygulanması tartışmalıdır).');
      const terms = bucket.ttk1530;
      if (terms?.basis === 'ODEME_SURESI') {
        const term = paymentTermDays(terms);
        if (term === null) add('TTK_1530_LONG_TERM', 'Ödeme süresinin sayıldığı gün kayıtlı değil; altmış günlük sınır (TTK m.1530/5) denetlenemedi. TTK 1530 koşullarına fatura, teslim ya da kabul gününü yazın.');
        else if (term > MAX_PAYMENT_TERM_DAYS) add('TTK_1530_LONG_TERM', `Ödeme süresi ${term} gün; altmış günü aşan süre, TTK m.1530/5 istisnasının koşulları beyan edildiği için uygulandı.`);
      }
      const avans = comparison.filter((rate) => rate.interestType === InterestTypeCode.COMMERCIAL_AVANS_3095_2_2);
      const cuts = [...new Set([...pieces.map((piece) => piece.from), ...avans.map((row) => row.validFrom).filter((from) => from > start && from < end)])].sort();
      const lower = cuts.find((day) => {
        const own = pieces.find((piece) => piece.from <= day && day < piece.toExclusive);
        const other = rateRowOn(day, avans);
        return own && other && own.annualRate < other.annualRate;
      });
      if (lower && bucket.interestChoice?.chosen === 'TTK_1530') {
        add('INTEREST_CHOICE_RECORDED', `TTK m.1530 oranı ${trDate(lower)} gününden itibaren avans faizi oranının altında; avukat TTK m.1530 oranını gerekçesiyle seçti.`);
      } else if (lower) {
        add('TTK_1530_BELOW_AVANS', `TTK m.1530 oranı ${trDate(lower)} gününden itibaren avans faizi oranının altında; avans faizi istenmesi alacaklı lehine olabilir. Alacak kalemindeki "Faiz karşılaştırması" iki tutarı ve farkı gösterir.`);
      }
    }
  }
  return out;
}
