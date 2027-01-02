import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  UseInterceptors,
  UploadedFile,
  Res,
  BadRequestException,
  NotFoundException,
  StreamableFile,
} from "@nestjs/common";
import { UploadFileInterceptor } from "../../common/upload-file.interceptor";
import { Response } from "express";
import { diskStorage } from "multer";
import { extname, resolve, sep } from "path";
import { existsSync, lstatSync, unlinkSync } from "fs";
import { readFile } from "fs/promises";
import {
  assertSafeSegment,
  runtimeStoragePaths,
} from "../../common/storage/runtime-storage-paths";
import { F03ClosedSectionGuard, F03ReadGuard } from "../../common/f03-read.guard";
import { readableUploadedFileName } from "../../common/uploaded-file-name";
import { PortalService } from "./portal.service";
import { ClientFinancialDisclosurePortalService } from "./client-financial-disclosure-portal.service";
import { PortalAuthGuard } from "./portal-auth.guard";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { PortalLoginRateLimitGuard } from "../auth/guards/login-rate-limit.guard";
import { CredentialRecoveryRateLimitGuard } from "../auth/guards/credential-recovery-rate-limit.guard";
import { PortalChangePasswordDto, PortalCreateUserDto, PortalResetPasswordDto } from "./dto/portal-password.dto";
import { PortalSendMessageDto } from "./dto/portal-message.dto";

// Dosya yükleme ayarları
//
// C37: hedef dizin release DISI data root altindadir ve TENANT bazlidir.
// tenantId istegin principal'inden (PortalAuthGuard -> req.portalUser) alinir;
// istemciden gelen hicbir alan yol segmenti olarak kullanilmaz. Guard'lar
// interceptor'lardan ONCE calisir, bu yuzden principal burada hazirdir.
const portalDocStorage = diskStorage({
  destination: (req: any, file, cb) => {
    try {
      const dir = runtimeStoragePaths().bucketDir(
        "PORTAL_DOCUMENTS",
        req?.portalUser?.tenantId,
      );
      cb(null, dir);
    } catch (e) {
      cb(e as Error, "");
    }
  },
  filename: (req, file, cb) => {
    try {
      const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
      const name = `portal-${uniqueSuffix}${extname(file.originalname).toLowerCase()}`;
      assertSafeSegment(name, "fileName");
      cb(null, name);
    } catch (e) {
      cb(e as Error, "");
    }
  },
});

// F09 R03 PR-9: büro görüntüleme ucunun içerik türü YALNIZ saklanan dosyanın sunucu denetimli uzantısından, bu sabit
// eşlemeyle gelir. Veritabanındaki `mimeType` istemci beyanıdır ve yükleme içeriği doğrulamaz; yanıt türü olarak
// KULLANILMAZ. Tarayıcıda betik çalıştırabilecek hiçbir tür (text/html, image/svg+xml …) burada yoktur.
const OFFICE_DOCUMENT_CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  [".pdf", "application/pdf"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".doc", "application/octet-stream"],
  [".docx", "application/octet-stream"],
]);

// ==================== PUBLIC ENDPOINTS (Giriş) ====================

@Controller("portal")
@UseGuards(F03ReadGuard, F03ClosedSectionGuard) // R06b S26: kısıtlı profilde portalın okuma uçları da kapalıdır
export class PortalController {
  constructor(
    private readonly portalService: PortalService,
    // CLIENT-P2-U03-TRACK-B-I06: yalniz I05 projeksiyonunun adaptoru; portal katmani
    // kendi sorgusunu/alan secimini/yetki kararini URETMEZ.
    private readonly disclosurePortalService: ClientFinancialDisclosurePortalService,
  ) {}

  /**
   * Portal girişi
   * POST /api/portal/login
   */
  @Post("login")
  @UseGuards(PortalLoginRateLimitGuard)
  async login(@Body() body: { email: string; password: string }) {
    return this.portalService.login(body.email, body.password);
  }

  /**
   * Şifre sıfırlama talebi
   * POST /api/portal/forgot-password
   */
  @Post("forgot-password")
  @UseGuards(CredentialRecoveryRateLimitGuard)
  async forgotPassword(@Body() body: { email: string }) {
    return this.portalService.createResetToken(body.email);
  }

  /**
   * Şifre sıfırla
   * POST /api/portal/reset-password
   */
  @Post("reset-password")
  @UseGuards(CredentialRecoveryRateLimitGuard)
  async resetPassword(@Body() body: PortalResetPasswordDto) {
    return this.portalService.resetPassword(body.token, body.password);
  }

  // ==================== PROTECTED ENDPOINTS (Portal Kullanıcısı) ====================

