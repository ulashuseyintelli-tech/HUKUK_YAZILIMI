/**
 * Avukatın iki faiz hesabı arasındaki gerekçeli seçimi (S23-A). SAF; yazım denetimi ile hesabın okuması aynı kuralı kullanır.
 *
 * - TTK1530_AVANS: koşulları kayıtlı TTK m.1530 alacağında TTK_1530 oranı ya da avans faizi. Seçim bütün dönem içindir;
 *   dönemden döneme yüksek olan oran seçilemez.
 * - TBK_SINIR: TBK m.88 (akdi, kanuni oranın bir buçuk katı) ya da m.120 (temerrüt, iki katı) sınırını aşan sözleşme oranında
 *   YAZILI_ORAN ya da SINIR_ORANI. Sınır emredicidir: aşan oran yalnız iş iki tarafın da ticari işletmesiyle ilgiliyse
 *   (TTK m.8/1) ve bu, kaynağıyla beyan edildiyse seçilebilir. Aksi hâlde kullanıcı tercihi sınırı aşamaz.
 *   KAYITLI_ORAN: yeniden seçimde kalemde duran, sözleşmeninkinden başka (ya da sözleşmeninki olduğu bilinmeyen) oran.
 *   KALEMDEKI_ORAN: aynı oran seçimden sonra elle değiştirilmişse.
 *
 * Denetlenmiş sınırın tek kaynağı seçim kaydıdır (`limitChoiceOf`, `checkedLimitExceeded`): kalemin o anki türü, oranı ve satırları
 * sonradan değişebildiğinden sınır onlardan çıkarılmaz. TTK1530_AVANS seçimi, ticari olmayan işteki TBK_SINIR kaydını silmez;
 * `limitChoice` içinde taşır. Yazım denetimi, karşılaştırma ve hesaptaki durdurma aynı kaynağı okur.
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
import type { RateEntry } from '../rates/rate-entry.entity';
import { ClaimRateRecordError, day, parseClaimRateSchedule, record, reference, type ClaimRateRow } from './claim-rate-records';
import { appliedContractRows } from './rate-coverage';

export const INTEREST_CHOICES = ['TTK_1530', 'AVANS', 'YAZILI_ORAN', 'SINIR_ORANI', 'KAYITLI_ORAN', 'KALEMDEKI_ORAN'] as const;
export type InterestChoiceCode = (typeof INTEREST_CHOICES)[number];
/** Kalemde ya da sözleşmede yazılı oranın kendisi seçilmiş (sınıra indirilmemiş). */
export const isWrittenRate = (code: InterestChoiceCode | undefined): boolean => code === 'YAZILI_ORAN' || code === 'KAYITLI_ORAN' || code === 'KALEMDEKI_ORAN';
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
  /** Yalnız TBK_SINIR: sınırın ölçüldüğü gün ve o günün kanuni oranı (yüzde); biri değişirse seçim eskir (limitMeasureChanged). */
  measuredOn?: string;
  legalRatePercent?: number;
  /** Yalnız TBK_SINIR: sözleşmedeki asıl oran (tek oran ya da çizelge). Seçim oranı düşürse de yeniden seçimde bu sunulur; eski kayıtta yoktur. */
  contractRatePercent?: number;
  contractRateSchedule?: ClaimRateRow[];
  /** Çizelgede seçimin kaleme bıraktığı satırlar; kalemdeki satır bundan farklıysa seçimden sonra elle değiştirilmiştir. */
  appliedRateSchedule?: ClaimRateRow[];
  /** Sözleşmenin oranı bilinmezken ya da avukatça bildirilirken, seçimden önce kalemde veya kayıtta duran öbür oranlar. */
  earlierRatePercents?: number[];
  earlierRateSchedules?: ClaimRateRow[][];
  /**
   * Yalnız TTK1530_AVANS: kalemde geçerliliğini koruyan, ticari olmayan işteki TBK_SINIR seçimi; yoksa null. Alan hiç yoksa (eski
   * kayıt) önceki seçimin silinip silinmediği bilinmez; mandatoryLimitStop() bunu sınır lehine yorumlar.
   */
  limitChoice?: InterestChoice | null;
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
  const legalRatePercent = number(raw.legalRatePercent);
  const contractRatePercent = number(raw.contractRatePercent);
  const schedule = (input: unknown): ClaimRateRow[] => parseClaimRateSchedule(input, 'TRY');
  const limitChoice = kind === 'TTK1530_AVANS' && raw.limitChoice !== undefined ? parseInterestChoice(raw.limitChoice) : undefined;
  if (limitChoice && limitChoice.kind !== 'TBK_SINIR') throw new ClaimRateRecordError('Seçimde taşınan sınır kaydı tanınmadı.');
  return {
    kind, chosen,
    reason: choiceReason(raw.reason),
    sourceReference: reference(raw.sourceReference),
    bothMerchants: typeof raw.bothMerchants === 'boolean' ? raw.bothMerchants : null,
    rateKind: CONTRACT_RATE_KINDS.includes(raw.rateKind as ContractRateKind) ? (raw.rateKind as ContractRateKind) : null,
    maxRatePercent: number(raw.maxRatePercent),
    ...(raw.measuredOn != null && legalRatePercent !== null ? { measuredOn: day(raw.measuredOn, 'Sınırın ölçü günü'), legalRatePercent } : {}),
    ...(contractRatePercent === null ? {} : { contractRatePercent }),
    ...(raw.contractRateSchedule == null ? {} : { contractRateSchedule: schedule(raw.contractRateSchedule) }),
    ...(raw.appliedRateSchedule == null ? {} : { appliedRateSchedule: schedule(raw.appliedRateSchedule) }),
    ...(Array.isArray(raw.earlierRatePercents) ? { earlierRatePercents: raw.earlierRatePercents.map(number).filter((rate): rate is number => rate !== null) } : {}),
    ...(Array.isArray(raw.earlierRateSchedules) ? { earlierRateSchedules: raw.earlierRateSchedules.map(schedule) } : {}),
    ...(limitChoice === undefined ? {} : { limitChoice }),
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

/**
 * Kalemde geçerli TBK_SINIR seçimi: seçimin kendisi ya da sonraki TTK 1530 seçiminin taşıdığı kayıt; yoksa null.
 *
 * <remarks>
 * Çağrıldığı yerler: mandatoryLimitStop(), rateWarnings(), ClaimInterestChoiceService.plan() ve assertMandatoryLimit().
 * </remarks>
 */
export function limitChoiceOf(choice: InterestChoice | null | undefined): InterestChoice | null;
export function limitChoiceOf(choice: BucketChoice | null | undefined): Omit<BucketChoice, 'limitChoice'> | null;
export function limitChoiceOf(choice: BucketChoice | null | undefined): Omit<BucketChoice, 'limitChoice'> | null {
  if (!choice) return null;
  return choice.kind === 'TBK_SINIR' ? choice : choice.limitChoice ?? null;
}
type BucketChoice = NonNullable<ClaimBucket['interestChoice']>;

/**
 * TTK 1530 seçiminin taşıyacağı sınır kaydı. Ticari iş beyan edilmişse sınır emredici olmadığından taşınacak kayıt yoktur (null);
 * önceki seçimin taşıyıp taşımadığı bilinmiyorsa bilinmez kalır (undefined).
 *
 * <remarks>Çağrıldığı yerler: ClaimInterestChoiceService.derivePatch()</remarks>
 */
export const carriedLimitChoice = (previous: InterestChoice | null): InterestChoice | null | undefined => {
  if (previous?.kind === 'TTK1530_AVANS') return previous.limitChoice;
  return previous && !previous.bothMerchants ? previous : null;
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
  if (!choice || !isWrittenRate(choice.chosen) || !choice.bothMerchants || choice.maxRatePercent === null) return false;
  return contractRates(bucket).every((row) => rateToPercent(row.annualRate) <= (choice.maxRatePercent as number) + EPSILON);
};

type CheckedChoice = Pick<InterestChoice, 'rateKind' | 'maxRatePercent' | 'legalRatePercent'> & { appliedRateSchedule?: ReadonlyArray<Pick<ClaimRateRow, 'kind' | 'annualRatePercent'>> };

/**
 * Seçimin denetlediği kanuni oran: seçimin kaleme bıraktığı oranlar seçim gününde sınırın içinde bulunmuştur, kanuni oranın en az ne
 * olduğu onlardan geri hesaplanır. Yalnız seçim kaydı okunur. Satır dökümü yazılmamış eski çizelge seçiminde kayıttaki kanuni
 * oran, o da yoksa en yüksek oranın temerrüt faizi olduğu varsayılır (en dar okuma).
 */
function checkedLegalRate({ rateKind, maxRatePercent, legalRatePercent, appliedRateSchedule }: CheckedChoice): number {
  const highest = percentToRate(maxRatePercent ?? 0);
  if (rateKind) return highest / LIMIT_FACTOR[rateKind].factor;
  const applied = (appliedRateSchedule ?? []).flatMap((row) => (row.kind === 'AKDI' || row.kind === 'TEMERRUT' ? [percentToRate(row.annualRatePercent) / LIMIT_FACTOR[row.kind].factor] : []));
  if (applied.length > 0) return Math.max(...applied);
  return legalRatePercent === undefined ? highest / LIMIT_FACTOR.TEMERRUT.factor : Math.min(percentToRate(legalRatePercent), highest / LIMIT_FACTOR.AKDI.factor);
}

/**
 * Sınırın ölçü günü bilinmezken oranın, seçimin denetlediği sınırı aşan kısmı; aşmıyorsa null. `rateKind`: tek oran artık başka
 * türde sayılacaksa o tür; sınır yine seçimin denetlediği kanuni orandan ölçülür.
 *
 * <remarks>Çağrıldığı yerler: mandatoryLimitStop(), ClaimInterestChoiceService.plan(), checkedLimitError().</remarks>
 */
export const checkedLimitExceeded = (bucket: RateSource, choice: CheckedChoice, rateKind = choice.rateKind): ExceededLimit | null =>
  exceededLimits(bucket, checkedLegalRate(choice), rateKind)[0] ?? null;

/** Seçimde denetlenen oranın yazımı; aşan oran seçimdeki tek oranla aynı türde değilse o türde en çok ne yazılabileceği. */
export const checkedLimitText = (choice: Pick<InterestChoice, 'rateKind' | 'maxRatePercent'>, over: ExceededLimit): string =>
  (choice.rateKind === over.kind ? percentText(percentToRate(choice.maxRatePercent ?? 0)) : `${over.kind === 'AKDI' ? 'akdi faizde' : 'temerrüt faizinde'} en çok ${percentText(over.limit)}`);

/**
 * Emredici sınırın geçerli olduğu kalemde (iş iki tarafın ticari işi değil) seçim başka bir güne ya da başka bir kanuni orana göre mi
 * yapılmış? İşlemiş faiz kaydı iptal edilir, eklenir ya da kalemin günü değişirse ölçü günü kayar; eski seçim yeni sınırı
 * denetlememiştir. Ölçüsü yazılmamış eski seçimde değişiklik anlaşılamaz (false).
 *
 * <remarks>Çağrıldığı yerler: mandatoryLimitStop(), ClaimInterestChoiceService.plan().</remarks>
 */
export function limitMeasureChanged(choice: Pick<InterestChoice, 'kind' | 'bothMerchants' | 'measuredOn' | 'legalRatePercent'> | null | undefined, measuredOn: string, legalRate: number | null): boolean {
  if (choice?.kind !== 'TBK_SINIR' || choice.bothMerchants || !choice.measuredOn || choice.legalRatePercent === undefined) return false;
  return choice.measuredOn !== measuredOn || (legalRate !== null && Math.abs(rateToPercent(legalRate) - choice.legalRatePercent) > 1e-6);
}

/**
 * İş iki tarafın ticari işi değil diye kaydedilmiş alacakta emredici sınırı aşan oran işletilmez. Seçim hiç yapılmadıysa hesap
 * sürer ve uyarı yazılır (`CONTRACT_RATE_ABOVE_LIMIT`). Ölçü günü kesin değilse (`undecided`):
 * - iş ticari değilse seçimin denetlediği oran aşılamaz (U-MALI-1, DOG-1);
 * - ticari iş beyan edilmişse sınır emredici değildir ve belirsizlik hesabı durdurmaz (KAP-1). Kaydın gününde başlayan başka alacak
 *   varken (`sameDayClaim`) sınır alacağın kendi başlangıcından ölçülür ve yeni seçim yapılabilir; hiç ölçülemiyorsa hesap
 *   `CONTRACT_RATE_LIMIT_NOT_CHECKED` uyarısıyla sürer, çünkü yeni seçim de yapılamaz.
 *
 * Ölçü günü kesinse ve seçimdekinden başkaysa (`measuredOn`) seçim yenilenene kadar hesap durur (limitMeasureChanged).
 *
 * Kaynak, kalemde geçerli TBK_SINIR kaydıdır (limitChoiceOf); tür başka seçimle değişmiş olsa da. Sözleşme faizinden başka türde
 * ticari olmayan işte yalnız faiz döneminde gerçekten işleyen akdi satır denetlenir (`line`, appliedContractRows): işlemeyen satır
 * hesabı durdurmaz. Orada karşılaştırma yapılamadığından çıkış, oranı indirmektir.
 * Taşınan kaydı hiç yazılmamış eski TTK 1530 seçiminde önceki sınır seçiminin silinip silinmediği bilinmez: sınırı aşan sözleşme
 * oranı, ticari iş beyanını da soran yeni seçim yapılana kadar işletilmez.
 *
 * Yazım denetimi (assertMandatoryLimit) ve karşılaştırma (plan) aynı ayrımı yapar.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance()</remarks>
 */
export function mandatoryLimitStop(bucket: ClaimBucket, legalRate: number | null, undecided: { unknown: string; sameDayClaim?: true } | null, measuredOn: string | null, line: { rates: readonly RateEntry[]; asOfDate: string }): string | null {
  const recorded = bucket.interestChoice;
  if (bucket.nonAccruing || !recorded || writtenRateDeclared(bucket)) return null;
  const fixed = requiresFixedRate(bucket.interestType);
  const choice = limitChoiceOf(recorded);
  if (!choice && (!fixed || recorded.limitChoice === null)) return null;
  if (!fixed && choice?.bothMerchants) return null;
  const rated = fixed ? bucket : { ...bucket, rateSchedule: appliedContractRows(bucket, line.rates, line.asOfDate).filter((row) => row.kind === 'AKDI') };
  const unmeasured = undecided && !undecided.sameDayClaim ? undecided.unknown : null;
  if (choice?.bothMerchants && unmeasured) return null;
  const overChecked = choice && !choice.bothMerchants && undecided ? checkedLimitExceeded(rated, choice) : null;
  if (choice && undecided && overChecked) {
    return `Yazılı sözleşme oranı, kayıtlı faiz seçiminde denetlenen orandan (${checkedLimitText(choice, overChecked)}) yüksek ve sınır yeniden ölçülemedi: ${undecided.unknown} ${LOWER_TO_CHECKED}`;
  }
  const [over] = legalRate === null ? [] : exceededLimits(rated, legalRate, choice?.rateKind ?? null);
  if (!over) {
    if (!choice || !fixed || undecided || !measuredOn || !limitMeasureChanged(choice, measuredOn, legalRate)) return null;
    const trDay = (iso: string): string => iso.split('-').reverse().join('.');
    const measure = (iso: string, rate: number): string => `${trDay(iso)} günündeki kanuni orana (${percentText(rate)})`;
    const before = `Kayıtlı faiz seçimi, sınırı ${measure(choice.measuredOn as string, percentToRate(choice.legalRatePercent as number))} göre ölçmüş; `;
    // Oranı kayıtlı olmayan günde karşılaştırma da yapılamaz; yeniden seçim istemek kullanıcıyı açılmayan yola gönderir
    if (legalRate === null) {
      return `${before}sınır artık ${trDay(measuredOn)} gününe göre ölçülüyor, ama ${trDay(measuredOn)} gününün kanuni oranı kayıtlı değil. ` +
        'O günün kanuni oranını kaydedin ya da kalemin gününü düzeltin; faiz seçimi sınır ölçülemeden yenilenemez.';
    }
    return `${before}sınır artık ${measure(measuredOn, legalRate)} göre ölçülüyor ` +
      '(işlemiş faiz kaydı, kalemin günü ya da kanuni oran değişmiş). Alacak kaleminde "Faiz karşılaştırması" ile yeniden seçim yapın.';
  }
  const { article, label } = LIMIT_FACTOR[over.kind];
  const lower = `Oranı en çok ${percentText(over.limit)} yazın.`;
  return `Yazılı ${label} faiz oranı (${percentText(over.highest)}) Türk Borçlar Kanunu ${article} sınırını (${percentText(over.limit)}) aşıyor ve bu oranı kapsayan bir seçim kayıtlı değil. ` +
    (unmeasured ? `${lower} ${unmeasured}` : !fixed ? lower : 'Alacak kaleminde "Faiz karşılaştırması" ile yeniden seçim yapın.');
}

/** Ölçü günü kesin değilken, ticari olmayan işte denetlenen oranı aşan kalemin her zaman yazılabilen çıkışı. */
export const LOWER_TO_CHECKED = 'Oranı seçimde denetlenen orana indirin.';

export const percentText = (rate: number): string => `%${Number(rateToPercent(rate).toFixed(4)).toString().replace('.', ',')}`;
