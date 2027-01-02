import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, IsUrl, Matches, MaxLength } from 'class-validator';
import { UploadFileInterceptor } from '../../../common/upload-file.interceptor';
import { PrismaService } from '../../../prisma/prisma.service';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { OFFICIAL_VALUE_KINDS, type OfficialValueKind } from './rate-candidates';
import { MAX_RATE_DOCUMENT_BYTES, RateProposalService } from './rate-proposal.service';
import { resolveRateTablePermissions } from './rate-table-permission';

type CurrentUserRef = { id: string; tenantId: string };
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class ManualRateEntryDto {
  @IsIn(OFFICIAL_VALUE_KINDS as OfficialValueKind[]) kind: OfficialValueKind;
  @IsInt() year: number;
  @IsOptional() @IsIn([1, 2]) half?: 1 | 2;
  @IsOptional() @IsNumber() decemberPercent?: number;
  @IsOptional() @IsNumber() junePercent?: number;
  @IsOptional() @IsNumber() percent?: number;
  @IsOptional() @IsNumber() amount?: number;
  @Matches(DAY, { message: 'Oranın görüldüğü günü seçin.' }) seenOn: string;
  @IsUrl({ protocols: ['https'], require_protocol: true }, { message: 'Resmî kaynağın https adresini yazın.' }) sourceUrl: string;
  @IsOptional() @Matches(DAY) gazetteDate?: string;
  @IsOptional() @IsString() @MaxLength(50) gazetteNumber?: string;
  @IsString() @IsNotEmpty({ message: 'Gerekçe yazın.' }) @MaxLength(1000) reason: string;
  @IsString() @IsNotEmpty({ message: 'Kaynak belgesini yükleyin.' }) documentId: string;
}

export class RateCatalogDto {
  @IsIn(OFFICIAL_VALUE_KINDS as OfficialValueKind[]) kind: OfficialValueKind;
}

class RateProposalSelectionDto {
  @IsArray() @ArrayNotEmpty({ message: 'En az bir aday seçin.' }) @ArrayMaxSize(200) @IsString({ each: true }) ids: string[];
}

export class RateDecisionDto extends RateProposalSelectionDto {
  @IsString() @IsNotEmpty({ message: 'Gerekçe yazın.' }) @MaxLength(1000) reason: string;
}

export class RateDocumentAttachDto extends RateProposalSelectionDto {
  @IsString() @IsNotEmpty() documentId: string;
}

/**
 * Resmî oran adayları: hazırlama, belge, onay, ret. Hepsi yalnız büronun mali yetki sahibine açıktır (denetim serviste). Belge indirme,
 * oran listesini görebilen herkese açıktır: resmî yayındır, kişisel veri içermez.
 *
 * <remarks>Çağrıldığı yer: web /settings/interest-rates.</remarks>
 */
@Controller('interest-rates')
@UseGuards(JwtAuthGuard)
export class RateProposalController {
  constructor(private readonly proposals: RateProposalService, private readonly prisma: PrismaService) {}

  @Get('proposals')
  list(@CurrentUser() user: CurrentUserRef) {
    return this.proposals.list(user);
  }

  @Post('proposals')
  prepare(@CurrentUser() user: CurrentUserRef, @Body() dto: ManualRateEntryDto) {
    return this.proposals.prepareManual(user, dto);
  }

  @Post('proposals/catalog')
  prepareCatalog(@CurrentUser() user: CurrentUserRef, @Body() dto: RateCatalogDto) {
    return this.proposals.prepareCatalog(user, dto.kind);
  }

  @Post('proposals/attach-document')
  attachDocument(@CurrentUser() user: CurrentUserRef, @Body() dto: RateDocumentAttachDto) {
    return this.proposals.attachDocument(user, dto.ids, dto.documentId);
  }

  @Post('proposals/approve')
  approve(@CurrentUser() user: CurrentUserRef, @Body() dto: RateDecisionDto) {
    return this.proposals.approve(user, dto.ids, dto.reason);
  }

  @Post('proposals/reject')
  reject(@CurrentUser() user: CurrentUserRef, @Body() dto: RateDecisionDto) {
    return this.proposals.reject(user, dto.ids, dto.reason);
  }

  @Post('documents')
  @UseInterceptors(UploadFileInterceptor('file', { limits: { fileSize: MAX_RATE_DOCUMENT_BYTES, files: 1 } }))
  addDocument(@CurrentUser() user: CurrentUserRef, @UploadedFile() file: { originalname?: string; buffer?: Buffer }) {
    return this.proposals.addDocument(user, file);
  }

  @Get('documents/:id')
  async document(@CurrentUser() user: CurrentUserRef, @Param('id') id: string): Promise<StreamableFile> {
    const { read } = await resolveRateTablePermissions(this.prisma, user.tenantId, user.id);
    if (!read) throw new ForbiddenException('Faiz oranlarını görme izniniz kapatılmış. Büro yöneticinize başvurun.');
    const row = await this.prisma.rateSourceDocument.findFirst({
      where: { id, tenantId: (await this.prisma.office.findUnique({ where: { tenantId: user.tenantId }, select: { id: true } }))?.id ?? '' },
      select: { content: true, fileName: true, mimeType: true },
    });
    if (!row) throw new NotFoundException('Kaynak belgesi bulunamadı.');
    // Otomatik denetimin sakladığı resmî sayfa HTML'dir: tarayıcıda çalışmasın diye düz metin olarak iner
    const type = ['application/pdf', 'image/png', 'image/jpeg'].includes(row.mimeType) ? row.mimeType : 'text/plain; charset=utf-8';
    return new StreamableFile(Buffer.from(row.content), { type, disposition: `attachment; filename*=UTF-8''${encodeURIComponent(row.fileName)}` });
  }
}
