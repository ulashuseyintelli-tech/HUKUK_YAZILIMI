/**
 * Çek ve senet kaydına bağlı alacağın denetimi. SAF; tutar değiştirmez, düzeltilmesi gereken kaydı gösterip durdurur.
 *
 * - Çekte faiz ibraz gününden (TTK m.810/1-b), bono ve poliçede vadeden (TTK m.725/1-b, m.778) önce başlamaz. Çekte ibraz
 *   günü kayıtlı değilse ya da dayanağı yazılmamışsa (vadeden kopyalanmış eski gün) başlangıç doğrulanamaz (S41).
 * - Komisyon senet bedelinin binde üçünü (TTK m.725/1-d, m.810/1-d), çek tazminatı karşılıksız kalan bedelin yüzde onunu
 *   (TTK m.783/3) aşamaz. Karşılıksız kalan bedel, çeke bağlı asıl alacak tutarıdır.
 *
 * Komisyonun türü kalemdeki dayanaktan (`commissionBasis`) okunur; dayanağı yazılmamış eski kayıtta adından tanınır. Adı boş, adında banka geçen ya da çek / senet kaydına
 * bağlı asıl alacağı bulunmayan komisyon ve tazminatta sınır ölçülemez: hesap sürer, "sınırı denetlenemedi" uyarısı verilir.
 *
 * Tazminat ve komisyonun faizi de dayandığı senetten önce başlatılamaz (S25): checkInstrumentFeeStarts().
 *
 * <remarks>
 * Çağrıldığı yerler: CaseBalanceService.computeCaseBalance(); isInstrumentCommission(), isUnclearCommission() → CalculationRecordService.
 * </remarks>
 */
import type { ClaimItemInput, PrincipalCarryItem } from '../assembler/claim-bucket-assembler';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { fromCents, toCents } from '../allocation/minor-unit';
import type { ClaimBucket } from '../types/domain.types';
import { CommissionBasis } from '../../claim-item/commission-basis';
import { hasPresentmentSource } from '../../../common/presentment-day';
import { feeLabel, type ComponentWarning } from './fee-buckets';

export interface InstrumentRecord {
  id: string;
  instrumentType: string;
  maturityDate: string | null;
  presentmentDate: string | null;
  /** İbraz gününün dayanağı; boşsa gün faize esas alınmaz (S41). */
  presentmentDateSource: string | null;
}

export type InstrumentStartStop = 'CHECK_PRESENTMENT_MISSING' | 'CHECK_START_BEFORE_PRESENTMENT' | 'NOTE_START_BEFORE_MATURITY';

export interface InstrumentFindings {
  /** Faizi durduran asıl alacaklar. */
  stops: ReadonlyMap<string, InstrumentStartStop>;
  /** Faizi çekin ibraz gününden ya da senedin vadesinden başlayan asıl alacaklar: başlangıcın dayanağı bu kayıttır. */
  confirmedStarts: ReadonlySet<string>;
  /** Sınırı aşan komisyon ve çek tazminatı kalemleri. */
  overLimit: PrincipalCarryItem[];
  warnings: ComponentWarning[];
}

const NOT_CLAIMED: ReadonlySet<string> = new Set(['CANCELLED', 'WAIVED']);
const trDate = (iso: string): string => iso.split('-').reverse().join('.');
const trAmount = (value: number): string => value.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amountOf = (item: ClaimItemInput): number => item.demandedAmount ?? item.amount;
const totalOf = (items: readonly ClaimItemInput[]): bigint => items.reduce((sum, item) => sum + toCents(amountOf(item)), 0n);
type NamedItem = Pick<ClaimItemInput, 'itemType' | 'description' | 'commissionBasis'>;
const COMMISSION = /kom[iıİI]syon/i;
// "Kartal" yer adıdır, kart komisyonu değildir
const TRANSFER = /havale|\beft\b|\bpos\b|kart(?!al)/i;
const INSTRUMENT_NAME = /[çc]ek|senet|bono|pol[iıİI]çe|kamb[iıİI]yo/i;
/** Banka, havale ve benzeri işlem komisyonu kambiyo komisyonu değildir. */
export const isInstrumentCommission = ({ itemType, description, commissionBasis }: NamedItem): boolean =>
  itemType === 'EXPENSE' && (commissionBasis ? commissionBasis === CommissionBasis.KAMBIYO_SENEDI : COMMISSION.test(description ?? '') && !/banka/i.test(description ?? '') && !TRANSFER.test(description ?? ''));
