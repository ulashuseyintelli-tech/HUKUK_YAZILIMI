import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Optional,
  Param,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { caseRecoveryHidden, hideClaimRecovery } from '../work-scope-permission/case-recovery-scope';
import { isoCalendarDay } from '../../common/calendar-day.validator';
import { calendarDayInput } from '../../common/calendar-day-input';
import { ClaimInterestChoiceService } from './claim-interest-choice.service';
import { ClaimItemService } from './claim-item.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import {
  CreateClaimItemDto,
  UpdateClaimItemDto,
  AutoGenerateClaimItemsDto,
  CalculateInterestDto,
  CekFormationPreviewDto,
  InterestType,
} from './dto/claim-item.dto';
import { previewCekFormation } from './formation-cek/cek-formation-preview';
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';

/** Masraf / fer'inin borca girdiği gün; ödeme mahsubu bu günü kullanır. Yazılmışsa geçerli bir takvim günü olmalı. */
function itemDayOf(value: string | undefined): string | undefined {
  if (value == null || value === '') return undefined;
  const day = isoCalendarDay(value);
  if (!day) throw new BadRequestException('Kalemin günü geçerli bir gün değil.');
  return day;
}

@Controller('claim-items')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class ClaimItemController {
  constructor(
    private readonly service: ClaimItemService,
    // Yalnız müvekkil mali izni okuması; test modülleri sağlamayabilir (eksikse kapalı).
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly interestChoice?: ClaimInterestChoiceService,
  ) {}

  // Alacak kalemi oluştur
  @Post()
  @CaseViewScopedBy('body') // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async create(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Body() dto: CreateClaimItemDto,
  ) {
    const data = await this.service.createFromUser(tenantId, actorUserId, dto);
    return { success: true, data };
  }

  // Dosyanın alacak kalemlerini getir
  @Get('case/:caseId')
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async findByCaseId(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @CurrentUser('id') actorUserId?: string, // sonda: mevcut konumsal çağrılar değişmez
  ) {
    const hidden = await caseRecoveryHidden(this.prisma, tenantId, actorUserId, caseId);
    const data = await this.service.findByCaseId(tenantId, caseId, hidden);
    // Soru 61 (A): takipte istenen tutar görünür, tahsil edilen tutar müvekkil mali izni ister.
    return { success: true, data: hidden ? data.map(hideClaimRecovery) : data };
  }

  // Tek alacak kalemi getir
  @Get(':id')
  @CaseViewScopedByObject('claimItem', 'id') // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async findOne(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @CurrentUser('id') actorUserId?: string, // sonda: mevcut konumsal çağrılar değişmez
  ) {
    const data = await this.service.findOne(tenantId, id);
    return { success: true, data: (await caseRecoveryHidden(this.prisma, tenantId, actorUserId, data?.caseId)) ? hideClaimRecovery(data) : data };
  }


  // S23: iki faiz hesabı ve farkı; yalnız hesaplar, hiçbir şey yazmaz.
  @Get(':id/interest-alternatives')
  @ClientFinanceScoped('claimItem', 'id') // hesap tahsilatı düşer; müvekkil mali izni ister
  @CaseViewScopedByObject('claimItem', 'id')
  async interestAlternatives(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('asOfDate') asOfDate?: string,
    @Query('contractRatePercent') contractRatePercent?: string,
    @Query('contractRateScheduleIndex') contractRateScheduleIndex?: string,
  ) {
    if (!this.interestChoice) throw new ServiceUnavailableException('Faiz hesabı şu anda yapılamıyor.');
    const number = (text?: string) => (text ? Number(text) : undefined);
    const stated = { contractRatePercent: number(contractRatePercent), contractRateScheduleIndex: number(contractRateScheduleIndex) };
    return { success: true, data: await this.interestChoice.alternatives(tenantId, id, calendarDayInput(asOfDate), stated) };
  }

  // Alacak kalemi güncelle
  @Put(':id')
  @CaseViewScopedByObject('claimItem', 'id') // K-EK-09: yazım dosya kapsamı ister (dosya kalem satırından; kapsam dışı / yok aynı 404)
  async update(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('id') id: string,
    @Body() dto: UpdateClaimItemDto,
  ) {
    const data = await this.service.updateFromUser(tenantId, actorUserId, id, dto);
    return { success: true, data };
  }

  // Alacak kalemi sil
  @Delete(':id')
  @ClientFinanceScoped('claimItem', 'id') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScopedByObject('claimItem', 'id') // K-EK-09: yazım dosya kapsamı ister (dosya kalem satırından; kapsam dışı / yok aynı 404)
  async remove(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('id') id: string,
  ) {
    const data = await this.service.removeFromUser(tenantId, actorUserId, id);
    return { success: true, message: 'Alacak kalemi silme talebi onaya gönderildi', data };
  }

  // Evraktan otomatik alacak kalemleri oluştur
  @Post('auto-generate')
  @CaseViewScopedBy('body') // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async autoGenerate(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Body() dto: AutoGenerateClaimItemsDto,
  ) {
    // K3: insan isteği insan yazma politikasından geçer (sistem yazıcısı autoGenerateFromDocument DEĞİL).
    const data = await this.service.autoGenerateFromUser(tenantId, actorUserId, dto);
    return { success: true, data };
  }

  /**
   * @deprecated Faiz ön hesabı: POST /interest-engine/preview; dosya bakiyesi: GET /interest-engine/case/:caseId/balance
   * Bu endpoint geriye uyumluluk için korunuyor.
   */
  @Post('calculate-interest')
  @AllowViewerReadOnlyPost() // okuma/hesap: yazma YAPMAZ (kaynaktan dogrulandi)
  async calculateInterest(@Body() dto: CalculateInterestDto) {
    const data = await this.service.calculateInterest(dto);
    return { success: true, data, _deprecated: 'Use /api/interest-engine/preview for accurate calculations' };
  }

  /**
   * K3-L Faz 2b — TASLAK çek tazminatı önizlemesi (sihirbaz; dosya henüz yok). SALT HESAP: veritabanına erişmez,
   * hiçbir kayıt/onay üretmez. Çıktı "Taslak — onay bekliyor, gönderime hazır değil" olarak işaretlidir; kesin kalem
   * yalnız K3 onayıyla oluşur. Girdi eksikse tutar üretilmez (VERI_EKSIK).
   * POST /claim-items/cek-formation/preview
   */
  @Post('cek-formation/preview')
  @AllowViewerReadOnlyPost() // okuma/hesap: yazma YAPMAZ (saf fonksiyon; kaynaktan dogrulandi)
  previewCekFormation(@Body() dto: CekFormationPreviewDto) {
    return { success: true, data: previewCekFormation(dto) };
  }
  // Dosyanın alacak özetini getir
  @Get('case/:caseId/summary')
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getClaimSummary(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('calculationDate') calculationDate?: string,
    @CurrentUser('id') actorUserId?: string, // sonda: mevcut konumsal çağrılar değişmez
  ) {
    const hidden = await caseRecoveryHidden(this.prisma, tenantId, actorUserId, caseId);
    const data = await this.service.getClaimSummary(tenantId, caseId, calendarDayInput(calculationDate), hidden);
    return { success: true, data };
  }

  // KALDIRILMIŞ işlev: faiz kalemi ekleme — 410 CLAIM_ITEM_ENDPOINT_REMOVED (yazma yok). Rota ve
  // JwtAuthGuard/ViewerWriteDenyGuard sınırı korunur (owner GO 2026-09-28, seçenek B).
  @Post('case/:caseId/add-interest')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async addInterest(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Body() body: { interestType: InterestType; isPreInterest?: boolean },
  ) {
    const data = await this.service.addInterestItem(
      tenantId,
      caseId,
      body.interestType,
      body.isPreInterest ?? true,
    );
    return { success: true, data };
  }

  // Dosyaya masraf kalemi ekle
  @Post('case/:caseId/add-expense')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async addExpense(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('caseId') caseId: string,
    @Body() body: { amount: number; description: string; currency?: string; issueDate?: string },
  ) {
    const data = await this.service.createFromUser(
      tenantId,
      actorUserId,
      {
      caseId,
      itemType: 'EXPENSE' as any,
      amount: body.amount,
      description: body.description,
      currency: body.currency,
      issueDate: itemDayOf(body.issueDate),
    });
    return { success: true, data };
  }

  // Dosyaya harç kalemi ekle
  @Post('case/:caseId/add-fee')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async addFee(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('caseId') caseId: string,
    @Body() body: { amount: number; description: string; currency?: string; issueDate?: string },
  ) {
    const data = await this.service.createFromUser(
      tenantId,
      actorUserId,
      {
      caseId,
      itemType: 'FEE' as any,
      amount: body.amount,
      description: body.description,
      currency: body.currency,
      issueDate: itemDayOf(body.issueDate),
    });
    return { success: true, data };
  }

  // Dosyaya vekalet ücreti kalemi ekle
  @Post('case/:caseId/add-attorney-fee')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async addAttorneyFee(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('caseId') caseId: string,
    @Body() body: { amount: number; description?: string; currency?: string; issueDate?: string },
  ) {
    const data = await this.service.createFromUser(
      tenantId,
      actorUserId,
      {
      caseId,
      itemType: 'ATTORNEY_FEE' as any,
      amount: body.amount,
      description: body.description || 'Vekalet ücreti',
      currency: body.currency,
      issueDate: itemDayOf(body.issueDate),
    });
    return { success: true, data };
  }

  // KALDIRILMIŞ işlev: toplu faiz yeniden hesaplama — 410 CLAIM_ITEM_ENDPOINT_REMOVED (yazma yok).
  // Rota ve guard sınırı korunur (owner GO 2026-09-28, seçenek B).
  @Post('case/:caseId/recalculate-interest')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async recalculateInterest(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
  ) {
    const data = await this.service.recalculateAllInterest(tenantId, caseId);
    return { success: true, data };
  }

  // ==================== CLAIM ENGINE ENTEGRASYONU ====================

  // Kural motorundan alacak kalemleri oluştur
  @Post('case/:caseId/generate-from-rules')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  async generateFromRules(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('caseId') caseId: string,
    @Body() body: {
      subCategory: string;
      extractedData: Record<string, any>;
      wizardData?: Record<string, any>;
    },
  ) {
    // K3: insan isteği insan yazma politikasından geçer (sistem yazıcısı generateFromRuleEngine DEĞİL).
    const data = await this.service.generateFromRuleEngineForUser(
      tenantId,
      actorUserId,
      caseId,
      body.subCategory,
      body.extractedData,
      body.wizardData || {},
    );
    return { success: true, data };
  }

  // Dosyayı kural motoru ile doğrula
  @Post('case/:caseId/validate')
  @CaseViewScoped() // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @AllowViewerReadOnlyPost() // okuma/hesap: yazma YAPMAZ (kaynaktan dogrulandi)
  async validateCase(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Body() body: {
      caseType: string;
      subCategory: string;
      extractedData?: Record<string, any>;
      wizardData?: Record<string, any>;
    },
    @CurrentUser('id') actorUserId?: string, // sonda: mevcut konumsal çağrılar değişmez
  ) {
    const hidden = await caseRecoveryHidden(this.prisma, tenantId, actorUserId, caseId);
    const data = await this.service.validateWithRuleEngine(
      tenantId,
      caseId,
      body.caseType,
      body.subCategory,
      body.extractedData || {},
      body.wizardData || {},
      hidden,
    );
    return { success: true, data };
  }

  // Çek tazminatı hesapla
  @Post('calculate-check-penalty')
  @AllowViewerReadOnlyPost() // okuma/hesap: yazma YAPMAZ (kaynaktan dogrulandi)
  async calculateCheckPenalty(
    @Body() body: { principalAmount: number; customRate?: number },
  ) {
    const amount = await this.service.calculateCheckPenalty(
      body.principalAmount,
      body.customRate,
    );
    return { success: true, data: { amount } };
  }
}
