/**
 * Task 17.4 - Interest Engine Controller
 * 
 * POST /interest-engine/calculate
 * POST /interest-engine/preview  ← YENİ: Lightweight preview (no audit)
 * GET /interest-engine/records/:id
 * GET /interest-engine/trace/:id
 */

import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  BadRequestException,
  NotFoundException,
  Optional,
  UseGuards,
} from '@nestjs/common';
// G4c-2: read-only bakiye endpoint (auth-context tenantId)
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CaseBalanceService, CaseBalanceResult } from './orchestration/case-balance.service';
import { CaseBalanceDisplay, toCaseBalanceDisplay } from './orchestration/case-balance-display';
import { InterestEngineService } from './interest-engine.service';
import { AuditWriterService } from './audit/audit-writer.service';
import { TraceExporterService } from './trace/trace-exporter.service';
import { InterestEngineMetricsService } from './metrics/interest-engine-metrics.service';
import { CalculationRequest, CalculationResult } from './types/calculation.types';
import { RateEntry } from './rates/rate-entry.entity';
import { CalculationMode } from './types/common.types';
import { InterestTypeCode } from './types/domain.types';
// E-G2a: fixedRate zorunluluk predicate'i + % → 0-1 dönüştürücü (TEK kaynak, packages/types).
import { requiresFixedRate, percentToRate } from '@shared/types';
import { turkeyToday } from '../../common/turkey-calendar';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { caseRecoveryHidden } from '../work-scope-permission/case-recovery-scope';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

// ═══════════════════════════════════════════════════════════════════════════
// DTOs
// ═══════════════════════════════════════════════════════════════════════════

export interface CalculateRequestDto {
  request: CalculationRequest;
  rates: RateEntry[];
  /** @deprecated H6: sunucu tarafında OKUNMAZ; tenantId yalnız JWT auth context'inden alınır. */
  tenantId?: string;
  /** @deprecated H6: sunucu tarafında OKUNMAZ; userId yalnız JWT auth context'inden alınır. */
  userId?: string;
}

export interface CalculateResponseDto {
  success: boolean;
  result?: CalculationResult;
  error?: {
    code: string;
    message: string;
    evidence?: Record<string, unknown>;
  };
  metrics?: {
    durationMs: number;
    segmentCount: number;
  };
}

/**
 * Preview Request DTO - Lightweight hesaplama için
 * Audit log tutulmaz, cache'lenir
 */
export interface PreviewRequestDto {
  principalAmount: number;
  currency?: string;
  interestType: InterestTypeCode;
  startDate: string;
  endDate: string;
  fixedRate?: number;
  tenantId?: string;
}

export interface PreviewResponseDto {
  success: boolean;
  data?: {
    estimatedInterest: number;
    currentRate: number;
    days: number;
    interestType: InterestTypeCode;
  };
  error?: {
    code: 'RATE_NOT_FOUND' | 'SERVICE_UNAVAILABLE' | 'INVALID_INPUT' | 'INVALID_DATE_RANGE' | 'FIXED_RATE_REQUIRED';
    message: string;
  };
  cached: boolean;
  cacheExpiry?: string;
}

