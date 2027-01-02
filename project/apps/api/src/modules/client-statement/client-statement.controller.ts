import { F03ReadGuard } from '../../common/f03-read.guard';
import { Controller, Get, Post, Body, Param, Query, UseGuards, Req, ForbiddenException, NotFoundException, Optional } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Request } from 'express';
import { ClientStatementStatus } from '@prisma/client';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { ClientStatementService } from './client-statement.service';
import { ClientStatementReviewService } from './client-statement-review.service';
import { ClientStatementMonthlyDeliveryService, tallyMonthlyTargets } from './client-statement-monthly-delivery.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { decideManualSchedulerRun, SCHEDULER_MANUAL_RUN_REASON } from '../scheduler/scheduler-manual-run-policy';
import {
  CreateClientStatementDto,
  CreateClientLevelStatementDto,
  SupersedeClientStatementDto,
  VoidClientStatementDto,
} from './dto/client-statement.dto';
import { CaseViewScoped, ClientTotalViewScoped } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { assertStatementExpensesVisible } from '../client-settlement/expense-visibility';
import { PrismaService } from '../../prisma/prisma.service';
import { ClientFinanceScoped } from '../work-scope-permission/client-finance-scope.guard';
import { assertClientFinanceVisible, assertClientStatementCasesVisible, financeClientIds, isClientFinanceHidden, isClientStatementHidden } from '../work-scope-permission/client-finance-scope';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string; role: string };
}

/**
 * Müvekkil Ekstresi controller (PR-3).
 * Yalnız create(generate) + supersede + void + read. İçerik PATCH/PUT/DELETE YOK (immutability).
 * tenantId/userId daima CurrentUser'dan.
 *
 * G7 (İ12): `POST monthly-delivery/run-now` — aylık teslimi MANUEL, kimlik-doğrulamalı,
 * yetkilendirilmiş ve YALNIZ aktörün kendi tenant'ı kapsamında tetikler. Yetki modeli
 * scheduler manuel-run ile AYNI (`decideManualSchedulerRun`: VIEWER DENY + `isApproverEligible`).
 * Kapsam HER ZAMAN `req.user.tenantId`'den türetilir; istek gövdesinden tenant/kapsam ALINMAZ →
 * başka tenant'a veya (kapsam yokken) tüm tenant'lara geçiş İMKÂNSIZ. Yerleşik cron davranışı
 * (global, aylık) değişmez; bu yalnız hedef-scoped manuel bir giriştir.
 */
@Controller('client-statements')
// F02-D / J-27: VIEWER yazma reddi (create/supersede/void; kapalı kural OWN-13 §51 / AK-1a; B4/B6 yüklemi). Okuma değişmez.
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard, F03ReadGuard)
export class ClientStatementController {
  constructor(
    private readonly service: ClientStatementService,
    private readonly monthlyDelivery: ClientStatementMonthlyDeliveryService,
    private readonly officeApproval: OfficeApprovalService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly review?: ClientStatementReviewService,
  ) {}

  /** Y-73: ekstre masraf tutarı taşır; dosya kapsamından SONRA sorulur (görünmeyen dosya / müvekkil önce kendi yanıtını alır). */
  private assertExpensesVisible(req: AuthRequest, source: { clientId: string } | { caseId: string }): Promise<void> {
    return assertStatementExpensesVisible(this.prisma, this.caseViewScope, req.user.tenantId, req.user.id, source);
  }

  /**
   * S3 (okuma) + K-EK-09 (yazım): dosya ekstresi dosyasının kapsamına bağlıdır (kapsam dışı = var olmayan ekstre, aynı 404); müvekkil
   * düzeyi (genel) ekstre müvekkilin bütün dosyalarını görmeyi gerektirir (403; eksik dosyalarla belge gösterilmez, değiştirilmez).
   */
  private async assertStatementVisible(req: AuthRequest, record: { caseId: string | null; clientId: string }): Promise<void> {
    const viewScope = requireCaseViewScope(this.caseViewScope);
    if (viewScope && record.caseId) {
      if (!(await viewScope.isCaseVisible(req.user.tenantId, req.user.id, record.caseId))) {
        // Soru 17 (B): uç kapısı olmayan ekstreye izni eksik kişide 403 verir; kapsam dışı ekstre de aynı yanıtı alır.
        await viewScope.assertOfficeFinanceVisible(req.user.tenantId, req.user.id);
        throw new NotFoundException('Ekstre bulunamadı');
      }
    } else if (viewScope) {
      await viewScope.assertAllClientCasesVisible(req.user.tenantId, req.user.id, record.clientId);
    }
    await this.assertExpensesVisible(req, record.caseId ? { caseId: record.caseId } : { clientId: record.clientId });
  }

