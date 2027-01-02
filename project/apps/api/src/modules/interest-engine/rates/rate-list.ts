/**
 * Salt okunur oran listesi (saf): kayıtlı satırlar + geçmiş → ekranın gösterdiği dönem, kaynak ve uyarılar.
 * Hangi satırın hesaba girdiği hesabın kendi kuralıyla (rate-selection.ts) belirlenir.
 *
 * <remarks>Çağrıldığı yer: RateListController.</remarks>
 */
import { InterestTypeCode } from '../types/domain.types';
import { INTEREST_TYPE_NAMES, isUnsupportedDepositRate, missingRateAdvice } from './interest-rate-unavailable';
import type { StoredRateRow } from './rate-schedule-reader';
import { addIsoDays, isUsableRateRow, RATE_STATUS, rateRowOn, uncoveredPeriods } from './rate-selection';
import { newYearRateNote } from './derive-3095-rates';
import { RATE_VERIFICATION_METHOD, trDay, verifiedRateCatalog, type VerifiedRateType } from './verified-rate-catalog';

/** Büronun tablosunda hiç satır olmasa da gösterilen türler: eksikliği görünür olmalı. */
const ALWAYS_LISTED: readonly VerifiedRateType[] = [InterestTypeCode.LEGAL_3095, InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.TTK_1530];
/** Son satırın bitişine bu kadar gün kala yeni dönem hatırlatılır. */
const NEXT_PERIOD_NOTICE_DAYS = 45;

const METHOD_NAMES: Readonly<Record<string, string>> = {
  [RATE_VERIFICATION_METHOD.OFFICIAL_PAGE]: 'Resmî sayfada görüldü',
  [RATE_VERIFICATION_METHOD.DERIVED]: 'TCMB oranından kanundaki dönem kuralıyla hesaplandı',
  [RATE_VERIFICATION_METHOD.EVDS]: 'TCMB veri servisinden kanundaki dönem kuralıyla hesaplandı',
  [RATE_VERIFICATION_METHOD.PAGE_CHECK]: 'TCMB sayfası otomatik okundu, kanundaki dönem kuralıyla hesaplandı',
  [RATE_VERIFICATION_METHOD.PAGE_READ]: 'Resmî sayfadaki ilan otomatik okundu',
};

/** Listenin hesap satırına eklediği onay ve sürüm bilgisi. */
export interface RateListInputRow extends StoredRateRow {
  calculationMethod: string | null;
  sourceDocumentId: string | null;
  /** Onaylayanın adı soyadı; onay kaydı yoksa null. */
  approvedBy: string | null;
  approvedAt: string | null;
  previousRateId: string | null;
  changeReason: string | null;
}

export type RateListStatus =
  /** Hesapta kullanılır. */
  | 'KULLANILIR'
  /** Bitiş tarihi, resmî kaynak doğrulaması ya da onayı yok; hesaba girmez. */
  | 'DOGRULANMAMIS'
  /** Yerine doğrulanmış satır yazıldı; hesaba girmez. */
  | 'YERINE_GECILDI';

export interface RateListRow {
  id: string;
  validFrom: string;
  validTo: string | null;
  annualRate: number;
  status: RateListStatus;
  /** Bugün geçerli satır mı? */
  current: boolean;
  source: string | null;
  sourceUrl: string | null;
  gazetteDate: string | null;
  gazetteNumber: string | null;
  verifiedAt: string | null;
  verificationMethod: string | null;
  /** Değerin nasıl bulunduğu (kod; metni ekranda). */
  calculationMethod: string | null;
  sourceDocumentId: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  /** Kaydın yazıldığı an. */
  recordedAt: string;
  /** Yerine geçtiği satır; aynı listede durur. */
  previousRateId: string | null;
  changeReason: string | null;
}

export interface RateHistoryRow {
  at: string;
  action: 'EKLENDI' | 'YERINE_GECILDI';
  validFrom: string;
  validTo: string | null;
  annualRate: number;
  reason: string | null;
}

export interface RateListType {
  interestType: string;
  name: string;
  rows: RateListRow[];
  /** Hesapta kullanılan ilk satırın başlangıcı; öncesini içeren faiz hesaplanmaz. Kullanılan satır yoksa null. */
  startsOn: string | null;
  /** Eksik dönem, süresi dolan oran ve hesaba girmeyen satır uyarıları. */
  warnings: string[];
  history: RateHistoryRow[];
}

