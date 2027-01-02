import { BadRequestException, Controller, Get, Param, Post, Body, UseGuards, Request, Res, Header, Optional, StreamableFile } from '@nestjs/common';
import { Response } from 'express';
import { AiService } from './ai.service';
import { AiDocumentService, DocumentGenerationRequest } from './ai-document.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { CLIENT_FINANCE_SCOPE_DENIED, financeVisibleCaseIds, isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { readApprovedTexts } from '../template-engine/document-text-approval';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER AI önerisi / belge üretimi tetikleyemez (OpenAI dış çağrısı = yan etki; 4 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('ai')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class AiController {
  constructor(
    private readonly aiService: AiService,
    private readonly aiDocumentService: AiDocumentService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Yalnız müvekkil mali izni okuması; test modülleri sağlamayabilir (eksikse kapalı).
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  // Dosya için AI önerisi al
  @Get('case/:caseId/suggest')
  @ClientFinanceScoped('case', 'caseId') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getSuggestions(@Request() req: any, @Param('caseId') caseId: string) {
    const suggestions = await this.aiService.getSuggestions(req.user.tenantId, caseId);
    return {
      success: true,
      data: suggestions,
    };
  }

  // Dosya için tahsilat tahmini
  @Get('case/:caseId/predict')
  @ClientFinanceScoped('case', 'caseId') // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getPrediction(@Request() req: any, @Param('caseId') caseId: string) {
    const prediction = await this.aiService.getPrediction(req.user.tenantId, caseId);
    return {
      success: true,
      data: prediction,
    };
  }

  // AI istatistikleri
  @Get('stats')
  async getStats(@Request() req: any) {
    // K-EK-09: sayaç da yalnız aktörün görebildiği dosyaların kararlarından.
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    const stats = await this.aiService.getAiStats(req.user.tenantId, caseFilter);
    return {
      success: true,
      data: stats,
    };
  }

  // Toplu öneri al (birden fazla dosya için)
  @Post('batch-suggest')
  async batchSuggest(@Request() req: any, @Body() body: { caseIds: string[] }) {
    const caseIds = body?.caseIds;
    if (!Array.isArray(caseIds) || caseIds.some((id) => typeof id !== 'string' || !id)) {
      throw new BadRequestException('Öneri istenen dosyalar liste olarak gönderilmelidir.');
    }
    const tenantId = req.user.tenantId;
    // S6: toplu öneride kapsam dışı dosya var olmayan dosyayla AYNI satırı alır (öneri üretilmez).
    const visible = await requireCaseViewScope(this.caseViewScope)?.visibleCaseIds(tenantId, req.user.id, caseIds);
    // Soru 61 (A): öneri tahsilat oranına dayanır; izinsiz dosyada öneri değil izin nedeni döner.
    const finance = await financeVisibleCaseIds(this.prisma, tenantId, req.user.id, caseIds);
    // Olmayan dosya, izinsiz dosyayla aynı satırı alır; büronun bütün müvekkillerine izinli kişiye "izniniz yok" denmez (uç kapısıyla aynı kural).
    const denied = caseIds.filter((id) => !finance.has(id));
    const existing = denied.length && this.prisma && !(await isClientFinanceHidden(this.prisma, tenantId, req.user.id, { office: true }))
      ? new Set((await this.prisma.case.findMany({ where: { tenantId, id: { in: denied } }, select: { id: true } })).map((row) => row.id)) : null;
    const results = await Promise.all(
      caseIds.map(async (caseId) => {
        try {
          if ((visible && !visible.has(caseId)) || (existing && !finance.has(caseId) && !existing.has(caseId))) throw new Error('Case not found');
          if (!finance.has(caseId)) throw new Error(CLIENT_FINANCE_SCOPE_DENIED.message);
          const suggestions = await this.aiService.getSuggestions(tenantId, caseId);
          return { caseId, suggestions, error: null };
        } catch (error: any) {
          return { caseId, suggestions: [], error: error.message };
        }
      })
    );
    return {
      success: true,
      data: results,
    };
  }

  // AI ile doküman oluştur
  @Post('document/generate')
  async generateDocument(@Body() body: DocumentGenerationRequest) {
    const document = await this.aiDocumentService.generateDocument(body);
    return {
      success: true,
      data: {
        content: document.content,
        title: document.title,
        format: document.format,
        filename: document.filename,
      },
    };
  }

  // AI ile doküman oluştur ve indir (PDF)
  @Post('document/download')
  async downloadDocument(
    @Body() body: DocumentGenerationRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const document = await this.aiDocumentService.generateDocument({
      ...body,
      outputFormat: 'PDF',
    });

    // PDF üretilemezse istem metnini taşıyan taslak düz metin iner: yalnız ek dosya, tarayıcı türü HTML sanamaz.
    const content = document.buffer ?? Buffer.from(document.content, 'utf8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(content, {
      type: document.buffer ? document.mimeType : 'text/plain; charset=utf-8',
      disposition: `attachment; filename="${document.filename}"`,
      length: content.length,
    });
  }

  // Şablon bazlı doküman oluştur
  @Post('document/template/:templateCode')
  async generateFromTemplate(
    @Request() req: any,
    @Param('templateCode') templateCode: string,
    @Body() body: { variables: Record<string, string> },
    @Res() res: Response,
  ) {
    const document = await this.aiDocumentService.generateFromTemplate(
      templateCode,
      body.variables,
      this.prisma ? await readApprovedTexts(this.prisma, req.user.tenantId) : new Set(),
    );

    if (document.buffer) {
      res.set({
        'Content-Type': document.mimeType,
        'Content-Disposition': `attachment; filename="${document.filename}"`,
        'Content-Length': document.buffer.length,
      });
      res.send(document.buffer);
    } else {
      res.json({ success: true, data: document });
    }
  }

  // Mevcut şablonları listele
  @Get('document/templates')
  getTemplates() {
    return {
      success: true,
      data: [
        { code: 'ODEME_EMRI', name: 'Ödeme Emri', description: 'İcra takibi ödeme emri' },
        { code: 'HACIZ_MUZEKKERE', name: 'Haciz Müzekkeresi', description: 'Banka haczi müzekkeresi' },
      ],
    };
  }
}
