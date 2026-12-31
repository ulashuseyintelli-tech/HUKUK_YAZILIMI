/**
 * Doğrulanmış oran kataloğu: `rate_schedule`a yazılabilecek bütün satırlar, kaynağıyla. Oran değeri burada elle YAZILMAZ:
 *  - avans (3095 m.2/2) ve 31.07.2026 sonrası kanuni faiz TCMB gözlemlerinden türetilir;
 *  - 31.07.2026 öncesi kanuni faiz ve TTK m.1530/7 kendi kaynaklı tablolarından gelir.
 * Dayanak günü (31 Aralık / 30 Haziran) görülmemiş dönem katalogda YOKTUR.
 *
 * Katalog yalnız ADAY kaynağıdır; satır, mali yetki sahibi onaylayınca yazılır (rate-proposal.service.ts).
 *
 * <remarks>Çağrıldığı yerler: RateProposalService (kayıtlı tarihçeden aday); scripts/seed-interest-rates.ts; RateSyncService.</remarks>
 */
import { InterestTypeCode } from '../types/domain.types';
import { RateSourceType } from './rate-entry.entity';
import type { VerifiedRateInput } from '../rate-schedule.service';
import { derive3095RateRows, LEGAL_RULE_START, type DerivedRateRow, type TcmbRateHistory } from './derive-3095-rates';
import { LEGAL_3095_RATE_TABLE } from './legal-3095-rate-table';
import { TCMB_REESKONT_AVANS_HISTORY, TCMB_REESKONT_AVANS_PAGE, TCMB_REESKONT_AVANS_VERIFIED_AT } from './tcmb-reeskont-avans';
import { TTK_1530_RATE_TABLE, TTK_1530_VERIFIED_AT, type Ttk1530YearRate } from './ttk-1530-rate-table';

export const RATE_VERIFICATION_METHOD = {
  /** Oran resmî sayfada ya da Resmî Gazete'de yazılı görüldü. */
  OFFICIAL_PAGE: 'RESMI_SAYFADA_GORULDU',
  /** Resmî gözlemden 3095 sayılı Kanun'un dönem kuralıyla hesaplandı. */
  DERIVED: 'TCMB_GOZLEMINDEN_TURETILDI',
  /** TCMB veri servisinin yanıtından dönem kuralıyla hesaplandı. */
  EVDS: 'TCMB_VERI_SERVISINDEN_TURETILDI',
  /** TCMB sayfasının otomatik okumasından dönem kuralıyla hesaplandı. */
  PAGE_CHECK: 'TCMB_SAYFA_OKUMASINDAN_TURETILDI',
  /** Resmî sayfadaki ilan otomatik okundu. */
  PAGE_READ: 'RESMI_SAYFA_OTOMATIK_OKUNDU',
} as const;

/** Satırdaki değerin resmî kaynaktan nasıl elde edildiği. */
export const RATE_CALCULATION_METHOD = {
  PUBLISHED: 'ILAN_EDILEN_DEGER',
  AVANS_PERIOD: 'AVANS_DONEM_KURALI',
  REESKONT_80: 'REESKONT_YUZDE_80',
} as const;

export type VerifiedRateType = InterestTypeCode.LEGAL_3095 | InterestTypeCode.COMMERCIAL_AVANS_3095_2_2 | InterestTypeCode.TTK_1530;
export type Derived3095Type = Exclude<VerifiedRateType, InterestTypeCode.TTK_1530>;

export const trDay = (iso: string): string => iso.split('-').reverse().join('.');

/** Türetilmiş dönemi kaynağıyla yazılabilir satıra çevirir. */
export function derivedVerifiedRate(
  interestType: Derived3095Type, row: DerivedRateRow, history: TcmbRateHistory, verifiedAt: string, verificationMethod: string,
): VerifiedRateInput {
  const change = history.changes.filter((c) => c.from <= row.basisDate).pop();
  const legal = interestType === InterestTypeCode.LEGAL_3095;
  return {
    interestType,
    validFrom: row.validFrom,
    validTo: row.validTo,
    annualRate: row.annualRate,
    source: RateSourceType.TCMB,
    sourceRef: legal
      ? `TCMB ${trDay(row.basisDate)} reeskont oranının yüzde sekseni (3095 s.K. m.1, 7589 s.K. m.10)`
      : `TCMB ${trDay(row.basisDate)} avans oranı (3095 s.K. m.2/2)`,
    sourceUrl: TCMB_REESKONT_AVANS_PAGE,
    ...(change?.gazette ? { gazetteDate: change.gazette[0], gazetteNumber: change.gazette[1] } : {}),
    verifiedAt,
    verificationMethod,
    calculationMethod: legal ? RATE_CALCULATION_METHOD.REESKONT_80 : RATE_CALCULATION_METHOD.AVANS_PERIOD,
  };
}

export interface RateObservations {
  history: TcmbRateHistory;
  historyVerifiedAt: string;
  ttk1530: readonly Ttk1530YearRate[];
  ttk1530VerifiedAt: string;
}

export const REPOSITORY_OBSERVATIONS: RateObservations = {
  history: TCMB_REESKONT_AVANS_HISTORY,
  historyVerifiedAt: TCMB_REESKONT_AVANS_VERIFIED_AT,
  ttk1530: TTK_1530_RATE_TABLE,
  ttk1530VerifiedAt: TTK_1530_VERIFIED_AT,
};

export function verifiedRateCatalog(
  interestType: VerifiedRateType, observations: RateObservations = REPOSITORY_OBSERVATIONS,
): VerifiedRateInput[] {
  if (interestType === InterestTypeCode.TTK_1530) {
    return observations.ttk1530.map((row) => ({
      interestType,
      validFrom: `${row.year}-01-01`,
      validTo: `${row.year}-12-31`,
      annualRate: Math.round(row.percent * 100) / 10_000,
      source: RateSourceType.RESMI_GAZETE,
      sourceRef: `TTK m.1530/7 tebliği, RG ${trDay(row.gazette[0])} sayı ${row.gazette[1]}`,
      sourceUrl: row.url,
      gazetteDate: row.gazette[0],
      gazetteNumber: row.gazette[1],
      verifiedAt: observations.ttk1530VerifiedAt,
      verificationMethod: RATE_VERIFICATION_METHOD.OFFICIAL_PAGE,
      calculationMethod: RATE_CALCULATION_METHOD.PUBLISHED,
    }));
  }
  const derived = derive3095RateRows(interestType, observations.history)
    .map((row) => derivedVerifiedRate(interestType, row, observations.history, observations.historyVerifiedAt, RATE_VERIFICATION_METHOD.DERIVED));
  if (interestType !== InterestTypeCode.LEGAL_3095) return derived;
  const fixed = LEGAL_3095_RATE_TABLE
    .filter((row) => row.validFrom < LEGAL_RULE_START && row.verification !== 'UNVERIFIED')
    .map((row): VerifiedRateInput => ({
      interestType,
      validFrom: row.validFrom,
      validTo: row.validTo,
      annualRate: row.annualRate,
      source: RateSourceType.RESMI_GAZETE,
      sourceRef: row.sourceRef,
      sourceUrl: row.evidence[row.evidence.length - 1].url,
      gazetteDate: row.gazette[0],
      gazetteNumber: row.gazette[1],
      verifiedAt: row.evidence[row.evidence.length - 1].retrievedAtUtc.slice(0, 10),
      verificationMethod: RATE_VERIFICATION_METHOD.OFFICIAL_PAGE,
      calculationMethod: RATE_CALCULATION_METHOD.PUBLISHED,
    }));
  return [...fixed, ...derived];
}
