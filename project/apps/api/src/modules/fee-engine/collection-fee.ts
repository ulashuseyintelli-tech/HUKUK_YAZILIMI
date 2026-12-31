/**
 * Tahsil harcı oranları — 492 sayılı Harçlar Kanunu (1) sayılı tarife B/I-3. 2025 (Seri No 96) ve 2026 (Seri No 98) genel
 * tebliğlerinde aynıdır: https://www.resmigazete.gov.tr/eskiler/2025/12/20251231M5-28.pdf (okuma 31.12.2026).
 */
export const COLLECTION_FEE_RATES = [
  { oran: 0, label: '0' },
  { oran: 0.0227, label: '2,27' },
  { oran: 0.0455, label: '4,55' },
  { oran: 0.091, label: '9,10' },
  { oran: 0.1138, label: '11,38' },
] as const;

/** Hacizden önce ödenen paradan alınan oran. */
const BEFORE_SEIZURE_RATE = 0.0455;

export interface CollectionFeeEstimate {
  oran: number;
  /** Peşin harç düşülmeden. */
  tutar: number;
  /** m.29: peşin harç asıl harca mahsup edildikten sonra kalan. */
  pesinHarcDusulmus: number;
}

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Hacizden önce ödeme hâlinde tahsil harcı tahmini. Matrah takip miktarıdır: takipten sonra işleyen faiz girmez (m.20); icra
 * masrafı ve vekâlet ücretini matraha ekleyen bir hüküm bulunamadığı için onlar da girmez.
 *
 * <remarks>Çağrıldığı yerler: FeeEngineService.previewCalculation(), FeeEngineService.enforcementCosts()</remarks>
 */
export function collectionFeeEstimate(takipMiktari: number, pesinHarc: number): CollectionFeeEstimate {
  const tutar = round2(takipMiktari * BEFORE_SEIZURE_RATE);
  return { oran: BEFORE_SEIZURE_RATE, tutar, pesinHarcDusulmus: Math.max(round2(tutar - pesinHarc), 0) };
}
