/**
 * Interest Engine Shared Types
 * 
 * TEK KAYNAK: Tüm faiz türü tanımları buradan import edilmeli
 */

// ═══════════════════════════════════════════════════════════════════════════
// INTEREST TYPE CODE - Faiz Türü Kodu
// ═══════════════════════════════════════════════════════════════════════════

export enum InterestTypeCode {
  // ─────────────────────────────────────────────────────────────────────────
  // YASAL FAİZ (3095 sayılı Kanun m.1)
  // Not: dönemsel oran rate_schedule'dan okunur (7589 sonrası: önceki yıl sonu reeskont oranının %80'i)
  // ─────────────────────────────────────────────────────────────────────────
  LEGAL_3095 = 'LEGAL_3095',

  // ─────────────────────────────────────────────────────────────────────────
  // TİCARİ TEMERRÜT FAİZİ (3095 sayılı Kanun m.2/2)
  // Not: TCMB avans oranına bağlı, sık değişir
  // ─────────────────────────────────────────────────────────────────────────
  COMMERCIAL_AVANS_3095_2_2 = 'COMMERCIAL_AVANS_3095_2_2',
  COMMERCIAL_FIXED = 'COMMERCIAL_FIXED',

  // ─────────────────────────────────────────────────────────────────────────
  // DİĞER FAİZ TÜRLERİ
  // ─────────────────────────────────────────────────────────────────────────
  TTK_1530 = 'TTK_1530',
  CONTRACTUAL = 'CONTRACTUAL',

  // ─────────────────────────────────────────────────────────────────────────
  // MEVDUAT FAİZLERİ (3095 m.2/3 - Döviz alacakları için)
  // ─────────────────────────────────────────────────────────────────────────
  MEVDUAT_TL_BANKALARCA = 'MEVDUAT_TL_BANKALARCA',
  MEVDUAT_USD_BANKALARCA = 'MEVDUAT_USD_BANKALARCA',
  MEVDUAT_EUR_BANKALARCA = 'MEVDUAT_EUR_BANKALARCA',
  MEVDUAT_TL_KAMU = 'MEVDUAT_TL_KAMU',
  MEVDUAT_USD_KAMU = 'MEVDUAT_USD_KAMU',
  MEVDUAT_EUR_KAMU = 'MEVDUAT_EUR_KAMU',
}

// ═══════════════════════════════════════════════════════════════════════════
// INTEREST TYPE LABELS - Türkçe Etiketler
// ═══════════════════════════════════════════════════════════════════════════

export const InterestTypeLabels: Record<InterestTypeCode, string> = {
  [InterestTypeCode.LEGAL_3095]: 'Yasal Faiz (değişen oran)',
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'Ticari Temerrüt (TCMB Avans)',
  [InterestTypeCode.COMMERCIAL_FIXED]: 'Ticari Sabit Oran',
  [InterestTypeCode.TTK_1530]: 'TTK 1530 Geç Ödeme Faizi',
  [InterestTypeCode.CONTRACTUAL]: 'Sözleşmesel (Akdi) Faiz',
  [InterestTypeCode.MEVDUAT_TL_BANKALARCA]: 'Mevduat TL (Bankalar)',
  [InterestTypeCode.MEVDUAT_USD_BANKALARCA]: 'Mevduat USD (Bankalar)',
  [InterestTypeCode.MEVDUAT_EUR_BANKALARCA]: 'Mevduat EUR (Bankalar)',
  [InterestTypeCode.MEVDUAT_TL_KAMU]: 'Mevduat TL (Kamu)',
  [InterestTypeCode.MEVDUAT_USD_KAMU]: 'Mevduat USD (Kamu)',
  [InterestTypeCode.MEVDUAT_EUR_KAMU]: 'Mevduat EUR (Kamu)',
};

// ═══════════════════════════════════════════════════════════════════════════
// INTEREST TYPE SHORT LABELS - Kısa Etiketler (UI Badge için)
// ═══════════════════════════════════════════════════════════════════════════

export const InterestTypeShortLabels: Record<InterestTypeCode, string> = {
  [InterestTypeCode.LEGAL_3095]: 'Yasal',
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'Ticari',
  [InterestTypeCode.COMMERCIAL_FIXED]: 'Sabit',
  [InterestTypeCode.TTK_1530]: 'TTK 1530',
  [InterestTypeCode.CONTRACTUAL]: 'Akdi',
  [InterestTypeCode.MEVDUAT_TL_BANKALARCA]: 'Mevduat TL',
  [InterestTypeCode.MEVDUAT_USD_BANKALARCA]: 'Mevduat USD',
  [InterestTypeCode.MEVDUAT_EUR_BANKALARCA]: 'Mevduat EUR',
  [InterestTypeCode.MEVDUAT_TL_KAMU]: 'Kamu TL',
  [InterestTypeCode.MEVDUAT_USD_KAMU]: 'Kamu USD',
  [InterestTypeCode.MEVDUAT_EUR_KAMU]: 'Kamu EUR',
};

