/**
 * Task 4.2 - Rate Provider Service
 *
 * Faiz oranı sağlayıcı servisi
 * Cache + TTL + Version tracking + Prisma support
 * Requirements: 1.1-1.4, 10.2, 10.3
 */

import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { InterestTypeCode } from '../types/domain.types';
import { generateRateTableVersion } from './rate-version-hash';
import { readRatesForPeriod } from './rate-schedule-reader';
import { addIsoDays, ratePeriods, rateRowOn } from './rate-selection';
import { InterestRateUnavailableError } from './interest-rate-unavailable';
import { findRateCoverageGaps } from '../calc-prep/rate-coverage';
import { toEntityRate } from './to-entity-rate';
import { roleRefusal } from '../../../common/f03-role-refusal';

// ═══════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════

export interface RateEntry {
  id: string;
  interestType: InterestTypeCode;
  annualRate: number;
  validFrom: string; // ISO date
  validTo: string | null; // ISO date or null for open-ended
  sourceId: string;
  sourceName: string;
  /** Oranın yayımlandığı gün (Resmî Gazete); bilinmiyorsa yok. Kaydın yazıldığı an DEĞİLDİR (`recordedAt`). */
  publishedAt?: string;
  currency: string;
  /** Kaynağın izlenebilir kısa adı (karar, Resmî Gazete ya da TCMB dayanak günü). */
  sourceReference?: string;
  sourceUrl?: string;
  /** Resmî kaynaktan doğrulandığı gün. */
  verifiedAt?: string;
  recordedAt?: string;
}

export interface RateQueryOptions {
  interestType: InterestTypeCode;
  startDate: string;
  endDate: string;
  currency?: string;
  tenantId?: string;
}

/** Bir gün ya da dönem için ZORUNLU oran isteği: oran yoksa tahmin yerine `InterestRateUnavailableError`. */
export interface RequiredRateQuery {
  tenantId: string;
  interestType: InterestTypeCode;
  /** Alacağın para birimi. `rate_schedule` satırları TL'dir; istisna adında döviz geçen mevduat türleridir. */
  currency?: string;
}

const FOREIGN_DEPOSIT_CURRENCY: Partial<Record<InterestTypeCode, string>> = {
  [InterestTypeCode.MEVDUAT_USD_BANKALARCA]: 'USD',
  [InterestTypeCode.MEVDUAT_USD_KAMU]: 'USD',
  [InterestTypeCode.MEVDUAT_EUR_BANKALARCA]: 'EUR',
  [InterestTypeCode.MEVDUAT_EUR_KAMU]: 'EUR',
};

/** Bu türün `rate_schedule` satırları alacağın para birimine uygulanabilir mi? Tek kural: belge, hesap motoru ve ön izleme. */
export const rateAppliesToCurrency = (interestType: InterestTypeCode, currency: string): boolean =>
  currency === (FOREIGN_DEPOSIT_CURRENCY[interestType] ?? 'TRY');

export interface RateTableVersion {
  hash: string;
  generatedAt: string;
  rateCount: number;
  latestPublishedAt: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// CACHE CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ═══════════════════════════════════════════════════════════════════════════
// RATE PROVIDER SERVICE
// ═══════════════════════════════════════════════════════════════════════════

@Injectable()
export class RateProviderService {
  private readonly logger = new Logger(RateProviderService.name);
  private cache: Map<string, CacheEntry<unknown>> = new Map();
  private cacheTTL: number = DEFAULT_CACHE_TTL_MS;

  // In-memory rate store (fallback when Prisma not available)
  private rates: RateEntry[] = [];
  
  // Use Prisma when available
  private usePrisma: boolean = false;

  constructor(@Optional() private readonly prisma?: PrismaService) {
    this.usePrisma = !!prisma;
  }

  /**
   * Enable/disable Prisma mode
   */
  setPrismaMode(enabled: boolean): void {
    this.usePrisma = enabled && !!this.prisma;
  }