export interface RecordQueryDto {
  caseId?: string;
  mode?: CalculationMode;
  startDate?: string;
  endDate?: string;
  limit?: number;
  offset?: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// CONTROLLER
// ═══════════════════════════════════════════════════════════════════════════

@Controller('interest-engine')
export class InterestEngineController {
  constructor(
    private readonly interestEngine: InterestEngineService,
    private readonly auditWriter: AuditWriterService,
    private readonly traceExporter: TraceExporterService,
    private readonly metrics: InterestEngineMetricsService,
    private readonly caseBalance: CaseBalanceService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Yalnız müvekkil mali izni okuması; test modülleri sağlamayabilir (kural açıkken eksikse kapalı).
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /**
   * F02 P3 tarama S1 — hesap kaydı dosyaya bağlıdır (kayıt kimliğiyle okunur; dosya kimliği yolda değil): kaydın dosyası
   * aktöre görünmüyorsa kayıt da görünmez. Bayrak kapalı → true (ek sorgu yok). Bayrak açık + servis yok → 403.
   */
  private async recordCaseVisible(tenantId: string, actorUserId: string | undefined, caseId: unknown): Promise<boolean> {
    const scope = requireCaseViewScope(this.caseViewScope);
    return scope ? scope.isCaseVisible(tenantId, actorUserId, caseId) : true;
  }

  /**
   * GET /interest-engine/case/:caseId/balance
   *
   * G4c-2: compute-on-read TBK100 bakiyesi (G4c-1 CaseBalanceService). READ-ONLY, additive.
   * tenantId YALNIZ auth context'ten (@CurrentUser); client/body/query'den ALINMAZ.
   * asOfDate yoksa Türkiye takvimine göre bugün (YYYY-MM-DD; K3-L KP-11). Persist/trigger/projection YOK; summary-engine'e dokunulmaz.
   *
   * <remarks>Çağrıldığı yerler: HTTP GET /interest-engine/case/:caseId/balance (frontend/araç gözlemi).</remarks>
   */
  @Get('case/:caseId/balance')
  @ClientFinanceScoped('case', 'caseId') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @UseGuards(JwtAuthGuard)
  async getCaseBalance(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('asOfDate') asOfDate?: string,
  ): Promise<CaseBalanceResult> {
    // K3-L KP-11: varsayılan hesap tarihi Türkiye takvimine göre bugün (UTC günü değil)
    const date = asOfDate ?? turkeyToday();
    return this.caseBalance.computeCaseBalance(tenantId, caseId, date);
  }

  /**
   * GET /interest-engine/case/:caseId/balance/display
   *
   * BALANCE-DISPLAY PR-1: panel-facing CaseBalanceDisplay DTO (computeCaseBalance → stabil UI sözleşmesi).
   * READ-ONLY, ADDITIVE; getCaseBalance ile aynı auth/tenant/asOfDate deseni. Davranış değiştirmez
   * (frontend hâlâ legacy gösterir). Ham engine shape'i panelden ayırır; yalnız doğrulanmış alanlar map'lenir.
   * tenantId YALNIZ auth context'ten (@CurrentUser).
   *
   * <remarks>Çağrıldığı yerler: HTTP GET /interest-engine/case/:caseId/balance/display (cutover panel kaynağı, flag arkası).</remarks>
   */
  @Get('case/:caseId/balance/display')
  @ClientFinanceScoped('case', 'caseId') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @UseGuards(JwtAuthGuard)
  async getCaseBalanceDisplay(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('asOfDate') asOfDate?: string,
  ): Promise<CaseBalanceDisplay> {
    // K3-L KP-11: varsayılan hesap tarihi Türkiye takvimine göre bugün (UTC günü değil)
    const date = asOfDate ?? turkeyToday();
    const balance = await this.caseBalance.computeCaseBalance(tenantId, caseId, date);
    return toCaseBalanceDisplay({ tenantId, caseId, balance });
  }

  /**
   * POST /interest-engine/calculate
   *
   * Main calculation endpoint.
   * H6: tenantId/userId YALNIZ auth context'ten (@CurrentUser); dto.tenantId/dto.userId ARTIK OKUNMAZ
   * (geriye uyumluluk için body'de bulunmaları reddedilmez, sessizce yok sayılır).
   */
  // F02-D-2 dilim 3 (owner "Burada başla" + ek talimat 30.10.2026): `calculate` denetim kaydı YAZAR (InterestEngineService.calculate → writeAuditRecord) → VIEWER'a kapalı;
  // metot düzeyi kapı (sınıf düzeyinde guard yok; `health` açık kalır). `preview` denetim yazmaz → saf.
  @Post('calculate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  async calculate(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: CalculateRequestDto,
  ): Promise<CalculateResponseDto> {
    // K-EK-09: hesap kaydı gövdedeki dosyaya yazılır → dosya aktöre görünmeli (kapsam dışı / yok aynı 404). Kimlik verilmediyse
    // bugünkü doğrulama hatası döner; bayrak kapalı → ek sorgu yok.
    if (dto?.request?.caseId && !(await this.recordCaseVisible(tenantId, userId, dto.request.caseId))) {
      throw new NotFoundException('Dosya bulunamadı');
    }
    const startTime = Date.now();

    try {
      // Validate request
      if (!dto.request) {
        throw new BadRequestException('request is required');
      }
      if (!dto.rates || dto.rates.length === 0) {
        throw new BadRequestException('rates are required');
      }

      // Execute calculation
      const result = await this.interestEngine.calculate(
        dto.request,
        dto.rates,
        tenantId,
        userId,
      );

      const durationMs = Date.now() - startTime;

      // Record metrics
      this.metrics.recordCalculation(
        dto.request.mode,
        durationMs,
        result.segments.length,
        true,
        tenantId,
      );

      return {
        success: true,
        result,
        metrics: {
          durationMs,
          segmentCount: result.segments.length,
        },
      };
    } catch (error: unknown) {
      const durationMs = Date.now() - startTime;
      const err = error as { code?: string; message?: string; evidence?: Record<string, unknown> };

      // Record metrics
      this.metrics.recordCalculation(
        dto.request?.mode || CalculationMode.PREVIEW,
        durationMs,
        0,
        false,
        tenantId,
      );

      if (err.code) {
        this.metrics.recordPolicyBlock(err.code, dto.request?.mode || CalculationMode.PREVIEW, tenantId);
      }

      return {
        success: false,
        error: {
          code: err.code || 'UNKNOWN_ERROR',
          message: err.message || 'An unknown error occurred',
          evidence: err.evidence,
        },
        metrics: {
          durationMs,
          segmentCount: 0,
        },
      };
    }
  }

  /**
   * POST /interest-engine/preview
   *
   * Lightweight preview endpoint - NO audit log, cached
   * Frontend form preview için kullanılır
   * H6: stateless hesap makinesi (tenant-scoped veri okuma/yazma YOK) — guard yalnız
   * "kimliksiz kullanılamaz" kuralı için; dto.tenantId zaten okunmuyordu (vestigial).
   *
   * @see docs/single-source-of-truth-architecture.md
   */
  @AllowViewerReadOnlyPost() // saf: faiz önizleme (previewCalculation — denetim kaydı yok) — DB yazma / denetim izi / dış çağrı yok (servis kaynağı yan etki haritası)
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async preview(@Body() dto: PreviewRequestDto): Promise<PreviewResponseDto> {
    try {
      // Validate input
      if (!dto.principalAmount || dto.principalAmount <= 0) {
        return {
          success: false,
          error: {
            code: 'INVALID_INPUT',
            message: 'principalAmount must be greater than 0',
          },
          cached: false,
        };
      }

      if (!dto.startDate || !dto.endDate) {
        return {
          success: false,
          error: {
            code: 'INVALID_INPUT',
            message: 'startDate and endDate are required',
          },
          cached: false,
        };
      }

      const startDate = new Date(dto.startDate);
      const endDate = new Date(dto.endDate);

      if (startDate >= endDate) {
        return {
          success: false,
          error: {
            code: 'INVALID_DATE_RANGE',
            message: 'startDate must be before endDate',
          },
          cached: false,
        };
      }

      // Calculate days
      const days = Math.floor((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));

      // E-G2a/Q3: fixedRate zorunlu türde (COMMERCIAL_FIXED/CONTRACTUAL) oran yoksa net
      // FIXED_RATE_REQUIRED döndür — generic RATE_NOT_FOUND'a düşme (silent default yok).
      if (requiresFixedRate(dto.interestType) && dto.fixedRate === undefined) {
        return {
          success: false,
          error: {
            code: 'FIXED_RATE_REQUIRED',
            message: `Sabit oranlı faiz türü (${dto.interestType}) için fixedRate (oran) zorunludur`,
          },
          cached: false,
        };
      }

      // Get current rate based on interest type
      // TODO: Implement proper rate lookup from RateProviderService
      const currentRate = this.getPreviewRate(dto.interestType, dto.fixedRate);

      if (currentRate === null) {
        return {
          success: false,
          error: {
            code: 'RATE_NOT_FOUND',
            message: `Rate not found for interest type: ${dto.interestType}`,
          },
          cached: false,
        };
      }

      // Simple interest calculation (preview only - not for legal use)
      const annualRate = percentToRate(currentRate); // E-G2a: % → 0-1
      const estimatedInterest = Math.round(dto.principalAmount * annualRate * days / 365 * 100) / 100;

      // Cache expiry: 5 minutes
      const cacheExpiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();

      return {
        success: true,
        data: {
          estimatedInterest,
          currentRate,
          days,
          interestType: dto.interestType,
        },
        cached: false, // TODO: Implement caching
        cacheExpiry,
      };
    } catch (error) {
      console.error('[InterestEngine] Preview error:', error);
      return {
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Interest calculation service is temporarily unavailable',
        },
        cached: false,
      };
    }
  }

