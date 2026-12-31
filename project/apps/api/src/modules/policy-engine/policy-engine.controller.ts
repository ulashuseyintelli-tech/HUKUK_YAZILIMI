/**
 * Policy Engine Controller
 *
 * CPE REST API endpoints.
 *
 * Endpoints:
 * - POST /api/policy-engine/cases/:caseId/can-perform-action
 * - GET /api/policy-engine/cases/:caseId/next-actions
 * - POST /api/policy-engine/cases/:caseId/action-executed
 * - GET /api/policy-engine/cases/:caseId/decision-history
 *
 * B1 hardening: class-level JwtAuthGuard + controller-seviyesinde tenant-ownership
 * kontrolü (case {id,tenantId} ile bulunamazsa 404). CasePolicyEngine/DecisionLoggerService
 * imzaları DEĞİŞMEDİ — iç çağıranlar (expense-gate, uyap, address-discovery, automation,
 * stage-trigger) servisi doğrudan DI ile çağırıyor, bu controller'dan etkilenmez.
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
  Logger,
  UseGuards,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { Allow, IsBoolean, IsDefined, IsEnum, IsInt, IsNotEmpty, IsOptional, IsString, ValidateNested } from 'class-validator';
import { readCaseDebtMetrics } from './case-debt-metrics';
import { CasePolicyEngine } from './case-policy-engine.service';
import { DecisionLoggerService } from './decision-logger';
import { ActionCode } from './types/action-code.enum';
import { Scope } from './types/scope.enum';
import { ActionContext, ActionResult } from './types/policy-decision.interface';
import { AdminGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

// ============================================
// DTOs
// ============================================

// Güvenlik paketi 01 P1 / K3 (owner Ek 90): karar bağlamı (`context`) istemciden ALINMAZ — sunucuda üretilir.
// `context` içinde `authenticatedUserId` / `tenantId` / `actingLawyerId` gibi aktör alanları vardı (aktör sahteciliği yüzeyi).
// Gövdede `context` anahtarı gelirse 400 CPE_CLIENT_CONTEXT_REJECTED (UYUMLULUK DEĞİŞİKLİĞİ; uç korunur).
// Y-46: alanlar doğrulama işareti taşır; işaretsiz alan üretimdeki doğrulama kipinde (whitelist) 400 ile reddedilirdi.
const ACTION_CODE_MESSAGE = 'İşlem kodu (actionCode) geçersiz.';

/**
 * Owner kararı 27.12.2026, soru 4 (E2 onaylanmadı): alan doğrulama işareti TAŞIMAZ; üretimdeki doğrulama kipi işlem kodu ya da bağlam
 * taşıyan gövdeyi 400 ile reddeder. Kodsuz gövdeyi işleyici reddeder (E1). Uç bugün hiçbir gövdeyle karar üretmez; çağıran ekran yoktur.
 */
class CanPerformActionDto {
  actionCode: ActionCode;
}

export const CPE_CLIENT_CONTEXT_REJECTED = 'CPE_CLIENT_CONTEXT_REJECTED';
export const CPE_ACTION_EXECUTION_UNVERIFIED = 'CPE_ACTION_EXECUTION_UNVERIFIED';

/** `newFacts` istemciden ALINMAZ: dosya olgusunu sunucu üretir (listede olmadığı için 400). */
class ActionExecutedResultDto implements Omit<ActionResult, 'newFacts'> {
  @IsBoolean({ message: 'İşlem sonucu (result.success) doğru / yanlış olmalıdır.' })
  success: boolean;

  @IsOptional()
  @IsString()
  errorCode?: string;

  @IsOptional()
  @IsString()
  errorMessage?: string;

  @IsOptional()
  @IsInt()
  expectedStateVersion?: number;
}

class ActionExecutedDto {
  @IsEnum(ActionCode, { message: ACTION_CODE_MESSAGE })
  actionCode: ActionCode;

  /** Kabul edilmez; işleyici CPE_CLIENT_CONTEXT_REJECTED ile reddeder. */
  @Allow()
  context?: unknown;

  @IsDefined({ message: 'İşlem sonucu (result) zorunludur.' })
  @ValidateNested()
  @Type(() => ActionExecutedResultDto)
  result: ActionExecutedResultDto;

  @IsString()
  @IsNotEmpty({ message: 'Yürütme kimliği (executionId) boş olamaz.' })
  executionId: string;
}

class NextActionsQueryDto {
  @IsOptional()
  @IsEnum(Scope)
  scope?: Scope;

  @IsOptional()
  @IsString()
  debtorId?: string;

  @IsOptional()
  @IsString()
  assetId?: string;

  @IsOptional()
  @IsString()
  expenseId?: string;
}

