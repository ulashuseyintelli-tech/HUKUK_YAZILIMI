import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  UseInterceptors,
  UploadedFile,
  Res,
} from "@nestjs/common";
import { UploadFileInterceptor } from "../../common/upload-file.interceptor";
import { Response } from "express";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { PoaService, CreatePoaDto, UpdatePoaDto, POA_UPLOAD_MAX_BYTES, validatePoaUploadFile, type PoaDismissalDecisionInput, type PoaDismissalInput } from "./poa.service";
import type { ClientWorkspaceCommandActor } from "../client/client-workspace-command-authority";
import * as fs from "fs";
import * as path from "path";

// F02-D / J-27 (owner F02 devam talimatı 29.10.2026): VIEWER bu denetleyicide yazma / yürütme fiili çağıramaz — kapalı
// kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard` (JwtAuthGuard'dan SONRA). Ölçülen boşluk: iptal (DELETE /poa/:id)
// rol SORMUYORDU — yalnız kart uygunluğu (`isApproverEligible`: PARTNER / canApproveOfficeActions); bağlı avukatı PARTNER
// olan VIEWER iptal edebiliyordu. Öteki yazma yolları servis katmanında `runAuthorizedClientWorkspaceCommand` ile zaten
// VIEWER_DENIED idi; rota katmanı tek tip 403 `VIEWER_WRITE_DENIED` verir ve servise HİÇ inmez. Okuma fiilleri ve saf
// kontrol POST'u (check/valid-for-lawyers) DEĞİŞMEZ. Yeni rol / izin / politika YOKTUR.
@Controller("poa")
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class PoaController {
  constructor(private readonly poaService: PoaService) {}

  /** D-4: aktor ve tenant YALNIZ sunucu tarafi JWT'den; govdeden aktor/tenant alinmaz. */
  private actorOf(req: any): ClientWorkspaceCommandActor {
    return { userId: req?.user?.id, tenantId: req?.user?.tenantId, role: req?.user?.role };
  }

  // ==================== SPESİFİK ROUTE'LAR ÖNCE ====================
  // NestJS'de parametreli route'lar (:id) spesifik route'lardan sonra gelmeli

  /**
   * Müvekkil + Avukat için geçerli vekalet kontrolü
   * GET /api/poa/check/valid?clientId=xxx&lawyerId=yyy
   */
  @Get("check/valid")
  async checkValidPoa(
    @Query("clientId") clientId: string,
    @Query("lawyerId") lawyerId: string,
    @Request() req: any
  ) {
    return this.poaService.checkValidPoaForActor(clientId, lawyerId, req.user.tenantId, req.user.id);
  }

  /**
   * Müvekkil + Birden fazla avukat için geçerli vekalet kontrolü
   * POST /api/poa/check/valid-for-lawyers
   * Body: { clientId: string, lawyerIds: string[] }
   */
  @Post("check/valid-for-lawyers")
  @AllowViewerReadOnlyPost() // okuma: yalnız findFirst sorgusu, yazma YAPMAZ (poa.service.ts checkValidPoaForLawyers — kaynaktan doğrulandı)
  async checkValidPoaForLawyers(
    @Body() body: { clientId: string; lawyerIds: string[] },
    @Request() req: any
  ) {
    return this.poaService.checkValidPoaForLawyersForActor(body.clientId, body.lawyerIds, req.user.tenantId, req.user.id);
  }

  /**
   * Süresi dolmak üzere olan vekaletler
   * GET /api/poa/expiring/list?days=30
   */
  @Get("expiring/list")
  async getExpiringPoas(
    @Query("days") days: string = "30",
    @Request() req: any
  ) {
    return this.poaService.getExpiringPoasForActor(req.user.tenantId, parseInt(days), req.user.id);
  }

  /**
   * Müvekkilin vekaletlerini getir
   * GET /api/poa/client/:clientId
   */
  @Get("client/:clientId")
  async findByClient(@Param("clientId") clientId: string, @Request() req: any) {
    return this.poaService.findByClientForActor(clientId, req.user.tenantId, req.user.id);
  }

  // ==================== PARAMETRELİ ROUTE'LAR ====================

  /**
   * Tek bir vekalet getir
   * GET /api/poa/:id
   */
  @Get(":id")
  async findOne(@Param("id") id: string, @Request() req: any) {
    return this.poaService.findOneForActor(id, req.user.tenantId, req.user.id);
  }

  @Get(":id/cases")
  async listCaseLinks(@Param("id") id: string, @Request() req: any) {
    return this.poaService.listCaseLinks(id, req.user.tenantId, this.actorOf(req));
  }

  @Get(":id/case-candidates")
  async listCaseLinkCandidates(@Param("id") id: string, @Query() query: { page?: string; limit?: string; q?: string }, @Request() req: any) {
    return this.poaService.listCaseLinkCandidates(id, query, req.user.tenantId, this.actorOf(req));
  }

  @Put(":id/cases/:caseId")
  async linkCase(@Param("id") id: string, @Param("caseId") caseId: string,
    @Body() input: { expectedPoaUpdatedAt: string }, @Request() req: any) {
    return this.poaService.linkCase(id, caseId, input, req.user.tenantId, this.actorOf(req));
  }

  @Delete(":id/cases/:caseId")
  async unlinkCase(@Param("id") id: string, @Param("caseId") caseId: string,
    @Body() input: { expectedPoaUpdatedAt: string }, @Request() req: any) {
    return this.poaService.unlinkCase(id, caseId, input, req.user.tenantId, this.actorOf(req));
  }

  /**
   * Yeni vekalet oluştur
   * POST /api/poa
   */
  @Post()
  async create(@Body() dto: CreatePoaDto, @Request() req: any) {
    return this.poaService.create(dto, req.user.tenantId, this.actorOf(req));
  }

  /**
   * Vekalet güncelle
   * PUT /api/poa/:id
   */
  @Put(":id")
  async update(
    @Param("id") id: string,
    @Body() dto: UpdatePoaDto,
    @Request() req: any
  ) {
    return this.poaService.update(id, dto, req.user.tenantId, this.actorOf(req));
  }

  /**
   * Vekalet iptal et (P1A: fiziksel silme değil, status=REVOKED + isActive=false)
   * DELETE /api/poa/:id
   */
  @Delete(":id")
  async delete(@Param("id") id: string, @Query("confirmExpired") confirmExpired: string | undefined, @Request() req: any) {
    return this.poaService.delete(id, req.user.tenantId, { userId: req.user.id }, { confirmExpired: confirmExpired === "true" });
  }

  /**
   * R06 / S31 — sonradan gelen azil belgesini incelemeye al (vekâletin durumu değişmez)
   * POST /api/poa/:id/dismissal-documents
   */
  @Post(":id/dismissal-documents")
  @UseInterceptors(UploadFileInterceptor("file", { limits: { fileSize: POA_UPLOAD_MAX_BYTES } }))
  async receiveDismissal(@Param("id") id: string, @UploadedFile() file: Express.Multer.File, @Body() body: PoaDismissalInput, @Request() req: any) {
    return this.poaService.receiveDismissal(id, file, body, req.user.tenantId, this.actorOf(req));
  }

  @Get(":id/dismissal-documents")
  async listDismissals(@Param("id") id: string, @Request() req: any) {
    return this.poaService.listDismissals(id, req.user.tenantId, this.actorOf(req));
  }

  /** Owner kararı 27.12.2026, soru 31 — avukat: ayrı kayıt ya da mükerrer (gerekçeli) */
  @Post(":id/dismissal-documents/:recordId/decision")
  async decideDismissal(@Param("id") id: string, @Param("recordId") recordId: string, @Body() body: PoaDismissalDecisionInput, @Request() req: any) {
    return this.poaService.decideDismissal(id, recordId, body, req.user.tenantId, this.actorOf(req));
  }

  @Get(":id/dismissal-documents/:recordId/download")
  async downloadDismissal(@Param("id") id: string, @Param("recordId") recordId: string, @Request() req: any, @Res() res: Response) {
    const result = await this.poaService.getDismissalFile(id, recordId, req.user.tenantId, req.user.id);
    res.setHeader("Content-Type", result.mimeType);
    res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.send(result.buffer);
  }

  /**
   * Vekalete avukat ekle
   * POST /api/poa/:id/lawyers
   */
  @Post(":id/lawyers")
  async addLawyers(
    @Param("id") id: string,
    @Body() body: { lawyerIds: string[] },
    @Request() req: any
  ) {
    return this.poaService.addLawyers(id, body.lawyerIds, req.user.tenantId, this.actorOf(req));
  }

  /**
   * Vekaletten avukat çıkar
   * DELETE /api/poa/:id/lawyers/:lawyerId
   */
  @Delete(":id/lawyers/:lawyerId")
  async removeLawyer(
    @Param("id") id: string,
    @Param("lawyerId") lawyerId: string,
    @Request() req: any
  ) {
    return this.poaService.removeLawyer(id, lawyerId, req.user.tenantId, this.actorOf(req));
  }

  /**
   * Vekalete dosya yükle
   * POST /api/poa/:id/upload
   */
  @Post(":id/upload")
  @UseInterceptors(UploadFileInterceptor("file"))
  async uploadFile(
    @Param("id") id: string,
    @UploadedFile() file: Express.Multer.File,
    @Request() req: any
  ) {
    validatePoaUploadFile(file);

    // OWN-13 I02-R6: yetki kararı SERVİS girişinde (PoaService.uploadFile, owner §13/11 eşiği);
    // controller yalnız JWT aktörünü iletir — rol politikası burada ÜRETİLMEZ.
    return this.poaService.uploadFile(id, file, req.user.tenantId, this.actorOf(req));
  }

  /**
   * Vekalet dosyasını indir
   * GET /api/poa/:id/download
   */
  @Get(":id/download")
  async downloadFile(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response
  ) {
    const result = await this.poaService.getFile(id, req.user.tenantId, req.user.id);
    
    res.setHeader("Content-Type", result.mimeType);
    res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.send(result.buffer);
  }

  /**
   * Vekalet dosyasını sil
   * DELETE /api/poa/:id/file
   */
  @Delete(":id/file")
  async deleteFile(
    @Param("id") id: string,
    @Request() req: any
  ) {
    return this.poaService.deleteFile(id, req.user.tenantId, this.actorOf(req));
  }
}
