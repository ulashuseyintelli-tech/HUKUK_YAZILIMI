/**
 * Task 17.4 - Interest Engine Controller
 * 
 * POST /interest-engine/preview
 * GET /interest-engine/records/:id
 * GET /interest-engine/records/:id/diff
 */

import { INTEREST_TYPE_CATALOG, UNSUPPORTED_INTEREST_CLAIMS } from './supported-types/interest-type-catalog';
import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Optional,
  UseGuards,
} from '@nestjs/common';
// G4c-2: read-only bakiye endpoint (auth-context tenantId)
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CaseBalanceService, CaseBalanceResult } from './orchestration/case-balance.service';
import { CaseBalanceDisplay, toCaseBalanceDisplay } from './orchestration/case-balance-display';
import { readVerifiedCaseBalance } from './orchestration/collection-split-check';
import { InterestEngineService, PreviewSegment, PreviewWarning } from './interest-engine.service';
import { CalculationRecordService } from './calculation-record/calculation-record.service';
import { InterestEngineMetricsService } from './metrics/interest-engine-metrics.service';
import { CalculationMode } from './types/common.types';
import { InterestTypeCode } from './types/domain.types';
import { roleRefusal } from '../../common/f03-role-refusal';
import { turkeyToday } from '../../common/turkey-calendar';
import { calendarDayInput } from '../../common/calendar-day-input';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { caseRecoveryHidden } from '../work-scope-permission/case-recovery-scope';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { FX_CLAIM_FORM_OPTIONS, FX_TL_EQUIVALENT_WARNING } from '../case/fx-claim/fx-claim';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

// ═══════════════════════════════════════════════════════════════════════════
// DTOs
// ═══════════════════════════════════════════════════════════════════════════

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
    code: 'RATE_NOT_FOUND' | 'SERVICE_UNAVAILABLE' | 'INVALID_INPUT' | 'INVALID_DATE_RANGE' | 'FIXED_RATE_REQUIRED' | 'UNSUPPORTED_INTEREST_TYPE';
    message: string;
  };
  cached: boolean;
}

export interface RecordQueryDto {
  caseId?: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// CONTROLLER
// ═══════════════════════════════════════════════════════════════════════════

@Controller('interest-engine')
export class InterestEngineController {
  constructor(
    private readonly interestEngine: InterestEngineService,
    private readonly metrics: InterestEngineMetricsService,
    private readonly caseBalance: CaseBalanceService,
    private readonly records: CalculationRecordService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Müvekkil mali izni ve tahsilat ayrımı denetimi okuması; test modülleri sağlamayabilir (eksikse kapalı).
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
    const date = calendarDayInput(asOfDate) ?? turkeyToday();
    return readVerifiedCaseBalance(this.prisma, this.caseBalance, { tenantId, caseId }, date);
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
    const date = calendarDayInput(asOfDate) ?? turkeyToday();
    const balance = await readVerifiedCaseBalance(this.prisma, this.caseBalance, { tenantId, caseId }, date);
    return toCaseBalanceDisplay({ tenantId, caseId, balance });
  }

  /**
   * GET /interest-engine/types — formların faiz türü seçenekleri ve hesaplanmayan türlerin nedenleri (K-19, K-27).
   * Sabit liste; kiracı verisi içermez.
   */
  @Get('types')
  @UseGuards(JwtAuthGuard)
  getTypes() {
    return {
      turler: INTEREST_TYPE_CATALOG,
      hesaplanmayanlar: UNSUPPORTED_INTEREST_CLAIMS,
      dovizTalepBicimleri: FX_CLAIM_FORM_OPTIONS,
      dovizTlKarsiligiUyarisi: FX_TL_EQUIVALENT_WARNING,
    };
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
    const startedAt = Date.now();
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
      const succeeded = result.success && !!result.data;
      this.metrics.recordCalculation(CalculationMode.PREVIEW, Date.now() - startedAt, result.segments?.length ?? 0, succeeded, tenantId);
      if (!result.success || !result.data) {
        if (result.error) this.metrics.recordPolicyBlock(result.error.code, CalculationMode.PREVIEW, tenantId);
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

  /** GET /interest-engine/records/:id — belge / rapor anında saklanan hesap (girdi, oran satırları, dönemler, sürümler, sonuç). */
  @Get('records/:id')
  @UseGuards(JwtAuthGuard)
  async getRecord(@CurrentUser('tenantId') tenantId: string, @Param('id') id: string, @CurrentUser('id') actorUserId?: string) {
    // H6 + S1 + soru 61 (A): başka kiracının, kapsam dışı ya da mali izni olmayan dosyanın kaydı, var olmayan kayıtla aynı 404'ü alır (kayıt ödemeleri taşır)
    const record = await this.records.get(tenantId, id);
    if (!record || !(await this.recordCaseVisible(tenantId, actorUserId, record.caseId)) || (await caseRecoveryHidden(this.prisma, tenantId, actorUserId, record.caseId))) {
      throw new NotFoundException(`Record ${id} not found`);
    }
    return record;
  }

  /** GET /interest-engine/records/:id/diff — saklanan hesabın bugünkü veri ve kuralla farkı. Yazmaz. */
  @Get('records/:id/diff')
  @UseGuards(JwtAuthGuard)
  async getRecordDiff(@CurrentUser('tenantId') tenantId: string, @Param('id') id: string, @CurrentUser('id') actorUserId?: string) {
    // H6 + S1 + soru 61 (A): başka kiracının, kapsam dışı ya da mali izni olmayan dosyanın kaydı, var olmayan kayıtla aynı 404'ü alır (kayıt ödemeleri taşır)
    const record = await this.records.get(tenantId, id);
    if (!record || !(await this.recordCaseVisible(tenantId, actorUserId, record.caseId)) || (await caseRecoveryHidden(this.prisma, tenantId, actorUserId, record.caseId))) {
      throw new NotFoundException(`Record ${id} not found`);
    }
    return this.records.compareWithCurrent(tenantId, id);
  }

  /** GET /interest-engine/records?caseId= — dosyanın hesap kayıtları, yeniden eskiye. Dosya verilmezse liste boştur. */
  @Get('records')
  @UseGuards(JwtAuthGuard)
  async queryRecords(@CurrentUser('tenantId') tenantId: string, @Query() query: RecordQueryDto, @CurrentUser('id') actorUserId?: string) {
    // S1: kapsam dışı dosya = kaydı olmayan / var olmayan dosya (aynı boş liste). Dizi verilen caseId dosya çözmez.
    if (typeof query.caseId !== 'string' || !(await this.recordCaseVisible(tenantId, actorUserId, query.caseId))) return [];
    await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, { cases: { id: query.caseId } }); // soru 61 (A): boş liste değil, izin nedeni
    return this.records.listForCase(tenantId, query.caseId);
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
