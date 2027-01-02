/**
 * FAİZ TÜRÜ BELİRLEME MOTORU
 * 
 * Faiz türü seçimi şu kurallara göre yapılır:
 * 1. Sözleşmede akdi faiz oranı varsa → AKDI (sabit veya değişen)
 * 2. Akdi oran yoksa + ticari iş → TICARI_DEGISEN (TCMB Avans)
 * 3. Akdi oran yoksa + ticari değil → YASAL
 * 
 * Ticari iş tespiti:
 * - CEK, SENET, FATURA, CARI_HESAP → varsayılan ticari
 * - KIRA, NAFAKA, AIDAT → varsayılan ticari değil
 * - Kullanıcı override edebilir
 * 
 * @see packages/types/src/interest.ts - API InterestTypeCode enum
 * @see ARCHITECTURE.md - Source of Truth Matrix
 */

// ═══════════════════════════════════════════════════════════════════════════
// UI INTEREST TYPE (Web tarafı için kullanıcı dostu isimler)
// ═══════════════════════════════════════════════════════════════════════════

export type InterestTypeCode = 
  | 'YOK'
  | 'YASAL'
  | 'TICARI_DEGISEN'
  | 'TICARI_SABIT'
  | 'AKDI'
  | 'BANKA_TL'
  | 'KAMU_BANKA_TL'
  | 'TTK_1530'
  | 'MEVDUAT_USD_BANKALARCA'
  | 'MEVDUAT_EUR_BANKALARCA'
  | 'MEVDUAT_USD_KAMU'
  | 'MEVDUAT_EUR_KAMU';

// ═══════════════════════════════════════════════════════════════════════════
// API INTEREST TYPE (Backend InterestTypeCode enum değerleri)
// Re-export from shared types for convenience
// ═══════════════════════════════════════════════════════════════════════════

export type ApiInterestTypeCode =
  | 'LEGAL_3095'
  | 'COMMERCIAL_AVANS_3095_2_2'
  | 'TTK_1530'
  | 'CONTRACTUAL'
  | 'MEVDUAT_TL_BANKALARCA'
  | 'MEVDUAT_USD_BANKALARCA'
  | 'MEVDUAT_EUR_BANKALARCA'
  | 'MEVDUAT_TL_KAMU'
  | 'MEVDUAT_USD_KAMU'
  | 'MEVDUAT_EUR_KAMU'
  | 'COMMERCIAL_FIXED';

// ═══════════════════════════════════════════════════════════════════════════
// UI → API MAPPING (Request gönderirken kullan)
// ═══════════════════════════════════════════════════════════════════════════

const UI_TO_API_MAP: Record<InterestTypeCode, ApiInterestTypeCode | null> = {
  'YOK': null,
  'YASAL': 'LEGAL_3095',
  'TICARI_DEGISEN': 'COMMERCIAL_AVANS_3095_2_2',
  'TICARI_SABIT': 'COMMERCIAL_FIXED',
  'AKDI': 'CONTRACTUAL',
  'BANKA_TL': 'MEVDUAT_TL_BANKALARCA',
  'KAMU_BANKA_TL': 'MEVDUAT_TL_KAMU',
  'TTK_1530': 'TTK_1530',
  'MEVDUAT_USD_BANKALARCA': 'MEVDUAT_USD_BANKALARCA',
  'MEVDUAT_EUR_BANKALARCA': 'MEVDUAT_EUR_BANKALARCA',
  'MEVDUAT_USD_KAMU': 'MEVDUAT_USD_KAMU',
  'MEVDUAT_EUR_KAMU': 'MEVDUAT_EUR_KAMU',
};

/**
 * UI faiz türünü API faiz türüne çevir
 * API'ye request gönderirken kullan
 */
export function mapUiToApiInterestType(uiType: InterestTypeCode): ApiInterestTypeCode | null {
  if (!Object.prototype.hasOwnProperty.call(UI_TO_API_MAP, uiType)) {
    throw new Error(`Bilinmeyen faiz türü: ${String(uiType)}`);
  }
  return UI_TO_API_MAP[uiType];
}

