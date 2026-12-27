import { apiClient } from './client';

// ============================================================================
// TYPES
// ============================================================================

export enum InterestTypeCode {
  // ═══════════════════════════════════════════════════════════════════════════
  // YASAL FAİZ (3095 sayılı Kanun m.1)
  // ═══════════════════════════════════════════════════════════════════════════
  LEGAL_3095 = 'LEGAL_3095', // Yasal faiz - adi alacaklar için
  
  // ═══════════════════════════════════════════════════════════════════════════
  // TİCARİ TEMERRÜT FAİZİ (3095 sayılı Kanun m.2/2)
  // Not: TCMB avans oranına bağlı, sık değişir
  // ═══════════════════════════════════════════════════════════════════════════
  COMMERCIAL_AVANS_3095_2_2 = 'COMMERCIAL_AVANS_3095_2_2', // Ticari temerrüt (TCMB Avans) - değişen oran
  COMMERCIAL_FIXED = 'COMMERCIAL_FIXED', // Ticari (Sabit) - kullanıcının girdiği sabit oran
  
  // ═══════════════════════════════════════════════════════════════════════════
  // DİĞER FAİZ TÜRLERİ
  // ═══════════════════════════════════════════════════════════════════════════
  TTK_1530 = 'TTK_1530', // Geç ödeme faizi - TTK 1530
  CONTRACTUAL = 'CONTRACTUAL', // Sözleşmesel faiz (akdi faiz)
  
  // ═══════════════════════════════════════════════════════════════════════════
  // MEVDUAT FAİZLERİ
  // ═══════════════════════════════════════════════════════════════════════════
  MEVDUAT_TL_BANKALARCA = 'MEVDUAT_TL_BANKALARCA',
  MEVDUAT_USD_BANKALARCA = 'MEVDUAT_USD_BANKALARCA',
  MEVDUAT_EUR_BANKALARCA = 'MEVDUAT_EUR_BANKALARCA',
  MEVDUAT_TL_KAMU = 'MEVDUAT_TL_KAMU',
  MEVDUAT_USD_KAMU = 'MEVDUAT_USD_KAMU',
  MEVDUAT_EUR_KAMU = 'MEVDUAT_EUR_KAMU',
}

export enum RateSourceType {
  TCMB = 'TCMB',
  RESMI_GAZETE = 'RESMI_GAZETE',
  CONTRACT = 'CONTRACT',
}

export interface RateQueryResult {
  rates: RateEntry[];
  hasGaps: boolean;
  gaps?: { from: string; to: string }[];
}

export interface RateEntry {
  id: string;
  interestType: InterestTypeCode;
  validFrom: string;
  validTo?: string | null;
  annualRate: number;
  source: RateSourceType;
  sourceReference?: string;
  versionHash: string;
  createdAt: string;
  createdBy?: string;
}

// ============================================
// PREVIEW TYPES (Lightweight, no audit)
// ============================================

export interface InterestPreviewRequest {
  principalAmount: number;
  currency?: string;
  interestType: InterestTypeCode;
  startDate: string;
  endDate: string;
  fixedRate?: number;
}

/** Hesabın bir dönemi; dönem sonu günü faize dahil değildir. */
export interface InterestPreviewSegment {
  startDate: string;
  endDate: string;
  days: number;
  annualRatePct: number;
  principal: number;
  interest: number;
  rateId?: string;
  rateSource?: string;
}

export interface InterestPreviewResponse {
  success: boolean;
  data?: {
    estimatedInterest: number;
    currentRate: number;
    days: number;
    interestType: InterestTypeCode;
    /** Hesabın bütün dönemleri. */
    segments: InterestPreviewSegment[];
    warnings?: Array<{ code: string; severity: 'info' | 'warn'; message: string }>;
  };
  error?: {
    code: 'RATE_NOT_FOUND' | 'SERVICE_UNAVAILABLE' | 'INVALID_INPUT' | 'INVALID_DATE_RANGE' | 'FIXED_RATE_REQUIRED' | 'UNSUPPORTED_INTEREST_TYPE';
    message: string;
  };
  cached: boolean;
  cacheExpiry?: string;
}