  /**
   * Müvekkilin dosyaları
   * GET /api/portal/cases
   */
  @Get("cases")
  @UseGuards(PortalAuthGuard)
  async getCases(@Request() req: any) {
    return this.portalService.getClientCases(req.portalUser.clientId, req.portalUser.tenantId);
  }

  /**
   * Dosya detayı
   * GET /api/portal/cases/:id
   */
  @Get("cases/:id")
  @UseGuards(PortalAuthGuard)
  async getCaseDetail(@Param("id") id: string, @Request() req: any) {
    return this.portalService.getCaseDetail(id, req.portalUser.clientId, req.portalUser.tenantId);
  }

  /**
   * CLIENT-P2-U03-TRACK-B-I06 — Müvekkil finansal bildirimleri, VARSAYILAN yüzey.
   * GET /api/portal/financial-disclosures
   *
   * §35.14 OWNER KARARI: bu yüzey YALNIZ current-effective disclosure'ları taşır. Düzeltme
   * ve reversal geçmişi AYRI `/history` yüzeyindedir — tek birleşik liste ÜRETİLMEZ.
   * §35.7: yalnız `PUBLISHED` client-görünürdür.
   *
   * Kapsam `req.portalUser.sub` (portal kullanıcı kimliği) üzerinden SERVER TARAFINDA
   * yeniden çözülür; token'daki `clientId` KULLANILMAZ.
   */
  @Get("financial-disclosures")
  @UseGuards(PortalAuthGuard)
  async getFinancialDisclosures(@Request() req: any, @Query("caseId") caseId?: string) {
    return this.disclosurePortalService.getCurrent(
      req.portalUser.sub,
      req.portalUser.tenantId,
      caseId,
    );
  }

  /**
   * CLIENT-P2-U03-TRACK-B-I06 — AYRI "Bildirim Geçmişi" yüzeyi (§35.14).
   * GET /api/portal/financial-disclosures/history
   */
  @Get("financial-disclosures/history")
  @UseGuards(PortalAuthGuard)
  async getFinancialDisclosureHistory(@Request() req: any, @Query("caseId") caseId?: string) {
    return this.disclosurePortalService.getHistory(
      req.portalUser.sub,
      req.portalUser.tenantId,
      caseId,
    );
  }

  /**
   * CLIENT-P2-U03-TRACK-B-I06 — Tek bildirim.
   * GET /api/portal/financial-disclosures/:id
   *
   * Kapsam dışı, yayınlanmamış ve var olmayan kayıt AYNI 404 gövdesini üretir —
   * bir kaydın VARLIĞI bile sızdırılmaz.
   */
  @Get("financial-disclosures/:id")
  @UseGuards(PortalAuthGuard)
  async getFinancialDisclosure(@Param("id") id: string, @Request() req: any) {
    return this.disclosurePortalService.getOne(req.portalUser.sub, req.portalUser.tenantId, id);
  }

  /**
   * Müvekkilin vekaletleri
   * GET /api/portal/poas
   */
  @Get("poas")
  @UseGuards(PortalAuthGuard)
  async getPoas(@Request() req: any) {
    return this.portalService.getClientPoas(req.portalUser.clientId);
  }

  /**
   * Şifre değiştir
   * POST /api/portal/change-password
   */
  @Post("change-password")
  @UseGuards(PortalAuthGuard)
  async changePassword(
    @Request() req: any,
    @Body() body: PortalChangePasswordDto
  ) {
    return this.portalService.changePassword(req.portalUser.sub, body.oldPassword, body.newPassword);
  }

  /**
   * Çıkış — oturumu sunucuda da kapatır (F09 K19). Hesap yalnız doğrulanmış oturumdan gelir; gövde okunmaz.
   * POST /api/portal/logout
   */
  @Post("logout")
  @UseGuards(PortalAuthGuard)
  async logout(@Request() req: any) {
    return this.portalService.logout(req.portalUser);
  }

  // ==================== ADMIN ENDPOINTS (Büro Kullanıcısı) ====================

  /**
   * Portal kullanıcısı oluştur
   * POST /api/portal/admin/create-user
   */
  @Post("admin/create-user")
  @UseGuards(JwtAuthGuard)
  async createPortalUser(
    @Request() req: any,
    @Body() body: PortalCreateUserDto
  ) {
    return this.portalService.createPortalUser(
      body.clientId,
      body.email,
      body.password,
      req.user.tenantId,
      { userId: req.user.id }
    );
  }