/** K3: istemci karar bağlamı göndermez. Dosya sorgusundan ÖNCE reddedilir (yan etki yok). */
function rejectClientContext(dto: unknown): void {
  if (dto && typeof dto === 'object' && Object.prototype.hasOwnProperty.call(dto, 'context')) {
    throw new BadRequestException({
      code: CPE_CLIENT_CONTEXT_REJECTED,
      message: 'Karar bağlamı (context) istemciden kabul edilmez; bağlam sunucuda üretilir.',
    });
  }
}

// ============================================
// Controller
// ============================================

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER "eylem yürütüldü" kancasını tetikleyemez (`action-executed`); `can-perform-action` saf değerlendirme → açık. Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('policy-engine')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class PolicyEngineController {
  private readonly logger = new Logger(PolicyEngineController.name);

  constructor(
    private readonly cpe: CasePolicyEngine,
    private readonly decisionLogger: DecisionLoggerService,
    private readonly prisma: PrismaService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Eksikse borca dayanan öneri üretilmez ve nedeni yazılır.
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {}

  /**
   * B1 hardening: case'in çağıran tenant'a mı ait olduğunu kontrol eder.
   * case-status.service.ts changeStatus'daki (P2b-2c-1) tenant-scoped lookup deseniyle aynı.
   */
  private async caseBelongsToTenant(tenantId: string, caseId: string): Promise<boolean> {
    const exists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });
    return !!exists;
  }

  private async assertCaseInTenant(tenantId: string, caseId: string): Promise<void> {
    if (!(await this.caseBelongsToTenant(tenantId, caseId))) {
      throw new NotFoundException('Dosya bulunamadı');
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - PolicyEngineController.canPerformAction() → POST /policy-engine/cases/:caseId/can-perform-action
  /// B1 hardening: class-level JwtAuthGuard + tenant-ownership kontrolü eklendi (önceden guard'sızdı).
  /// Güvenlik paketi 01 P1 / K3: istemci `context`'i 400 ile reddedilir; bağlam sunucuda (tenant + kimliği doğrulanmış kullanıcı +
  /// değerlendirme anı) üretilir. Yanıt biçimi `{ success, data: decision }` DEĞİŞMEDİ.
  /// </remarks>
  /**
   * POST /api/policy-engine/cases/:caseId/can-perform-action
   *
   * Bir aksiyonun yapılıp yapılamayacağını kontrol eder.
   */
  @AllowViewerReadOnlyPost() // saf: politika değerlendirmesi (CasePolicyEngine.canPerformAction yalnız hesaplar) — DB yazma / denetim izi / dış çağrı yok (servis yan etki haritası)
  @Post('cases/:caseId/can-perform-action')
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  async canPerformAction(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Body() dto: CanPerformActionDto,
    @CurrentUser('id') authenticatedUserId?: string,
  ) {
    rejectClientContext(dto);
    // Y-46 (E1): kodsuz ya da bilinmeyen kodlu istek karar satırı yazmadan 400 alır.
    if (!Object.values(ActionCode).includes(dto?.actionCode)) throw new BadRequestException(ACTION_CODE_MESSAGE);
    await this.assertCaseInTenant(tenantId, caseId);
    this.logger.log(`canPerformAction: ${dto?.actionCode} for case ${caseId}`);

    // Sunucu tarafı bağlam: aktör yalnız kimliği doğrulanmış kullanıcıdan (req.user.id), tenant yalnız JWT'den.
    const context: ActionContext = {
      tenantId,
      authenticatedUserId,
      evaluatedAt: new Date(),
    };

    const decision = await this.cpe.canPerformAction(
      tenantId,
      caseId,
      dto?.actionCode,
      context,
    );

    return {
      success: true,
      data: decision,
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - PolicyEngineController.getNextActions() → GET /policy-engine/cases/:caseId/next-actions
  /// B1 hardening: class-level JwtAuthGuard + tenant-ownership kontrolü eklendi (önceden guard'sızdı).
  /// </remarks>
  /**
   * GET /api/policy-engine/cases/:caseId/next-actions
   *
   * Dosya için önerilen aksiyonları döndürür. Borç hesaplanamadıysa ya da kişinin mali izni yoksa borca dayanan öneri
   * verilmez; nedeni `meta.debtUnavailableReason`dadır.
   */
  @Get('cases/:caseId/next-actions')
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getNextActions(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query() query: NextActionsQueryDto,
    @CurrentUser('id') actorUserId?: string,
  ) {
    await this.assertCaseInTenant(tenantId, caseId);
    this.logger.log(`getNextActions for case ${caseId}`);

    // Build context from query params
    const context: ActionContext | undefined = 
      (query.debtorId || query.assetId || query.expenseId)
        ? {
            debtorId: query.debtorId,
            assetId: query.assetId,
            expenseId: query.expenseId,
          }
        : undefined;

    const debt = await readCaseDebtMetrics(this.prisma, this.caseBalance, { tenantId, caseId, actorUserId });
    const recommendations = await this.cpe.getNextActions(
      tenantId,
      caseId,
      query.scope,
      context,
      debt.metrics,
    );

    return {
      success: true,
      data: recommendations,
      meta: {
        count: recommendations.length,
        scope: query.scope || 'ALL',
        ...(debt.unavailableReason ? { debtUnavailableReason: debt.unavailableReason } : {}),
      },
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - PolicyEngineController.onActionExecuted() → POST /policy-engine/cases/:caseId/action-executed
  /// B1 hardening: class-level JwtAuthGuard + tenant-ownership kontrolü eklendi (önceden guard'sızdı,
  /// kimliksiz istekle Case.workflowStage değiştirilebiliyordu).
  /// </remarks>
  /**
   * POST /api/policy-engine/cases/:caseId/action-executed
   *
   * Aksiyon tamamlandıktan sonra state günceller.
   */
  @Post('cases/:caseId/action-executed')
  // Y-46: gövde sözleşmesi onarılınca uç ilk kez çalışır hâle geldi. İstemci beyanıyla yürütme kaydı yazdığı için yalnız ADMIN kullanır
  // (kısıtlayıcı yön; ekrandan çağıranı yok). Kapsamdan SONRA sorulur: kapsam dışı dosya yöneticiye de 404 verir.
  // Owner kararı S16-A (31.12.2026): işlemin gerçekten yapıldığı istemci beyanından doğrulanamaz. Uç hiçbir gövdeyle yürütme kaydı
  // yazmaz; kaydı yalnız işlemi yapan sunucu akışı motoru doğrudan çağırarak yazar. Kapılar ve gövde denetimi aynen durur.
  @UseGuards(AdminGuard)
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @HttpCode(HttpStatus.OK)
  async onActionExecuted(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Body() dto: ActionExecutedDto,
  ): Promise<never> {
    rejectClientContext(dto);
    await this.assertCaseInTenant(tenantId, caseId);
    throw new ConflictException({
      code: CPE_ACTION_EXECUTION_UNVERIFIED,
      message: 'İşlemin gerçekten yapıldığı bu bildirimle doğrulanamaz; kayıt yazılmadı. Sonuç, işlem kendi ekranından yapıldığında sistem tarafından kaydedilir.',
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - PolicyEngineController.getDecisionHistory() → GET /policy-engine/cases/:caseId/decision-history
  /// B1 hardening: class-level JwtAuthGuard + tenant-ownership kontrolü eklendi (önceden guard'sızdı).
  /// </remarks>
  /**
   * GET /api/policy-engine/cases/:caseId/decision-history
   *
   * Dosya için karar geçmişini döndürür.
   */
  @Get('cases/:caseId/decision-history')
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getDecisionHistory(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('actionCode') actionCode?: ActionCode,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    await this.assertCaseInTenant(tenantId, caseId);
    this.logger.log(`getDecisionHistory for case ${caseId}`);

    const history = await this.decisionLogger.getDecisionHistory(caseId, {
      actionCode,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });

    return {
      success: true,
      data: history,
      meta: {
        count: history.length,
      },
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - PolicyEngineController.getDecision() → GET /policy-engine/decisions/:decisionId
  /// B1 hardening: class-level JwtAuthGuard + karar kaydının caseId'si üzerinden tenant-ownership
  /// kontrolü (decision-logger imzası DEĞİŞMEDİ). Bulunamadı/cross-tenant AYNI yanıtı döner (sızdırma yok).
  /// </remarks>
  /**
   * GET /api/policy-engine/decisions/:decisionId
   *
   * Belirli bir karar detayını döndürür.
   */
  @Get('decisions/:decisionId')
  async getDecision(
    @CurrentUser('tenantId') tenantId: string,
    @Param('decisionId') decisionId: string,
    @CurrentUser('id') actorUserId?: string,
  ) {
    this.logger.log(`getDecision: ${decisionId}`);
    const decision = await this.decisionLogger.getDecision(decisionId);
    // S6: kararın dosyası aktöre görünmüyorsa karar da görünmez (var olmayan kararla aynı yanıt).
    const viewScope = requireCaseViewScope(this.caseViewScope);
    if (
      !decision ||
      !(await this.caseBelongsToTenant(tenantId, decision.caseId)) ||
      (viewScope && !(await viewScope.isCaseVisible(tenantId, actorUserId, decision.caseId)))
    ) {
      return {
        success: false,
        error: 'Decision not found',
      };
    }

    return {
      success: true,
      data: decision,
    };
  }

  /**
   * GET /api/policy-engine/health
   * 
   * Health check endpoint.
   */
  @Get('health')
  async health() {
    return {
      success: true,
      service: 'CasePolicyEngine',
      status: 'healthy',
      timestamp: new Date().toISOString(),
    };
  }
}