/** Kambiyo komisyonu olup olmadığı adından anlaşılmayan masraf: adı boş ya da adında hem komisyon hem banka / çek geçiyor. */
export const isUnclearCommission = (item: NamedItem): boolean => {
  const name = item.description?.trim() ?? '';
  if (item.itemType !== 'EXPENSE' || item.commissionBasis || isInstrumentCommission(item)) return false;
  return name === '' || (COMMISSION.test(name) && (INSTRUMENT_NAME.test(name) || !TRANSFER.test(name)));
};

export function checkInstrumentClaims(items: readonly ClaimItemInput[], buckets: readonly ClaimBucket[], instruments: readonly InstrumentRecord[]): InstrumentFindings {
  const stops = new Map<string, InstrumentStartStop>();
  const confirmedStarts = new Set<string>();
  const overLimit: PrincipalCarryItem[] = [];
  const warnings: ComponentWarning[] = [];
  const instrumentById = new Map(instruments.map((row) => [row.id, row] as [string, InstrumentRecord]));
  const inputById = new Map(items.map((item) => [item.id, item] as [string, ClaimItemInput]));
  const instrumentOf = (item: ClaimItemInput | undefined): InstrumentRecord | undefined => (item?.instrumentId ? instrumentById.get(item.instrumentId) : undefined);

  for (const bucket of buckets) {
    const instrument = instrumentOf(inputById.get(bucket.id));
    if (!instrument || bucket.nonAccruing) continue;
    const isCheck = instrument.instrumentType === 'CEK';
    const earliest = isCheck ? instrument.presentmentDate : instrument.maturityDate;
    const start = trDate(bucket.startDate);
    if (earliest && bucket.startDate === earliest) confirmedStarts.add(bucket.id);
    const stop = (code: InstrumentStartStop, message: string): void => {
      stops.set(bucket.id, code);
      warnings.push({ claimItemId: bucket.id, currency: bucket.currency, code, message });
    };
    if (isCheck && !earliest) stop('CHECK_PRESENTMENT_MISSING', `Çekin ibraz günü kayıtlı değil; çekte faiz ibraz gününden başlar, ${start} başlangıcı doğrulanamıyor. İbraz gününü çek kaydına yazın.`);
    else if (isCheck && earliest && !hasPresentmentSource(instrument.presentmentDateSource)) {
      stop('CHECK_PRESENTMENT_MISSING', `Çekin ibraz günü ${trDate(earliest)} yazılı ama dayanağı kayıtlı değil; dayanağı olmayan günle faiz hesaplanmaz. Çek kaydında ibraz gününün dayanağını yazın.`);
    } else if (earliest && bucket.startDate < earliest) {
      if (isCheck) stop('CHECK_START_BEFORE_PRESENTMENT', `Faiz ${start} gününden başlatılmış ama çek ${trDate(earliest)} gününde ibraz edilmiş; çekte faiz ibraz gününden önce başlamaz. Başlangıcı düzeltin.`);
      else stop('NOTE_START_BEFORE_MATURITY', `Faiz ${start} gününden başlatılmış ama senedin vadesi ${trDate(earliest)}; faiz vadeden önce başlamaz. Başlangıcı düzeltin.`);
    }
  }

  const claimed = items.filter((item) => !NOT_CLAIMED.has(item.status) && !item.isVirtual && amountOf(item) > 0);
  const currencyOf = (item: ClaimItemInput): string => classifyCurrency(item.currency).currency;
  const principals = claimed.filter((item) => item.itemType === 'PRINCIPAL' && instrumentOf(item));
  // Sınır her senette kuruşa yuvarlanır: tutar kuruştan küçük basamakla kaydedilemez
  const mostOf = (base: readonly ClaimItemInput[], perThousand: bigint): bigint => base.reduce((sum, item) => sum + (toCents(amountOf(item)) * perThousand + 500n) / 1000n, 0n);
  const limit = (rows: readonly ClaimItemInput[], base: readonly ClaimItemInput[], perThousand: bigint, code: 'INSTRUMENT_COMMISSION_LIMIT' | 'CHECK_PENALTY_LIMIT', name: string, rule: string): void => {
    if (rows.length === 0 || base.length === 0) return;
    const [total, basis, most] = [totalOf(rows), totalOf(base), mostOf(base, perThousand)];
    if (total <= most) return;
    const currency = currencyOf(rows[0]);
    overLimit.push({ claimItemId: rows[0].id, amount: amountOf(rows[0]), currency, kind: 'UNRESOLVED', reasonCode: code });
    warnings.push({
      claimItemId: rows[0].id, currency, code,
      message: `${name} ${trAmount(fromCents(total))} ${currency} yazılmış; ${rule} (${trAmount(fromCents(basis))} ${currency} üzerinden en çok ${trAmount(fromCents(most))}). Tutarı düzeltin.`,
    });
  };
  const notChecked = (rows: readonly ClaimItemInput[], code: 'INSTRUMENT_COMMISSION_NOT_CHECKED' | 'CHECK_PENALTY_NOT_CHECKED', reason: string): void => {
    if (rows.length === 0) return;
    const currency = currencyOf(rows[0]);
    const names = [...new Set(rows.map(feeLabel))].join(', ');
    warnings.push({ claimItemId: rows[0].id, currency, code, message: `${names} (${trAmount(fromCents(totalOf(rows)))} ${currency}): ${reason}` });
  };
  const penaltyRule = 'tazminat çekin karşılıksız kalan bedelinin yüzde onunu aşamaz';
  // Çek / senet kaydı kullanan dosya: adı boş masraf komisyon olabilir
  const instrumentCase = claimed.some((item) => item.itemType === 'CHECK_PENALTY' || instrumentOf(item));
  for (const currency of new Set(claimed.map(currencyOf))) {
    const inCurrency = claimed.filter((item) => currencyOf(item) === currency);
    const own = principals.filter((item) => currencyOf(item) === currency);
    const commissions = inCurrency.filter(isInstrumentCommission);
    limit(commissions, own, 3n, 'INSTRUMENT_COMMISSION_LIMIT', 'Kambiyo komisyonu', 'komisyon senet bedelinin binde üçünü aşamaz');
    const unclear = inCurrency.filter(isUnclearCommission);
    const most = mostOf(own, 3n);
    if (own.length === 0) {
      notChecked([...commissions, ...unclear].filter((item) => instrumentCase || INSTRUMENT_NAME.test(item.description ?? '')), 'INSTRUMENT_COMMISSION_NOT_CHECKED',
        'komisyonun binde üç sınırı denetlenemedi; çek ya da senet kaydına bağlı asıl alacak yok. Asıl alacağı çek / senet kaydına bağlayın ya da tutarı kendiniz kontrol edin.');
    } else if (totalOf(commissions) <= most && totalOf([...commissions, ...unclear]) > most) {
      notChecked(unclear, 'INSTRUMENT_COMMISSION_NOT_CHECKED',
        `kalemin çek / senet komisyonu olup olmadığı adından anlaşılmıyor, binde üç sınırı denetlenemedi (komisyon ise en çok ${trAmount(fromCents(most))} ${currency}). Kalemin komisyon dayanağını seçin.`);
    }
    const checks = own.filter((item) => instrumentOf(item)?.instrumentType === 'CEK');
    const penalties = inCurrency.filter((item) => item.itemType === 'CHECK_PENALTY');
    for (const id of new Set(penalties.map((item) => (instrumentOf(item) ? item.instrumentId : null)))) {
      const rows = penalties.filter((item) => (instrumentOf(item) ? item.instrumentId : null) === id);
      const base = id ? checks.filter((item) => item.instrumentId === id) : checks;
      // Çeki yazılmamış tazminat, çeklere bağlı tazminatlarla birlikte bütün çeklerin sınırına sığmalıdır
      const measured = id ? rows : [...rows, ...penalties.filter((item) => instrumentOf(item) && checks.some((check) => check.instrumentId === item.instrumentId))];
      limit(measured, base, 100n, 'CHECK_PENALTY_LIMIT', 'Çek tazminatı', penaltyRule);
      if (base.length === 0) {
        notChecked(rows, 'CHECK_PENALTY_NOT_CHECKED', 'tazminatın yüzde on sınırı denetlenemedi; bu para biriminde aynı çeke bağlı asıl alacak yok. Asıl alacağı ve tazminatı aynı çek kaydına bağlayın.');
      }
    }
  }
  return { stops, confirmedStarts, overLimit, warnings };
}