// ============================================================================
// API FUNCTIONS
// ============================================================================

export const interestEngineApi = {
  /**
   * Preview interest calculation (lightweight, no audit)
   * 
   * Frontend form preview için kullanılır.
   * API erişilemezse { success: false } döner - TAHMİN YAPILMAZ.
   * 
   * @see docs/single-source-of-truth-architecture.md
   */
  preview: async (request: InterestPreviewRequest): Promise<InterestPreviewResponse> => {
    try {
      const response = await apiClient.post('/interest-engine/preview', request);
      return response.data;
    } catch (error) {
      console.error('[interestEngineApi.preview] Error:', error);
      return {
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Faiz hesaplama servisi şu an erişilemiyor',
        },
        cached: false,
      };
    }
  },

  /**
   * Get rates for a period
   */
  getRates: async (
    type: InterestTypeCode,
    from: string,
    to: string
  ): Promise<RateQueryResult> => {
    const queryParams = new URLSearchParams({ type, from, to }).toString();
    const response = await apiClient.get(`/interest-engine/rates?${queryParams}`);
    return response.data;
  },

  /**
   * Add a new rate entry
   */
  addRate: async (entry: {
    interestType: InterestTypeCode;
    validFrom: string;
    validTo?: string;
    annualRate: number;
    source: RateSourceType;
    sourceRef?: string;
  }): Promise<RateEntry> => {
    const response = await apiClient.post('/interest-engine/rates', entry);
    return response.data;
  },

  /**
   * Sync rates from TCMB
   */
  syncTcmb: async (): Promise<{ added: number }> => {
    const response = await apiClient.post('/interest-engine/rates/sync-tcmb');
    return response.data;
  },

  /**
   * Seed historical rates
   */
  seedRates: async (): Promise<{ added: number }> => {
    const response = await apiClient.post('/interest-engine/rates/seed');
    return response.data;
  },
};

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Get human-readable interest type label
 */
export function getInterestTypeLabel(type: InterestTypeCode): string {
  const labels: Record<InterestTypeCode, string> = {
    [InterestTypeCode.LEGAL_3095]: 'Yasal Faiz (değişen oran)',
    [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'Ticari Temerrüt - TCMB Avans (Değişen)',
    [InterestTypeCode.COMMERCIAL_FIXED]: 'Ticari - Sabit Oran',
    [InterestTypeCode.TTK_1530]: 'Geç Ödeme (TTK 1530)',
    [InterestTypeCode.CONTRACTUAL]: 'Akdi Faiz (Sözleşme)',
    [InterestTypeCode.MEVDUAT_TL_BANKALARCA]: 'Mevduat TL (Bankalar)',
    [InterestTypeCode.MEVDUAT_USD_BANKALARCA]: 'Mevduat USD (Bankalar)',
    [InterestTypeCode.MEVDUAT_EUR_BANKALARCA]: 'Mevduat EUR (Bankalar)',
    [InterestTypeCode.MEVDUAT_TL_KAMU]: 'Mevduat TL (Kamu)',
    [InterestTypeCode.MEVDUAT_USD_KAMU]: 'Mevduat USD (Kamu)',
    [InterestTypeCode.MEVDUAT_EUR_KAMU]: 'Mevduat EUR (Kamu)',
  };
  return labels[type] || type;
}

/**
 * Sabit oran girişi gerektiren faiz türü mü?
 * E-G2a/Q5: TEK OTORİTE = packages/types. Yerel kopya KALDIRILDI → re-export.
 * (packages/types.requiresFixedRate param'ı `InterestTypeCode | string` olduğundan bu
 *  dosyanın yerel InterestTypeCode enum değerleri de cast'siz geçer.)
 */
export { requiresFixedRate } from '@shared/types';

/**
 * Format rate as percentage
 */
export function formatRate(rate: number): string {
  return `%${(rate * 100).toFixed(2)}`;
}