  /** Kendi kimliğiyle yazılan ekstre: görünürlük yazmadan önce aranır; var olmayan ekstreyi servis aynı 404 ile karşılar. */
  private async assertStatementWritable(req: AuthRequest, id: string) {
    const statement = await this.service.findOne(req.user.tenantId, id);
    await this.assertStatementVisible(req, statement);
    return statement;
  }

  /**
   * G7 manuel aylık teslim — POST /client-statements/monthly-delivery/run-now
   * Kapsam DAİMA aktörün tenant'ı; gövde/param'dan tenant/kapsam OKUNMAZ. `runMonthlyDelivery`
   * scope={tenantId} ile çağrılır — asla `{}` (tüm tenant) değil. Aylık teslim bayrağı
   * (`CLIENT_STATEMENT_MONTHLY_DELIVERY`) kapalıysa `runMonthlyDelivery` tek sorgu bile
   * çalıştırmadan `enabled:false` döner (manuel yol yeni gönderim yeteneği AÇMAZ).
   */
  @Post('monthly-delivery/run-now')
  async runMonthlyDeliveryNow(@Req() req: AuthRequest) {
    await this.assertCanRunManualDelivery(req.user.id, req.user.tenantId, req.user.role);
    // KAPSAM aktörün tenant'ından TÜRETİLİR — istekten DEĞİL. Boş scope (tüm tenant) ASLA geçmez.
    const result = await this.monthlyDelivery.runMonthlyDelivery(new Date(), { tenantId: req.user.tenantId });
    // Soru 17 (B): koşu büronun işidir ve izinle daralmaz; müvekkil satırları yalnız izinli müvekkilde kişiye döner.
    const ids = await financeClientIds(this.prisma, req.user.tenantId, req.user.id);
    // Soru 61 (A): genel ekstre müvekkilin bütün dosyalarını kapsar. Ortak dosyanın öteki müvekkilinde izin eksikse satır hiç dönmez; sonuç ve
    // neden ("mahsupsuz tahsilat" / "dönem boş") o dosyadaki tahsilatın varlığını söylerdi.
    const readable = new Set<string>();
    for (const clientId of new Set(result.targets.map((target) => target.clientId).filter((id) => ids.includes(id)))) {
      if (!(await isClientStatementHidden(this.prisma, req.user.tenantId, req.user.id, clientId))) readable.add(clientId);
    }
    const targets = result.targets.filter((target) => readable.has(target.clientId));
    // Sayaçlar da dönen satırlardandır: büro toplamı, gizli müvekkilin gönderimini fark olarak verirdi.
    const partial = {
      ...tallyMonthlyTargets(targets), scanned: new Set(targets.map((target) => target.clientId)).size, targets,
      ...(targets.length !== result.targets.length || await isClientFinanceHidden(this.prisma, req.user.tenantId, req.user.id, { office: true }) ? { incomplete: true } : {}),
    };
    return { record: 'CLIENT_STATEMENT_MONTHLY_DELIVERY_MANUAL_RUN', tenantId: req.user.tenantId, result: { ...result, ...partial } };
  }

  /** Existing monthly execution authority, further bounded to a persisted delivery and canonical Client relation. */
  @Post(':id/monthly-delivery/retry')
  @ClientFinanceScoped('clientStatement', 'id')
  async retryMonthlyDelivery(@Req() req: AuthRequest, @Param('id') id: string, @Body('confirmed') confirmed?: unknown) {
    await this.assertCanRunManualDelivery(req.user.id, req.user.tenantId, req.user.role);
    await this.assertStatementWritable(req, id);
    return this.monthlyDelivery.retryDeliveryForActor(req.user.tenantId, req.user.id, id, confirmed === true);
  }

