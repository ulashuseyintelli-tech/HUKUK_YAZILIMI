/**
 * Çek ve senet kaydına bağlı alacağın denetimi. SAF; tutar değiştirmez, düzeltilmesi gereken kaydı gösterip durdurur.
 *
 * - Çekte faiz ibraz gününden (TTK m.810/1-b), bono ve poliçede vadeden (TTK m.725/1-b, m.778) önce başlamaz. Çekte ibraz
 *   günü kayıtlı değilse başlangıç doğrulanamaz.
 * - Komisyon senet bedelinin binde üçünü (TTK m.725/1-d, m.810/1-d), çek tazminatı karşılıksız kalan bedelin yüzde onunu
 *   (TTK m.783/3) aşamaz. Karşılıksız kalan bedel, çeke bağlı asıl alacak tutarıdır.
 *
 * Komisyonun kendi kalem türü yoktur; masraf kaleminin adından tanınır. Çek / senet kaydına bağlı asıl alacağı olmayan dosya
 * denetlenmez.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance(); isInstrumentCommission() → CalculationRecordService.</remarks>
 */
import type { ClaimItemInput, PrincipalCarryItem } from '../assembler/claim-bucket-assembler';
import { classifyCurrency } from '../calc-prep/currency-grouper';
import { fromCents, toCents } from '../allocation/minor-unit';
import type { ClaimBucket } from '../types/domain.types';
import type { ComponentWarning } from './fee-buckets';

export interface InstrumentRecord {
  id: string;
  instrumentType: string;
  maturityDate: string | null;
  presentmentDate: string | null;
}

export type InstrumentStartStop = 'CHECK_PRESENTMENT_MISSING' | 'CHECK_START_BEFORE_PRESENTMENT' | 'NOTE_START_BEFORE_MATURITY';

export interface InstrumentFindings {
  /** Faizi durduran asıl alacaklar. */
  stops: ReadonlyMap<string, InstrumentStartStop>;
  /** Sınırı aşan komisyon ve çek tazminatı kalemleri. */
  overLimit: PrincipalCarryItem[];
  warnings: ComponentWarning[];
}

const NOT_CLAIMED: ReadonlySet<string> = new Set(['CANCELLED', 'WAIVED']);
const trDate = (iso: string): string => iso.split('-').reverse().join('.');
const trAmount = (value: number): string => value.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amountOf = (item: ClaimItemInput): number => item.demandedAmount ?? item.amount;
const totalOf = (items: readonly ClaimItemInput[]): bigint => items.reduce((sum, item) => sum + toCents(amountOf(item)), 0n);
/** Banka, havale ve benzeri işlem komisyonu kambiyo komisyonu değildir. */
export const isInstrumentCommission = (item: Pick<ClaimItemInput, 'itemType' | 'description'>): boolean =>
  item.itemType === 'EXPENSE' && /kom[iıİI]syon/i.test(item.description ?? '') && !/banka|havale|\beft\b|\bpos\b|kart/i.test(item.description ?? '');

export function checkInstrumentClaims(items: readonly ClaimItemInput[], buckets: readonly ClaimBucket[], instruments: readonly InstrumentRecord[]): InstrumentFindings {
  const stops = new Map<string, InstrumentStartStop>();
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
    const stop = (code: InstrumentStartStop, message: string): void => {
      stops.set(bucket.id, code);
      warnings.push({ claimItemId: bucket.id, currency: bucket.currency, code, message });
    };
    if (isCheck && !earliest) stop('CHECK_PRESENTMENT_MISSING', `Çekin ibraz günü kayıtlı değil; çekte faiz ibraz gününden başlar, ${start} başlangıcı doğrulanamıyor. İbraz gününü çek kaydına yazın.`);
    else if (earliest && bucket.startDate < earliest) {
      if (isCheck) stop('CHECK_START_BEFORE_PRESENTMENT', `Faiz ${start} gününden başlatılmış ama çek ${trDate(earliest)} gününde ibraz edilmiş; çekte faiz ibraz gününden önce başlamaz. Başlangıcı düzeltin.`);
      else stop('NOTE_START_BEFORE_MATURITY', `Faiz ${start} gününden başlatılmış ama senedin vadesi ${trDate(earliest)}; faiz vadeden önce başlamaz. Başlangıcı düzeltin.`);
    }
  }

  const claimed = items.filter((item) => !NOT_CLAIMED.has(item.status) && !item.isVirtual && amountOf(item) > 0);
  const currencyOf = (item: ClaimItemInput): string => classifyCurrency(item.currency).currency;
  const principals = claimed.filter((item) => item.itemType === 'PRINCIPAL' && instrumentOf(item));
  const limit = (rows: readonly ClaimItemInput[], base: readonly ClaimItemInput[], perThousand: bigint, code: 'INSTRUMENT_COMMISSION_LIMIT' | 'CHECK_PENALTY_LIMIT', name: string, rule: string): void => {
    if (rows.length === 0 || base.length === 0) return;
    const [total, basis] = [totalOf(rows), totalOf(base)];
    // Sınır her senette kuruşa yuvarlanır: tutar kuruştan küçük basamakla kaydedilemez
    const most = base.reduce((sum, item) => sum + (toCents(amountOf(item)) * perThousand + 500n) / 1000n, 0n);
    if (total <= most) return;
    const currency = currencyOf(rows[0]);
    overLimit.push({ claimItemId: rows[0].id, amount: amountOf(rows[0]), currency, kind: 'UNRESOLVED', reasonCode: code });
    warnings.push({
      claimItemId: rows[0].id, currency, code,
      message: `${name} ${trAmount(fromCents(total))} ${currency} yazılmış; ${rule} (${trAmount(fromCents(basis))} ${currency} üzerinden en çok ${trAmount(fromCents(most))}). Tutarı düzeltin.`,
    });
  };
  for (const currency of new Set(principals.map(currencyOf))) {
    const own = principals.filter((item) => currencyOf(item) === currency);
    limit(claimed.filter((item) => currencyOf(item) === currency && isInstrumentCommission(item)), own, 3n, 'INSTRUMENT_COMMISSION_LIMIT', 'Kambiyo komisyonu', 'komisyon senet bedelinin binde üçünü aşamaz');
    const checks = own.filter((item) => instrumentOf(item)?.instrumentType === 'CEK');
    const penalties = claimed.filter((item) => currencyOf(item) === currency && item.itemType === 'CHECK_PENALTY');
    const penaltyRule = 'tazminat çekin karşılıksız kalan bedelinin yüzde onunu aşamaz';
    for (const id of new Set(penalties.map((item) => (instrumentOf(item) ? item.instrumentId : null)))) {
      const rows = penalties.filter((item) => (instrumentOf(item) ? item.instrumentId : null) === id);
      limit(rows, id ? checks.filter((item) => item.instrumentId === id) : checks, 100n, 'CHECK_PENALTY_LIMIT', 'Çek tazminatı', penaltyRule);
    }
  }
  return { stops, overLimit, warnings };
}
