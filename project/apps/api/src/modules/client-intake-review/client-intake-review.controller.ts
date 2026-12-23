import { Controller, Get, Post, Body, Param, Query, UseGuards, Req, Optional } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { Request } from 'express';
import { ClientIntakeSubmissionStatus, type Prisma } from '@prisma/client';
import { ClientIntakeReviewService } from './client-intake-review.service';
import { ReviewFieldDto, BulkReviewFieldsDto, ReviewTransitionDto } from './dto/client-intake-review.dto';
import { AuditService } from '../audit/audit.service';
import {
  CLIENT_WORKSPACE_COMMAND,
  ClientWorkspaceCommandType,
  runAuthorizedClientWorkspaceCommand,
} from '../client/client-workspace-command-authority';
import { CLIENT_MUTATION_REASON, decideClientIntakeReviewCommand } from '../client/client-mutation-policy';
import { ClientIntakeReviewAuthorizationService } from './client-intake-review-authorization.service';
import { CaseViewScopedBy, CaseViewScopedByObject } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { ClientIntakeFieldCaseViewScopeGuard } from './client-intake-field-case-view-scope.guard';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string; role?: string };
}

/**
 * Client Intake Review Queue controller (Faz 4.5) — personel/JWT.
 * Yalnız inceleme/lifecycle işaretler. PROMOTE endpoint'i YOK (4.6). Kanoniğe yazım YOK.
 */
// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER intake incelemesi (claim / reject / review) yapamaz (yetki yalnız PermissionGrant capability, rol sormaz; 4 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller()
@UseGuards(AuthGuard('jwt'), ViewerWriteDenyGuard)
export class ClientIntakeReviewController {
  constructor(
    private readonly service: ClientIntakeReviewService,
    private readonly reviewAuthorization: ClientIntakeReviewAuthorizationService,
    private readonly audit: AuditService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * X3-B04 — frozen C2 review-authority primitive tüketim noktası.
   *
   * Promotion eligibility bilinçli olarak `false` callback'idir: C2'nin review sınıfı
   * bunu hiç çağırmaz; mapping drift ederse review fail-closed kalır, promotion yetkisi
   * review'a sızmaz.
   *
   * F08 R03 PR-4 (§3.7, §3.8): yetki okuması, karar ve denetim kaydı TEK veritabanı işlemindedir.
   * - İzin, kararla aynı işlemde ve izin yönetimiyle aynı kilit sırasıyla yeniden okunur
   *   (`isAuthorizedForWrite`); geri alınmış izinle yarışan yazım reddedilir.
   * - Denetim `logInTransaction` ile yazılır: denetim hatası kararı geri alır (yutulmaz).
   * - Denetim kaydı gönderim / alan kimliğini ve karar özetini taşır; ham beyan değeri taşımaz.
   * Yalnız inceleme sınıfı bu yoldan geçer; diğer komut sınıflarının davranışı değişmedi.
   *
   * @remarks Çağrıldığı yerler: claim, reject, bulkReview ve reviewField mutation'ları.
   */
  private runReviewCommand<T>(
    req: AuthRequest,
    clientId: string,
    commandType: ClientWorkspaceCommandType,
    execute: (tx: Prisma.TransactionClient) => Promise<T>,
    auditMeta: (result: T) => Record<string, unknown>,
  ): Promise<T> {
    return this.service.runInReviewTransaction((tx) =>
      runAuthorizedClientWorkspaceCommand(
        {
          isApproverEligible: async () => false,
          isIntakeReviewAuthorized: (userId, tenantId) =>
            this.reviewAuthorization.isAuthorizedForWrite(tx, userId, tenantId),
          auditLog: (input) => this.audit.logInTransaction(tx, input),
        },
        { userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role },
        { tenantId: req.user.tenantId, clientId, commandType },
        () => execute(tx),
        (result) => ({ status: (result as { status?: string })?.status ?? null, ...auditMeta(result) }),
      ),
    );
  }

  /**
   * F08 R03 PR-5 (§3.12) — çağıranın KENDİ inceleme yetkisi: GET /client-intake-review-capability
   *
   * Yalnız `{ canReview }` döner; başka kullanıcının yetkisi, izin kaydı ya da gönderim verisi dönmez.
   * Karar, yazma kapısıyla (`runReviewCommand`) AYNI kuraldan hesaplanır: kimlik → rol (VIEWER ve
   * tanınmayan rol kapalı) → inceleme izni. Ekran ipucudur; yazma uçları kendi yetki denetimini
   * (işlem içinde, kilitle) ayrıca yapmaya devam eder.
   *
   * @remarks Çağrıldığı yerler: web inceleme ayrıntı ekranı (client-intake/[id]) — lib/intake-api.ts.
   */
  @Get('client-intake-review-capability')
  async getReviewCapability(@Req() req: AuthRequest): Promise<{ canReview: boolean }> {
    const userId = String(req.user?.id ?? '').trim();
    const tenantId = String(req.user?.tenantId ?? '').trim();
    if (!userId || !tenantId) return { canReview: false };
    const coarse = decideClientIntakeReviewCommand({ userId, role: req.user.role, reviewAuthority: false });
    if (!coarse.allowed && coarse.reasonCode !== CLIENT_MUTATION_REASON.INTAKE_REVIEW_DENIED) {
      return { canReview: false };
    }
    const reviewAuthority = await this.reviewAuthorization.isAuthorized(userId, tenantId);
    return { canReview: decideClientIntakeReviewCommand({ userId, role: req.user.role, reviewAuthority }).allowed };
  }

  /** Kuyruk listesi (default CLIENT_SUBMITTED+IN_REVIEW) — GET /client-intake-submissions?status=&caseId= */
  @Get('client-intake-submissions')
  @CaseViewScopedBy('query', 'caseId', { optional: true }) // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async listQueue(
    @Req() req: AuthRequest,
    @Query('status') status?: ClientIntakeSubmissionStatus,
    @Query('caseId') caseId?: string,
  ) {
    // S5: inceleme kuyruğu yalnız aktörün görebildiği dosyaların gönderimlerini taşır (dosya kimliği verilmişse kapı doğrular).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(req.user.tenantId, req.user.id);
    return this.service.listQueue(req.user.tenantId, { status, caseId }, caseFilter);
  }

