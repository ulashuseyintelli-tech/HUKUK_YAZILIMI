import { Controller, Get, Post, Put, Delete, Body, Param, UseGuards, Request, Query, NotFoundException, Optional, ValidationPipe, Headers, UseInterceptors, UploadedFile } from '@nestjs/common';
import { ArrayNotEmpty, IsArray, IsIn, IsOptional, IsString } from 'class-validator';
import { UploadFileInterceptor } from '../../common/upload-file.interceptor';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { ClientIntakeLinkService } from '../client-intake-link/client-intake-link.service';
import { PoaService, validatePoaUploadFile } from '../poa/poa.service';
import {
  CLIENT_WORKSPACE_COMMAND,
  ClientWorkspaceCommandType,
  runAuthorizedClientWorkspaceCommand,
} from './client-workspace-command-authority';
import { CreateClientWorkspaceIntakeLinkDto } from '../client-intake-link/dto/client-intake-link.dto';
import { buildClientMutationActor, CLIENT_DOCUMENT_REQUEST_CODES, CLIENT_TEMPLATE_NOTIFICATION_CODES, ClientService, type ClientDocumentRequestCode, type ClientTemplateNotificationCode } from './client.service';
import { CreateClientDto, UpdateClientDto } from './dto/create-client.dto';
import { ClientCasesReadService } from './client-cases-read.service';

/** C0-a: actor compile-time shape â€” req.user JWT validate'ten gelen User; id+tenantId auth context. */
interface AuthRequest {
  user: { id: string; tenantId: string; role?: string };
}

class SendClientWorkspaceTemplateNotificationDto {
  @IsIn(CLIENT_TEMPLATE_NOTIFICATION_CODES)
  templateCode!: ClientTemplateNotificationCode;

  @IsString()
  @IsOptional()
  caseId?: string;
}

class SendClientWorkspaceDocumentRequestDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(CLIENT_DOCUMENT_REQUEST_CODES, { each: true })
  documentCodes!: ClientDocumentRequestCode[];

  @IsString()
  @IsOptional()
  caseId?: string;
}

@Controller('clients')
@UseGuards(JwtAuthGuard)
export class ClientController {
  constructor(
    private clientService: ClientService,
    private clientIntakeLinkService: ClientIntakeLinkService,
    @Optional() private poaService?: PoaService,
    // `@Optional()` Nest DI içindir (TS `?` Nest'e yetmez): AuditService/OfficeApproval
    // sağlamayan test module bağlamları (ör. runtime-certification RootTestModule) boot
    // olabilmeli. Prod ClientModule ikisini de import eder; workspace komutlarında eksik
    // bağımlılık runWorkspaceCommand'daki fail-closed guard'a takılır (sessiz izin YOK).
    @Optional() private officeApproval?: OfficeApprovalService,
    @Optional() private audit?: AuditService,
    // F06 R03 PR-6: müvekkilin dosyaları okuması. `@Optional()` yalnız bu servisi sağlamayan test bağlamları
    // içindir; eksikse uç fail-closed hata verir (aşağıda), sessizce boş liste dönmez.
    @Optional() private clientCasesRead?: ClientCasesReadService,
  ) {}

  /**
   * C2-B02 R4 (owner §13/11 RATIFIED 2026-08-03) — workspace komut yetki sarmalayıcısı.
   * Eşik: ADMIN VEYA elevated (`isApproverEligible`); VIEWER/tanımsız rol fail-closed.
   * Yetkisiz aktörde servis HİÇ çağrılmaz; başarılı komut AuditLog üretir.
   * DI eksikse fail-closed (dispatcher-yok deseniyle aynı: yapılandırma hatası).
   */
  private runWorkspaceCommand<T>(
    req: AuthRequest,
    clientId: string,
    commandType: ClientWorkspaceCommandType,
    execute: () => Promise<T>,
    resultMeta?: (result: T) => Record<string, unknown>,
  ): Promise<T> {
    if (!this.officeApproval || !this.audit) {
      throw new Error('Workspace command authority is not configured');
    }
    const officeApproval = this.officeApproval;
    const audit = this.audit;
    return runAuthorizedClientWorkspaceCommand(
      {
        isApproverEligible: (userId, tenantId) => officeApproval.isApproverEligible(userId, tenantId),
        auditLog: (input) => audit.log(input),
      },
      { userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role },
      { tenantId: req.user.tenantId, clientId, commandType },
      async () => {
        await this.clientService.assertObjectScope(req.user.tenantId, req.user.id, clientId);
        return execute();
      },
      resultMeta,
    );
  }