  /**
   * Get preview rate for interest type
   * Simplified rate lookup for preview purposes
   */
  private getPreviewRate(interestType: InterestTypeCode, fixedRate?: number): number | null {
    // Fixed rate types
    if (fixedRate !== undefined && (
      interestType === InterestTypeCode.COMMERCIAL_FIXED ||
      interestType === InterestTypeCode.CONTRACTUAL
    )) {
      return fixedRate;
    }

    // Current rates (2025 Q1) - should be fetched from DB in production
    const currentRates: Partial<Record<InterestTypeCode, number>> = {
      [InterestTypeCode.LEGAL_3095]: 24, // Yasal faiz (2024+)
      [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 39.75, // TCMB Avans (2025-12-20)
      [InterestTypeCode.TTK_1530]: 39.75, // TTK 1530 = TCMB Avans
      [InterestTypeCode.MEVDUAT_TL_BANKALARCA]: 45, // Tahmini
      [InterestTypeCode.MEVDUAT_TL_KAMU]: 42, // Tahmini
    };

    return currentRates[interestType] ?? null;
  }

  /**
   * GET /interest-engine/records/:id
   *
   * Get calculation record by ID.
   * H6: tenant-ownership doğrulanır; başka tenant'a ait kayıt aynı 404 ile döner
   * (existence-oracle yok — office-approval controller'daki çapraz-tenant deseniyle aynı).
   */
  @Get('records/:id')
  @UseGuards(JwtAuthGuard)
  async getRecord(@CurrentUser('tenantId') tenantId: string, @Param('id') id: string, @CurrentUser('id') actorUserId?: string): Promise<unknown> {
    const record = await this.auditWriter.getRecord(id);

    // S1: kapsam dışı dosyanın kaydı = var olmayan kayıt (aynı 404)
    if (!record || record.tenantId !== tenantId || !(await this.recordCaseVisible(tenantId, actorUserId, record.caseId)) ||
      (await caseRecoveryHidden(this.prisma, tenantId, actorUserId, record.caseId ?? ''))) { // soru 61 (A): hesap kaydı ödemeleri taşır
      throw new NotFoundException(`Record ${id} not found`);
    }

    return record;
  }

  /**
   * GET /interest-engine/records
   *
   * Query calculation records.
   * H6: tenantId YALNIZ auth context'ten; önceki hardcoded 'default' kaldırıldı
   * (o haliyle her tenant'ın kaydı ortak 'default' havuzunda görünür/karışabilirdi).
   */
  @Get('records')
  @UseGuards(JwtAuthGuard)
  async queryRecords(
    @CurrentUser('tenantId') tenantId: string,
    @Query() query: RecordQueryDto,
    @CurrentUser('id') actorUserId?: string,
  ): Promise<unknown[]> {
    if (query.caseId) {
      // S1: kapsam dışı dosya = kaydı olmayan / var olmayan dosya (aynı boş liste)
      if (!(await this.recordCaseVisible(tenantId, actorUserId, query.caseId))) return [];
      await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, { cases: { id: query.caseId } }); // soru 61 (A): boş liste değil, izin nedeni
      return this.auditWriter.getRecordsForCase(query.caseId, tenantId);
    }

    // Return empty for now - would need full query implementation
    return [];
  }