  /** Detay + alanlar — GET /client-intake-submissions/:id */
  @Get('client-intake-submissions/:id')
  @CaseViewScopedByObject('clientIntakeSubmission', 'id') // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getOne(@Req() req: AuthRequest, @Param('id') id: string) {
    return this.service.getOne(req.user.tenantId, id);
  }

  /** İncelemeyi üstlen (CLIENT_SUBMITTED → IN_REVIEW) — POST /client-intake-submissions/:id/claim */
  @Post('client-intake-submissions/:id/claim')
  @CaseViewScopedByObject('clientIntakeSubmission', 'id') // F08 K5 (B) = K-EK-18: karar yazımı okuma ile aynı dosya görünüm kapsamında (kapsam dışı / yok 404)
  async claim(@Req() req: AuthRequest, @Param('id') id: string) {
    const target = await this.service.getCommandTargetBySubmission(req.user.tenantId, id);
    return this.runReviewCommand(
      req,
      target.clientId,
      CLIENT_WORKSPACE_COMMAND.INTAKE_REVIEW_CLAIM,
      (tx) => this.service.claim(req.user.tenantId, id, req.user.id, { tx }),
      () => ({ submissionId: target.submissionId }),
    );
  }

  /** Gönderimi reddet — POST /client-intake-submissions/:id/reject */
  @Post('client-intake-submissions/:id/reject')
  @CaseViewScopedByObject('clientIntakeSubmission', 'id') // F08 K5 (B) = K-EK-18 (bkz. claim)
  async reject(@Req() req: AuthRequest, @Param('id') id: string, @Body() body: ReviewTransitionDto) {
    const target = await this.service.getCommandTargetBySubmission(req.user.tenantId, id);
    return this.runReviewCommand(
      req,
      target.clientId,
      CLIENT_WORKSPACE_COMMAND.INTAKE_REVIEW_SUBMISSION_REJECT,
      (tx) => this.service.rejectSubmission(req.user.tenantId, id, req.user.id, body.note, { tx }),
      (result) => ({
        submissionId: target.submissionId,
        decision: 'REJECT',
        rejectedFieldCount: result.rejection.rejectedFieldCount,
        // F08 R03 PR-11 (§3.7): bu kararla reddedilen alan kimlikleri (ham beyan değeri taşınmaz).
        rejectedFieldIds: result.rejection.rejectedFieldIds,
        rejectionNoteStoredOn: result.rejection.noteStoredOn,
        // §3.10: gerekçeyi taşıyacak alan yoksa gerekçe denetim kaydına yazılır.
        ...(result.rejection.noteStoredOn === 'AUDIT' ? { rejectionNote: body.note?.trim() } : {}),
      }),
    );
  }

  /** Toplu field review (aynı submission) — POST /client-intake-submissions/:id/fields/bulk-review */
  @Post('client-intake-submissions/:id/fields/bulk-review')
  @CaseViewScopedByObject('clientIntakeSubmission', 'id') // F08 K5 (B) = K-EK-18 (bkz. claim)
  async bulkReview(@Req() req: AuthRequest, @Param('id') id: string, @Body() dto: BulkReviewFieldsDto) {
    const target = await this.service.getCommandTargetBySubmission(req.user.tenantId, id);
    // §3.9: anlık görüntü işlem (ve kişi başına yetki kilidi) açılmadan ÖNCE alınır.
    const seenBeforeTransaction = await this.service.snapshotFieldReviewStatuses(req.user.tenantId, dto.fieldIds);
    return this.runReviewCommand(
      req,
      target.clientId,
      CLIENT_WORKSPACE_COMMAND.INTAKE_REVIEW_FIELD_DECIDE,
      (tx) =>
        this.service.bulkReviewFields(
          req.user.tenantId,
          id,
          req.user.id,
          dto.fieldIds,
          dto.decision,
          dto.note,
          { tx, expectedReviewStatus: dto.expectedReviewStatus, seenBeforeTransaction },
        ),
      (result) => ({
        submissionId: target.submissionId,
        decision: dto.decision,
        fieldIds: Array.from(new Set(dto.fieldIds)).filter(
          (fieldId) => !result.bulkResult.rejectedFields.some((rejected) => rejected.fieldId === fieldId),
        ),
        requested: result.bulkResult.requested,
        applied: result.bulkResult.applied,
        rejected: result.bulkResult.rejected,
        // Gönderimde bulunmayan kimlik çağıranın serbest girdisidir: denetime yalnız sayısı yazılır.
        rejectedFields: result.bulkResult.rejectedFields.filter((rejected) => rejected.reason !== 'NOT_IN_SUBMISSION'),
        notInSubmissionCount: result.bulkResult.rejectedFields.filter((rejected) => rejected.reason === 'NOT_IN_SUBMISSION')
          .length,
      }),
    );
  }

  /** Tek alan review — POST /client-intake-fields/:fieldId/review */
  @Post('client-intake-fields/:fieldId/review')
  @UseGuards(ClientIntakeFieldCaseViewScopeGuard) // F08 K5 (B) = K-EK-18 (bkz. claim): alan → gönderim → dosya
  async reviewField(@Req() req: AuthRequest, @Param('fieldId') fieldId: string, @Body() dto: ReviewFieldDto) {
    const target = await this.service.getCommandTargetByField(req.user.tenantId, fieldId);
    // §3.9: anlık görüntü işlem (ve kişi başına yetki kilidi) açılmadan ÖNCE alınır.
    const seenBeforeTransaction = await this.service.snapshotFieldReviewStatuses(req.user.tenantId, [fieldId]);
    return this.runReviewCommand(
      req,
      target.clientId,
      CLIENT_WORKSPACE_COMMAND.INTAKE_REVIEW_FIELD_DECIDE,
      (tx) =>
        this.service.reviewField(
          req.user.tenantId,
          fieldId,
          req.user.id,
          dto.decision,
          dto.note,
          { tx, expectedReviewStatus: dto.expectedReviewStatus, seenBeforeTransaction },
        ),
      () => ({ submissionId: target.submissionId, fieldId, decision: dto.decision }),
    );
  }
}