  /**
   * Set cache TTL
   */
  setCacheTTL(ttlMs: number): void {
    this.cacheTTL = ttlMs;
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Load rates (for testing or initialization)
   */
  loadRates(rates: RateEntry[]): void {
    this.rates = [...rates];
    this.clearCache();
  }

  /**
   * Get rates for a period
   */
  async getRatesForPeriod(options: RateQueryOptions): Promise<RateEntry[]> {
    // Kayıtlı oran tablosu önbelleksiz okunur: bakiye, belge ve ön izleme aynı anda aynı satırı görür
    if (this.usePrisma && this.prisma && options.tenantId) {
      return this.fetchRatesFromPrisma(options);
    }

    const cacheKey = `rates:${options.interestType}:${options.startDate}:${options.endDate}:${options.currency || 'TRY'}:${options.tenantId || 'default'}`;

    // Check cache
    const cached = this.getFromCache<RateEntry[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const result = this.filterInMemoryRates(options);

    // Cache result
    this.setCache(cacheKey, result);

    return result;
  }

  /** Called by CaseBalanceService for an immutable E2 source cut; reads through the caller's transaction. */
  async getRatesForPeriodInTransaction(options: RateQueryOptions, reader: Prisma.TransactionClient): Promise<RateEntry[]> {
    return this.usePrisma && options.tenantId ? this.fetchRatesFromPrisma(options, reader) : this.filterInMemoryRates(options);
  }

  /**
   * Belirli bir günde yürürlükte olan oran satırı. Tahmin YOK, varsayılan YOK: satır yoksa, büro yoksa, kaynak
   * okunamıyorsa ya da para birimi bu türle uyuşmuyorsa `InterestRateUnavailableError`. Önbellek kullanılmaz (belge
   * her zaman kayıtlı son satırı okur). Çakışan satırda en geç başlayan geçerlidir (hesap motoruyla aynı kural).
   *
   * <remarks>Çağrıldığı yerler: resolveTemplateInterest() → bütün takip belgeleri.</remarks>
   */
  async requireRateOnDate(query: RequiredRateQuery & { date: string }): Promise<RateEntry> {
    const rows = await this.readRequired(query, query.date, query.date);
    const rate = rateRowOn(query.date, rows);
    if (!rate || !(rate.annualRate > 0)) {
      throw new InterestRateUnavailableError('RATE_NOT_FOUND', { interestType: query.interestType, date: query.date });
    }
    return rate;
  }

  /**
   * [startDate, endDate) döneminin HER gününü kapsayan oran satırları; eksik gün varsa ilk eksik günle hata.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - InterestEngineService.previewCalculation() → POST /interest-engine/preview, POST /calc/preview/light
   * - ExpenseRequestService → otomatik masraf matrahındaki takip öncesi faiz
   * </remarks>
   */
  async requireRatesForPeriod(query: RequiredRateQuery & { startDate: string; endDate: string }): Promise<RateEntry[]> {
    const rows = await this.readRequired(query, query.startDate, query.endDate);
    const gaps = findRateCoverageGaps(query.interestType, query.startDate, query.endDate, rows.map(toEntityRate));
    if (gaps.length > 0) {
      throw new InterestRateUnavailableError('RATE_NOT_FOUND', { interestType: query.interestType, date: gaps[0].from });
    }
    return rows;
  }

  private async readRequired(query: RequiredRateQuery, startDate: string, endDate: string): Promise<RateEntry[]> {
    const currency = query.currency || 'TRY';
    if (!rateAppliesToCurrency(query.interestType, currency)) {
      throw new InterestRateUnavailableError('UNSUPPORTED_CURRENCY', { interestType: query.interestType, currency });
    }
    const options = { interestType: query.interestType, startDate, endDate, tenantId: query.tenantId };
    if (!this.usePrisma || !this.prisma) {
      return this.filterInMemoryRates({ interestType: query.interestType, startDate, endDate });
    }
    try {
      const rows = await this.fetchRatesFromPrisma(options);
      if (rows.length === 0 && !(await this.prisma.office.findUnique({ where: { tenantId: query.tenantId }, select: { id: true } }))) {
        throw new InterestRateUnavailableError('OFFICE_NOT_FOUND', { interestType: query.interestType });
      }
      return rows;
    } catch (error) {
      // Kısıtlı profilde rolün reddi kendi açık 403 yanıtını alır (AllExceptionsFilter); "geçici arıza" gibi gösterilmez.
      if (error instanceof InterestRateUnavailableError || roleRefusal(error)) throw error;
      this.logger.error(`Faiz oranı kaynağı okunamadı: ${error instanceof Error ? error.name : 'bilinmeyen hata'}`);
      throw new InterestRateUnavailableError('SOURCE_UNREADABLE', { interestType: query.interestType });
    }
  }

  /**
   * Fetch rates from Prisma database
   */
  private async fetchRatesFromPrisma(options: RateQueryOptions, reader: Prisma.TransactionClient | PrismaService | undefined = this.prisma): Promise<RateEntry[]> {
    if (!reader || !options.tenantId) {
      return [];
    }
    // TL oranı dövize uygulanmaz: satır dönmez, dönem kapsanmamış kalır (CaseBalanceService nedeni ayrıca yazar)
    if (options.currency && !rateAppliesToCurrency(options.interestType, options.currency)) {
      return [];
    }

    // Oran deposu BÜRO kimliğiyle anahtarlıdır: `rate_schedule.tenantId` FK → `Office.id` (RateSyncService ve oran
    // yükleme betiği bu anahtarla yazar). Çağıranlar kimlik bağlamındaki `Tenant.id`'yi verir; kiracının tek bürosu
    // `Office.tenantId @unique` ile çözülür. Büro yoksa oran da yoktur → boş liste (kapsama kapısı RATE_COVERAGE_MISSING).
    const office = await reader.office.findUnique({
      where: { tenantId: options.tenantId },
      select: { id: true },
    });
    if (!office) {
      return [];
    }

    const rows = await readRatesForPeriod(reader, office.id, options.interestType, options.startDate, options.endDate);
    return rows.map((r) => ({
      id: r.id,
      interestType: r.interestType as InterestTypeCode,
      annualRate: r.annualRate,
      validFrom: r.validFrom,
      validTo: r.validTo,
      sourceId: r.versionHash,
      sourceName: r.source,
      sourceReference: r.sourceRef ?? undefined,
      sourceUrl: r.sourceUrl ?? undefined,
      publishedAt: r.gazetteDate ?? undefined,
      verifiedAt: r.verifiedAt ?? undefined,
      recordedAt: r.createdAt,
      currency: FOREIGN_DEPOSIT_CURRENCY[options.interestType] ?? 'TRY',
    }));
  }

  /**
   * Filter in-memory rates
   */
  private filterInMemoryRates(options: RateQueryOptions): RateEntry[] {
    // Veritabanı okumasıyla aynı: bitiş günü DAHİL (rate-schedule-reader readRatesForPeriod).
    // Süresi dolmuş yeni satırın ardından eski satır geçerli sayılmasın diye bitiş süzgeci seçim kuralından sonra uygulanır
    const candidates = this.rates
      .filter((rate) => rate.interestType === options.interestType
        && (!options.currency || rate.currency === options.currency)
        && rate.validFrom <= options.endDate)
      .sort((a, b) => a.validFrom.localeCompare(b.validFrom));
    const governing = new Set(ratePeriods(options.startDate, addIsoDays(options.endDate, 1), candidates).map((period) => period.row));
    return candidates.filter((rate) => governing.has(rate));
  }

  /**
   * Get rate table version hash
   */
  getRateTableVersion(interestType?: InterestTypeCode): RateTableVersion {
    const relevantRates = interestType
      ? this.rates.filter((r) => r.interestType === interestType)
      : this.rates;

    if (relevantRates.length === 0) {
      return {
        hash: 'EMPTY',
        generatedAt: new Date().toISOString(),
        rateCount: 0,
        latestPublishedAt: '',
      };
    }

    const hash = generateRateTableVersion(relevantRates as any);
    const latestPublishedAt = relevantRates
      .map((r) => r.publishedAt ?? '')
      .sort()
      .reverse()[0];

    return {
      hash,
      generatedAt: new Date().toISOString(),
      rateCount: relevantRates.length,
      latestPublishedAt,
    };
  }

  /**
   * Get all rates (for debugging)
   */
  getAllRates(): RateEntry[] {
    return [...this.rates];
  }

  /**
   * Add a rate entry
   */
  addRate(rate: RateEntry): void {
    this.rates.push(rate);
    this.clearCache();
  }

  /**
   * Get cache statistics
   */
  getCacheStats(): { size: number; ttlMs: number; usePrisma: boolean } {
    return {
      size: this.cache.size,
      ttlMs: this.cacheTTL,
      usePrisma: this.usePrisma,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PRIVATE CACHE METHODS
  // ═══════════════════════════════════════════════════════════════════════════

  private getFromCache<T>(key: string): T | null {
    const entry = this.cache.get(key) as CacheEntry<T> | undefined;
    if (!entry) return null;

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }

    return entry.data;
  }

  private setCache<T>(key: string, data: T): void {
    this.cache.set(key, {
      data,
      expiresAt: Date.now() + this.cacheTTL,
    });
  }
}