  /**
   * Portal kullanıcısını devre dışı bırak
   * POST /api/portal/admin/disable-user
   */
  @Post("admin/disable-user")
  @UseGuards(JwtAuthGuard)
  async disablePortalUser(
    @Request() req: any,
    @Body() body: { clientId: string }
  ) {
    return this.portalService.disablePortalUser(body.clientId, req.user.tenantId, { userId: req.user.id });
  }

  // ==================== BİLDİRİM ENDPOINTS ====================

  /**
   * Bildirimleri getir
   * GET /api/portal/notifications
   */
  @Get("notifications")
  @UseGuards(PortalAuthGuard)
  async getNotifications(@Request() req: any) {
    return this.portalService.getNotifications(req.portalUser.clientId);
  }

  /**
   * Okunmamış bildirim sayısı
   * GET /api/portal/notifications/unread-count
   */
  @Get("notifications/unread-count")
  @UseGuards(PortalAuthGuard)
  async getUnreadCount(@Request() req: any) {
    return this.portalService.getUnreadCount(req.portalUser.clientId);
  }

  /**
   * Bildirimi okundu işaretle
   * POST /api/portal/notifications/:id/read
   */
  @Post("notifications/:id/read")
  @UseGuards(PortalAuthGuard)
  async markAsRead(@Param("id") id: string, @Request() req: any) {
    return this.portalService.markAsRead(id, req.portalUser.clientId);
  }

  /**
   * Tüm bildirimleri okundu işaretle
   * POST /api/portal/notifications/read-all
   */
  @Post("notifications/read-all")
  @UseGuards(PortalAuthGuard)
  async markAllAsRead(@Request() req: any) {
    return this.portalService.markAllAsRead(req.portalUser.clientId);
  }

  // ==================== BELGE ENDPOINTS ====================

  /**
   * Belgelerimi getir
   * GET /api/portal/documents
   */
  @Get("documents")
  @UseGuards(PortalAuthGuard)
  async getDocuments(@Request() req: any) {
    return this.portalService.getDocuments(req.portalUser.clientId, req.portalUser.tenantId);
  }

  /**
   * Belge yükle
   * POST /api/portal/documents/upload
   */
  @Post("documents/upload")
  @UseGuards(PortalAuthGuard)
  @UseInterceptors(
    UploadFileInterceptor("file", {
      storage: portalDocStorage,
      limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
      fileFilter: (req, file, cb) => {
        const allowed = [".pdf", ".jpg", ".jpeg", ".png", ".doc", ".docx"];
        const ext = extname(file.originalname).toLowerCase();
        if (allowed.includes(ext)) {
          cb(null, true);
        } else {
          cb(new BadRequestException("Desteklenmeyen dosya formatı"), false);
        }
      },
    })
  )
  async uploadDocument(
    @Request() req: any,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { type: string; title: string; description?: string; caseId?: string }
  ) {
    if (!file) {
      throw new BadRequestException("Dosya yüklenmedi");
    }

    const fileName = readableUploadedFileName(file.originalname);
    try {
      return await this.portalService.uploadDocument({
        clientId: req.portalUser.clientId,
        tenantId: req.portalUser.tenantId,
        caseId: body.caseId,
        type: body.type || "DIGER",
        title: body.title || fileName,
        description: body.description,
        fileName,
        filePath: file.path,
        fileSize: file.size,
        mimeType: file.mimetype,
      });
    } catch (err) {
      // CLIENT-K1: kayıt reddedilirse (ör. geçersiz caseId) multer'ın bu istek için yazdığı dosya diskte sahipsiz
      // kalmaz. Silmeden ÖNCE yol, indirme/silme uçlarıyla AYNI kapsama denetiminden geçer (principal tenant'ının
      // PORTAL_DOCUMENTS kovası içinde olmalı; dışarıdaysa/reparse ise SİLİNMEZ). Hata aynen yeniden fırlatılır.
      // Kova kökü DOĞRULANMIŞ aktörün tenant'ından (PortalAuthGuard → DB) gelir; istemci girdisinden değil.
      // Yol normalize edilir ve kova önekiyle sınırlanır; ardından mevcut reparse/TOCTOU denetimi (assertContained)
      // AYRICA uygulanır. Silme yalnız bu korumanın içinde yapılır.
      try {
        const storage = runtimeStoragePaths();
        const bucketRoot = storage.resolveBucketDir("PORTAL_DOCUMENTS", req.portalUser.tenantId);
        const candidate = resolve(file.path);
        if (candidate.startsWith(bucketRoot + sep)) {
          storage.assertContained("PORTAL_DOCUMENTS", candidate, req.portalUser.tenantId);
          if (existsSync(candidate)) unlinkSync(candidate);
        }
      } catch { /* kapsam dışı yol ya da temizlik hatası asıl hatayı gizlemez */ }
      throw err;
    }
  }