  /**
   * GET /interest-engine/trace/:recordId
   *
   * Get calculation trace for a record.
   * H6: tenant-ownership kaydın kendisinden doğrulanır (aynı 404, existence-oracle yok);
   * traceExporter'a/auditWriter'a dokunulmadı — kontrol yalnız burada.
   */
  @Get('trace/:recordId')
  @UseGuards(JwtAuthGuard)
  async getTrace(@CurrentUser('tenantId') tenantId: string, @Param('recordId') recordId: string, @CurrentUser('id') actorUserId?: string): Promise<unknown> {
    const record = await this.auditWriter.getRecord(recordId);
    // S1: kapsam dışı dosyanın izi = var olmayan iz (aynı 404)
    if (!record || record.tenantId !== tenantId || !(await this.recordCaseVisible(tenantId, actorUserId, record.caseId)) ||
      (await caseRecoveryHidden(this.prisma, tenantId, actorUserId, record.caseId ?? ''))) { // soru 61 (A): hesap kaydı ödemeleri taşır
      throw new NotFoundException(`Trace for record ${recordId} not found`);
    }

    const trace = await this.traceExporter.exportTrace(recordId);

    if (!trace) {
      throw new NotFoundException(`Trace for record ${recordId} not found`);
    }

    return trace;
  }

  /**
   * GET /interest-engine/metrics
   *
   * Get engine metrics.
   * H6: tenantId YALNIZ auth context'ten; query'den alınan (spoofable) değer kaldırıldı.
   */
  @Get('metrics')
  @UseGuards(JwtAuthGuard)
  async getMetrics(@CurrentUser('tenantId') tenantId: string): Promise<unknown> {
    return this.metrics.getDashboardMetrics(tenantId);
  }

  /**
   * GET /interest-engine/health
   *
   * Health check endpoint. H6: bilinçli olarak GUARD'SIZ kalır (monitoring/orchestration
   * erişimi; business veri döndürmez — yalnız sabit {status, timestamp}).
   */
  @Get('health')
  async healthCheck(): Promise<{ status: string; timestamp: string }> {
    return {
      status: 'healthy',
      timestamp: new Date().toISOString(),
    };
  }
}
