import { Controller, Get, Post, Body, Param, Query, UseGuards, Request } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsDateString, IsString, IsOptional, IsIn, Matches, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { LimitationEngineService, LimitationCheckResult, EnforcementRecommendation } from './limitation-engine.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { LimitationWarningService } from './limitation-warning.service';
import { CaseViewScoped, CaseViewScopedBy } from '../case/case-view-scope.guard';
import { dayInput } from '../../common/calendar-day.validator';

// ============================================
// DTO'LAR
// ============================================

export class CheckLimitationDto {
  @IsString()
  caseType: string;

  @IsOptional()
  @IsString()
  claimTypeCode?: string;

  @IsOptional()
  @IsString()
  startDate?: string;

  @IsOptional()
  @IsString()
  instrumentType?: string;

  @IsOptional()
  @IsString()
  role?: string;

  @IsOptional()
  @IsString()
  lastInterruptionDate?: string;
}

export class RecommendEnforcementDto {
  @IsOptional()
  hasJudgment?: boolean;

  @IsOptional()
  @IsString()
  judgmentDate?: string;

  @IsOptional()
  hasInstrument?: boolean;

  @IsOptional()
  @IsString()
  instrumentType?: string;

  @IsOptional()
  @IsString()
  instrumentStartDate?: string;

  @IsOptional()
  @IsString()
  generalStartDate?: string;

  @IsOptional()
  @IsString()
  role?: string;
}

const START_DATE_MESSAGE = 'Başlangıç tarihi geçersiz. Tarihi YYYY-AA-GG biçiminde gönderin.';

export class LogLimitationRiskDto {
  @IsOptional()
  @IsString()
  caseId?: string;

  @IsString()
  claimTypeCode: string;

  @IsOptional()
  @IsString()
  role?: string;

  // Yalnız ISO tarih: `new Date('03.04.2024')` hata vermez, 4 Mart okur; hafta / saat kısaltmaları ise Invalid Date üretir.
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/, { message: START_DATE_MESSAGE })
  @IsDateString({ strict: true }, { message: START_DATE_MESSAGE })
  startDateInput?: string;

  @IsIn(['GREEN', 'YELLOW', 'RED', 'UNKNOWN'])
  level: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';

  @IsOptional()
  @IsIn(['PROCEED', 'BACK'])
  ackAction?: 'PROCEED' | 'BACK';
}

const WARNING_ID = /^[A-Za-z0-9-]{16,64}$/;
const WARNING_ID_MESSAGE = 'Uyarı kimliği geçersiz';

export class CreateLimitationWarningDto {
  @Matches(WARNING_ID, { message: WARNING_ID_MESSAGE })
  warningId: string;

  @IsString()
  @MaxLength(50)
  caseType: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: START_DATE_MESSAGE })
  @IsDateString({ strict: true }, { message: START_DATE_MESSAGE })
  startDate: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  instrumentType?: string;
}

export class LimitationWarningEventDto {
  @IsIn(['SHOWN', 'SEEN'])
  event: 'SHOWN' | 'SEEN';

  @IsOptional()
  @IsString()
  caseId?: string;
}

/** Alınan aksiyon (`ACTION`) ya da gerekçeli avukat kararı (`DECISION`). */
export class LimitationResolutionDto {
  @IsIn(['ACTION', 'DECISION'])
  kind: 'ACTION' | 'DECISION';

  @IsString()
  @MaxLength(2000)
  note: string;
}

export class LinkLimitationWarningsDto {
  @IsArray()
  @ArrayMaxSize(50)
  @Matches(WARNING_ID, { each: true, message: WARNING_ID_MESSAGE })
  warningIds: string[];

  /** Ekranda denetlenemeyen kalemler (denetim hata verdi ya da yanıtı beklenmedi). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CreateLimitationWarningDto)
  unchecked?: CreateLimitationWarningDto[];
}

// ============================================
// CONTROLLER
// ============================================

// F02-D-2 dilim 3 (owner "Burada başla" + ek talimat 30.10.2026): VIEWER zamanaşımı risk kaydı YAZAMAZ (`log-risk` → LimitationRiskLog). Kontrol ve öneri saf hesap → açık.
// Ölçülen boşluk: yalnız JWT; LimitationEngineService rol sormuyor. Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`.
@Controller('limitation-engine')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class LimitationEngineController {
  constructor(
    private readonly limitationEngine: LimitationEngineService,
    private readonly warnings: LimitationWarningService,
  ) {}

  /**
   * Tüm zamanaşımı kurallarını getir
   * GET /limitation-engine/rules
   */
  @Get('rules')
  getAllRules() {
    return {
      rules: this.limitationEngine.getAllRules(),
      settings: this.limitationEngine.getSettings(),
    };
  }

  /**
   * Belirli takip türü için kuralları getir
   * GET /limitation-engine/rules?caseType=KAMBIYO
   */
  @Get('rules/by-case-type')
  getRulesForCaseType(@Query('caseType') caseType: string) {
    return {
      caseType,
      rules: this.limitationEngine.getRulesForCaseType(caseType),
    };
  }

  /**
   * Zamanaşımı kontrolü yap
   * POST /limitation-engine/check
   */
  @AllowViewerReadOnlyPost() // saf: zamanaşımı kontrol hesabı — DB yazma / denetim izi / dış çağrı yok (servis kaynağı yan etki haritası)
  @Post('check')
  async checkLimitation(@Body() dto: CheckLimitationDto): Promise<LimitationCheckResult> {
    return this.limitationEngine.checkBeforeEnforcement({
      caseType: dto.caseType,
      claimTypeCode: dto.claimTypeCode,
      startDate: dayInput(dto.startDate, 'Başlangıç tarihi') ?? null,
      instrumentType: dto.instrumentType,
      role: dto.role,
      lastInterruptionDate: dayInput(dto.lastInterruptionDate, 'Son kesilme tarihi') ?? null,
    });
  }