/**
 * Çek tazminatı ve kambiyo komisyonunun faiz başlangıcı (S25). Kalem bir çek / senet kaydına bağlıysa o kayda, değilse dosyadaki
 * aynı para birimli senetlerin en erkenine bakılır. Dayanaklı ibraz günü (senette vade) yoksa ya da başlangıç ondan önceyse kalem
 * hesabı durdurur. Kanunda bu iki kalemin faiz başlangıcı ayrıca yazılı değildir: gün kendiliğinden konmaz, kalemdeki kayıt denetlenir.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance()</remarks>
 */
export function checkInstrumentFeeStarts(items: readonly ClaimItemInput[], feeBuckets: readonly ClaimBucket[], instruments: readonly InstrumentRecord[]): { stopped: PrincipalCarryItem[]; warnings: ComponentWarning[] } {
  const stopped: PrincipalCarryItem[] = [];
  const warnings: ComponentWarning[] = [];
  const recordById = new Map(instruments.map((row) => [row.id, row] as [string, InstrumentRecord]));
  const inputById = new Map(items.map((item) => [item.id, item] as [string, ClaimItemInput]));
  for (const bucket of feeBuckets) {
    const item = inputById.get(bucket.id);
    if (!item || bucket.nonAccruing || !(item.itemType === 'CHECK_PENALTY' || isInstrumentCommission(item))) continue;
    const own = item.instrumentId ? recordById.get(item.instrumentId) : undefined;
    const linked = own ? [own] : [...new Set(items.filter((row) => row.itemType === 'PRINCIPAL' && !NOT_CLAIMED.has(row.status) && classifyCurrency(row.currency).currency === bucket.currency)
      .flatMap((row) => (row.instrumentId ? [row.instrumentId] : [])))].flatMap((id) => recordById.get(id) ?? []);
    const base = item.itemType === 'CHECK_PENALTY' ? linked.filter((row) => row.instrumentType === 'CEK') : linked;
    if (base.length === 0) continue;
    const isCheck = base.every((row) => row.instrumentType === 'CEK');
    const days = base.flatMap((row) => {
      const day = row.instrumentType !== 'CEK' ? row.maturityDate : hasPresentmentSource(row.presentmentDateSource) ? row.presentmentDate : null;
      return day ? [day] : [];
    }).sort();
    const earliest = days[0];
    const missing = days.length < base.length && isCheck;
    if (!missing && (!earliest || bucket.startDate >= earliest)) continue;
    const code: InstrumentStartStop = missing ? 'CHECK_PRESENTMENT_MISSING' : isCheck ? 'CHECK_START_BEFORE_PRESENTMENT' : 'NOTE_START_BEFORE_MATURITY';
    stopped.push({ claimItemId: bucket.id, amount: bucket.amount, currency: bucket.currency, kind: 'UNRESOLVED', reasonCode: code });
    warnings.push({
      claimItemId: bucket.id, currency: bucket.currency, code,
      message: `${feeLabel(item)}: faiz ${trDate(bucket.startDate)} gününden başlatılmış ama ${missing
        ? 'çekin ibraz günü ve dayanağı kayıtlı değil. İbraz gününü dayanağıyla çek kaydına yazın.'
        : `${isCheck ? 'çek' : 'senedin vadesi'} ${trDate(earliest)}${isCheck ? ' gününde ibraz edilmiş' : ''}; bu kalemin faizi daha önce başlamaz. Başlangıcı ve dayanağını düzeltin.`}`,
    });
  }
  return { stopped, warnings };
}

/** Kayıtlı kambiyo komisyonlarının dosya para birimindeki toplamı. Çağrıldığı yerler: CaseService.getLegacyCalculationSummary(), ExpenseRequestService.createOpeningExpenseSet() */
export function recordedCommission(items: ReadonlyArray<NamedItem & { status?: string | null; currency?: string | null; demandedAmount?: unknown; amount?: unknown }>, caseCurrency?: string | null): number {
  const own = items.filter((item) => isInstrumentCommission(item) && !NOT_CLAIMED.has(String(item.status)) && (item.currency || 'TRY') === (caseCurrency || 'TRY'));
  return fromCents(own.reduce((sum, item) => sum + toCents(Number(item.demandedAmount ?? item.amount ?? 0)), 0n));
}
