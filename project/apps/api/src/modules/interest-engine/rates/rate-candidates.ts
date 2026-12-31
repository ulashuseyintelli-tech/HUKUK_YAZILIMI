/**
 * Onaya sunulan resmî oran adayının biçimi ve elle girişten aday kuran saf kurallar. Aday hesaba girmez; yalnız onayla yürürlüğe girer.
 *
 * Kullanıcı kanuni faizi ve avansı yıllık sonuç olarak YAZMAZ: 31 Aralık (ve ikinci yarı için 30 Haziran) günkü TCMB oranını yazar,
 * dönem ve oran kanundaki kuralla burada bulunur. TTK m.1530 oranı ve asgari giderim ilan edildiği gibi girilir, ikisi ayrı adaydır.
 *
 * <remarks>Çağrıldığı yerler: RateProposalService; RateSyncService; rate-list.controller.ts.</remarks>
 */
import { InterestTypeCode } from '../types/domain.types';
import type { VerifiedRateInput } from '../rate-schedule.service';
import { derive3095RateRows, LEGAL_RULE_START, splitHalfYears } from './derive-3095-rates';
import { INTEREST_TYPE_NAMES } from './interest-rate-unavailable';
import { RateSourceType } from './rate-entry.entity';
import type { StoredRateRow } from './rate-schedule-reader';
import { rateRowOn } from './rate-selection';
import {
  derivedVerifiedRate, RATE_CALCULATION_METHOD, RATE_VERIFICATION_METHOD, REPOSITORY_OBSERVATIONS, trDay, verifiedRateCatalog,
  type Derived3095Type, type RateObservations, type VerifiedRateType,
} from './verified-rate-catalog';

/** TTK m.1530/7 asgari giderim tutarı: faiz oranı değildir, ayrı yönetilir. */
export const MINIMUM_RECOVERY_KIND = 'TTK_1530_ASGARI_GIDERIM';
export type OfficialValueKind = VerifiedRateType | typeof MINIMUM_RECOVERY_KIND;
export const OFFICIAL_VALUE_KINDS: readonly OfficialValueKind[] = [
  InterestTypeCode.LEGAL_3095, InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.TTK_1530, MINIMUM_RECOVERY_KIND,
];
export const officialValueName = (kind: string): string =>
  kind === MINIMUM_RECOVERY_KIND ? 'asgari giderim tutarı (TTK m.1530/7)' : INTEREST_TYPE_NAMES[kind as InterestTypeCode] ?? 'tanımsız faiz türü';

export const PROPOSAL_STATUS = {
  PENDING: 'BEKLIYOR', APPROVED: 'ONAYLANDI', REJECTED: 'REDDEDILDI', VOID: 'GECERSIZ', SUPERSEDED: 'YERINE_GECILDI',
} as const;
export const PROPOSAL_ORIGIN = { MANUAL: 'ELLE', CATALOG: 'KAYITLI_TARIHCE', CHECK: 'RESMI_KAYNAK_DENETIMI' } as const;

/** Oran adayında `annualRate`, asgari giderimde `amount` dolu; öteki boştur. */
export type OfficialValueCandidate = Omit<VerifiedRateInput, 'interestType' | 'annualRate'> & {
  kind: OfficialValueKind;
  annualRate: number | null;
  /** TL. */
  amount: number | null;
};

export const rateCandidate = ({ interestType, ...rate }: VerifiedRateInput): OfficialValueCandidate =>
  ({ ...rate, kind: interestType as VerifiedRateType, amount: null });

/** Doğrulanmış kayıtlı tarihçenin asgari giderim satırları. */
export const minimumRecoveryCandidates = (observations: RateObservations = REPOSITORY_OBSERVATIONS): OfficialValueCandidate[] =>
  verifiedRateCatalog(InterestTypeCode.TTK_1530, observations).map(({ interestType: _type, ...row }, i) => ({
    ...row, kind: MINIMUM_RECOVERY_KIND, annualRate: null, amount: observations.ttk1530[i].minimumRecovery,
  }));

/** Elle giriş reddi; ileti kullanıcıya aynen gösterilir. */
export class RateCandidateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateCandidateError';
  }
}

export interface ManualRateEntry {
  kind: OfficialValueKind;
  year: number;
  /** Kanuni faiz ve avansta 1: ilk yarı, 2: ikinci yarı. TTK m.1530 değerleri yıllıktır. */
  half?: 1 | 2;
  /** 31 Aralık (önceki yıl) günkü TCMB oranı, yüzde: kanuni faizde reeskont, avansta avans oranı. */
  decemberPercent?: number;
  /** 30 Haziran günkü TCMB oranı, yüzde; yalnız ikinci yarı için. */
  junePercent?: number;
  /** TTK m.1530 tebliğindeki oran, yüzde. */
  percent?: number;
  /** TTK m.1530 tebliğindeki asgari giderim tutarı, TL. */
  amount?: number;
  /** Oranın resmî kaynakta görüldüğü gün (ISO). */
  seenOn: string;
  sourceUrl: string;
  gazetteDate?: string;
  gazetteNumber?: string;
}

const need: (ok: unknown, message: string) => asserts ok = (ok, message) => { if (!ok) throw new RateCandidateError(message); };
const isDay = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const twoDecimals = (value: number): boolean => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
const isPercent = (value: unknown): value is number => typeof value === 'number' && value > 0 && value < 100 && twoDecimals(value);

