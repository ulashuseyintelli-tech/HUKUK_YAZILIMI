import { Controller, Get, Post, Put, Delete, Param, Body, UseGuards, Request } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseJudgmentService, CreateJudgmentDto, UpdateJudgmentDto } from './case-judgment.service';

@Controller('case-judgments')
// F02-D / J-27: VIEWER yazma reddi (kapalı kural; B4/B6 yüklemi). Okuma değişmez.
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class CaseJudgmentController {
  constructor(private readonly service: CaseJudgmentService) {}

  /**
   * Yeni ilam ekle
   * POST /api/case-judgments
   */
  @CaseViewScopedBy("body") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post()
  async create(@Request() req: any, @Body() dto: CreateJudgmentDto) {
    return this.service.create(req.user.tenantId, req.user.id, dto);
  }

  /**
   * Dosyaya ait ilami getir
   * GET /api/case-judgments/case/:caseId
   */
  @CaseViewScoped() // F02 P3-D3b-1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('case/:caseId')
  async findByCase(@Request() req: any, @Param('caseId') caseId: string) {
    return this.service.findByCase(req.user.tenantId, caseId);
  }

  /**
   * Tek ilam getir
   * GET /api/case-judgments/:id
   */
  @CaseViewScopedByObject("caseJudgment", "id") // F02 P3-D3b-2: dosya nesnenin satırından çözülür (bayrak açıkken; kapsam dışı / yok = aynı 404)
  @Get(':id')
  async findOne(@Request() req: any, @Param('id') id: string) {
    return this.service.findOne(req.user.tenantId, id);
  }

  /**
   * Ilam guncelle
   * PUT /api/case-judgments/:id
   */
  @CaseViewScopedByObject("caseJudgment", "id") // K-EK-09: yazım dosya kapsamı ister (dosya kaydın satırından)
  @Put(':id')
  async update(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateJudgmentDto) {
    return this.service.update(req.user.tenantId, id, dto);
  }

  /**
   * Ilam sil
   * DELETE /api/case-judgments/:id
   */
  @CaseViewScopedByObject("caseJudgment", "id") // K-EK-09: yazım dosya kapsamı ister (dosya kaydın satırından)
  @Delete(':id')
  async remove(@Request() req: any, @Param('id') id: string) {
    return this.service.remove(req.user.tenantId, id, req.user.id);
  }

  /**
   * Toplam ilam tutari
   * GET /api/case-judgments/case/:caseId/total
   */
  @CaseViewScoped() // F02 P3-D3b-1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('case/:caseId/total')
  async calculateTotalAmount(@Request() req: any, @Param('caseId') caseId: string) {
    return this.service.calculateTotalAmount(req.user.tenantId, caseId);
  }
}
