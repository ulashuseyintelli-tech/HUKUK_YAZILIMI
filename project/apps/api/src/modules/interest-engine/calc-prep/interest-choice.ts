/**
 * Avukatın iki faiz hesabı arasındaki gerekçeli seçimi (S23-A). SAF; yazım denetimi ile hesabın okuması aynı kuralı kullanır.
 *
 * - TTK1530_AVANS: koşulları kayıtlı TTK m.1530 alacağında TTK_1530 oranı ya da avans faizi. Seçim bütün dönem içindir;
 *   dönemden döneme yüksek olan oran seçilemez.
 * - TBK_SINIR: TBK m.88 (akdi, kanuni oranın bir buçuk katı) ya da m.120 (temerrüt, iki katı) sınırını aşan sözleşme oranında
 *   YAZILI_ORAN ya da SINIR_ORANI. Sınır emredicidir: aşan oran yalnız iş iki tarafın da ticari işletmesiyle ilgiliyse
 *   (TTK m.8/1) ve bu, kaynağıyla beyan edildiyse seçilebilir. Aksi hâlde kullanıcı tercihi sınırı aşamaz.
 *
 * Hukuk Genel Kurulu ticari işte bu sınırı uygulamaz; kira alacağında daire kararları ayrılır (`COMMERCIAL_LIMIT_NOTE`, `COMMERCIAL_LIMIT_CHAMBERS`).
 * Oran kesilmez; not hesaba ve ekrana yazılır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClaimInterestChoiceService → GET /claim-items/:id/interest-alternatives ve PUT /claim-items/:id
 * - rateWarnings(), mandatoryLimitStop() → CaseBalanceService.computeCaseBalance()
 * - toClaimItemInput() → kayıtlı seçimin okunması
 * </remarks>
 */
import { percentToRate, rateToPercent, requiresFixedRate } from '@shared/types';
import type { ClaimBucket } from '../types/domain.types';
import { ClaimRateRecordError, day, record, reference } from './claim-rate-records';

export const INTEREST_CHOICES = ['TTK_1530', 'AVANS', 'YAZILI_ORAN', 'SINIR_ORANI'] as const;
export type InterestChoiceCode = (typeof INTEREST_CHOICES)[number];
export const CONTRACT_RATE_KINDS = ['AKDI', 'TEMERRUT'] as const;
export type ContractRateKind = (typeof CONTRACT_RATE_KINDS)[number];

export interface InterestChoice {
  kind: 'TTK1530_AVANS' | 'TBK_SINIR';
  chosen: InterestChoiceCode;
  reason: string;
  sourceReference: string;
  /** Yalnız TBK_SINIR: iş iki tarafın da ticari işletmesiyle ilgili mi. */
  bothMerchants: boolean | null;
  /** Kalemin tek oranının ne olduğu (çizelge yoksa). */
  rateKind: ContractRateKind | null;
  /** Seçim anındaki en yüksek yazılı oran (yüzde); oran sonradan artarsa seçim onu kapsamaz. */
  maxRatePercent: number | null;
  asOfDate: string;
  /** Seçim anında karşılaştırılan iki hesabın faiz tutarı; hesaplanamadıysa null. */
  compared: Array<{ code: InterestChoiceCode; interest: number | null }>;
  decidedById: string;
  decidedAt: string;
}

export function parseInterestChoice(value: unknown): InterestChoice | null {
  if (value == null) return null;
  const raw = record(value);
  const chosen = raw.chosen as InterestChoiceCode;
  if (!INTEREST_CHOICES.includes(chosen)) throw new ClaimRateRecordError('Seçilen hesap tanınmadı.');
  const kind = chosen === 'TTK_1530' || chosen === 'AVANS' ? 'TTK1530_AVANS' : 'TBK_SINIR';
  const number = (input: unknown): number | null => (typeof input === 'number' && Number.isFinite(input) ? input : null);
  return {
    kind, chosen,
    reason: choiceReason(raw.reason),
    sourceReference: reference(raw.sourceReference),
    bothMerchants: typeof raw.bothMerchants === 'boolean' ? raw.bothMerchants : null,
    rateKind: CONTRACT_RATE_KINDS.includes(raw.rateKind as ContractRateKind) ? (raw.rateKind as ContractRateKind) : null,
    maxRatePercent: number(raw.maxRatePercent),
    asOfDate: day(raw.asOfDate, 'Karşılaştırma günü'),
    compared: (Array.isArray(raw.compared) ? raw.compared : []).map(record).map((row) => ({ code: row.code as InterestChoiceCode, interest: number(row.interest) })),
    decidedById: String(raw.decidedById ?? ''),
    decidedAt: String(raw.decidedAt ?? ''),
  };
}