  /**
   * Belge indir
   * GET /api/portal/documents/:id/download
   */
  @Get("documents/:id/download")
  @UseGuards(PortalAuthGuard)
  async downloadDocument(@Param("id") id: string, @Request() req: any, @Res() res: Response) {
    const doc = await this.portalService.getDocument(id, req.portalUser.clientId);

    // Veritabanindaki yol GUVENILMEZDIR: tenant kovasi icinde oldugu operasyon
    // aninda dogrulanir (cross-tenant okuma ve reparse fail-closed).
    let target: string;
    try {
      target = runtimeStoragePaths().assertContained(
        "PORTAL_DOCUMENTS",
        doc.filePath,
        req.portalUser.tenantId,
      );
    } catch {
      throw new BadRequestException("Dosya bulunamadı");
    }

    if (!existsSync(target)) {
      throw new BadRequestException("Dosya bulunamadı");
    }

    res.download(target, doc.fileName);
  }

  /**
   * Belge sil
   * DELETE /api/portal/documents/:id
   */
  @Delete("documents/:id")
  @UseGuards(PortalAuthGuard)
  async deleteDocument(@Param("id") id: string, @Request() req: any) {
    await this.portalService.deleteDocument(id, req.portalUser.clientId, req.portalUser.tenantId);
    return { success: true };
  }

  // ==================== ADMIN - BELGE YÖNETİMİ ====================

  /**
   * Bekleyen belgeleri getir (büro için)
   * GET /api/portal/admin/documents/pending
   *
   * F09 R03 K11: dört büro işlemi (mesaj okuma, yazma, okundu, belge kararı) ve listeleri tek müvekkil / dosya erişim
   * kuralına bağlıdır; kural `portal-office-scope.ts` içinde yazılıdır, denetim serviste yapılır.
   */
  @Get("admin/documents/pending")
  @UseGuards(JwtAuthGuard)
  async getPendingDocuments(@Request() req: any) {
    return this.portalService.getPendingDocuments(req.user.tenantId, req.user.id);
  }