// ═══════════════════════════════════════════════════════════════════════════
// RATE SOURCE TYPE - Oran Kaynağı
// ═══════════════════════════════════════════════════════════════════════════

export enum RateSourceType {
  TCMB = 'TCMB',
  RESMI_GAZETE = 'RESMI_GAZETE',
  CONTRACT = 'CONTRACT',
  INFERRED = 'INFERRED',
}

// ═══════════════════════════════════════════════════════════════════════════
// CURRENCY - Para Birimi
// ═══════════════════════════════════════════════════════════════════════════

// Currency ve CurrencyLabels money.ts'den import edilmeli
// Burada sadece interest-engine'e özgü genişletilmiş currency tipi tanımlıyoruz
export type InterestCurrency = 'TRY' | 'USD' | 'EUR' | 'GBP' | 'CHF';

export const InterestCurrencyLabels: Record<InterestCurrency, string> = {
  TRY: 'Türk Lirası',
  USD: 'Amerikan Doları',
  EUR: 'Euro',
  GBP: 'İngiliz Sterlini',
  CHF: 'İsviçre Frangı',
};

// ═══════════════════════════════════════════════════════════════════════════
// HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Değişken oranlı faiz türü mü?
 */
export function isVariableRateType(type: InterestTypeCode): boolean {
  return [
    InterestTypeCode.LEGAL_3095,
    InterestTypeCode.COMMERCIAL_AVANS_3095_2_2,
    InterestTypeCode.TTK_1530,
    InterestTypeCode.MEVDUAT_TL_BANKALARCA,
    InterestTypeCode.MEVDUAT_USD_BANKALARCA,
    InterestTypeCode.MEVDUAT_EUR_BANKALARCA,
    InterestTypeCode.MEVDUAT_TL_KAMU,
    InterestTypeCode.MEVDUAT_USD_KAMU,
    InterestTypeCode.MEVDUAT_EUR_KAMU,
  ].includes(type);
}

/**
 * Sabit oran girişi gerektiren faiz türü mü?
 *
 * TEK OTORİTE (E-G2a/Q5): bu predicate fixedRate-zorunlu kuralının yegâne kaynağıdır.
 * Param `InterestTypeCode | string`: hem bu paketin enum'u, hem motor (domain.types) hem
 * web yerel enum'u (aynı string değerleri) cast'siz geçebilsin diye genişletildi. Davranış
 * değişmez — yalnız COMMERCIAL_FIXED ve CONTRACTUAL için true.
 */
export function requiresFixedRate(type: InterestTypeCode | string): boolean {
  return [
    InterestTypeCode.COMMERCIAL_FIXED,
    InterestTypeCode.CONTRACTUAL,
  ].includes(type as InterestTypeCode);
}

// ═══════════════════════════════════════════════════════════════════════════
// BİRİM DÖNÜŞTÜRÜCÜLER — % ↔ 0-1 (E-G2a/Q1: TEK kaynak; ad-hoc /100 yasak)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Ondalık virgülü kaydırır. `percent / 100` kayan noktada 13,7 → 0,13699999999999998 verir ve tam yarım kuruşu eksiltir;
 * sayının yazılı hâli üzerinden kaydırma vermez. Yazılı hâli üstel olan (1e-7) ya da sayı olmayan değer bölmeyle çevrilir.
 */
function shiftDecimal(value: number, places: 2 | -2): number {
  const shifted = Number(`${value}e${places}`);
  return Number.isFinite(shifted) ? shifted : value * 10 ** places;
}

/**
 * Yüzde → ondalık oran. Ondalık çevrim; sessiz yuvarlama YOK.
 *   18 → 0.18 · 13.7 → 0.137 · 999.99 → 9.9999
 * API/persistence girişi yüzdedir; motor (ClaimBucket.fixedRate / segment rate) 0-1 ister.
 */
export function percentToRate(percent: number): number {
  return shiftDecimal(percent, -2);
}

/**
 * Ondalık oran → yüzde. percentToRate'in tam tersi; sessiz yuvarlama YOK.
 *   0.18 → 18 · 0.137 → 13.7 · 9.9999 → 999.99
 */
export function rateToPercent(rate: number): number {
  return shiftDecimal(rate, 2);
}

/**
 * Ticari faiz türü mü?
 */
export function isCommercialType(type: InterestTypeCode): boolean {
  return [
    InterestTypeCode.COMMERCIAL_AVANS_3095_2_2,
    InterestTypeCode.COMMERCIAL_FIXED,
    InterestTypeCode.TTK_1530,
  ].includes(type);
}

/**
 * Döviz mevduat faizi mi?
 */
export function isForeignCurrencyDepositType(type: InterestTypeCode): boolean {
  return [
    InterestTypeCode.MEVDUAT_USD_BANKALARCA,
    InterestTypeCode.MEVDUAT_EUR_BANKALARCA,
    InterestTypeCode.MEVDUAT_USD_KAMU,
    InterestTypeCode.MEVDUAT_EUR_KAMU,
  ].includes(type);
}
