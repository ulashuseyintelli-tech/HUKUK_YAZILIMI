import { Controller, Get, Post, Put, Delete, Param, Body, UseGuards, Request } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseLeaseService, CreateLeaseDto, UpdateLeaseDto } from './case-lease.service';

@Controller('case-leases')
// F02-D / J-27: VIEWER yazma reddi (kapalı kural; B4/B6 yüklemi). Okuma değişmez.
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class CaseLeaseController {
  constructor(private readonly service: CaseLeaseService) {}

  /**
   * Yeni kira sozlesmesi ekle
   * POST /api/case-leases
   */
  @CaseViewScopedBy("body") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post()
  async create(@Request() req: any, @Body() dto: CreateLeaseDto) {
    return this.service.create(req.user.tenantId, req.user.id, dto);
  }

  /**
   * Dosyaya ait kira sozlesmesini getir
   * GET /api/case-leases/case/:caseId
   */
  @CaseViewScoped() // F02 P3-D3b-1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('case/:caseId')
  async findByCase(@Request() req: any, @Param('caseId') caseId: string) {
    return this.service.findByCase(req.user.tenantId, caseId);
  }

  /**
   * Tek kira sozlesmesi getir
   * GET /api/case-leases/:id
   */
  @CaseViewScopedByObject("caseLease", "id") // F02 P3-D3b-2: dosya nesnenin satırından çözülür (bayrak açıkken; kapsam dışı / yok = aynı 404)
  @Get(':id')
  async findOne(@Request() req: any, @Param('id') id: string) {
    return this.service.findOne(req.user.tenantId, id);
  }

  /**
   * Kira sozlesmesi guncelle
   * PUT /api/case-leases/:id
   */
  @CaseViewScopedByObject("caseLease", "id") // K-EK-09: yazım dosya kapsamı ister (dosya kaydın satırından)
  @Put(':id')
  async update(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateLeaseDto) {
    return this.service.update(req.user.tenantId, id, dto);
  }

  /**
   * Kira sozlesmesi sil
   * DELETE /api/case-leases/:id
   */
  @CaseViewScopedByObject("caseLease", "id") // K-EK-09: yazım dosya kapsamı ister (dosya kaydın satırından)
  @Delete(':id')
  async remove(@Request() req: any, @Param('id') id: string) {
    return this.service.remove(req.user.tenantId, id, req.user.id);
  }

  /**
   * Toplam kira borcu
   * GET /api/case-leases/case/:caseId/debt
   */
  @CaseViewScoped() // F02 P3-D3b-1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('case/:caseId/debt')
  async calculateTotalDebt(@Request() req: any, @Param('caseId') caseId: string) {
    return this.service.calculateTotalDebt(req.user.tenantId, caseId);
  }
}