  /**
   * Belge içeriğini getir (büro incelemesi için) — F09 R03 PR-9, tercih 13.
   * GET /api/portal/admin/documents/:id/content
   *
   * Kiracı + müvekkil nesne kapsamı serviste (`assertClientObjectScope`); salt okuma, karar ya da kayıt değiştirmez.
   * İçerik güvenliği: tür sabit eşlemeden, her zaman `attachment` + `nosniff`; satır içi sunum yapılmaz (ekran güvenli
   * türleri kendi sabit türlü blob'uyla açar). Yanıtta depolama yolu, saklanan ad ve müvekkilin verdiği dosya adı yoktur.
   */
  @Get("admin/documents/:id/content")
  @UseGuards(JwtAuthGuard)
  async viewDocumentForOffice(
    @Param("id") id: string,
    @Request() req: any,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const doc = await this.portalService.getDocumentForOfficeReview(id, req.user.tenantId, req.user.id);

    // Veritabanındaki yol GÜVENİLMEZDİR: kiracı kovası içinde olduğu okuma anında doğrulanır (kiracılar arası okuma ve
    // reparse fail-closed). Her hata aynı yanıtı verir; iç yol yanıta ve günlüğe yazılmaz.
    let content: Buffer;
    let extension: string;
    try {
      const target = runtimeStoragePaths().assertContained(
        "PORTAL_DOCUMENTS",
        doc.filePath,
        req.user.tenantId,
      );
      if (!lstatSync(target).isFile()) throw new Error("not a regular file");
      content = await readFile(target);
      extension = extname(target).toLowerCase();
    } catch {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const contentType = OFFICE_DOCUMENT_CONTENT_TYPES.get(extension);
    res.set({ "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" });
    return new StreamableFile(content, {
      type: contentType ?? "application/octet-stream",
      // Dosya adı sabittir; yalnız izinli listedeki uzantı yansıtılır (istemci kaynaklı ad başlığa girmez).
      disposition: `attachment; filename="belge${contentType ? extension : ""}"`,
      length: content.length,
    });
  }

  /**
   * Belgeyi onayla
   * POST /api/portal/admin/documents/:id/approve
   */
  @Post("admin/documents/:id/approve")
  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-D / J-27: salt okuyucu portal belge kararı veremez
  async approveDocument(
    @Param("id") id: string,
    @Request() req: any,
    @Body() body: { note?: string }
  ) {
    return this.portalService.reviewDocument(id, req.user.tenantId, req.user.id, true, body.note);
  }

  /**
   * Belgeyi reddet
   * POST /api/portal/admin/documents/:id/reject
   */
  @Post("admin/documents/:id/reject")
  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-D / J-27: salt okuyucu portal belge kararı veremez
  async rejectDocument(
    @Param("id") id: string,
    @Request() req: any,
    @Body() body: { note?: string; clientRejectionReason?: string }
  ) {
    return this.portalService.reviewDocument(id, req.user.tenantId, req.user.id, false, body.note, body.clientRejectionReason);
  }

  // ==================== MESAJLAŞMA ENDPOINTS ====================

  /**
   * Mesajlarımı getir (müvekkil) — en yeni sayfa; `?before=<mesajId>` o mesajdan eski sayfayı okur (F09 R03 PR-7).
   * Sayfa boyu sunucuda sabittir; istemciden limit kabul edilmez.
   * GET /api/portal/messages
   */
  @Get("messages")
  @UseGuards(PortalAuthGuard)
  async getMessages(@Request() req: any, @Query("before") before?: unknown) {
    return this.portalService.getMessages(req.portalUser.clientId, req.portalUser.tenantId, undefined, before);
  }

  /**
   * Mesaj gönder (müvekkil)
   * POST /api/portal/messages
   */
  @Post("messages")
  @UseGuards(PortalAuthGuard)
  async sendMessage(@Request() req: any, @Body() body: PortalSendMessageDto) {
    const userData = await this.portalService.getClientPoas(req.portalUser.clientId);
    const senderName = "Müvekkil"; // Basit tutuyoruz
    return this.portalService.sendMessageFromClient(
      req.portalUser.clientId,
      req.portalUser.tenantId,
      body.content,
      senderName,
      body.caseId as string | undefined
    );
  }

  /**
   * Okunmamış mesaj sayısı (müvekkil)
   * GET /api/portal/messages/unread-count
   */
  @Get("messages/unread-count")
  @UseGuards(PortalAuthGuard)
  async getUnreadMessageCount(@Request() req: any) {
    return this.portalService.getUnreadMessageCount(req.portalUser.clientId, req.portalUser.tenantId);
  }

  /**
   * Açılan tek mesajı okundu işaretle (müvekkil)
   * POST /api/portal/messages/mark-read
   */
  @Post("messages/mark-read")
  @UseGuards(PortalAuthGuard)
  async markMessagesAsRead(@Request() req: any, @Body() body: { messageId?: unknown }) {
    return this.portalService.markMessagesAsRead(req.portalUser.clientId, req.portalUser.tenantId, body?.messageId, req.portalUser.id);
  }

  // ==================== ADMIN - MESAJLAŞMA ====================

  /**
   * Mesajlaşma için müvekkil listesi (büro)
   * GET /api/portal/admin/messages/clients
   */
  @Get("admin/messages/clients")
  @UseGuards(JwtAuthGuard)
  async getClientsWithMessages(@Request() req: any) {
    return this.portalService.getClientsWithMessages(req.user.tenantId, req.user.id);
  }

  /**
   * Müvekkil mesajlarını getir (büro) — en yeni sayfa; `?before=<mesajId>` eski sayfayı okur (F09 R03 PR-7).
   * GET /api/portal/admin/messages/:clientId
   */
  @Get("admin/messages/:clientId")
  @UseGuards(JwtAuthGuard)
  async getClientMessages(@Param("clientId") clientId: string, @Request() req: any, @Query("before") before?: unknown) {
    return this.portalService.getClientMessages(clientId, req.user.tenantId, req.user.id, undefined, before);
  }

  /** Explicit recipient open; listing the conversation does not acknowledge it. */
  @Post("admin/messages/:clientId/:messageId/read")
  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  async markClientMessageAsRead(@Param("clientId") clientId: string, @Param("messageId") messageId: string, @Request() req: any) {
    return this.portalService.markClientMessageAsRead(clientId, req.user.tenantId, messageId, req.user.id);
  }

  /**
   * Müvekkile mesaj gönder (büro)
   * POST /api/portal/admin/messages/:clientId
   */
  @Post("admin/messages/:clientId")
  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F09 R03 PR-6: salt okuyucu büro mesajı yazamaz (belge kararı / okundu ile aynı kapı)
  async sendMessageToClient(
    @Param("clientId") clientId: string,
    @Request() req: any,
    @Body() body: PortalSendMessageDto
  ) {
    return this.portalService.sendMessageFromOffice(
      clientId,
      req.user.tenantId,
      body.content,
      req.user.id,
      req.user.name || "Büro",
      body.caseId as string | undefined
    );
  }
}
