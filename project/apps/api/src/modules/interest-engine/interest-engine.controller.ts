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
import { InterestEngineService, PreviewSegment, PreviewWarning } from './interest-engine.service';
import { AuditWriterService } from './audit/audit-writer.service';
import { TraceExporterService } from './trace/trace-exporter.service';
import { InterestEngineMetricsService } from './metrics/interest-engine-metrics.service';
import { CalculationRequest, CalculationResult } from './types/calculation.types';
import { RateEntry } from './rates/rate-entry.entity';
import { CalculationMode } from './types/common.types';
import { InterestTypeCode } from './types/domain.types';
import { roleRefusal } from '../../common/f03-role-refusal';
import { turkeyToday } from '../../common/turkey-calendar';
import { CaseViewScoped } from '../case/case-view-scope.guard';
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
 * Denetim kaydı tutulmaz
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
    /** Hesabın bütün dönemleri; tutarların toplamı `estimatedInterest`'tir. */
    segments: PreviewSegment[];
    warnings: PreviewWarning[];
    engineVersion?: string;
    ruleVersion?: string;
  };
  error?: {
    code: 'RATE_NOT_FOUND' | 'SERVICE_UNAVAILABLE' | 'INVALID_INPUT' | 'INVALID_DATE_RANGE' | 'FIXED_RATE_REQUIRED';
    message: string;
  };
  cached: boolean;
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
   * Form ön izlemesi - denetim kaydı yok, yazma yok. Oran, oturumdaki kiracının bürosuna ait `rate_schedule`
   * satırlarından okunur (dosya bakiyesi ve belgelerle aynı kaynak); dto.tenantId OKUNMAZ. Dönemde oransız gün varsa
   * RATE_NOT_FOUND döner, tahmin üretilmez.
   *
   * @see docs/single-source-of-truth-architecture.md
   */
  @AllowViewerReadOnlyPost() // saf: faiz önizleme (previewCalculation — denetim kaydı yok) — DB yazma / denetim izi / dış çağrı yok (servis kaynağı yan etki haritası)
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async preview(@Body() dto: PreviewRequestDto, @CurrentUser('tenantId') tenantId: string): Promise<PreviewResponseDto> {
    const failure = (code: NonNullable<PreviewResponseDto['error']>['code'], message: string): PreviewResponseDto => ({
      success: false,
      error: { code, message },
      cached: false,
    });
    if (!(Number.isFinite(dto.principalAmount) && dto.principalAmount > 0)) {
      return failure('INVALID_INPUT', 'Hesaplanacak tutarı sıfırdan büyük bir sayı olarak yazın.');
    }
    if (dto.fixedRate != null && !(Number.isFinite(dto.fixedRate) && dto.fixedRate >= 0)) {
      return failure('INVALID_INPUT', 'Yıllık oranı sıfır ya da daha büyük bir yüzde olarak yazın.');
    }
    if (!dto.startDate || !dto.endDate) {
      return failure('INVALID_INPUT', 'Başlangıç ve bitiş tarihini yazın.');
    }
    try {
      const result = await this.interestEngine.previewCalculation({
        principalAmount: dto.principalAmount,
        startDate: dto.startDate,
        endDate: dto.endDate,
        interestType: dto.interestType,
        fixedRate: dto.fixedRate,
        currency: dto.currency,
        tenantId,
      });
      if (!result.success || !result.data) {
        return failure((result.error?.code ?? 'SERVICE_UNAVAILABLE') as NonNullable<PreviewResponseDto['error']>['code'], result.error?.message ?? '');
      }
      return {
        success: true,
        data: {
          estimatedInterest: result.data.estimatedInterest,
          currentRate: result.data.currentRate,
          days: result.data.days,
          interestType: dto.interestType,
          segments: result.segments ?? [],
          warnings: result.warnings ?? [],
          engineVersion: result.versions?.engineVersion,
          ruleVersion: result.versions?.ruleVersion,
        },
        cached: false,
      };
    } catch (error) {
      if (roleRefusal(error)) throw error; // kısıtlı profil: açık 403 (AllExceptionsFilter)
      console.error('[InterestEngine] Preview error:', error);
      return failure('SERVICE_UNAVAILABLE', 'Faiz şu anda hesaplanamıyor. Biraz sonra yeniden deneyin; sürerse sistem yöneticinize başvurun.');
    }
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
    if (!record || record.tenantId !== tenantId || !(await this.recordCaseVisible(tenantId, actorUserId, record.caseId))) {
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
    if (!record || record.tenantId !== tenantId || !(await this.recordCaseVisible(tenantId, actorUserId, record.caseId))) {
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
