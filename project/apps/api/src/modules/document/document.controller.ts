import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Post,
  Param,
  Body,
  Res,
  UseGuards,
  UseInterceptors,
  Query,
} from "@nestjs/common";
import { Response } from "express";
import { DocumentService, LETTER_FILES, type DocumentTarget, type LetterFormat, type LetterName } from "./document.service";
import { DocumentTemplateService, isCaseProceedingTemplate, storedTemplateDraftNotice } from "./document-template.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { PathWarningInterceptor } from "../template-engine/path-warning.interceptor";
import { CaseViewScopeGuard } from "../case/case-view-scope.guard";

const LETTER_MIME: Record<LetterFormat, string> = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };

function letterNameOf(value: string): LetterName {
  if (!Object.prototype.hasOwnProperty.call(LETTER_FILES, value)) throw new NotFoundException("Bu adla üretilen bir belge yok.");
  return value as LetterName;
}

@Controller("documents")
// F02-D / J-27: VIEWER belge ÜRETEMEZ (haciz ihbarnamesi, satış talebi, 89/1-2-3, alacak haczi); şablon önizleme saf POST olarak açık.
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class DocumentController {
  constructor(
    private documentService: DocumentService,
    private documentTemplateService: DocumentTemplateService,
  ) {}

  // Belge türleri listesi
  @Get("types")
  async getDocumentTypes() {
    return this.documentService.getDocumentTypes();
  }

  // Ödeme emri PDF
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getPaymentOrder() → GET /documents/case/:caseId/payment-order (ödeme emri PDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get("case/:caseId/payment-order")
  async getPaymentOrder(
    @Param("caseId") caseId: string,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response,
  ) {
    const pdf = await this.documentService.generatePaymentOrder(caseId, tenantId, userId);
    res.setHeader("Content-Type", "application/pdf"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="odeme-emri-${caseId}.pdf"`
    );
    res.send(pdf);
  }

  // Haciz müzekkeresi PDF
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getSeizureNotice() → POST /documents/case/:caseId/seizure-notice (haciz müzekkeresi PDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Post("case/:caseId/seizure-notice")
  async getSeizureNotice(
    @Param("caseId") caseId: string,
    @Body() body: { targetType: string; targetDetails: any } & DocumentTarget,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response
  ) {
    const pdf = await this.documentService.generateLetter("seizure-notice", caseId, body, tenantId, userId);
    res.setHeader("Content-Type", "application/pdf"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="haciz-muzekkeresi-${caseId}.pdf"`
    );
    res.send(pdf);
  }

  // Satış talebi PDF
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getSaleRequest() → POST /documents/case/:caseId/sale-request (satış talebi PDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Post("case/:caseId/sale-request")
  async getSaleRequest(
    @Param("caseId") caseId: string,
    @Body() body: { assetDetails: any } & DocumentTarget,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response
  ) {
    const pdf = await this.documentService.generateLetter("sale-request", caseId, body, tenantId, userId);
    res.setHeader("Content-Type", "application/pdf"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="satis-talebi-${caseId}.pdf"`
    );
    res.send(pdf);
  }

  // UYAP XML
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getUyapXml() → GET /documents/case/:caseId/uyap-xml (UYAP XML üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @UseInterceptors(PathWarningInterceptor)
  @Get("case/:caseId/uyap-xml")
  async getUyapXml(
    @Param("caseId") caseId: string,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response,
  ) {
    const xml = await this.documentService.generateUyapXml(caseId, tenantId, userId);
    res.setHeader("Content-Type", "application/xml"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="uyap-${caseId}.xml"`
    );
    res.send(xml);
  }

  // Dosya verilerini önizle
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getPreviewData() → GET /documents/case/:caseId/preview-data (belge veri önizleme)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get("case/:caseId/preview-data")
  async getPreviewData(
    @Param("caseId") caseId: string,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
  ) {
    return this.documentService.prepareDocumentData(caseId, tenantId, { actorUserId: userId, document: "ONIZLEME_VERISI", format: "JSON" });
  }

  // ==================== BELGE ŞABLONLARI ====================

  // Tüm şablonları listele
  @Get("templates")
  async getTemplates(
    @Query("category") category?: string,
    @Query("subCategory") subCategory?: string,
  ) {
    return this.documentTemplateService.findAll(category, subCategory);
  }

  // Tek şablon getir
  @Get("templates/:code")
  async getTemplateByCode(@Param("code") code: string) {
    return this.documentTemplateService.findByCode(code);
  }

  // Dosya için uygun şablonları getir
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getAvailableTemplates() → GET /documents/case/:caseId/available-templates (case için şablon önerileri)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get("case/:caseId/available-templates")
  async getAvailableTemplates(
    @Param("caseId") caseId: string,
    @CurrentUser("tenantId") tenantId: string,
  ) {
    const caseData = await this.documentService.prepareDocumentData(caseId, tenantId);
    const subCategory = (caseData as any).subCategory || "GENEL";
    const currency = (caseData as any).currency || "TRY";

    // Tüm şablonları getir, frontend filtreleyebilir
    const templates = await this.documentTemplateService.findAll();

    // Önerilen şablonları işaretle
    return templates.map((t: any) => ({
      ...t,
      isRecommended:
        t.subCategory === subCategory ||
        t.subCategory === null ||
        (t.currency === currency || t.currency === null),
    }));
  }

  // Şablondan belge üret (HTML)
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.generateFromTemplate() → GET /documents/case/:caseId/generate/:templateCode (şablondan belge üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get("case/:caseId/generate/:templateCode")
  async generateFromTemplate(
    @Param("caseId") caseId: string,
    @Param("templateCode") templateCode: string,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Query("caseDebtorId") caseDebtorId?: string, // haciz şablonunda belgenin ilgili olduğu borçlu
  ) {
    const content = await this.documentTemplateService.generateDocument(
      caseId,
      templateCode,
      tenantId,
      userId,
      caseDebtorId,
    );
    const template =
      await this.documentTemplateService.findByCode(templateCode);
    const pathWarning = await this.documentTemplateService.findPathWarning(caseId, tenantId, template);
    const officialText = await this.documentTemplateService.findOfficialTextNotice(caseId, tenantId, template);

    return {
      ...(pathWarning ? { pathWarnings: [pathWarning] } : {}),
      ...(officialText ? { officialText } : {}),
      templateCode,
      templateName: template.name,
      title: template.title,
      content,
      generatedAt: new Date().toISOString(),
    };
  }

  // Şablon önizleme (değişkenlerle) — yalnız render (findByCode + renderTemplate), yazma yok → VIEWER'a açık.
  // Takip talebi / ödeme emri / icra emri bu yoldan üretilmez: serbest değişkenlerde ilam, kira ve elle yazılan numara denetlenmez (S24).
  @Post("templates/:code/preview")
  @AllowViewerReadOnlyPost()
  async previewTemplate(
    @Param("code") code: string,
    @Body() variables: Record<string, any>,
  ) {
    const template = await this.documentTemplateService.findByCode(code);
    if (isCaseProceedingTemplate(template)) {
      throw new BadRequestException({
        code: "TEMPLATE_PREVIEW_CASE_DOCUMENT",
        message: "Takip talebi, ödeme emri ve icra emri şablon önizlemesiyle üretilmez. Belgeyi dosya sayfasından alın.",
      });
    }
    const content = this.documentTemplateService.renderTemplate(
      template.templateContent,
      variables,
    );

    return {
      templateCode: code,
      templateName: template.name,
      content: [storedTemplateDraftNotice(template.category), content].filter(Boolean).join("\n\n"),
    };
  }

  // ==================== 89 İHBARNAME BELGELERİ ====================

  // 89/1 Haciz İhbarnamesi PDF
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getIhbarname89_1() → POST /documents/case/:caseId/ihbarname-89-1 (89/1 haciz ihbarnamesi PDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Post("case/:caseId/ihbarname-89-1")
  async getIhbarname89_1(
    @Param("caseId") caseId: string,
    @Body() body: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      city?: string;
    } & DocumentTarget,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response
  ) {
    const pdf = await this.documentService.generateLetter("ihbarname-89-1", caseId, body, tenantId, userId);
    res.setHeader("Content-Type", "application/pdf"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="89-1-ihbarname-${caseId}.pdf"`
    );
    res.send(pdf);
  }

  // 89/2 Haciz İhbarnamesi PDF
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getIhbarname89_2() → POST /documents/case/:caseId/ihbarname-89-2 (89/2 haciz ihbarnamesi PDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Post("case/:caseId/ihbarname-89-2")
  async getIhbarname89_2(
    @Param("caseId") caseId: string,
    @Body() body: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      firstIhbarnameDate: string;
      thirdPartyId?: string;
    },
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response
  ) {
    const pdf = await this.documentService.generateLetter("ihbarname-89-2", caseId, body, tenantId, userId);
    res.setHeader("Content-Type", "application/pdf"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="89-2-ihbarname-${caseId}.pdf"`
    );
    res.send(pdf);
  }

  // 89/3 Haciz İhbarnamesi PDF
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getIhbarname89_3() → POST /documents/case/:caseId/ihbarname-89-3 (89/3 haciz ihbarnamesi PDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Post("case/:caseId/ihbarname-89-3")
  async getIhbarname89_3(
    @Param("caseId") caseId: string,
    @Body() body: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      firstIhbarnameDate: string;
      secondIhbarnameDate: string;
      thirdPartyId?: string;
    },
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response
  ) {
    const pdf = await this.documentService.generateLetter("ihbarname-89-3", caseId, body, tenantId, userId);
    res.setHeader("Content-Type", "application/pdf"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="89-3-ihbarname-${caseId}.pdf"`
    );
    res.send(pdf);
  }

  // Alacak Haczi Talebi (Dosya Haczi) PDF
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getAlacakHacziTalebi() → POST /documents/case/:caseId/alacak-haczi-talebi (alacak haczi talebi PDF üretimi)
  /// </remarks>
  @UseGuards(CaseViewScopeGuard) // F02 P3-D2: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Post("case/:caseId/alacak-haczi-talebi")
  async getAlacakHacziTalebi(
    @Param("caseId") caseId: string,
    @Body() body: {
      externalOffice: string;
      externalCaseNo: string;
      counterpartyName: string;
      claimAmount: number;
      claimCurrency?: string;
    } & DocumentTarget,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response
  ) {
    const pdf = await this.documentService.generateLetter("alacak-haczi-talebi", caseId, body, tenantId, userId);
    res.setHeader("Content-Type", "application/pdf"); // hata yanıtı JSON kalsın diye belge üretildikten sonra
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="alacak-haczi-talebi-${caseId}.pdf"`
    );
    res.send(pdf);
  }

  // ==================== WORD VE TASLAK ====================

  /** Haciz müzekkeresi, satış talebi, 89/1-2-3 ve alacak haczi talebinin Word'ü: aynı gövde, aynı kapılar, PDF ile aynı metin. */
  /// <remarks>Çağrıldığı yerler: web LetterDownloadButtons (dosya sayfası: haciz ve satış belgeleri, üçüncü şahıslar).</remarks>
  @UseGuards(CaseViewScopeGuard)
  @Post("case/:caseId/:belge/word")
  async getLetterWord(
    @Param("caseId") caseId: string,
    @Param("belge") belge: string,
    @Body() body: Record<string, unknown>,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response,
  ) {
    const name = letterNameOf(belge);
    const file = await this.documentService.generateLetter(name, caseId, body, tenantId, userId, { format: "docx" });
    res.setHeader("Content-Type", LETTER_MIME.docx);
    res.setHeader("Content-Disposition", `attachment; filename="${LETTER_FILES[name]}-${caseId}.docx"`);
    res.send(file);
  }

  /** Metni onay bekleyen belgenin taslak ibareli önizlemesi; metin onayı dışındaki bütün kapılar geçerlidir, kayıt oluşmaz. */
  /// <remarks>Çağrıldığı yerler: web LetterDownloadButtons.</remarks>
  @UseGuards(CaseViewScopeGuard)
  @Post("case/:caseId/:belge/taslak")
  async getLetterDraft(
    @Param("caseId") caseId: string,
    @Param("belge") belge: string,
    @Body() body: Record<string, unknown>,
    @CurrentUser("tenantId") tenantId: string,
    @CurrentUser("id") userId: string,
    @Res() res: Response,
    @Query("format") format: string = "pdf",
  ) {
    const name = letterNameOf(belge);
    if (format !== "pdf" && format !== "docx") throw new BadRequestException("Taslak yalnız PDF ya da Word olarak alınır.");
    const file = await this.documentService.generateLetter(name, caseId, body, tenantId, userId, { format, preview: true });
    res.setHeader("Content-Type", LETTER_MIME[format]);
    res.setHeader("Content-Disposition", `attachment; filename="ONAY-BEKLEYEN-TASLAK-${LETTER_FILES[name]}-${caseId.replace(/[^\w-]/g, "")}.${format}"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(file);
  }
}