  // Task 2 (owner-locked 2026-06-30): client gÃ¶vde doÄŸrulamasÄ± GÃœVENLÄ°/KADEMELÄ°.
  // app.main.ts global ValidationPipe forbidNonWhitelisted:true â†’ route-level pipe onu OVERRIDE EDEMEZ
  // (NestJS global+local ikisi de Ã§alÄ±ÅŸÄ±r). Bu yÃ¼zden @Body() any KASITLI (global pipe inert) + bu lenient
  // pipe MANUEL invoke edilir: whitelist:true (fazla alan dÃ¼ÅŸer), forbidNonWhitelisted:false (fazla alan
  // 400 SEBEBÄ° DEÄÄ°L). Strict forbid + TCKN/VKN mod-10/11 checksum = ayrÄ± "Client DTO Strictness Audit".
  private readonly clientBodyPipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: false,
    transform: true,
    skipMissingProperties: true,
  });

  private readonly intakeLinkBodyPipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  private readonly templateNotificationBodyPipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  private readonly documentRequestBodyPipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  // TÃ¼m mÃ¼vekkilleri listele
  @Get()
  async findAll(@Request() req: any, @Query('type') type?: string, @Query('search') search?: string) {
    const tenantId = req.user.tenantId;
    return { data: await this.clientService.readInternalClients(tenantId, req.user.id, type, search) };
  }

  // Client Workspace timeline (read-only V1)
  @Get(':clientId/timeline')
  async timeline(
    @Request() req: any,
    @Param('clientId') clientId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('sources') sources?: string,
  ) {
    return this.clientService.getTimeline(clientId, req.user.tenantId, { limit, cursor, sources }, req.user.id);
  }

  // Client Workspace action catalog (read-only V1)
  @Get(':clientId/action-catalog')
  async actionCatalog(
    @Request() req: any,
    @Param('clientId') clientId: string,
  ) {
    return this.clientService.getActionCatalog(clientId, req.user.tenantId, req.user.role, req.user.id);
  }

  // Client Workspace operating snapshot (read-only V1)
  @Get(':clientId/operating-snapshot')
  async operatingSnapshot(
    @Request() req: any,
    @Param('clientId') clientId: string,
  ) {
    return this.clientService.getOperatingSnapshot(clientId, req.user.tenantId, req.user.id);
  }

  /**
   * F06 R03 PR-6 (owner kararı CL-R06) — müvekkilin dosyaları: `Case.clientId` YA DA alacaklı / ortak alacaklı
   * `CaseClient`. Yetki diğer müvekkil okuma uçlarıyla aynıdır (müvekkil nesne kapsamı); dönen dosyalar ayrıca
   * dosya görünüm kapsamıyla daraltılır. `:id` rotasından ÖNCE tanımlı kalmalıdır.
   *
   * @remarks Çağrıldığı yerler:
   * - Müvekkil çalışma alanı (client-profile.tsx: Dosyalar sekmesi, "Dosya" kartı) → api.getClientCases
   * - Müvekkil İşlemler sekmesi, dosya durumu bildirimi dosya seçimi (`assigned=true`) → api.getClientCases
   */
  @Get(':clientId/cases')
  async clientCases(
    @Request() req: any,
    @Param('clientId') clientId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('assigned') assigned?: string,
  ) {
    if (!this.clientCasesRead) throw new Error('Client cases read service is not configured');
    return this.clientCasesRead.listClientCases(clientId, req.user.tenantId, req.user.id, { page, limit, ...(assigned === undefined ? {} : { assigned }) });
  }

  // Client Workspace POA reminder manual typed command
  @UseGuards(F03ReadGuard) // kısıtlı profilde bu ilişkiler salt okunur (müvekkil kartı yazımı etkilenmez)
  @Post(':clientId/poa-reminders/send')
  async sendPoaReminder(
    @Request() req: AuthRequest,
    @Param('clientId') clientId: string,
  ) {
    const result = await this.runWorkspaceCommand(
      req,
      clientId,
      CLIENT_WORKSPACE_COMMAND.POA_REMINDER_SEND,
      () => this.clientService.sendPoaReminder(clientId, req.user.tenantId, req.user.id),
      (r) => ({ status: r.status, sent: r.sent, failed: r.failed, skipped: r.skipped }),
    );
    return { data: result };
  }

  // Client Workspace template notification manual typed command
  @UseGuards(F03ReadGuard) // kısıtlı profilde bu ilişkiler salt okunur (müvekkil kartı yazımı etkilenmez)
  @Post(':clientId/template-notifications/send')
  async sendTemplateNotification(
    @Request() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: any,
  ) {
    const dto = await this.templateNotificationBodyPipe.transform(body, { type: 'body', metatype: SendClientWorkspaceTemplateNotificationDto });
    const result = await this.runWorkspaceCommand(
      req,
      clientId,
      CLIENT_WORKSPACE_COMMAND.TEMPLATE_NOTIFICATION_SEND,
      () =>
        this.clientService.sendTemplateNotification(
          clientId,
          req.user.tenantId,
          req.user.id,
          idempotencyKey,
          dto as SendClientWorkspaceTemplateNotificationDto,
        ),
      (r) => ({ status: (r as { status?: string })?.status ?? null }),
    );
    return { data: result };
  }

  // Client Workspace document request manual typed command
  @UseGuards(F03ReadGuard) // kısıtlı profilde bu ilişkiler salt okunur (müvekkil kartı yazımı etkilenmez)
  @Post(':clientId/document-requests/send')
  async sendDocumentRequest(
    @Request() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: any,
  ) {
    const dto = await this.documentRequestBodyPipe.transform(body, { type: 'body', metatype: SendClientWorkspaceDocumentRequestDto });
    const result = await this.runWorkspaceCommand(
      req,
      clientId,
      CLIENT_WORKSPACE_COMMAND.DOCUMENT_REQUEST_SEND,
      () =>
        this.clientService.sendDocumentRequest(
          clientId,
          req.user.tenantId,
          req.user.id,
          idempotencyKey,
          dto as SendClientWorkspaceDocumentRequestDto,
        ),
      (r) => ({ status: (r as { status?: string })?.status ?? null }),
    );
    return { data: result };
  }
  // Client Workspace intake link create command (create-only; dispatch yok)
  @UseGuards(F03ReadGuard) // kısıtlı profilde bu ilişkiler salt okunur (müvekkil kartı yazımı etkilenmez)
  @Post(':clientId/cases/:caseId/intake-links')
  async createIntakeLink(
    @Request() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Param('caseId') caseId: string,
    @Body() body: any,
  ) {
    const dto = await this.intakeLinkBodyPipe.transform(body, { type: 'body', metatype: CreateClientWorkspaceIntakeLinkDto });
    const result = await this.runWorkspaceCommand(
      req,
      clientId,
      CLIENT_WORKSPACE_COMMAND.INTAKE_LINK_CREATE,
      () =>
        this.clientIntakeLinkService.createForClientWorkspace(
          req.user.tenantId,
          clientId,
          caseId,
          req.user.id,
          dto as CreateClientWorkspaceIntakeLinkDto,
        ),
      (r) => ({ status: (r as { status?: string })?.status ?? null }),
    );
    return { data: result };
  }

  // Client Workspace intake link create-and-deliver typed command (raw URL response yok)
  @UseGuards(F03ReadGuard) // kısıtlı profilde bu ilişkiler salt okunur (müvekkil kartı yazımı etkilenmez)
  @Post(':clientId/cases/:caseId/intake-links/create-and-deliver')
  async createAndDeliverIntakeLink(
    @Request() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Param('caseId') caseId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: any,
  ) {
    const dto = await this.intakeLinkBodyPipe.transform(body, { type: 'body', metatype: CreateClientWorkspaceIntakeLinkDto });
    const result = await this.runWorkspaceCommand(
      req,
      clientId,
      CLIENT_WORKSPACE_COMMAND.INTAKE_LINK_CREATE_AND_DELIVER,
      () =>
        this.clientIntakeLinkService.createAndDeliverForClientWorkspace(
          req.user.tenantId,
          clientId,
          caseId,
          req.user.id,
          idempotencyKey,
          dto as CreateClientWorkspaceIntakeLinkDto,
        ),
      // F08 R03 PR-6: teslim durumu yanıtın `delivery.status` alanındadır (düz `status` yoktur).
      (r) => ({ status: (r as { delivery?: { status?: string } })?.delivery?.status ?? null }),
    );
    return { data: result };
  }


  // Client Workspace POA file upload safe endpoint (client-scoped response; raw filePath yok)
  @UseGuards(F03ReadGuard) // kısıtlı profilde bu ilişkiler salt okunur (müvekkil kartı yazımı etkilenmez)
  @Post(':clientId/poas/:poaId/file')
  @UseInterceptors(UploadFileInterceptor('file'))
  async uploadPoaFile(
    @Request() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Param('poaId') poaId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    validatePoaUploadFile(file);
    const result = await this.runWorkspaceCommand(
      req,
      clientId,
      CLIENT_WORKSPACE_COMMAND.POA_FILE_UPLOAD,
      () => this.poaService!.uploadFileForClientWorkspace(clientId, poaId, file, req.user.tenantId, req.user.id),
      (r) => ({ status: (r as { status?: string })?.status ?? null, poaId }),
    );
    return { data: result };
  }

  /**
   * ACT-11 (2026-07-05) — FE'nin "Pasifleştir" butonunu gizlemesi için salt-okunur
   * eligibility sinyali. GERÇEK yetki uygulaması hâlâ ClientService.remove()/update()
   * içindeki assertCanManageLifecycle()'da (DEĞİŞMEDİ) — FE bu sonuca güvenip
   * authorization'ı kendi başına uygulamıyor (defense-in-depth korunuyor).
   * `:id` route'undan ÖNCE tanımlı olmalı (aksi halde Nest bunu id parametresi sanır).
   *
   * @remarks Çağrıldığı yerler:
   * - (yeni) Client Ayarlar sayfası → GET /clients/lifecycle-eligibility (Pasifleştir buton gate)
   */
  @Get('lifecycle-eligibility')
  async lifecycleEligibility(@Request() req: AuthRequest) {
    const eligible = await this.clientService.canManageLifecycle(req.user.id, req.user.tenantId);
    // OWN-13 I01: ADDITIVE genişletme — mevcut `eligible` alanı AYNEN korunur (geriye
    // uyumluluk; ACT-11 tüketicisi bozulmaz). `capabilities` FE'nin create/edit kontrollerini
    // disabled+gerekçeli göstermesi içindir; API enforcement authority olarak KALIR.
    const capabilities = await this.clientService.getMutationCapabilities(
      req.user.id,
      req.user.tenantId,
      (req.user as { role?: string | null }).role,
    );
    return { data: { eligible, capabilities } };
  }

  // Fetch one client
  @Get(':id')
  async findOne(@Request() req: any, @Param('id') id: string) {
    const tenantId = req.user.tenantId;
    const client = await this.clientService.readInternalClient(id, tenantId, req.user.id);
    // P0.4: bulunamayan kayÄ±t 404 (eski: HTTP 200 + {error} â†’ FE !response.ok kontrolÃ¼ "baÅŸarÄ±" sanÄ±yordu).
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');
    return { data: client };
  }

  // Yeni mÃ¼vekkil oluÅŸtur
  @Post()
  async create(@Request() req: AuthRequest, @Body() body: any) {
    const tenantId = req.user.tenantId;
    // Task 2: tip/format doÄŸrulamasÄ± (lenient â€” fazla alan 400 deÄŸil, dÃ¼ÅŸer). @Body() any â†’ global pipe inert.
    const dto = await this.clientBodyPipe.transform(body, { type: 'body', metatype: CreateClientDto });
    // C0-a: actor YALNIZ req.user.id (auth); body'den userId ASLA okunmaz.
    // P0.4: hata yutma YOK â€” service exception'larÄ± (NotFound/Conflict/500) gerÃ§ek HTTP status ile FE'ye gider.
    // OWN-13 I01: actor'a `role` de geçilir — C0-a ile AYNI kural, YALNIZ auth context'ten.
    const actor = buildClientMutationActor({ userId: req.user.id, tenantId, role: req.user.role });
    // OWN-13 I01 (owner D01): route sınırında yetki kapısı — HER ŞEYDEN ÖNCE.
    // OWN-13 I02-R1: kapı ARTIK `ClientService.create()` içinde de authority olarak çalışır;
    // buradaki çağrı DEFENSE-IN-DEPTH olarak korunur. İş mantığı TEKRARLANMAZ — her iki yol
    // da AYNI merkezi `client-mutation-policy`yi kullanır (owner req. 4).
    this.clientService.assertCanCreateClient(actor);
    // Ad şartı yalnız bu uçtan istenir; servis onu mükerrer kimlik denetiminden sonra uygular.
    const client = await this.clientService.create(tenantId, dto, actor, undefined, { requireName: true });
    return { data: client };
  }

  // TEK SEFERLÄ°K BAKIM (admin): Ã¶zellik Ã¶ncesi oluÅŸmuÅŸ eksik mÃ¼vekkillere gÃ¶rev/rozet Ã¼ret.
  // Idempotent; dedupeKey ile mÃ¼kerrer gÃ¶rev oluÅŸmaz.
  @Post('backfill-contact-followup')
  async backfillContactFollowUp(@Request() req: any) {
    // OWN-13 I02-R3 (owner D06): elle yazılmış `role==='ADMIN'` kontrolü KALDIRILDI — karar
    // artık ClientService.assertCanRunElevatedClientBulkOperation ile SERVİS SINIRINDA
    // verilir (D04 ile AYNI elevated eşiği; ADMIN tek başına yetmez).
    const tenantId = req.user.tenantId;
    const actor = buildClientMutationActor({ userId: req.user.id, tenantId, role: req.user.role });
    return this.clientService.backfillContactFollowUp(tenantId, actor);
  }

  // Müvekkil güncelle
  @Put(':id')
  async update(@Request() req: AuthRequest, @Param('id') id: string, @Body() body: any) {
    const tenantId = req.user.tenantId;
    // Task 2: tip/format doÄŸrulamasÄ± (lenient). UpdateClientDto = CreateClientDto + isActive.
    const dto = await this.clientBodyPipe.transform(body, { type: 'body', metatype: UpdateClientDto });
    // P0.4: hata yutma YOK. PR-U4 409 DUPLICATE_IDENTITY (ConflictException) ve 404 NotFound
    // doÄŸrudan gerÃ§ek HTTP status ile FE'ye gider (eski catch HTTP 200 {error} Ã¼retiyordu).
    // OWN-13 I01: actor'a `role` de geçilir — C0-a ile AYNI kural, YALNIZ auth context'ten.
    const actor = buildClientMutationActor({ userId: req.user.id, tenantId, role: req.user.role });
    // OWN-13 I01 (owner D02): coarse + hassas-alan kapısı — HER ŞEYDEN ÖNCE. Karma istekte
    // TAMAMI hassas sayılır (partial update YOK). Lifecycle kapısı (assertCanManageLifecycle)
    // servis içinde, kendi yerinde AYNEN korunur; bu kapı onu ne gevşetir ne değiştirir.
    // OWN-13 I02-R1: `ClientService.update()` de aynı kapıyı çalıştırır → defense-in-depth.
    await this.clientService.assertCanUpdateClient(tenantId, dto, actor);
    const client = await this.clientService.update(id, tenantId, dto, actor);
    return { data: client };
  }

  // Müvekkil sil
  @UseGuards(F03ReadGuard) // kısıtlı profilde müvekkilin etkinlik alanı güncellenemez
  @Delete(':id')
  async remove(@Request() req: AuthRequest, @Param('id') id: string) {
    const tenantId = req.user.tenantId;
    // P0.4: hata yutma YOK â€” bulunamayan kayÄ±t gerÃ§ek HTTP status (404) dÃ¶ner.
    await this.clientService.remove(id, tenantId, { userId: req.user.id });
    return { success: true };
  }
}
