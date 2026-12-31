import { Controller, Get, Post, Put, Delete, Param, Body, UseGuards, Request, Res } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScoped, CaseViewScopedBy, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseInstrumentService } from './case-instrument.service';
import { AnalyzeChainDto } from './dto/analyze-chain.dto';
import { CheckPresentmentDayDto } from './dto/check-presentment-day.dto';
import { CreateInstrumentDto, UpdateInstrumentDto } from './dto/write-instrument.dto';

@Controller('case-instruments')
// F02-D / J-27: VIEWER yazma reddi (kapalı kural; B4/B6 yüklemi). Saf zincir analizi POST'u açık kalır.
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class CaseInstrumentController {
  constructor(private readonly service: CaseInstrumentService) {}

  /**
   * Yeni cek/senet ekle
   * POST /api/case-instruments
   */
  @CaseViewScopedBy("body") // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post()
  async create(@Request() req: any, @Body() dto: CreateInstrumentDto) {
    return this.service.create(req.user.tenantId, req.user.id, dto);
  }

  /**
   * A1 Faz 2b-A — SAF/stateless kambiyo zinciri analizi (hamil + ADAY müracaat borçluları).
   * POST /api/case-instruments/chain/analyze
   *
   * Gövde = InstrumentChain (Faz 0 kontratı). DB OKUMAZ/YAZMAZ · CaseDebtor YARATMAZ.
   * Çıktı = { holder, recourse } (recourse.parties = aday; sıralama eksikse NEEDS_REVIEW, borçlu üretilmez).
   * JwtAuthGuard (sınıf düzeyi) ile korunur; per-tenant veri kullanmaz (saf hesap).
   */
  @Post('chain/analyze')
  @AllowViewerReadOnlyPost() // DB okumaz/yazmaz (saf hesap) → VIEWER'a açık
  analyzeChain(@Body() dto: AnalyzeChainDto) {
    return this.service.analyzeChain(dto);
  }

  /**
   * Dosyaya ait tum cek/senetleri getir
   * GET /api/case-instruments/case/:caseId
   */
  @CaseViewScoped() // F02 P3-D3b-1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('case/:caseId')
  async findAllByCase(@Request() req: any, @Param('caseId') caseId: string) {
    return this.service.findAllByCase(req.user.tenantId, caseId);
  }

  /**
   * Tek cek/senet getir
   * GET /api/case-instruments/:id
   */
  @CaseViewScopedByObject("caseInstrument", "id") // F02 P3-D3b-2: dosya nesnenin satırından çözülür (bayrak açıkken; kapsam dışı / yok = aynı 404)
  @Get(':id')
  async findOne(@Request() req: any, @Param('id') id: string) {
    return this.service.findOne(req.user.tenantId, id);
  }

  /**
   * Cek/senet guncelle
   * PUT /api/case-instruments/:id
   */
  @CaseViewScopedByObject("caseInstrument", "id") // K-EK-09: yazım dosya kapsamı ister (dosya kaydın satırından)
  @Put(':id')
  async update(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateInstrumentDto) {
    return this.service.update(req.user.tenantId, id, req.user.id, dto);
  }

  /**
   * Açılmış dosyada çekin ibraz günü (dayanağıyla; denetim kaydı kalır). Yazılmış günün değişikliği gerekçe ister ve ikinci kişinin onayına gider.
   * PUT /api/case-instruments/:id/presentment-day
   */
  @CaseViewScopedByObject("caseInstrument", "id")
  @Put(':id/presentment-day')
  async setPresentmentDay(@Request() req: any, @Param('id') id: string, @Body() dto: CheckPresentmentDayDto, @Res({ passthrough: true }) res: { status(code: number): unknown }) {
    const result = await this.service.setPresentmentDay(req.user.tenantId, id, req.user.id, dto);
    if (!result.applied) res.status(202); // S32: gün değişmedi, ikinci kişinin onayı bekleniyor
    return result;
  }

  /**
   * Cek/senet sil
   * DELETE /api/case-instruments/:id
   */
  @CaseViewScopedByObject("caseInstrument", "id") // K-EK-09: yazım dosya kapsamı ister (dosya kaydın satırından)
  @Delete(':id')
  async remove(@Request() req: any, @Param('id') id: string) {
    return this.service.remove(req.user.tenantId, id, req.user.id);
  }

  /**
   * Dosyadaki toplam tutar
   * GET /api/case-instruments/case/:caseId/total
   */
  @CaseViewScoped() // F02 P3-D3b-1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @Get('case/:caseId/total')
  async getTotalAmount(@Request() req: any, @Param('caseId') caseId: string) {
    const total = await this.service.getTotalAmount(req.user.tenantId, caseId);
    return { total };
  }
}