export const choiceReason = (value: unknown): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 10 || text.length > 1000) throw new ClaimRateRecordError('Seçimin gerekçesini yazın (10–1000 karakter).');
  return text;
};

type RateSource = Pick<ClaimBucket, 'interestType' | 'rateSchedule' | 'fixedRate'>;
/** Formda yazılan tek oranın akdi faiz mi temerrüt faizi mi olduğu kayıtlı değildir (`TEK`). */
export function contractRates(bucket: RateSource): Array<{ kind: ContractRateKind | 'TEK'; annualRate: number }> {
  const rows = (bucket.rateSchedule ?? []).flatMap((row) => (row.kind === 'AKDI' || row.kind === 'TEMERRUT' ? [{ kind: row.kind, annualRate: row.annualRate }] : []));
  if (rows.length > 0) return rows;
  return requiresFixedRate(bucket.interestType) && bucket.fixedRate !== undefined ? [{ kind: 'TEK', annualRate: bucket.fixedRate }] : [];
}

export const LIMIT_FACTOR: Record<ContractRateKind, { factor: number; article: string; label: string }> = {
  AKDI: { factor: 1.5, article: 'm.88', label: 'akdi' },
  TEMERRUT: { factor: 2, article: 'm.120', label: 'temerrüt' },
};
/** Ticari işte sınır için içtihat notu; ekrandaki metin (web InterestChoiceModal) aynı kararları anar. */
export const COMMERCIAL_LIMIT_NOTE =
  'Yargıtay Hukuk Genel Kurulu, ticari işte Türk Borçlar Kanunu m.88 ve m.120 sınırını uygulamıyor (02.05.2019, E. 2017/1650, K. 2019/507, oy çokluğu); kira alacağında daire kararları ayrılıyor.';
export const COMMERCIAL_LIMIT_CHAMBERS =
  '8. HD, E. 2017/4277, K. 2017/16524 kararında sınırı tacir kiracıya da uyguladı, E. 2018/9456, K. 2018/13056 kararında sözleşme oranını esas aldı; 6. HD, E. 2015/1512, K. 2015/1793 sınırı ticari işte de uyguladı.';
const EPSILON = 1e-9;

export interface ExceededLimit { kind: ContractRateKind; highest: number; limit: number }

/** Kanuni orana göre sınırı aşan oranlar. `TEK` oranda türü `rateKind` söyler; söylenmemişse daha dar olan akdi sınır ölçülür. */
export function exceededLimits(bucket: RateSource, legalRate: number, rateKind: ContractRateKind | null = null): ExceededLimit[] {
  const rows = contractRates(bucket).map((row) => ({ ...row, kind: row.kind === 'TEK' ? (rateKind ?? 'AKDI') : row.kind }));
  return CONTRACT_RATE_KINDS.flatMap((kind) => {
    const highest = Math.max(0, ...rows.filter((row) => row.kind === kind).map((row) => row.annualRate));
    const limit = legalRate * LIMIT_FACTOR[kind].factor;
    return highest > limit + EPSILON ? [{ kind, highest, limit }] : [];
  });
}

/** Kayıtlı seçim bugünkü oranı kapsıyor mu: iki tarafın da ticari işi beyan edilmiş ve oran seçimden sonra artmamış. */
export const writtenRateDeclared = (bucket: Pick<ClaimBucket, 'interestChoice'> & RateSource): boolean => {
  const choice = bucket.interestChoice;
  if (choice?.chosen !== 'YAZILI_ORAN' || !choice.bothMerchants || choice.maxRatePercent === null) return false;
  return contractRates(bucket).every((row) => rateToPercent(row.annualRate) <= (choice.maxRatePercent as number) + EPSILON);
};