  /**
   * Takip türü önerisi al
   * POST /limitation-engine/recommend
   */
  @AllowViewerReadOnlyPost() // saf: takip yolu önerisi hesabı — DB yazma / denetim izi / dış çağrı yok (servis kaynağı yan etki haritası)
  @Post('recommend')
  async recommendEnforcement(@Body() dto: RecommendEnforcementDto): Promise<{ recommendations: EnforcementRecommendation[] }> {
    const recommendations = await this.limitationEngine.recommendEnforcementType({
      hasJudgment: dto.hasJudgment,
      judgmentDate: dayInput(dto.judgmentDate, 'İlam tarihi') ?? null,
      hasInstrument: dto.hasInstrument,
      instrumentType: dto.instrumentType,
      instrumentStartDate: dayInput(dto.instrumentStartDate, 'Senet başlangıç tarihi') ?? null,
      generalStartDate: dayInput(dto.generalStartDate, 'Genel başlangıç tarihi') ?? null,
      role: dto.role,
    });

    return { recommendations };
  }

  /**
   * Zamanaşımı risk logunu kaydet
   * POST /limitation-engine/log-risk
   */
  @Post('log-risk')
  @CaseViewScopedBy('body', 'caseId', { optional: true }) // K-EK-09: dosya verildiyse kapsam ister (kapsam dışı / yok aynı 404); dosya açılmadan da kaydedilir
  async logRisk(@Request() req: any, @Body() dto: LogLimitationRiskDto) {
    const { tenantId, id: userId } = req.user; // JwtStrategy kullanıcı satırını verir; `userId` alanı yoktur (Y-45)

    await this.limitationEngine.logLimitationRisk(tenantId, userId, dto.caseId || null, {
      claimTypeCode: dto.claimTypeCode,
      role: dto.role,
      startDateInput: dayInput(dto.startDateInput, 'Başlangıç tarihi') ?? null,
      baseStartUsed: dayInput(dto.startDateInput, 'Başlangıç tarihi') ?? null,
      expiryDate: null,
      daysLeft: null,
      level: dto.level,
      ackAction: dto.ackAction,
    });

    return { success: true };
  }

  /** R06 / S30 — taslakta oluşan uyarının kaydı (düzeyi sunucu hesaplar). */
  @Post('warnings')
  async createWarning(@Request() req: any, @Body() dto: CreateLimitationWarningDto) {
    return this.warnings.create(req.user, dto);
  }

  /** R06 / S30 — uyarı gösterildi / avukat "gördüm" dedi; ayrı kayıtlardır. */
  @Post('warnings/:warningId/events')
  @CaseViewScopedBy('body', 'caseId', { optional: true }) // dosyaya bağlı uyarıda dosya kimliği zorunlu; servis eşleştirir
  async recordWarningEvent(@Request() req: any, @Param('warningId') warningId: string, @Body() dto: LimitationWarningEventDto) {
    return this.warnings.record(req.user, warningId, dto.event, dto.caseId);
  }

  /** R06 / S30 — açılan dosyaya taslak uyarılarını ve denetlenemeyen kalemleri bağla; her uyarıya takip görevi açılır. */
  @Post('cases/:caseId/warnings')
  @CaseViewScoped()
  async linkWarnings(@Request() req: any, @Param('caseId') caseId: string, @Body() dto: LinkLimitationWarningsDto) {
    return this.warnings.linkToCase(req.user, caseId, dto.warningIds, dto.unchecked);
  }

  /** Owner kararı 27.12.2026, soru 30 — alınan aksiyon ya da gerekçeli avukat kararı; takip görevi bu kayıt olmadan kapanmaz. */
  @Post('cases/:caseId/warnings/:warningId/resolution')
  @CaseViewScoped()
  async resolveWarning(@Request() req: any, @Param('caseId') caseId: string, @Param('warningId') warningId: string, @Body() dto: LimitationResolutionDto) {
    return this.warnings.resolve(req.user, caseId, warningId, dto);
  }

  @Get('cases/:caseId/warnings')
  @CaseViewScoped()
  async listWarnings(@Request() req: any, @Param('caseId') caseId: string) {
    return this.warnings.listForCase(req.user, caseId);
  }

  /**
   * Uyarı seviyesi bilgilerini getir
   * GET /limitation-engine/warning-levels
   */
  @Get('warning-levels')
  getWarningLevels() {
    return {
      GREEN: this.limitationEngine.getWarningLevelInfo('GREEN'),
      YELLOW: this.limitationEngine.getWarningLevelInfo('YELLOW'),
      RED: this.limitationEngine.getWarningLevelInfo('RED'),
      UNKNOWN: this.limitationEngine.getWarningLevelInfo('UNKNOWN'),
    };
  }

  /**
   * Modal metinlerini getir
   * GET /limitation-engine/modal-texts
   */
  @Get('modal-texts')
  getModalTexts() {
    return {
      YELLOW: this.limitationEngine.getModalTexts('YELLOW'),
      RED: this.limitationEngine.getModalTexts('RED'),
      UNKNOWN: this.limitationEngine.getModalTexts('UNKNOWN'),
    };
  }
}
