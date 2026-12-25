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
import { generateRateEntryHash, generateRateTableVersion } from './rate-version-hash';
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
  publishedAt: string;
  currency: string;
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

export interface RateAtDateResult {
  rate: RateEntry | null;
  isInferred: boolean;
  inferredFrom?: string;
}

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
    const rate = rows.filter((row) => row.validFrom <= query.date && (row.validTo == null || row.validTo >= query.date)).pop();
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
      return this.rates
        .filter((r) => r.interestType === query.interestType && r.validFrom <= endDate && (r.validTo == null || r.validTo >= startDate))
        .sort((a, b) => a.validFrom.localeCompare(b.validFrom));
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

    const rates = await reader.rateSchedule.findMany({
      where: {
        tenantId: office.id,
        interestType: options.interestType,
        validFrom: { lte: new Date(options.endDate) },
        // K3-L TK-2: validTo DAHİLDİR (RateScheduleService.addRate önceki oranı yeni başlangıçtan bir gün önce kapatır);
        // başlangıç günü biten oran da o günü kapsar → gte (gt başlangıç gününü oransız bırakıyordu).
        OR: [
          { validTo: null },
          { validTo: { gte: new Date(options.startDate) } },
        ],
      },
      orderBy: { validFrom: 'asc' },
    });

    return rates.map(r => ({
      id: r.id,
      interestType: r.interestType as InterestTypeCode,
      annualRate: r.annualRate.toNumber(),
      validFrom: r.validFrom.toISOString().split('T')[0],
      validTo: r.validTo?.toISOString().split('T')[0] ?? null,
      sourceId: r.versionHash,
      sourceName: r.source,
      publishedAt: r.createdAt.toISOString(),
      currency: FOREIGN_DEPOSIT_CURRENCY[options.interestType] ?? 'TRY',
    }));
  }

  /**
   * Filter in-memory rates
   */
  private filterInMemoryRates(options: RateQueryOptions): RateEntry[] {
    const result = this.rates.filter((rate) => {
      // Match interest type
      if (rate.interestType !== options.interestType) return false;

      // Match currency
      if (options.currency && rate.currency !== options.currency) return false;

      // Check date overlap
      const rateStart = rate.validFrom;
      const rateEnd = rate.validTo || '9999-12-31';

      // Rate period must overlap with query period (K3-L TK-2: validTo dahil → başlangıç günü biten oran da kapsar)
      return rateStart < options.endDate && rateEnd >= options.startDate;
    });

    // Sort by validFrom
    result.sort((a, b) => a.validFrom.localeCompare(b.validFrom));

    return result;
  }

  /**
   * Get rate at a specific date (sync version for backward compatibility)
   */
  getRateAtDate(
    interestType: InterestTypeCode,
    date: string,
    currency: string = 'TRY',
  ): RateAtDateResult {
    const cacheKey = `rate:${interestType}:${date}:${currency}`;

    // Check cache
    const cached = this.getFromCache<RateAtDateResult>(cacheKey);
    if (cached) {
      return cached;
    }

    // Find exact match (in-memory only for sync)
    const exactMatch = this.rates.find((rate) => {
      if (rate.interestType !== interestType) return false;
      if (rate.currency !== currency) return false;

      const rateEnd = rate.validTo || '9999-12-31';
      return rate.validFrom <= date && rateEnd > date;
    });

    if (exactMatch) {
      const result: RateAtDateResult = { rate: exactMatch, isInferred: false };
      this.setCache(cacheKey, result);
      return result;
    }

    // Try to infer from nearest rate
    const nearestBefore = this.rates
      .filter(
        (r) =>
          r.interestType === interestType &&
          r.currency === currency &&
          r.validFrom <= date,
      )
      .sort((a, b) => b.validFrom.localeCompare(a.validFrom))[0];

    if (nearestBefore) {
      const result: RateAtDateResult = {
        rate: { ...nearestBefore, validTo: null },
        isInferred: true,
        inferredFrom: nearestBefore.validFrom,
      };
      this.setCache(cacheKey, result);
      return result;
    }

    const result: RateAtDateResult = { rate: null, isInferred: false };
    this.setCache(cacheKey, result);
    return result;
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
      .map((r) => r.publishedAt)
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
   * Add rate to Prisma database
   */
  async addRateToPrisma(
    tenantId: string,
    rate: Omit<RateEntry, 'id' | 'sourceId' | 'publishedAt'>,
    sourceRef?: string,
  ): Promise<string> {
    if (!this.prisma) {
      throw new Error('Prisma not available');
    }

    const versionHash = generateRateEntryHash({ 
      interestType: rate.interestType, 
      validFrom: rate.validFrom, 
      annualRate: rate.annualRate, 
      source: rate.sourceName 
    });

    const created = await this.prisma.rateSchedule.create({
      data: {
        tenantId,
        interestType: rate.interestType,
        validFrom: new Date(rate.validFrom),
        validTo: rate.validTo ? new Date(rate.validTo) : null,
        annualRate: rate.annualRate,
        source: rate.sourceName,
        sourceRef,
        versionHash,
      },
    });

    this.clearCache();
    return created.id;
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