/**
 * Elle girilen resmî gözlemden aday. `stored`: aynı türün hesaba giren satırları (ikinci yarı, kayıtlı ilk yarıyla çelişemez).
 *
 * <remarks>Çağrıldığı yer: RateProposalService.prepareManual().</remarks>
 */
export function manualCandidate(entry: ManualRateEntry, today: string, stored: readonly StoredRateRow[]): OfficialValueCandidate {
  const { kind, year } = entry;
  need(OFFICIAL_VALUE_KINDS.includes(kind), 'Bu türün resmî oranı buradan girilemez.');
  need(Number.isInteger(year) && year >= 2005 && year <= Number(today.slice(0, 4)) + 1, 'Yıl geçersiz.');
  need(isDay(entry.seenOn) && entry.seenOn <= today, 'Oranın resmî kaynakta görüldüğü gün gerekir ve bugünden ileri olamaz.');
  const gazette = !!entry.gazetteDate || !!entry.gazetteNumber;
  need(!gazette || (isDay(entry.gazetteDate) && entry.gazetteDate <= today && /\d/.test(entry.gazetteNumber ?? '')), 'Resmî Gazete tarihi ve sayısı birlikte ve geçerli girilmelidir.');
  const gazetteFields = gazette ? { gazetteDate: entry.gazetteDate, gazetteNumber: entry.gazetteNumber!.trim() } : {};

  if (kind === InterestTypeCode.TTK_1530 || kind === MINIMUM_RECOVERY_KIND) {
    need(gazette, 'TTK m.1530 değerleri yalnız yayımlanmış tebliğden girilir: Resmî Gazete tarihi ve sayısı gerekir.');
    need(entry.gazetteDate! >= `${year - 1}-12-01`, `${year} yılının tebliği bu tarihte yayımlanmış olamaz; Resmî Gazete tarihini denetleyin.`);
    const amount = kind === MINIMUM_RECOVERY_KIND;
    if (amount) need(typeof entry.amount === 'number' && entry.amount > 0 && entry.amount < 1e9 && twoDecimals(entry.amount), 'Asgari giderim tutarını TL olarak yazın.');
    else need(isPercent(entry.percent), 'Tebliğdeki oranı yüzde olarak yazın (en çok iki ondalık).');
    return {
      kind, validFrom: `${year}-01-01`, validTo: `${year}-12-31`,
      annualRate: amount ? null : Math.round(entry.percent! * 100) / 10_000, amount: amount ? entry.amount! : null,
      source: RateSourceType.RESMI_GAZETE, sourceRef: `TTK m.1530/7 tebliği, RG ${trDay(entry.gazetteDate!)} sayı ${entry.gazetteNumber!.trim()}`,
      sourceUrl: entry.sourceUrl, ...gazetteFields, verifiedAt: entry.seenOn,
      verificationMethod: RATE_VERIFICATION_METHOD.OFFICIAL_PAGE, calculationMethod: RATE_CALCULATION_METHOD.PUBLISHED,
    };
  }

  const interestType: Derived3095Type = kind;
  const second = entry.half === 2;
  need(second || entry.half === 1, 'Dönemi seçin: yılın ilk ya da ikinci yarısı.');
  need(interestType !== InterestTypeCode.LEGAL_3095 || `${year}-12-31` >= LEGAL_RULE_START && (year > 2026 || second),
    `Kanuni faiz ${trDay(LEGAL_RULE_START)} gününden önce TCMB oranına bağlı değildi; o dönemin satırları kayıtlı tarihçeden hazırlanır.`);
  const [december, june] = [`${year - 1}-12-31`, `${year}-06-30`];
  need(isPercent(entry.decemberPercent), `${trDay(december)} günkü TCMB oranını yüzde olarak yazın (en çok iki ondalık).`);
  need(!second || isPercent(entry.junePercent), `${trDay(june)} günkü TCMB oranını yüzde olarak yazın (en çok iki ondalık).`);
  const basis = second ? june : december;
  need(entry.seenOn >= basis, `Bu dönemin oranı ${trDay(basis)} gününde belli olur; daha önce görülen değerle aday hazırlanamaz.`);

  const change = (from: string, percent: number) => ({ from, reeskont: percent, avans: percent });
  const history = { observedThrough: basis, changes: [change(december, entry.decemberPercent!), ...(second ? [change(june, entry.junePercent!)] : [])] };
  const rows = derive3095RateRows(interestType, history).flatMap(splitHalfYears).map((row) => derivedVerifiedRate(interestType, row, history, entry.seenOn, RATE_VERIFICATION_METHOD.DERIVED));
  const row = rows.find((item) => item.validTo === (second ? `${year}-12-31` : june));
  need(row, 'Bu dönem için oran türetilemedi.');
  if (second) {
    const first = rateRowOn(june, stored);
    const expected = rows.find((item) => item.validTo === june);
    need(!first || !expected || first.annualRate === expected.annualRate,
      `Yazdığınız ${trDay(december)} oranı, ${year} yılının kayıtlı ilk yarı oranıyla uyuşmuyor. Önce ilk yarıyı düzeltin ya da değeri denetleyin.`);
  }
  return rateCandidate({ ...row, sourceUrl: entry.sourceUrl, ...gazetteFields });
}
