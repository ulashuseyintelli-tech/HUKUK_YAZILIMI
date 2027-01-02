import { applyDecorators, Controller, Get, Post, Body, Param, UseGuards, Res, Query, ForbiddenException, Optional, UseInterceptors, StreamableFile } from '@nestjs/common';
import { Response } from 'express';
import { IsString, IsOptional, IsArray, IsObject, ValidateIf, ValidateNested, IsNumber, IsBoolean, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';
import { IsIsoCalendarDay } from '../../common/calendar-day.validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CaseViewScopeGuard } from '../case/case-view-scope.guard';
import { CaseViewScopeService } from '../case/case-view-scope.service';
import { isCaseViewScopeEnabled } from '../case/case-view-scope';
import { AddressWarningInterceptor } from '../debtor/address-warning.interceptor';
import { INTEREST_WARNING_HEADER, UNVERIFIED_INTEREST_WARNING } from './verified-interest-rate';
import { PATH_WARNING_HEADER, PathWarningInterceptor } from './path-warning.interceptor';
import { assertClientDraftRequirements } from './case-document-requirements';
import { TemplateEngineService, TemplateData, GeneratedDocument, UdfDocument } from './template-engine.service';
import { DraftClientIdentityService } from './draft-client-identity.service';
import { IsClaimDescriptionLength } from '../claim-item/claim-description.validator';
import { CekFormationPreviewDto } from '../claim-item/dto/claim-item.dto';

/** Belgeye basılan gün: boş değeri belgenin kendi kuralı karşılar; dolu değer takvimde olan bir gün olmalı, saatli gün Türkiye gününe iner. */
/// <remarks>Çağrıldığı yerler: GenerateTakipTalebiDto.filingDate, ClaimItemDto günleri, SourceDocumentDto.date.</remarks>
const PrintedDay = () => applyDecorators(ValidateIf((_, value) => value !== ''), IsIsoCalendarDay());

// Nested DTO'lar
/** Taslağın dosya adına giren takip numarası: yanıt başlığının taşıyamadığı karakter (kontrol karakteri, ş, ğ, ı) isteği düşürmesin. */
/// <remarks>Çağrıldığı yerler: TemplateEngineController taslak metin, PDF, Word ve XML indirme uçları.</remarks>
const draftFileLabel = (fileNumber?: string): string => (fileNumber || 'belge').replace(/[^\x20-\x7e\xa0-\xff]|["\\]/g, '_');

class ExecutionOfficeDto {
  @IsString()
  name: string;

  @IsString()
  city: string;

  @IsOptional()
  @IsString()
  uyapCode?: string;
}

class CreditorDto {
  /** Y-60: kayıtlı müvekkil. Verilirse gövdedeki numara yok sayılır; numarayı sunucu yazar. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  clientId?: string;

  @IsString()
  type: string;

  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  identityNo?: string;

  @IsOptional()
  @IsString()
  taxNo?: string;

  @IsOptional()
  @IsString()
  taxOffice?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  district?: string;
}

class LawyerDto {
  @IsString()
  name: string;

  @IsString()
  barNumber: string;

  @IsString()
  barCity: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  fax?: string;

  @IsOptional()
  @IsString()
  bankName?: string;

  @IsOptional()
  @IsString()
  branchName?: string;

  @IsOptional()
  @IsString()
  iban?: string;
}

/** Virgülle ayrılmış kimlik listesi; boşsa verilmemiş sayılır. Çağrıldığı yerler: dava ve suç duyurusu dilekçesi uçları. */
const idList = (value?: string): string[] => String(value ?? '').split(',').map((id) => id.trim()).filter(Boolean);

class DebtorDto {
  @IsString()
  type: string;

  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  identityNo?: string;

  @IsOptional()
  @IsString()
  taxNo?: string;

  @IsOptional()
  @IsString()
  taxOffice?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  district?: string;

  @IsOptional()
  @IsString()
  role?: string;
}

class ClaimItemDto {
  @IsString()
  type: string;

  @IsClaimDescriptionLength()
  @IsString()
  description: string;

  @IsNumber()
  amount: number;

  @IsString()
  currency: string;

  @IsOptional()
  @PrintedDay()
  dueDate?: string;

  /** İşlemiş faiz satırının dönemi; öteki satırlarda kullanılmaz. */
  @IsOptional()
  @PrintedDay()
  interestStartDate?: string;

  @IsOptional()
  @PrintedDay()
  interestEndDate?: string;
}

class TotalsDto {
  @IsNumber()
  principal: number;

  @IsNumber()
  interest: number;

  @IsNumber()
  fees: number;

  @IsNumber()
  total: number;

  @IsString()
  currency: string;
}

class InterestInfoDto {
  @IsString()
  type: string;

  /** Yalnız sabit oranlı türde, kullanıcının yazdığı yıllık yüzde. */
  @IsOptional()
  @IsNumber()
  rate?: number;

  /** Eski istemciler gönderir; yok sayılır (metni ve değişen oranı sunucu yazar). */
  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsBoolean()
  variableRate?: boolean;

  /** Yalnız açıkça `false` ise faiz istenmiyor sayılır (soru 6-A). Oran ve açıklama sunucuda belirlenir. */
  @IsOptional()
  @IsBoolean()
  demanded?: boolean;
}

class SourceDocumentDto {
  @IsString()
  type: string;

  @IsOptional()
  @IsString()
  number?: string;

  @IsOptional()
  @PrintedDay()
  date?: string;

  @IsOptional()
  @IsString()
  bank?: string;

  @IsOptional()
  @IsString()
  branch?: string;
}

// Ana DTO
export class GenerateTakipTalebiDto {
  /** Soru 33 (A): kayıtlı müvekkilin tam numarası için seçilen dosya. Yalnız bu dosyanın görevlisi görür; seçilmezse numara yazılmaz. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  identityCaseId?: string;

  @IsString()
  fileNumber: string;

  @PrintedDay()
  filingDate: string;

  @IsObject()
  @ValidateNested()
  @Type(() => ExecutionOfficeDto)
  executionOffice: ExecutionOfficeDto;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreditorDto)
  creditors: CreditorDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LawyerDto)
  lawyers: LawyerDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DebtorDto)
  debtors: DebtorDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ClaimItemDto)
  claimItems: ClaimItemDto[];

  @IsObject()
  @ValidateNested()
  @Type(() => TotalsDto)
  totals: TotalsDto;

  @IsObject()
  @ValidateNested()
  @Type(() => InterestInfoDto)
  interestInfo: InterestInfoDto;

  @IsString()
  caseType: string;

  @IsString()
  subCategory: string;

  @IsString()
  executionPath: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SourceDocumentDto)
  sourceDocument?: SourceDocumentDto;

  // K3-L Faz 2b: taslak çek tazminatı için GİRDİ (çekler + borçlu rolleri). Tutar istemciden ALINMAZ; sunucuda hesaplanır.
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CekFormationPreviewDto)
  cekFormationPreview?: CekFormationPreviewDto;
}

// F02-D-2 dilim 2 (owner "Burada başla" 30.10.2026): VIEWER dosyadan belge artifact ÜRETEMEZ (`cases/:caseId/documents/:format` —
// artifact kaydı + denetim izi = yazma). Ölçülen boşluk: yalnız JWT; TemplateEngineService rol sormuyor. JSON gövdesinden üreten 10 POST
// (metin / önizleme / indirme / PDF / Word / UDF / XML) yazmaz; faiz oranını büronun tablosundan OKUR, denetim izi yazmaz, dış çağrı yapmaz → `@AllowViewerReadOnlyPost`
// (kaynaktan doğrulandı; statik bekçi template-engine-viewer-read-only-posts.static.spec.ts). Kapalı kural OWN-13 §51 / AK-1a / B4-B6
// `ViewerWriteDenyGuard` (JwtAuthGuard'dan SONRA). Okuma uçları (GET; dosyadan üretim/indirme dahil) DEĞİŞMEZ.
@Controller('template-engine')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
@UseInterceptors(AddressWarningInterceptor)
export class TemplateEngineController {
  constructor(
    private readonly templateEngineService: TemplateEngineService,
    private readonly draftClientIdentity: DraftClientIdentityService,
    // F02 P3-D2: belge → dosya → kiracı eşleşmesi ve dosya görünüm kapsamı (artefakt indirme). Bayrak açıkken yoksa FAIL-CLOSED.
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * Takip Talebi (Örnek 1) belgesi oluştur - JSON data ile
   */
  @AllowViewerReadOnlyPost() // iş verisi yazmaz; faiz oranı yalnız okunur; elle yazılan numara kayıtlı müvekkile uyuyorsa denetim izi yazılır (R06b S24, draft-client-identity.service.ts)
  @Post('takip-talebi')
  async generateTakipTalebi(
    @Body() dto: GenerateTakipTalebiDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<GeneratedDocument> {
    return this.draftText(dto, tenantId, userId);
  }

  /** Taslağın metin biçimi: elle yazılan numara denetlenir, not metnin başına yazılır. */
  private async draftText(dto: GenerateTakipTalebiDto, tenantId: string, userId: string): Promise<GeneratedDocument> {
    assertClientDraftRequirements(dto, 'takip-talebi');
    const data = await this.draftClientIdentity.checkTypedNumbers(await this.templateEngineService.resolveDraftInterest(dto as TemplateData, tenantId, 'takip-talebi', 'TEXT'), { tenantId, userId, format: 'TEXT', caseId: dto.identityCaseId });
    return this.templateEngineService.withIdentityNotice(this.templateEngineService.generateTakipTalebi(data), data);
  }

  /**
   * Takip Talebi (Örnek 1) belgesi oluştur - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateTakipTalebiFromCase() → GET /template-engine/takip-talebi/case/:caseId (case bazlı takip talebi üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get('takip-talebi/case/:caseId')
  async generateTakipTalebiFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<GeneratedDocument> {
    return this.templateEngineService.generateTakipTalebiFromCase(caseId, tenantId, userId);
  }

  /**
   * Takip Talebi önizleme - HTML formatında
   */
  @AllowViewerReadOnlyPost() // iş verisi yazmaz; faiz oranı yalnız okunur; elle yazılan numara kayıtlı müvekkile uyuyorsa denetim izi yazılır (R06b S24, draft-client-identity.service.ts)
  @Post('takip-talebi/preview')
  async previewTakipTalebi(
    @Body() dto: GenerateTakipTalebiDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<{ html: string }> {
    const doc = await this.draftText(dto, tenantId, userId);
    // Text'i HTML'e çevir (basit dönüşüm)
    const html = `
      <div style="font-family: 'Courier New', monospace; white-space: pre-wrap; padding: 20px; background: white; border: 1px solid #ccc;">
        ${doc.content.replace(/\n/g, '<br>')}
      </div>
    `;
    return { html };
  }

  /**
   * Takip Talebi indir - Text dosyası olarak
   */
  @AllowViewerReadOnlyPost() // iş verisi yazmaz; faiz oranı yalnız okunur; elle yazılan numara kayıtlı müvekkile uyuyorsa denetim izi yazılır (R06b S24, draft-client-identity.service.ts)
  @Post('takip-talebi/download')
  async downloadTakipTalebi(
    @Body() dto: GenerateTakipTalebiDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const doc = await this.draftText(dto, tenantId, userId);
    const content = Buffer.from(doc.content, 'utf8');

    // İçerik kullanıcı girdisi taşır: yalnız ek dosya olarak iner, tarayıcı türü HTML sanamaz.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(content, {
      type: 'text/plain; charset=utf-8',
      disposition: `attachment; filename="takip-talebi-${draftFileLabel(dto.fileNumber)}.txt"`,
      length: content.length,
    });
  }

  /**
   * Mevcut şablon listesi
   */
  @Get('templates')
  getTemplates(): Array<{ code: string; name: string; category: string }> {
    return this.templateEngineService.getAvailableTemplates();
  }

  /**
   * Ödeme Emri (Örnek 7) belgesi oluştur - JSON data ile
   */
  @AllowViewerReadOnlyPost() // yazma / denetim izi / dış çağrı yok; yalnız faiz oranı okunur (template-engine.service.ts, statik bekçi)
  @Post('odeme-emri')
  async generateOdemeEmri(@Body() dto: GenerateTakipTalebiDto, @CurrentUser('tenantId') tenantId: string): Promise<GeneratedDocument> {
    assertClientDraftRequirements(dto, 'odeme-emri');
    return this.templateEngineService.generateOdemeEmri(await this.templateEngineService.resolveDraftInterest(dto as TemplateData, tenantId, 'odeme-emri'));
  }

  /**
   * Ödeme Emri (Örnek 7) belgesi oluştur - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateOdemeEmriFromCase() → GET /template-engine/odeme-emri/case/:caseId (case bazlı ödeme emri üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get('odeme-emri/case/:caseId')
  async generateOdemeEmriFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<GeneratedDocument> {
    return this.templateEngineService.generateOdemeEmriFromCase(caseId, tenantId, userId);
  }

  /**
   * İcra Emri (Örnek 4-5) belgesi oluştur - JSON data ile
   */
  @AllowViewerReadOnlyPost() // yazma / denetim izi / dış çağrı yok; yalnız faiz oranı okunur (template-engine.service.ts, statik bekçi)
  @Post('icra-emri')
  async generateIcraEmri(@Body() dto: GenerateTakipTalebiDto, @CurrentUser('tenantId') tenantId: string): Promise<GeneratedDocument> {
    assertClientDraftRequirements(dto, 'icra-emri');
    return this.templateEngineService.generateIcraEmri(await this.templateEngineService.resolveDraftInterest(dto as TemplateData, tenantId, 'icra-emri'));
  }

  /**
   * İcra Emri (Örnek 4-5) belgesi oluştur - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateIcraEmriFromCase() → GET /template-engine/icra-emri/case/:caseId (case bazlı icra emri üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('icra-emri/case/:caseId')
  async generateIcraEmriFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<GeneratedDocument> {
    return this.templateEngineService.generateIcraEmriFromCase(caseId, tenantId, userId);
  }

  /**
   * Haciz Tutanağı belgesi oluştur - JSON data ile
   */
  @AllowViewerReadOnlyPost() // saf üretim: JSON gövdesinden belge; DB/denetim izi/dış çağrı yok (template-engine.service.ts — kaynaktan doğrulandı, statik bekçi)
  @Post('haciz-tutanagi')
  generateHacizTutanagi(@Body() dto: GenerateTakipTalebiDto): GeneratedDocument {
    return this.templateEngineService.generateHacizTutanagi(dto as TemplateData);
  }

  // ============================================
  // PDF EXPORT ENDPOINT'LERİ
  // ============================================

  /**
   * Takip Talebi PDF indir - JSON data ile
   */
  @AllowViewerReadOnlyPost() // iş verisi yazmaz; kayıtlı müvekkilin numarasına erişim denetim izine girer (Y-60, draft-client-identity.service.ts)
  @Post('takip-talebi/pdf')
  async downloadTakipTalebiPdf(
    @Body() dto: GenerateTakipTalebiDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
  ): Promise<void> {
    assertClientDraftRequirements(dto, 'takip-talebi');
    // Oran ÖNCE çözülür: bulunamazsa belge durur ve numaraya erişim izi yazılmaz
    const data = await this.draftClientIdentity.resolve(await this.templateEngineService.resolveDraftInterest(dto as TemplateData, tenantId), { tenantId, userId, format: 'PDF', caseId: dto.identityCaseId });
    const pdfBuffer = await this.templateEngineService.generateTakipTalebiPdf(data);
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="takip-talebi-${draftFileLabel(dto.fileNumber)}.pdf"`);
    res.send(pdfBuffer);
  }

  /**
   * Takip Talebi PDF indir - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadPdfFromCase() → GET /template-engine/case/:caseId/pdf (case bazlı PDF indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get('case/:caseId/pdf')
  async downloadPdfFromCase(
    @Param('caseId') caseId: string,
    @Query('type') documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi',
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response
  ): Promise<void> {
    const pdfBuffer = await this.templateEngineService.generatePdfFromCase(caseId, documentType, tenantId, userId);
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${documentType}-${caseId}.pdf"`);
    res.send(pdfBuffer);
  }

  // ============================================
  // WORD (DOCX) EXPORT ENDPOINT'LERİ
  // ============================================

  /**
   * Takip Talebi Word indir - JSON data ile
   */
  @AllowViewerReadOnlyPost() // iş verisi yazmaz; kayıtlı müvekkilin numarasına erişim denetim izine girer (Y-60, draft-client-identity.service.ts)
  @Post('takip-talebi/word')
  async downloadTakipTalebiWord(
    @Body() dto: GenerateTakipTalebiDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
  ): Promise<void> {
    // K3-L Faz 2: istek gövdesi (TCKN/VKN/IBAN/adres) LOGLANMAZ; çıktı sunucu tarafında TASLAK olarak işaretlenir
    assertClientDraftRequirements(dto, 'takip-talebi');
    // Oran ÖNCE çözülür: bulunamazsa belge durur ve numaraya erişim izi yazılmaz
    const data = await this.draftClientIdentity.resolve(await this.templateEngineService.resolveDraftInterest(dto as TemplateData, tenantId), { tenantId, userId, format: 'WORD', caseId: dto.identityCaseId });
    const wordBuffer = await this.templateEngineService.generateTakipTalebiWord(data);
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="takip-talebi-${draftFileLabel(dto.fileNumber)}.docx"`);
    res.send(wordBuffer);
  }

  /**
   * Takip Talebi Word indir - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadWordFromCase() → GET /template-engine/case/:caseId/word (case bazlı Word indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get('case/:caseId/word')
  async downloadWordFromCase(
    @Param('caseId') caseId: string,
    @Query('type') documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi',
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response
  ): Promise<void> {
    const wordBuffer = await this.templateEngineService.generateWordFromCase(caseId, documentType, tenantId, userId);
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${documentType}-${caseId}.docx"`);
    res.send(wordBuffer);
  }

  // ============================================
  // UDF (UYAP DOCUMENT FORMAT) ENDPOINT'LERİ
  // ============================================

  /**
   * Takip Talebi UDF oluştur - JSON data ile (UYAP'a gönderim için)
   */
  @AllowViewerReadOnlyPost() // iş verisi yazmaz; faiz oranı yalnız okunur; elle yazılan numara kayıtlı müvekkile uyuyorsa denetim izi yazılır (R06b S24, draft-client-identity.service.ts)
  @Post('takip-talebi/udf')
  async generateTakipTalebiUdf(
    @Body() dto: GenerateTakipTalebiDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<UdfDocument> {
    assertClientDraftRequirements(dto, 'takip-talebi');
    // Oran ÖNCE çözülür: bulunamazsa belge durur ve numaraya erişim izi yazılmaz
    const data = await this.draftClientIdentity.checkTypedNumbers(await this.templateEngineService.resolveDraftInterest(dto as TemplateData, tenantId, 'takip-talebi', 'UDF'), { tenantId, userId, format: 'UDF', caseId: dto.identityCaseId });
    return this.templateEngineService.generateTakipTalebiUdf(data);
  }

  /**
   * UDF oluştur - Case ID ile (UYAP'a gönderim için)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateUdfFromCase() → GET /template-engine/case/:caseId/udf (case bazlı UDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get('case/:caseId/udf')
  async generateUdfFromCase(
    @Param('caseId') caseId: string,
    @Query('type') documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi',
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<UdfDocument> {
    return this.templateEngineService.generateUdfFromCase(caseId, documentType, tenantId, userId);
  }

  /**
   * UDF dosyası - Case ID ile; dosya verilmez, neden söylenir (bkz. refuseUdfFile)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadUdfFromCase() → GET /template-engine/case/:caseId/udf/download (case bazlı UDF indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get('case/:caseId/udf/download')
  async downloadUdfFromCase(
    @Param('caseId') caseId: string,
    @Query('type') documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi',
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ): Promise<never> {
    return this.templateEngineService.refuseUdfFile(caseId, documentType, tenantId, userId);
  }

  // ============================================
  // XML EXPORT ENDPOINT'LERİ
  // ============================================

  /**
   * Takip Talebi XML indir - JSON data ile
   */
  @AllowViewerReadOnlyPost() // iş verisi yazmaz; kayıtlı müvekkilin numarasına erişim denetim izine girer (Y-60, draft-client-identity.service.ts)
  @Post('takip-talebi/xml')
  async downloadTakipTalebiXml(
    @Body() dto: GenerateTakipTalebiDto,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
  ): Promise<void> {
    assertClientDraftRequirements(dto, 'takip-talebi');
    // Oran ÖNCE çözülür: bulunamazsa belge durur ve numaraya erişim izi yazılmaz
    const data = await this.draftClientIdentity.resolve(await this.templateEngineService.resolveDraftInterest(dto as TemplateData, tenantId, 'takip-talebi', 'XML'), { tenantId, userId, format: 'XML', caseId: dto.identityCaseId });
    const xmlContent = this.templateEngineService.generateTakipTalebiXml(data);
    
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="takip-talebi-${draftFileLabel(dto.fileNumber)}.xml"`);
    res.send(xmlContent);
  }

  /**
   * Takip Talebi XML indir - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadXmlFromCase() → GET /template-engine/case/:caseId/xml (case bazlı XML indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get('case/:caseId/xml')
  async downloadXmlFromCase(
    @Param('caseId') caseId: string,
    @Query('type') documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi',
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response
  ): Promise<void> {
    const xmlContent = await this.templateEngineService.generateXmlFromCase(caseId, documentType, tenantId, userId);
    
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${documentType}-${caseId}.xml"`);
    res.send(xmlContent);
  }

  // ============================================
  // KARŞILIKSIZ ÇEK ŞİKAYET DİLEKÇESİ ENDPOINT'LERİ
  // ============================================

  /**
   * Karşılıksız Çek Şikayet Dilekçesi oluştur - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateKarsiliksizCekSikayetFromCase() → GET /template-engine/karsiliksiz-cek/case/:caseId (karşılıksız çek şikayet üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('karsiliksiz-cek/case/:caseId')
  async generateKarsiliksizCekSikayetFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('instrumentId') instrumentId?: string,
  ): Promise<GeneratedDocument> {
    return this.templateEngineService.generateKarsiliksizCekSikayetFromCase(caseId, tenantId, userId, 'TEXT', instrumentId);
  }

  /**
   * Karşılıksız Çek Şikayet Dilekçesi önizleme - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.previewKarsiliksizCekSikayet() → GET /template-engine/karsiliksiz-cek/case/:caseId/preview (karşılıksız çek şikayet önizleme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('karsiliksiz-cek/case/:caseId/preview')
  async previewKarsiliksizCekSikayet(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('instrumentId') instrumentId?: string,
  ): Promise<{ html: string; warnings?: string[] }> {
    const doc = await this.templateEngineService.generateKarsiliksizCekSikayetFromCase(caseId, tenantId, userId, 'TEXT', instrumentId);
    const html = `
      <div style="font-family: 'Courier New', monospace; white-space: pre-wrap; padding: 20px; background: white; border: 1px solid #ccc;">
        ${doc.content.replace(/\n/g, '<br>')}
      </div>
    `;
    return { html, ...(doc.warnings ? { warnings: doc.warnings } : {}) };
  }

  /**
   * Karşılıksız Çek Şikayet Dilekçesi Word indir - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadKarsiliksizCekSikayetWord() → GET /template-engine/karsiliksiz-cek/case/:caseId/word (karşılıksız çek şikayet Word indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('karsiliksiz-cek/case/:caseId/word')
  async downloadKarsiliksizCekSikayetWord(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
    @Query('instrumentId') instrumentId?: string,
  ): Promise<void> {
    const wordBuffer = await this.templateEngineService.generateKarsiliksizCekSikayetWord(caseId, tenantId, userId, instrumentId);
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="karsiliksiz-cek-sikayet-${caseId}.docx"`);
    res.send(wordBuffer);
  }

  /**
   * Karşılıksız Çek Şikayet Dilekçesi Text indir - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadKarsiliksizCekSikayet() → GET /template-engine/karsiliksiz-cek/case/:caseId/download (karşılıksız çek şikayet metin indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('karsiliksiz-cek/case/:caseId/download')
  async downloadKarsiliksizCekSikayet(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
    @Query('instrumentId') instrumentId?: string,
  ): Promise<void> {
    const doc = await this.templateEngineService.generateKarsiliksizCekSikayetFromCase(caseId, tenantId, userId, 'TEXT', instrumentId);
    
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="karsiliksiz-cek-sikayet-${caseId}.txt"`);
    res.send(doc.content);
  }

  // ============================================
  // İTİRAZIN İPTALİ DİLEKÇESİ ENDPOINT'LERİ
  // ============================================

  /**
   * İtirazın İptali Dilekçesi oluştur - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateItirazinIptaliFromCase() → GET /template-engine/itirazin-iptali/case/:caseId (itirazın iptali dilekçe üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('itirazin-iptali/case/:caseId')
  async generateItirazinIptaliFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<{ title: string; content: string }> {
    return this.templateEngineService.generateItirazinIptaliFromCase(caseId, tenantId, idList(caseDebtorIds));
  }

  /**
   * İtirazın İptali Dilekçesi önizleme
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.previewItirazinIptali() → GET /template-engine/itirazin-iptali/case/:caseId/preview (itirazın iptali önizleme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('itirazin-iptali/case/:caseId/preview')
  async previewItirazinIptali(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<{ html: string }> {
    const doc = await this.templateEngineService.generateItirazinIptaliFromCase(caseId, tenantId, idList(caseDebtorIds));
    const html = `
      <div style="font-family: 'Courier New', monospace; white-space: pre-wrap; padding: 20px; background: white; border: 1px solid #ccc;">
        ${doc.content.replace(/\n/g, '<br>')}
      </div>
    `;
    return { html };
  }

  /**
   * İtirazın İptali Dilekçesi Word indir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadItirazinIptaliWord() → GET /template-engine/itirazin-iptali/case/:caseId/word (itirazın iptali Word indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('itirazin-iptali/case/:caseId/word')
  async downloadItirazinIptaliWord(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Res() res: Response,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<void> {
    const wordBuffer = await this.templateEngineService.generateItirazinIptaliWord(caseId, tenantId, idList(caseDebtorIds));
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="itirazin-iptali-${caseId}.docx"`);
    res.send(wordBuffer);
  }

  // ============================================
  // TASARRUFUN İPTALİ DİLEKÇESİ ENDPOINT'LERİ
  // ============================================

  /**
   * Tasarrufun İptali Dilekçesi oluştur - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateTasarrufunIptaliFromCase() → GET /template-engine/tasarrufun-iptali/case/:caseId (tasarrufun iptali dilekçe üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('tasarrufun-iptali/case/:caseId')
  async generateTasarrufunIptaliFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<{ title: string; content: string }> {
    return this.templateEngineService.generateTasarrufunIptaliFromCase(caseId, tenantId, idList(caseDebtorIds));
  }

  /**
   * Tasarrufun İptali Dilekçesi önizleme
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.previewTasarrufunIptali() → GET /template-engine/tasarrufun-iptali/case/:caseId/preview (tasarrufun iptali önizleme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('tasarrufun-iptali/case/:caseId/preview')
  async previewTasarrufunIptali(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<{ html: string }> {
    const doc = await this.templateEngineService.generateTasarrufunIptaliFromCase(caseId, tenantId, idList(caseDebtorIds));
    const html = `
      <div style="font-family: 'Courier New', monospace; white-space: pre-wrap; padding: 20px; background: white; border: 1px solid #ccc;">
        ${doc.content.replace(/\n/g, '<br>')}
      </div>
    `;
    return { html };
  }

  /**
   * Tasarrufun İptali Dilekçesi Word indir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadTasarrufunIptaliWord() → GET /template-engine/tasarrufun-iptali/case/:caseId/word (tasarrufun iptali Word indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('tasarrufun-iptali/case/:caseId/word')
  async downloadTasarrufunIptaliWord(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Res() res: Response,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<void> {
    const wordBuffer = await this.templateEngineService.generateTasarrufunIptaliWord(caseId, tenantId, idList(caseDebtorIds));
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="tasarrufun-iptali-${caseId}.docx"`);
    res.send(wordBuffer);
  }

  // ============================================
  // DOLANDIRICILIK SUÇ DUYURUSU ENDPOINT'LERİ
  // ============================================

  /**
   * Dolandırıcılık Suç Duyurusu oluştur - Case ID ile
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateDolandiricilikFromCase() → GET /template-engine/dolandiricilik/case/:caseId (dolandırıcılık suç duyurusu üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('dolandiricilik/case/:caseId')
  async generateDolandiricilikFromCase(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<{ title: string; content: string }> {
    return this.templateEngineService.generateDolandiricilikSucDuyurusuFromCase(caseId, tenantId, idList(caseDebtorIds));
  }

  /**
   * Dolandırıcılık Suç Duyurusu önizleme
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.previewDolandiricilik() → GET /template-engine/dolandiricilik/case/:caseId/preview (dolandırıcılık suç duyurusu önizleme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('dolandiricilik/case/:caseId/preview')
  async previewDolandiricilik(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<{ html: string }> {
    const doc = await this.templateEngineService.generateDolandiricilikSucDuyurusuFromCase(caseId, tenantId, idList(caseDebtorIds));
    const html = `
      <div style="font-family: 'Courier New', monospace; white-space: pre-wrap; padding: 20px; background: white; border: 1px solid #ccc;">
        ${doc.content.replace(/\n/g, '<br>')}
      </div>
    `;
    return { html };
  }

  /**
   * Dolandırıcılık Suç Duyurusu Word indir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadDolandiricilikWord() → GET /template-engine/dolandiricilik/case/:caseId/word (dolandırıcılık suç duyurusu Word indirme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('dolandiricilik/case/:caseId/word')
  async downloadDolandiricilikWord(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Res() res: Response,
    @Query('caseDebtorIds') caseDebtorIds?: string,
  ): Promise<void> {
    const wordBuffer = await this.templateEngineService.generateDolandiricilikSucDuyurusuWord(caseId, tenantId, idList(caseDebtorIds));
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="dolandiricilik-suc-duyurusu-${caseId}.docx"`);
    res.send(wordBuffer);
  }

  // ============================================
  // MERKEZİ DOKÜMAN ÜRETİM ENDPOINT'LERİ
  // ============================================

  /**
   * Case ID bazlı doküman üret - Eski Takipler ve Yeni Takip ekranlarından çağrılabilir
   * POST /template-engine/cases/:caseId/documents/:format
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateDocumentFromCase() → POST /template-engine/cases/:caseId/documents/:format (case bazlı belge artifact üretimi)
  /// </remarks>
  // F02 P3-D2b (owner kararı 08.11.2026): dosya görünüm kapsamı (bayrak açıkken) mevcut işlem yetkilerine EK koşuldur — sınıf
  // düzeyindeki kimlik + VIEWER yazım reddinden SONRA, render / dosya yazımı / DocumentArtifact + denetim kaydından ÖNCE çalışır;
  // kapsam dışı istek kalıcı çıktı üretmez (404). Tek başına belge üretme yetkisi VERMEZ.
  @UseGuards(CaseViewScopeGuard)
  @UseInterceptors(PathWarningInterceptor)
  @Post('cases/:caseId/documents/:format')
  async generateDocumentFromCase(
    @Param('caseId') caseId: string,
    @Param('format') format: 'docx' | 'pdf' | 'xml',
    @Query('type') documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi',
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Res() res: Response
  ): Promise<void> {
    const formatUpper = format.toUpperCase() as 'DOCX' | 'PDF' | 'XML';
    const result = await this.templateEngineService.generateDocumentFromCase(
      caseId,
      formatUpper,
      documentType,
      'v1',
      tenantId,
      actorUserId,
    );
    // K3-L Faz 2: şablonun dayandığı takip yolu seçimi sessiz bırakılmaz (yalnız ASCII kodlar)
    if (result.selection) {
      res.setHeader('X-Takip-Yolu-Secimi', `${result.selection.kind};basis=${result.selection.basis};explicit=${result.selection.explicit}`);
      const warnings = [res.getHeader(PATH_WARNING_HEADER), ...result.selection.warnings].filter(Boolean); // önce konan uyarı ezilmez
      if (warnings.length > 0) res.setHeader(PATH_WARNING_HEADER, warnings.join(','));
    }
    
    const mimeTypes: Record<string, string> = {
      DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      PDF: 'application/pdf',
      XML: 'application/xml',
    };
    
    const extensions: Record<string, string> = {
      DOCX: 'docx',
      PDF: 'pdf',
      XML: 'xml',
    };
    
    res.setHeader('Content-Type', mimeTypes[formatUpper]);
    res.setHeader('Content-Disposition', `attachment; filename="${documentType}-${caseId}.${extensions[formatUpper]}"`);
    res.setHeader('X-From-Cache', result.fromCache ? 'true' : 'false');
    res.send(result.buffer);
  }

  /**
   * Case'e ait mevcut doküman artifact'larını listele
   * GET /template-engine/cases/:caseId/documents
   */
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get('cases/:caseId/documents')
  async listDocumentArtifacts(
    @Param('caseId') caseId: string,
    @CurrentUser('tenantId') tenantId: string,
  ): Promise<any[]> {
    return this.templateEngineService.listDocumentArtifacts(caseId, tenantId);
  }

  /**
   * Artifact indir
   * GET /template-engine/documents/:artifactId/download
   */
  @Get('documents/:artifactId/download')
  async downloadArtifact(
    @Param('artifactId') artifactId: string,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response
  ): Promise<void> {
    // F02 P3-D2: artefaktın bağlı olduğu dosya istemciden DEĞİL, artefakt satırından çözülür (aynı kiracı + dosya kapsamı);
    // dosya okunmadan ÖNCE. Kapsam dışı / uyuşmaz / var olmayan belge AYNI 404 gövdesini alır (varlık sızmaz).
    if (isCaseViewScopeEnabled()) {
      if (!this.caseViewScope) {
        throw new ForbiddenException({ code: 'CASE_VIEW_SCOPE_UNRESOLVED', message: 'Dosya görünüm kapsamı çözümlenemedi' });
      }
      if (!(await this.caseViewScope.isArtifactVisible(tenantId, userId, artifactId))) {
        res.status(404).json({ message: 'Doküman bulunamadı' });
        return;
      }
    }
    const result = await this.templateEngineService.downloadArtifact(artifactId, tenantId);
    
    if (!result) {
      res.status(404).json({ message: 'Doküman bulunamadı' });
      return;
    }
    
    res.setHeader('Content-Type', result.mimeType);
    if (result.interestUnverified) res.setHeader(INTEREST_WARNING_HEADER, UNVERIFIED_INTEREST_WARNING); // soru 56-A
    res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
    res.send(result.buffer);
  }
}
