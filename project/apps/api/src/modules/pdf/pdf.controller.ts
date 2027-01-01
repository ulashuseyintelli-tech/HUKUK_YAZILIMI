import { Controller, Post, Body, Res, Get, Param, HttpStatus, UseGuards, UseInterceptors } from '@nestjs/common';
import { AddressWarningInterceptor } from '../debtor/address-warning.interceptor';
import { PathWarningInterceptor } from '../template-engine/path-warning.interceptor';
import { Response } from 'express';
import { PdfService } from './pdf.service';
import { TemplateEngineService } from '../template-engine/template-engine.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CaseViewScopeGuard } from '../case/case-view-scope.guard';

// CLIENT-SEC-H1 (S2): authentication + tenant-scope enforcement. JwtAuthGuard (sınıf-seviyesi;
// 3 endpoint) + authenticated principal'dan tenantId ile fail-closed case yükleme
// (template-engine.controller ile aynı güvenli desen).
// Hata yanıtını genel süzgeç verir (AllExceptionsFilter): ret kapısının durum kodu ve gövdesi aynen döner, beklenmeyen hata genel iletiyle
// 500 olur ve ham ayrıntı yalnız sunucu hata kaydına yazılır. Bu yüzden uçlarda yerel catch YOKTUR.

/** Bu uç gömülü olmayan Helvetica (WinAnsi) kullanır; bu yazı tipinde olmayan harfler bozuk basılırdı (Y-60 notu okunabilsin). */
const WIN_ANSI_MISSING: Record<string, string> = { ı: 'i', İ: 'I', ğ: 'g', Ğ: 'G', ş: 's', Ş: 'S' };
const toStandardFontText = (text: string): string => text.replace(/[ıİğĞşŞ]/g, (letter) => WIN_ANSI_MISSING[letter]);

@Controller('pdf')
@UseGuards(JwtAuthGuard)
export class PdfController {
  constructor(
    private pdfService: PdfService,
    private templateEngine: TemplateEngineService,
  ) {}

  // Takip Talebi PDF indir
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(AddressWarningInterceptor, PathWarningInterceptor)
  @Get('takip-talebi/:caseId')
  async downloadTakipTalebi(
    @Param('caseId') caseId: string,
    // CLIENT-SEC-H1 (S2): tenantId body/path'ten DEĞİL, authenticated principal'dan.
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
  ) {
    const document = await this.templateEngine.generateTakipTalebiFromCase(caseId, tenantId, userId);
    const pdfBuffer = await this.pdfService.generateTakipTalebiPdf({
      title: document.title,
      content: toStandardFontText(document.content),
      fileNumber: caseId,
      date: new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' }),
    });

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="takip-talebi-${caseId}.pdf"`,
      'Content-Length': pdfBuffer.length,
    });

    res.status(HttpStatus.OK).send(pdfBuffer);
  }

  // Metin icerikten PDF olustur
  @Post('generate')
  async generatePdf(
    @Body() body: { title: string; content: string; watermark?: string; footer?: string },
    @Res() res: Response,
  ) {
    const pdfBuffer = await this.pdfService.generateFromText({
      title: body.title,
      content: body.content,
      watermark: body.watermark,
      footer: body.footer,
    });

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${body.title.replace(/\s+/g, '-')}.pdf"`,
      'Content-Length': pdfBuffer.length,
    });

    res.status(HttpStatus.OK).send(pdfBuffer);
  }

  // Tablo PDF olustur (alacak listesi vb.)
  @Post('generate-table')
  async generateTablePdf(
    @Body() body: { title: string; headers: string[]; rows: string[][]; footer?: string },
    @Res() res: Response,
  ) {
    const pdfBuffer = await this.pdfService.generateTablePdf(body);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${body.title.replace(/\s+/g, '-')}.pdf"`,
      'Content-Length': pdfBuffer.length,
    });

    res.status(HttpStatus.OK).send(pdfBuffer);
  }
}