export function buildRateList(stored: readonly RateListInputRow[], history: ReadonlyArray<RateHistoryRow & { interestType: string }>, today: string): RateListType[] {
  const types = [...new Set<string>([...ALWAYS_LISTED, ...stored.map((row) => row.interestType)])];
  return types.map((interestType) => {
    const rows = stored.filter((row) => row.interestType === interestType);
    const usable = rows.filter(isUsableRateRow);
    const current = rateRowOn(today, usable);
    return {
      interestType,
      name: INTEREST_TYPE_NAMES[interestType as InterestTypeCode] ?? 'tanımsız faiz türü',
      rows: [...rows].sort((a, b) => b.validFrom.localeCompare(a.validFrom)).map((row): RateListRow => ({
        id: row.id,
        validFrom: row.validFrom,
        validTo: row.validTo,
        annualRate: row.annualRate,
        status: row.status === RATE_STATUS.SUPERSEDED ? 'YERINE_GECILDI' : isUsableRateRow(row) ? 'KULLANILIR' : 'DOGRULANMAMIS',
        current: row === current,
        source: row.sourceRef,
        sourceUrl: row.sourceUrl,
        gazetteDate: row.gazetteDate,
        gazetteNumber: row.gazetteNumber,
        verifiedAt: row.verifiedAt,
        verificationMethod: row.verificationMethod ? METHOD_NAMES[row.verificationMethod] ?? 'Diğer' : null,
        calculationMethod: row.calculationMethod,
        sourceDocumentId: row.sourceDocumentId,
        approvedBy: row.approvedBy,
        approvedAt: row.approvedAt,
        recordedAt: row.createdAt,
        previousRateId: row.previousRateId,
        changeReason: row.changeReason,
      })),
      startsOn: usable.reduce<string | null>((first, row) => (first && first <= row.validFrom ? first : row.validFrom), null),
      warnings: warningsOf(interestType, rows, usable, current, today),
      history: history.filter((entry) => entry.interestType === interestType).map(({ interestType: _type, ...entry }) => entry),
    };
  });
}

/** Son satır 31 Aralık'ta bitiyorsa yeni yılın satırının nasıl geleceği (yalnız TCMB oranından türetilen türler). */
const newYearNote = (interestType: string, lastDay: string): string =>
  interestType !== InterestTypeCode.TTK_1530 && lastDay.endsWith('-12-31') ? ` ${newYearRateNote(Number(lastDay.slice(0, 4)) + 1)}` : '';

function warningsOf(interestType: string, rows: StoredRateRow[], usable: StoredRateRow[], current: StoredRateRow | null, today: string): string[] {
  const warnings: string[] = [];
  const started = usable.filter((row) => row.validFrom <= today);
  if (!current && isUnsupportedDepositRate(interestType)) {
    warnings.push(missingRateAdvice(interestType));
  } else if (!current) {
    const last = started[started.length - 1];
    warnings.push(`Bugün geçerli, onaylı oran yok${last ? `; son oran ${trDay(last.validTo!)} gününde bitti` : ''}. Bu türde faiz hesaplanmaz, faize dayanan belge üretilmez.${last ? newYearNote(interestType, last.validTo!) : ''}`);
  } else if (current.validTo! <= addIsoDays(today, NEXT_PERIOD_NOTICE_DAYS) && !rateRowOn(addIsoDays(current.validTo!, 1), usable)) {
    warnings.push(`Oran ${trDay(current.validTo!)} gününde bitiyor. Yeni dönemin resmî oranı onaylanmazsa ertesi günden sonrası için faiz hesaplanmaz.${newYearNote(interestType, current.validTo!)}`);
  }
  if (started.length > 0) {
    // Oranı doğrulanmış ama bu büroya hiç yazılmamış eski dönem de eksiktir
    const official = ALWAYS_LISTED.find((type) => type === interestType);
    const first = [started[0].validFrom, ...(official ? [verifiedRateCatalog(official)[0].validFrom] : [])].sort()[0];
    for (const gap of uncoveredPeriods(first, addIsoDays(today, 1), usable)) {
      if (gap.to === today) continue; // yukarıda söylendi
      warnings.push(`Eksik dönem: ${trDay(gap.from)} – ${trDay(gap.to)}. Bu günleri içeren faiz hesabı yapılmaz.`);
    }
  }
  const unverified = rows.filter((row) => row.status !== RATE_STATUS.SUPERSEDED && !isUsableRateRow(row)).length;
  if (unverified > 0) warnings.push(`${unverified} satırın bitiş tarihi, resmî kaynak doğrulaması ya da onayı yok; bu satırlar hesaba girmez.`);
  return warnings;
}