export interface UiInterestWriteIntent {
  interestTypeCode: ApiInterestTypeCode | null;
  interestType: 'YASAL' | 'TICARI' | 'SABIT' | null;
  interestRate: number | null;
  interestAccrualStatus: 'NO_INTEREST' | 'UNKNOWN';
  noInterestReason?: string;
}

/** Kalemin faiz seçimi kaydedilemez; iletisi ekranda aynen gösterilir, kalem kaydedilmez. */
export class InterestSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InterestSelectionError';
  }
}

/** Alacak kalemi kaydı TEK faiz türü taşır; farklı "Sonrası" seçimi sessizce düşmesin diye kalem durur (owner talimatı 27.12.2026). */
export const SPLIT_INTEREST_MESSAGE =
  'Takip öncesi ve sonrası için farklı faiz seçildi. Bir alacak kalemi iki farklı faiz türü taşıyamaz, "Sonrası" seçimi düşerdi; kalem bu hâliyle kaydedilmez. "Öncesi" ve "Sonrası" alanlarında ikisini aynı seçin. Faiz yalnız takip tarihinden istenecekse iki alanda da türü seçip faiz başlangıcını "takip tarihi" olarak beyan edin.';

/** Yıllık oranı kullanıcının yazdığı türler. */
export const isUserRateInterestType = (uiType?: string | null): boolean => uiType === 'TICARI_SABIT' || uiType === 'AKDI';

/** `postFilingType` verilmeyen (eski taslak) kalemde tek seçim vardır; "Öncesi" boşken yazılmış "Sonrası" da farklı sayılır. */
export const hasSplitInterestSelection = (uiType?: string | null, postFilingType?: string | null): boolean =>
  Boolean(postFilingType && uiType !== postFilingType);

