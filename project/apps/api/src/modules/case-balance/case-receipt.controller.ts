import { Body, Controller, Get, Param, Post, Query, Req, Res, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Transform } from 'class-transformer';
import { IsOptional, IsString } from 'class-validator';
import type { Request, Response } from 'express';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { UploadFileInterceptor } from '../../common/upload-file.interceptor';
import { ViewerWriteDenyGuard } from '@/modules/auth/guards/viewer-write-deny.guard';
import { CaseViewScoped } from '@/modules/case/case-view-scope.guard';
import { CASE_RECEIPT_MAX_BYTES, CaseReceiptService } from './case-receipt.service';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Dosyanın yanındaki form alanları. Tutar, tarih ya da hareket alınmaz: dekont para kaydı değildir. */
export class UploadCaseReceiptDto {
  @trimmed
  @IsOptional()
  @IsString({ message: 'Müvekkil seçimi geçersiz.' })
  clientId?: string;

  @trimmed
  @IsOptional()
  @IsString({ message: 'Açıklama metin olmalıdır.' })
  title?: string;
}

type AuthRequest = Request & { user: { id: string; tenantId: string } };
const scopeOf = (req: AuthRequest, caseId: string) => ({ tenantId: req.user.tenantId, caseId, userId: req.user.id });

/**
 * Dosyanın dekontları (owner kararı 27.12.2026, soru 8-A). Kapılar CaseBalanceController ile aynıdır; mali görme kuralı serviste ayrıca aranır.
 * Bilinçli olarak PUT / PATCH / DELETE yoktur.
 */
@Controller('cases/:caseId/receipts')
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard, F03ReadGuard)
export class CaseReceiptController {
  constructor(private readonly receipts: CaseReceiptService) {}

  /** GET /cases/:caseId/receipts?clientId= */
  @CaseViewScoped()
  @Get()
  list(@Param('caseId') caseId: string, @Req() req: AuthRequest, @Query('clientId') clientId?: string) {
    return this.receipts.list(scopeOf(req, caseId), clientId);
  }

  /** POST /cases/:caseId/receipts (multipart: file, clientId, title) */
  @CaseViewScoped()
  @Post()
  @UseInterceptors(UploadFileInterceptor('file', { limits: { fileSize: CASE_RECEIPT_MAX_BYTES, files: 1 } }))
  upload(@Param('caseId') caseId: string, @UploadedFile() file: Express.Multer.File | undefined, @Body() body: UploadCaseReceiptDto, @Req() req: AuthRequest) {
    return this.receipts.upload(scopeOf(req, caseId), file, body);
  }

  /** GET /cases/:caseId/receipts/:receiptId/content — her zaman indirme; tür ve ad sabit eşlemeden gelir. */
  @CaseViewScoped()
  @Get(':receiptId/content')
  async content(@Param('caseId') caseId: string, @Param('receiptId') receiptId: string, @Req() req: AuthRequest, @Res({ passthrough: true }) res: Response) {
    const { content, mimeType, fileName } = await this.receipts.content(scopeOf(req, caseId), receiptId);
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    return new StreamableFile(content, { type: mimeType, disposition: `attachment; filename="${fileName}"`, length: content.length });
  }
}