  /**
   * F07 K14 — kapanan aylık teslimi yetkili elle yeniden açar (tek deneme) — POST /client-statements/:id/monthly-delivery/reopen
   * Yetki ve müvekkil kapsamı "güvenli tekrar" ile AYNI. Gövde yalnız avukat onayı beyanını (`confirmed`, S34-A) taşır: alıcı daima müvekkilin kayıtlı adresidir.
   */
  @Post(':id/monthly-delivery/reopen')
  @ClientFinanceScoped('clientStatement', 'id')
  async reopenMonthlyDelivery(@Req() req: AuthRequest, @Param('id') id: string, @Body('confirmed') confirmed?: unknown) {
    await this.assertCanRunManualDelivery(req.user.id, req.user.tenantId, req.user.role);
    await this.assertStatementWritable(req, id);
    return this.monthlyDelivery.reopenDeliveryForActor(req.user.tenantId, req.user.id, id, confirmed === true);
  }

  /**
   * Yetki: scheduler manuel-run ile AYNI politika (owner F02 kararı). VIEWER DENY; elevated =
   * `OfficeApprovalService.isApproverEligible` (PARTNER veya canApproveOfficeActions). ADMIN rolü
   * TEK BAŞINA yetmez. Hiçbir yazma yapılmadan ÖNCE karar verilir; reddte ForbiddenException(reasonCode).
   */
  private async assertCanRunManualDelivery(userId: string, tenantId: string, role: string): Promise<void> {
    // FAIL-CLOSED KAPSAM KAPISI: tenantId yoksa DURULUR. Aksi halde scope={tenantId: undefined}
    // `runMonthlyDelivery` içinde TÜM aktif tenant'lara düşerdi (kapsam sızıntısı) — asla oraya varılmaz.
    if (!tenantId) {
      throw new ForbiddenException({ reasonCode: SCHEDULER_MANUAL_RUN_REASON.NO_ACTOR });
    }
    const elevatedAuthority = userId ? await this.officeApproval.isApproverEligible(userId, tenantId) : false;
    const decision = decideManualSchedulerRun({ userId, role, elevatedAuthority });
    if (!decision.allowed) {
      throw new ForbiddenException({ reasonCode: decision.reasonCode });
    }
  }

  /** Ekstre üret (ACTIVE) — POST /client-statements/case/:caseId */
  @Post('case/:caseId')
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (bayrak açıkken)
  async create(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Body() dto: CreateClientStatementDto,
  ) {
    await this.assertExpensesVisible(req, { caseId });
    return this.service.create(req.user.tenantId, caseId, req.user.id, dto);
  }

  /**
   * Faz B — CLIENT-LEVEL (genel) ekstre üret (caseId=null; tüm eligible dosyalar, yalnız CLIENT_SPECIFIC).
   * POST /client-statements/client/:clientId  (':id/...' route'larından ÖNCE; static 'client' segment ayırır)
   */
  @Post('client/:clientId')
  @ClientTotalViewScoped() // K-EK-09: müvekkil düzeyi belge müvekkilin bütün dosyalarını görmeyi ister (bayrak açıkken)
  async createClientLevel(
    @Req() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Body() dto: CreateClientLevelStatementDto,
  ) {
    await this.assertExpensesVisible(req, { clientId });
    await assertClientStatementCasesVisible(this.prisma, req.user.tenantId, req.user.id, clientId);
    return this.service.createClientLevel(req.user.tenantId, clientId, req.user.id, dto);
  }

  /** Supersede (eskisi SUPERSEDED + yeni ACTIVE) — POST /client-statements/:id/supersede */
  @Post(':id/supersede')
  @ClientFinanceScoped('clientStatement', 'id')
  async supersede(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() dto: SupersedeClientStatementDto,
  ) {
    const statement = await this.assertStatementWritable(req, id);
    if (!statement.caseId) await assertClientStatementCasesVisible(this.prisma, req.user.tenantId, req.user.id, statement.clientId);
    return this.service.supersede(req.user.tenantId, id, req.user.id, dto);
  }

  /** Void (ACTIVE → VOID) — POST /client-statements/:id/void */
  @Post(':id/void')
  @ClientFinanceScoped('clientStatement', 'id')
  async void(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() body: VoidClientStatementDto,
  ) {
    await this.assertStatementWritable(req, id);
    return this.service.void(req.user.tenantId, id, req.user.id, body.note);
  }

