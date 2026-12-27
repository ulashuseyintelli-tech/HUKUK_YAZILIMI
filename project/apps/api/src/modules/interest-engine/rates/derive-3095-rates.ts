/**
 * 3095 sayılı Kanun'un dönem kurallarına göre oran satırı türeten TEK saf işlev.
 *
 * Kural (md. 1, 7589 sayılı Kanun md. 10 ile değişik; md. 2/2): bir takvim yılında önceki yılın 31 Aralık günkü TCMB oranı
 * geçerlidir. 30 Haziran günkü oran ondan beş puan veya daha çok farklıysa yılın ikinci yarısında o oran geçerli olur.
 * TCMB'nin yıl içindeki her değişikliği dönemi BÖLMEZ.
 *  - COMMERCIAL_AVANS_3095_2_2: avans oranı.
 *  - LEGAL_3095: reeskont oranının yüzde sekseni; yalnız 31.07.2026'dan (7589'un yayımı) sonrası. Önceki dönem Cumhurbaşkanı
 *    kararıyla sabittir (`LEGAL_3095_RATE_TABLE`) ve buradan TÜRETİLMEZ.
 *
 * Kaynağın görüldüğü günden sonrası için satır üretilmez: dayanak günü (31 Aralık / 30 Haziran) görülmemişse o dönem çıktıda
 * yoktur ve motor "oran yok" der. 31 Aralık oranı ocak başında geriye dönük düzeltilebildiği için yeni yılın satırı, kaynak
 * `newYearRateSettledOn` gününe kadar görülmeden de üretilmez. Veritabanı okumaz, yazmaz; yayımlanmış satırı değiştirmez.
 *
 * Hukuki okuma avukat teyidi yerine geçmez (tam 5,00 puan farkın "beş puan veya daha çok" sayılması dahil).
 *
 * <remarks>Çağrıldığı yerler: RateSyncService (TCMB eşitlemesi); verified-rate-catalog.ts → oran yükleme betiği.</remarks>
 */
import { InterestTypeCode } from '../types/domain.types';
import { LEGAL_RATE_REESKONT_FACTOR } from './legal-3095-rate-table';

/** TCMB'nin bir değişikliği; oranlar YÜZDE, `from` yürürlük günü. */
export interface TcmbRateChange {
  from: string;
  reeskont: number;
  avans: number;
  /** Tebliğin Resmî Gazete günü (ISO) ve sayısı. */
  gazette?: readonly [date: string, number: string];
}

export interface TcmbRateHistory {
  /** Kaynağın görüldüğü son gün (dahil). Bu günden sonrası bilinmiyor. */
  observedThrough: string;
  /** Yürürlük gününe göre artan sırada. */
  changes: readonly TcmbRateChange[];
}

export interface DerivedRateRow {
  validFrom: string;
  /** Dahil. */
  validTo: string;
  /** Kesir: 0.31 = yıllık %31. */
  annualRate: number;
  /** Oranın alındığı gün. */
  basisDate: string;
}

/** 7589 s.K. yayımı: kanuni faiz bu günden itibaren reeskont oranına bağlıdır. */
export const LEGAL_RULE_START = '2026-07-31';
const HALF_YEAR_THRESHOLD_POINTS = 5;

/**
 * Kaynağın görülmesi gereken en erken gün; bundan önce o yılın satırı yazılmaz ve hesap durur. 31.12.2021 oranı 03.01.2022
 * günlü Resmî Gazete (sayı 31708) düzeltmesiyle geriye dönük değişmişti. Kanunda böyle bir süre YOKTUR: 10 Ocak, owner
 * kararına kadar seçilmiş temkinli sınırdır.
 */
export const newYearRateSettledOn = (year: number): string => `${year}-01-10`;
/** Aynı kuralın kullanıcıya görünen açıklaması. */
export const newYearRateNote = (year: number): string =>
  `31 Aralık oranı ocak başında geriye dönük düzeltilebildiğinden, kaynak ${newYearRateSettledOn(year).split('-').reverse().join('.')} gününe kadar görülmeden yeni yılın satırı yazılmaz.`;

export function derive3095RateRows(
  interestType: InterestTypeCode.LEGAL_3095 | InterestTypeCode.COMMERCIAL_AVANS_3095_2_2,
  history: TcmbRateHistory,
): DerivedRateRow[] {
  const field = interestType === InterestTypeCode.LEGAL_3095 ? 'reeskont' : 'avans';
  const factor = interestType === InterestTypeCode.LEGAL_3095 ? LEGAL_RATE_REESKONT_FACTOR : 1;
  const firstDay = interestType === InterestTypeCode.LEGAL_3095 ? LEGAL_RULE_START : '0000-01-01';

  /** O gün yürürlükteki oran (baz puan); gün görülmemişse ya da tablo başlamamışsa null. */
  const onDay = (day: string): number | null => {
    if (day > history.observedThrough) return null;
    const change = history.changes.filter((c) => c.from <= day).pop();
    return change ? Math.round(change[field] * 100) : null;
  };
  const row = (validFrom: string, validTo: string, basisPoints: number, basisDate: string): DerivedRateRow => ({
    validFrom: validFrom < firstDay ? firstDay : validFrom,
    validTo,
    annualRate: Math.round(basisPoints * factor * 100) / 1_000_000,
    basisDate,
  });

  const rows: DerivedRateRow[] = [];
  const firstYear = Number(history.changes[0]?.from.slice(0, 4)) + 1;
  const lastYear = Number(history.observedThrough.slice(0, 4)) + 1;
  for (let year = firstYear; year <= lastYear; year += 1) {
    const december = `${year - 1}-12-31`;
    const base = history.observedThrough < newYearRateSettledOn(year) ? null : onDay(december);
    if (base == null) continue;
    const june = `${year}-06-30`;
    const midYear = onDay(june);
    if (midYear != null && Math.abs(midYear - base) < HALF_YEAR_THRESHOLD_POINTS * 100) {
      rows.push(row(`${year}-01-01`, `${year}-12-31`, base, december));
      continue;
    }
    rows.push(row(`${year}-01-01`, june, base, december));
    if (midYear != null) rows.push(row(`${year}-07-01`, `${year}-12-31`, midYear, june));
  }
  return rows.filter((r) => r.validTo >= r.validFrom && r.validTo >= firstDay);
}