/**
 * Sınırın ölçü günü bilinmezken oran, seçimin denetlediği sınırı aşıyor mu? Seçimdeki en yüksek oran, seçim gününde sınırın
 * içinde bulunmuştur; kanuni oranın en az ne olduğu ondan geri hesaplanır. `checked`: değişiklikten önceki, denetlenmiş oranlar
 * (çizelgede akdi ve temerrüt satırının ayrı sınırı için).
 *
 * <remarks>Çağrıldığı yerler: mandatoryLimitStop(), ClaimInterestChoiceService.assertMandatoryLimit().</remarks>
 */
export function exceedsCheckedLimit(bucket: RateSource, choice: Pick<InterestChoice, 'rateKind' | 'maxRatePercent'>, checked: RateSource = bucket): boolean {
  const highest = percentToRate(choice.maxRatePercent ?? 0);
  const legalFloor = choice.rateKind
    ? highest / LIMIT_FACTOR[choice.rateKind].factor
    : Math.max(highest / LIMIT_FACTOR.TEMERRUT.factor, ...contractRates(checked).flatMap(({ kind, annualRate }) => (kind === 'TEK' ? [] : [Math.min(annualRate, highest) / LIMIT_FACTOR[kind].factor])));
  return exceededLimits(bucket, legalFloor, choice.rateKind).length > 0;
}

/**
 * İş iki tarafın ticari işi değil diye kaydedilmiş alacakta emredici sınırı aşan oran işletilmez. Seçim hiç yapılmadıysa hesap
 * sürer ve uyarı yazılır (`CONTRACT_RATE_ABOVE_LIMIT`). Ölçü günü kesin değilse (`undecided`):
 * - iş ticari değilse seçimin denetlediği oran aşılamaz (U-MALI-1, DOG-1);
 * - ticari iş beyan edilmişse sınır emredici değildir ve belirsizlik hesabı durdurmaz (KAP-1). Kaydın gününde başlayan başka alacak
 *   varken (`sameDayClaim`) sınır alacağın kendi başlangıcından ölçülür ve yeni seçim yapılabilir; hiç ölçülemiyorsa hesap
 *   `CONTRACT_RATE_LIMIT_NOT_CHECKED` uyarısıyla sürer, çünkü yeni seçim de yapılamaz.
 *
 * Yazım denetimi (assertMandatoryLimit) ve karşılaştırma (plan) aynı ayrımı yapar.
 */
export function mandatoryLimitStop(bucket: ClaimBucket, legalRate: number | null, undecided: { unknown: string; sameDayClaim?: true } | null = null): string | null {
  const choice = bucket.interestChoice;
  if (bucket.nonAccruing || choice?.kind !== 'TBK_SINIR' || writtenRateDeclared(bucket)) return null;
  if (!requiresFixedRate(bucket.interestType)) return null;
  const unmeasured = undecided && !undecided.sameDayClaim ? undecided.unknown : null;
  if (choice.bothMerchants && unmeasured) return null;
  if (!choice.bothMerchants && undecided && exceedsCheckedLimit(bucket, choice)) {
    return `Yazılı sözleşme oranı, kayıtlı faiz seçiminde denetlenen orandan (${percentText(percentToRate(choice.maxRatePercent ?? 0))}) yüksek ve sınır yeniden ölçülemedi: ${undecided.unknown} ${LOWER_TO_CHECKED}`;
  }
  if (legalRate === null) return null;
  const [over] = exceededLimits(bucket, legalRate, choice.rateKind);
  if (!over) return null;
  const { article, label } = LIMIT_FACTOR[over.kind];
  return `Yazılı ${label} faiz oranı (${percentText(over.highest)}) Türk Borçlar Kanunu ${article} sınırını (${percentText(over.limit)}) aşıyor ve bu oranı kapsayan bir seçim kayıtlı değil. ` +
    (unmeasured ? `Oranı en çok ${percentText(over.limit)} yazın. ${unmeasured}` : 'Alacak kaleminde "Faiz karşılaştırması" ile yeniden seçim yapın.');
}

/** Ölçü günü kesin değilken, ticari olmayan işte denetlenen oranı aşan kalemin her zaman yazılabilen çıkışı. */
export const LOWER_TO_CHECKED = 'Oranı seçimde denetlenen orana indirin.';

export const percentText = (rate: number): string => `%${Number(rateToPercent(rate).toFixed(4)).toString().replace('.', ',')}`;
