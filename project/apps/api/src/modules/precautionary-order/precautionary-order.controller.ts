import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards, Req } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { PrecautionaryOrderService, CreatePrecautionaryOrderDto, CreatePrecautionaryCostDto } from './precautionary-order.service';

// F02-D-2 dilim 3 (owner "Burada başla" + ek talimat 30.10.2026): VIEWER ihtiyati tedbir oluşturamaz / güncelleyemez / uygulayamaz / kaldıramaz / silemez, tedbir masrafı
// ekleyemez / değiştiremez / silemez (hepsi DB yazma; dava kaydını da günceller). Ölçülen boşluk: yalnız JWT; PrecautionaryOrderService
// rol sormuyor. Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard` (JwtAuthGuard'dan SONRA). Okuma uçları DEĞİŞMEZ.
@Controller('precautionary-orders')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class PrecautionaryOrderController {
  constructor(private readonly service: PrecautionaryOrderService) {}

  /**
   * İhtiyati haciz kararı oluştur
   */
  @CaseViewScopedBy('body') // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post()
  async create(@Req() req: any, @Body() dto: CreatePrecautionaryOrderDto) {
    return this.service.create(req.user.tenantId, dto, req.user.id);
  }

  /**
   * İhtiyati haciz kararını getir
   */
  @CaseViewScopedByObject('precautionaryOrder', 'id') // F02 P3 tarama S9: dosya kararın satırından çözülür (bayrak açıkken; kapsam dışı / yok aynı 404)
  @Get(':id')
  async findOne(@Req() req: any, @Param('id') id: string) {
    return this.service.findOne(req.user.tenantId, id);
  }

  /**
   * Dosyaya ait ihtiyati haciz kararlarını getir
   */
  @CaseViewScoped() // F02 P3 tarama S9: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('case/:caseId')
  async findByCase(@Req() req: any, @Param('caseId') caseId: string) {
    return this.service.findByCase(req.user.tenantId, caseId);
  }

  /**
   * İhtiyati haciz kararını güncelle
   */
  @CaseViewScopedByObject('precautionaryOrder', 'id') // K-EK-09: dosya karardan çözülür (kapsam dışı / yok aynı 404)
  @Put(':id')
  async update(@Req() req: any, @Param('id') id: string, @Body() dto: Partial<CreatePrecautionaryOrderDto>) {
    return this.service.update(req.user.tenantId, id, dto);
  }

  /**
   * İhtiyati haciz kararını uygula
   */
  @CaseViewScopedByObject('precautionaryOrder', 'id') // K-EK-09: dosya karardan çözülür (kapsam dışı / yok aynı 404)
  @Post(':id/apply')
  async apply(@Req() req: any, @Param('id') id: string) {
    return this.service.apply(req.user.tenantId, id);
  }

  /**
   * İhtiyati haciz kararını kaldır
   */
  @CaseViewScopedByObject('precautionaryOrder', 'id') // K-EK-09: dosya karardan çözülür (kapsam dışı / yok aynı 404)
  @Post(':id/lift')
  async lift(@Req() req: any, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.service.lift(req.user.tenantId, id, body.reason);
  }

  /**
   * İhtiyati haciz kararını sil
   */
  @CaseViewScopedByObject('precautionaryOrder', 'id') // K-EK-09: dosya karardan çözülür (kapsam dışı / yok aynı 404)
  @Delete(':id')
  async delete(@Req() req: any, @Param('id') id: string) {
    return this.service.delete(req.user.tenantId, id, req.user.id);
  }

  // ==================== MASRAF KALEMLERİ ====================

  /**
   * İhtiyati haciz masraf kalemi ekle
   */
  @CaseViewScopedByObject('precautionaryOrder', 'id') // K-EK-09: dosya karardan çözülür (kapsam dışı / yok aynı 404)
  @Post(':id/costs')
  async addCost(@Req() req: any, @Param('id') id: string, @Body() dto: Omit<CreatePrecautionaryCostDto, 'precautionaryOrderId'>) {
    return this.service.addCost(req.user.tenantId, { ...dto, precautionaryOrderId: id }, req.user.id);
  }

  /**
   * İhtiyati haciz masraf kalemini güncelle
   */
  @CaseViewScopedByObject('precautionaryCost', 'costId') // K-EK-09: dosya kalemin kararından çözülür (kapsam dışı / yok aynı 404)
  @Put('costs/:costId')
  async updateCost(@Req() req: any, @Param('costId') costId: string, @Body() dto: Partial<CreatePrecautionaryCostDto>) {
    return this.service.updateCost(req.user.tenantId, costId, dto);
  }

  /**
   * İhtiyati haciz masraf kalemini sil
   */
  @CaseViewScopedByObject('precautionaryCost', 'costId') // K-EK-09: dosya kalemin kararından çözülür (kapsam dışı / yok aynı 404)
  @Delete('costs/:costId')
  async deleteCost(@Req() req: any, @Param('costId') costId: string) {
    return this.service.deleteCost(req.user.tenantId, costId, req.user.id);
  }

  /**
   * İhtiyati haciz masraflarının toplamını hesapla
   */
  @CaseViewScopedByObject('precautionaryOrder', 'id') // F02 P3 tarama S9
  @Get(':id/costs/total')
  async calculateTotalCosts(@Req() req: any, @Param('id') id: string) {
    return this.service.calculateTotalCosts(req.user.tenantId, id);
  }
}