export function buildUiInterestWriteIntent(
  uiType: InterestTypeCode,
  fixedRate?: number | null,
  noInterestReason?: string,
  postFilingType?: InterestTypeCode,
): UiInterestWriteIntent {
  if (hasSplitInterestSelection(uiType, postFilingType)) throw new InterestSelectionError(SPLIT_INTEREST_MESSAGE);
  const interestTypeCode = mapUiToApiInterestType(uiType);
  if (uiType === 'YOK') {
    const reason = noInterestReason?.trim();
    if (!reason) throw new InterestSelectionError('Faiz yok seçimi için gerekçe zorunludur.');
    return {
      interestTypeCode: null,
      interestType: null,
      interestRate: null,
      interestAccrualStatus: 'NO_INTEREST',
      noInterestReason: reason,
    };
  }

  const fixed = isUserRateInterestType(uiType);
  if (fixed && (typeof fixedRate !== 'number' || !Number.isFinite(fixedRate) || fixedRate <= 0)) {
    throw new InterestSelectionError('Sabit veya akdi faiz için sıfırdan büyük geçerli bir oran girilmelidir.');
  }

  const legacy = uiType === 'YASAL'
    ? 'YASAL'
    : uiType === 'TICARI_DEGISEN'
      ? 'TICARI'
      : uiType === 'TICARI_SABIT'
        ? 'SABIT'
        : null;
  return {
    interestTypeCode,
    interestType: legacy,
    interestRate: fixed ? fixedRate! : null,
    interestAccrualStatus: 'UNKNOWN',
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// API → UI MAPPING (Response alırken kullan)
// ═══════════════════════════════════════════════════════════════════════════

const API_TO_UI_MAP: Record<ApiInterestTypeCode, InterestTypeCode> = {
  'LEGAL_3095': 'YASAL',
  'COMMERCIAL_AVANS_3095_2_2': 'TICARI_DEGISEN',
  'COMMERCIAL_FIXED': 'TICARI_SABIT',
  'TTK_1530': 'TTK_1530',
  'CONTRACTUAL': 'AKDI',
  'MEVDUAT_TL_BANKALARCA': 'BANKA_TL',
  'MEVDUAT_USD_BANKALARCA': 'MEVDUAT_USD_BANKALARCA',
  'MEVDUAT_EUR_BANKALARCA': 'MEVDUAT_EUR_BANKALARCA',
  'MEVDUAT_TL_KAMU': 'KAMU_BANKA_TL',
  'MEVDUAT_USD_KAMU': 'MEVDUAT_USD_KAMU',
  'MEVDUAT_EUR_KAMU': 'MEVDUAT_EUR_KAMU',
};

export function isApiInterestTypeCode(value: string): value is ApiInterestTypeCode {
  return Object.prototype.hasOwnProperty.call(API_TO_UI_MAP, value);
}

/**
 * API faiz türünü UI faiz türüne çevir
 * API'den response alırken kullan
 */
export function mapApiToUiInterestType(apiType: ApiInterestTypeCode | string): InterestTypeCode {
  if (!isApiInterestTypeCode(apiType)) {
    throw new Error(`Bilinmeyen API faiz türü: ${String(apiType)}`);
  }
  return API_TO_UI_MAP[apiType];
}

// ═══════════════════════════════════════════════════════════════════════════
// INTEREST TYPE RESOLVER (Mevcut mantık)
// ═══════════════════════════════════════════════════════════════════════════

export interface InterestTypeInput {
  /** Alacak kalem türü (CEK, SENET, FATURA, KIRA, vb.) */
  kalemTuru: string;
  /** Sözleşmede belirtilen akdi faiz oranı (varsa) */
  contractInterestRate?: number | null;
  /** Ticari iş mi? (kullanıcı override edebilir) */
  isCommercial?: boolean | null;
  /** Belge kaynağı */
  documentSource?: 'ILAM' | 'KAMBIYO' | 'SOZLESME' | 'VEKALETNAME' | null;
}

export interface InterestTypeResult {
  /** Belirlenen faiz türü kodu */
  interestType: InterestTypeCode;
  /** Sabit oran (AKDI veya TICARI_SABIT için) */
  fixedRate?: number;
  /** Açıklama */
  explanation: string;
  /** Ticari iş olarak değerlendirildi mi */
  isCommercial: boolean;
  /** Kullanıcı değiştirebilir mi */
  canOverride: boolean;
  /** Önerilen alternatifler */
  alternatives: { code: InterestTypeCode; label: string; reason: string }[];
}

/**
 * Kalem türüne göre varsayılan ticari iş durumunu belirle
 */
export function getDefaultCommercialStatus(kalemTuru: string): boolean {
  const ticariKalemler = ['CEK', 'SENET', 'FATURA', 'CARI_HESAP', 'KREDI', 'BANKA', 'IPOTEK', 'REHIN'];
  const ticariOlmayanKalemler = ['KIRA', 'NAFAKA', 'AIDAT', 'NAFAKA_BIRIKIMIS', 'NAFAKA_ISLEYECEK'];
  
  if (ticariKalemler.includes(kalemTuru)) return true;
  if (ticariOlmayanKalemler.includes(kalemTuru)) return false;
  
  // Varsayılan: ticari değil (güvenli taraf)
  return false;
}

/**
 * Faiz türünü belirle
 */
export function resolveInterestType(input: InterestTypeInput): InterestTypeResult {
  const { kalemTuru, contractInterestRate, isCommercial: userIsCommercial, documentSource } = input;
  
  // 1. Ticari iş durumunu belirle
  const defaultCommercial = getDefaultCommercialStatus(kalemTuru);
  const isCommercial = userIsCommercial ?? defaultCommercial;
  
  // 2. Kambiyo senetlerinde avans önerilir; seçimi avukat değiştirebilir (3095 s.K. m.2/2: "istenebilir")
  if (kalemTuru === 'CEK' || kalemTuru === 'SENET' || documentSource === 'KAMBIYO') {
    return {
      interestType: 'TICARI_DEGISEN',
      explanation: 'Çek ve senette TCMB avans oranı önerilir (3095 s.K. m.2/2); başka bir tür seçebilirsiniz.',
      isCommercial: true,
      canOverride: true,
      alternatives: [
        { code: 'YASAL', label: 'Yasal Faiz', reason: 'Avans oranı istenmiyor' },
        { code: 'AKDI', label: 'Akdi Faiz', reason: 'Senette oran yazılı' },
      ],
    };
  }
  
  // 3. İlamlı takipler için özel kural (işin niteliğine göre)
  // İş ticari ise → ticari temerrüt faizi, değilse → yasal faiz
  if (kalemTuru === 'ILAM' || documentSource === 'ILAM') {
    if (isCommercial) {
      return {
        interestType: 'TICARI_DEGISEN',
        explanation: 'Ticari iş kapsamındaki ilam için ticari temerrüt faizi uygulanır.',
        isCommercial: true,
        canOverride: true,
        alternatives: [
          { code: 'YASAL', label: 'Yasal Faiz', reason: 'İş ticari değil' },
          { code: 'AKDI', label: 'Akdi Faiz', reason: 'İlamda akdi faiz belirtilmiş' },
        ],
      };
    }
    return {
      interestType: 'YASAL',
      explanation: 'Ticari olmayan ilam için yasal faiz oranı uygulanır.',
      isCommercial: false,
      canOverride: true,
      alternatives: [
        { code: 'TICARI_DEGISEN', label: 'TCMB Avans (Değişen)', reason: 'İş aslında ticari' },
        { code: 'AKDI', label: 'Akdi Faiz', reason: 'İlamda akdi faiz belirtilmiş' },
      ],
    };
  }
  
  // 3.5. Aidat alacakları için özel kural (KMK aylık %5)
  // Kat Mülkiyeti Kanunu m.20 gereği aylık %5 (yıllık %60) gecikme tazminatı uygulanabilir
  if (kalemTuru === 'AIDAT') {
    if (contractInterestRate && contractInterestRate > 0) {
      return {
        interestType: 'AKDI',
        fixedRate: contractInterestRate,
        explanation: `Yönetim planında/kararda belirtilen %${contractInterestRate} gecikme tazminatı uygulanır.`,
        isCommercial: false,
        canOverride: true,
        alternatives: [
          { code: 'YASAL', label: 'Yasal Faiz', reason: 'Yönetim planında oran yok' },
        ],
      };
    }
    // Varsayılan: KMK aylık %5 (yıllık %60)
    return {
      interestType: 'AKDI',
      fixedRate: 60, // Aylık %5 = Yıllık %60
      explanation: 'Kat Mülkiyeti Kanunu m.20 gereği aylık %5 (yıllık %60) gecikme tazminatı uygulanır.',
      isCommercial: false,
      canOverride: true,
      alternatives: [
        { code: 'YASAL', label: 'Yasal Faiz', reason: 'KMK oranı yerine yasal faiz' },
      ],
    };
  }
  
  // 3.6. Kira alacakları için özel kural (tacir kira ilişkisinde avans faizi)
  if (kalemTuru === 'KIRA') {
    // Tacir kira ilişkisinde (ticari kira) avans faizi uygulanabilir
    if (isCommercial) {
      return {
        interestType: 'TICARI_DEGISEN',
        explanation: 'Tacir kira ilişkisinde (ticari kira) TCMB avans faiz oranı uygulanır.',
        isCommercial: true,
        canOverride: true,
        alternatives: [
          { code: 'YASAL', label: 'Yasal Faiz', reason: 'Konut kirası, ticari değil' },
          { code: 'AKDI', label: 'Akdi Faiz', reason: 'Sözleşmede oran var' },
        ],
      };
    }
    // Konut kirası - yasal faiz
    return {
      interestType: 'YASAL',
      explanation: 'Konut kira alacağı için yasal faiz oranı uygulanır.',
      isCommercial: false,
      canOverride: true,
      alternatives: [
        { code: 'TICARI_DEGISEN', label: 'TCMB Avans (Değişen)', reason: 'Tacir kira ilişkisi (ticari kira)' },
        { code: 'AKDI', label: 'Akdi Faiz', reason: 'Sözleşmede oran var' },
      ],
    };
  }
  
  // 4. İpotek ve Rehin için özel kural (sözleşmesel faiz öncelikli)
  if (kalemTuru === 'IPOTEK' || kalemTuru === 'REHIN') {
    if (contractInterestRate && contractInterestRate > 0) {
      return {
        interestType: 'AKDI',
        fixedRate: contractInterestRate,
        explanation: `${kalemTuru === 'IPOTEK' ? 'İpotek akit tablosunda' : 'Rehin sözleşmesinde'} belirtilen %${contractInterestRate} akdi faiz oranı uygulanır.`,
        isCommercial: true,
        canOverride: true,
        alternatives: [
          { code: 'TICARI_DEGISEN', label: 'TCMB Avans (Değişen)', reason: 'Akdi oran yerine TCMB avans oranı' },
        ],
      };
    }
    // Akdi oran belirtilmemişse ticari temerrüt faizi
    return {
      interestType: 'TICARI_DEGISEN',
      explanation: `${kalemTuru === 'IPOTEK' ? 'İpotek' : 'Rehin'} alacağı için ticari temerrüt faizi uygulanır. Sözleşmede akdi oran varsa belirtiniz.`,
      isCommercial: true,
      canOverride: true,
      alternatives: [
        { code: 'AKDI', label: 'Akdi Faiz', reason: 'Sözleşmede oran var' },
      ],
    };
  }
  
  // 5. Banka/Kredi alacakları için özel kural (akdi faiz öncelikli)
  if (kalemTuru === 'KREDI' || kalemTuru === 'BANKA') {
    if (contractInterestRate && contractInterestRate > 0) {
      return {
        interestType: 'AKDI',
        fixedRate: contractInterestRate,
        explanation: `Kredi sözleşmesinde belirtilen %${contractInterestRate} akdi faiz oranı uygulanır.`,
        isCommercial: true,
        canOverride: true,
        alternatives: [
          { code: 'TICARI_DEGISEN', label: 'TCMB Avans (Değişen)', reason: 'Akdi oran yerine TCMB avans oranı' },
        ],
      };
    }
    // Akdi oran belirtilmemişse ticari temerrüt faizi
    return {
      interestType: 'TICARI_DEGISEN',
      explanation: 'Banka/kredi alacağı için ticari temerrüt faizi uygulanır. Sözleşmede akdi oran varsa belirtiniz.',
      isCommercial: true,
      canOverride: true,
      alternatives: [
        { code: 'AKDI', label: 'Akdi Faiz', reason: 'Sözleşmede oran var' },
      ],
    };
  }
  
  // 6. Akdi faiz oranı varsa
  if (contractInterestRate && contractInterestRate > 0) {
    return {
      interestType: 'AKDI',
      fixedRate: contractInterestRate,
      explanation: `Sözleşmede belirtilen %${contractInterestRate} akdi faiz oranı uygulanır.`,
      isCommercial,
      canOverride: true,
      alternatives: [
        { code: 'TICARI_DEGISEN', label: 'TCMB Avans (Değişen)', reason: 'Akdi oran yerine TCMB avans oranı' },
        { code: 'YASAL', label: 'Yasal Faiz', reason: 'Akdi oran yerine yasal faiz' },
      ],
    };
  }
  
  // 7. Akdi oran yok + ticari iş
  if (isCommercial) {
    return {
      interestType: 'TICARI_DEGISEN',
      explanation: 'Ticari iş kapsamında TCMB avans faiz oranı (değişen) uygulanır.',
      isCommercial: true,
      canOverride: true,
      alternatives: [
        { code: 'YASAL', label: 'Yasal Faiz', reason: 'Ticari değil, yasal faiz uygulansın' },
        { code: 'TICARI_SABIT', label: 'Ticari Sabit', reason: 'Sabit oran belirlemek istiyorum' },
      ],
    };
  }
  
  // 8. Akdi oran yok + ticari değil
  return {
    interestType: 'YASAL',
    explanation: 'Ticari olmayan alacak için yasal faiz oranı uygulanır.',
    isCommercial: false,
    canOverride: true,
    alternatives: [
      { code: 'TICARI_DEGISEN', label: 'TCMB Avans (Değişen)', reason: 'Aslında ticari iş' },
      { code: 'AKDI', label: 'Akdi Faiz', reason: 'Sözleşmede oran var' },
    ],
  };
}

/**
 * Kalem türü değiştiğinde faiz türü önerisini güncelle
 */
export function getInterestTypeForKalemTuru(
  kalemTuru: string,
  contractRate?: number | null,
  userIsCommercial?: boolean | null
): InterestTypeResult {
  return resolveInterestType({
    kalemTuru,
    contractInterestRate: contractRate,
    isCommercial: userIsCommercial,
  });
}

/**
 * Faiz türü etiketleri
 */
export const INTEREST_TYPE_LABELS: Record<InterestTypeCode, string> = {
  YOK: 'Faiz Yok',
  YASAL: 'Yasal Faiz (değişen oran)',
  TICARI_DEGISEN: 'Ticari Temerrüt - TCMB Avans (Değişen)',
  TICARI_SABIT: 'Ticari - Sabit Oran',
  AKDI: 'Akdi Faiz (Sözleşme)',
  BANKA_TL: 'Mevduat Faizi TL',
  KAMU_BANKA_TL: 'Kamu Bankası Mevduat',
  TTK_1530: 'TTK 1530 Geç Ödeme Faizi',
  MEVDUAT_USD_BANKALARCA: 'Mevduat Faizi USD (Bankalar)',
  MEVDUAT_EUR_BANKALARCA: 'Mevduat Faizi EUR (Bankalar)',
  MEVDUAT_USD_KAMU: 'Mevduat Faizi USD (Devlet Bankaları)',
  MEVDUAT_EUR_KAMU: 'Mevduat Faizi EUR (Devlet Bankaları)',
};

const API_INTEREST_TYPE_LABELS: Record<ApiInterestTypeCode, string> = {
  LEGAL_3095: 'Yasal Faiz',
  COMMERCIAL_AVANS_3095_2_2: 'Ticari Temerrüt (TCMB Avans)',
  COMMERCIAL_FIXED: 'Ticari Sabit Faiz',
  TTK_1530: 'TTK 1530 Geç Ödeme Faizi',
  CONTRACTUAL: 'Sözleşmesel (Akdi) Faiz',
  MEVDUAT_TL_BANKALARCA: 'Bankalarca Uygulanan TL Mevduat Faizi',
  MEVDUAT_USD_BANKALARCA: 'Bankalarca Uygulanan USD Mevduat Faizi',
  MEVDUAT_EUR_BANKALARCA: 'Bankalarca Uygulanan EUR Mevduat Faizi',
  MEVDUAT_TL_KAMU: 'Kamu Bankası TL Mevduat Faizi',
  MEVDUAT_USD_KAMU: 'Kamu Bankası USD Mevduat Faizi',
  MEVDUAT_EUR_KAMU: 'Kamu Bankası EUR Mevduat Faizi',
};

const LEGACY_INTEREST_TYPE_LABELS: Readonly<Record<string, string>> = {
  YASAL: 'Yasal Faiz',
  TICARI: 'Ticari Faiz',
  SABIT: 'Sabit Faiz',
  TICARI_DEGISEN: 'Ticari (TCMB Avans)',
  TICARI_SABIT: 'Ticari (Sabit)',
  AVANS: 'Avans Faizi',
  TEMERRUT: 'Temerrüt Faizi',
  YOKSUN: 'Yoksun Kalınan Faiz',
  OZEL: 'Özel Faiz',
  YOK: 'Faiz Yok',
};

export interface InterestReadDisplayInput {
  interestTypeCode?: ApiInterestTypeCode | string | null;
  interestType?: string | null;
  interestAccrualStatus?: string | null;
}

/** PR-A3 presentation contract: NO_INTEREST → rich → legacy; hiçbir aşamada YASAL tahmini yok. */
export function getInterestReadDisplayLabel(input: InterestReadDisplayInput): string | null {
  if (input.interestAccrualStatus === 'NO_INTEREST') return 'Faiz Yok';
  if (input.interestTypeCode != null && input.interestTypeCode !== '') {
    if (!isApiInterestTypeCode(input.interestTypeCode)) {
      throw new Error(`Bilinmeyen API faiz türü: ${String(input.interestTypeCode)}`);
    }
    return API_INTEREST_TYPE_LABELS[input.interestTypeCode];
  }
  if (input.interestType != null && input.interestType !== '') {
    return LEGACY_INTEREST_TYPE_LABELS[input.interestType] ?? input.interestType;
  }
  return null;
}