  /** Dosya bazlı liste (default ACTIVE) — GET /client-statements/case/:caseId?status= */
  @Get('case/:caseId')
  @ClientFinanceScoped('case', 'caseId') // Soru 17 (B): izin satırlardan önce sorulur; boş liste "kayıt yok" demez
  @CaseViewScoped() // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async listByCase(
    @Req() req: AuthRequest,
    @Param('caseId') caseId: string,
    @Query('status') status?: ClientStatementStatus,
  ) {
    const rows = await this.service.listByCase(req.user.tenantId, caseId, status);
    if (rows.length) await this.assertExpensesVisible(req, { caseId });
    return rows;
  }

  /**
   * Faz B — CLIENT-LEVEL (genel) ekstre listesi (caseId=null; default ACTIVE) — GET /client-statements/client/:clientId?status=
   * (':id' detay route'undan ÖNCE; 'client' static segment iki-segment match ile ayırır.)
   */
  @Get('client/:clientId')
  @ClientTotalViewScoped() // F02 P3 tarama S3: dosya görünüm kapsamı (bayrak açıkken)
  async listByClient(
    @Req() req: AuthRequest,
    @Param('clientId') clientId: string,
    @Query('status') status?: ClientStatementStatus,
  ) {
    await this.assertExpensesVisible(req, { clientId });
    // Soru 61 (A): aylık koşunun yazmadığı ekstrenin yokluğu, ortak dosyadaki mahsupsuz tahsilatı söylerdi.
    await assertClientStatementCasesVisible(this.prisma, req.user.tenantId, req.user.id, clientId);
    return this.service.listByClient(req.user.tenantId, clientId, status);
  }

  /**
   * K3-A — aidiyet ve faiz kararlarından önceki kuralla üretilmiş, yenilenmesi gerekebilecek ETKİN ekstreler (salt okunur; mali yetki
   * PARTNER / MANAGER). Yenileme tek tek, mevcut supersede uçlarıyladır; toplu işlem ve gönderim yoktur.
   * GET /client-statements/review/affected?clientId=
   */
  @Get('review/affected')
  async listAffected(@Req() req: AuthRequest, @Query('clientId') clientId?: string) {
    if (!this.review) throw new Error('ClientStatementReviewService yapılandırılmamış');
    // Soru 17 (B): müvekkile daraltan istek, gizli ekstrenin varlığını `incomplete` ile açmaz.
    if (clientId) await assertClientFinanceVisible(this.prisma, req.user.tenantId, req.user.id, { clientIds: [clientId] });
    const found = await this.review.list(req.user.tenantId, req.user.id, clientId);
    const items: typeof found = [];
    for (const item of found) {
      // Ekstreyi açabilen görür: dosya / müvekkil kapsamı ve masraf görünümü detay ucuyla aynı sorulur.
      try {
        await this.assertStatementVisible(req, { caseId: item.caseId, clientId: item.clientId });
        items.push(item);
      } catch (error) {
        if (!(error instanceof ForbiddenException) && !(error instanceof NotFoundException)) throw error;
      }
    }
    // Soru 17 (B): eksiklik mali izinden sorulur, gizli ekstrenin bulunup bulunmadığından değil; süzme onun varlığını açmaz.
    const financeHidden = await isClientFinanceHidden(this.prisma, req.user.tenantId, req.user.id,
      clientId ? { cases: { OR: [{ clientId }, { caseClients: { some: { clientId } } }] } } : { office: true });
    return { items, incomplete: financeHidden || items.length !== found.length };
  }

  /** K3-A — bu kullanıcı etkilenen ekstre listesini görebilir mi (yalnız görünürlük; yetkiyi liste ucu uygular) — GET /client-statements/review/access */
  @Get('review/access')
  async reviewAccess(@Req() req: AuthRequest) {
    if (!this.review) throw new Error('ClientStatementReviewService yapılandırılmamış');
    return { allowed: await this.review.canReview(req.user.tenantId, req.user.id) };
  }

  /** Detay + satırlar — GET /client-statements/:id */
  @Get(':id')
  @ClientFinanceScoped('clientStatement', 'id')
  async findOne(@Req() req: AuthRequest, @Param('id') id: string) {
    const record = await this.service.findOne(req.user.tenantId, id);
    await this.assertStatementVisible(req, record);
    return record;
  }
}
