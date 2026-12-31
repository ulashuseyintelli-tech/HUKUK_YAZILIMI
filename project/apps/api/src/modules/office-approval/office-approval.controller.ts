import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  Logger,
  Optional,
} from '@nestjs/common';
import type { Availability } from './office-approval-availability';
import { OfficeApprovalService } from './office-approval.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { OfficeApprovalStatus, type OfficeApprovalRequest } from '@prisma/client';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import {
  ApproveOfficeApprovalDto,
  RejectOfficeApprovalDto,
  RequestRevisionOfficeApprovalDto,
  ApproveWithChangesOfficeApprovalDto,
  toSummaryDto,
} from './dto/office-approval.dto';
import { toDetailDtoForViewer, type OfficeApprovalDetailViewerContext } from './office-approval-detail.presenter';
import { approvalRefusal, approvalRequestNotFound } from './office-approval-refusal';
import { isLedgerCorrection } from './ledger-correction-approval';
import { isClientFinanceApproval } from './office-approval-case-scope';
import { OfficeApprovalDisplayContextService } from './office-approval-display-context.service';

// P4-4 — OfficeApprovalController (Inbox / Approve API). KESİN (Ulaş kilidi):
//  - DECISION-ONLY: approve/reject/revision/approve-with-changes/cancel yalnız STATUS GEÇİŞİ yapar; EXECUTION TETİKLEMEZ
//    (executionStatus NOT_RUN kalır; deferred execution P4-5). markExecution* PUBLIC ROUTE EDİLMEZ (executor-internal).
//  - Yetki/guard SERVİS-İÇİNDE (assertApproverEligible/self-approval/PENDING/tenant); controller truthful-actor adapter (actor=@CurrentUser, body.userId YOK SAYILIR).
//  - READ tenant-scoped: inbox/mine tenant filtreli; detail getByIdForTenant (çapraz-tenant→404) + görünürlük (requester ∨ eligible-approver).
//  - DOSYA KAPSAMI (Y-8; bayrak açıkken): dosyayı görmeyen kişi kutuda, ayrıntıda ve kararda var olmayan taleple AYNI 404'ü alır; talep
//    sahibi kendi talebini görür ve geri çeker (getForDecision / getForReader / listForTenant).
//  - Yanıt her zaman { success, data: toSummaryDto/toDetailDtoForViewer } — raw Prisma entity ASLA dönmez. AuditLog'a ham alan girmez (servis hash-only).
//
// /// <remarks>
// /// Çağrıldığı yerler (HTTP, frontend inbox UI SONRA):
// ///  GET  /office-approvals/inbox · GET /office-approvals/mine · GET /office-approvals/:id
// ///  POST /office-approvals/:id/{approve,reject,request-revision,approve-with-changes,cancel}
// /// </remarks>

const VALID_STATUSES = new Set<string>(Object.values(OfficeApprovalStatus));
function parseStatus(raw?: string): OfficeApprovalStatus | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!VALID_STATUSES.has(raw)) {
    throw approvalRefusal(400, 'OFFICE_APPROVAL_STATUS_FILTER_INVALID', `Geçersiz status değeri: ${raw}`);
  }
  return raw as OfficeApprovalStatus;
}

@Controller('office-approvals')
@UseGuards(JwtAuthGuard)
export class OfficeApprovalController {
  private readonly logger = new Logger(OfficeApprovalController.name);
  constructor(
    private readonly service: OfficeApprovalService,
    // Onay Kutusu görünüm bağlamı (kişi adları + güncel dosya; yalnız okuma). Yoksa yanıtlar bugünkü gibidir.
    @Optional() private readonly displayContext?: OfficeApprovalDisplayContextService,
  ) {}

  // Inbox — approver'ın eyleme geçebileceği bekleyenler (KENDİ talepleri hariç). Yetkisiz → 403, yetkili ve kayıtsız → boş liste.
  @Get('inbox')
  async inbox(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('status') status?: string,
  ) {
    const genericEligible = await this.service.isApproverEligible(actorUserId, tenantId);
    const payout = !genericEligible && await this.service.isPayoutApproverEligible(actorUserId, tenantId);
    const delegated = !genericEligible && await this.service.hasDelegatedInbox(actorUserId, tenantId);
    const staffSecond = !genericEligible && !payout && !delegated && await this.service.staffSecondApproverInbox(tenantId, actorUserId, parseStatus(status));
    if (staffSecond) return { success: true, data: await this.withRequesterNames(tenantId, staffSecond, actorUserId) };
    if (!genericEligible && !payout && !delegated) throw approvalRefusal(403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Yetkiniz yok');
    if (delegated) {
      const { rows, availability } = await this.service.delegatedInbox(tenantId, actorUserId, payout, parseStatus(status));
      return { success: true, data: await this.withRequesterNames(tenantId, rows, actorUserId, availability) };
    }
    const rows = await this.service.listForTenant(tenantId, {
      view: 'inbox',
      callerUserId: actorUserId,
      status: parseStatus(status),
      ...(!genericEligible ? { actionCode: ActionCode.CLIENT_PAYOUT_POST } : {}),
    });
    return { success: true, data: await this.withRequesterNames(tenantId, rows, actorUserId) };
  }

  // Mine — caller'ın KENDİ talepleri (tüm statüler; her authenticated kullanıcı, kendi tenant'ı).
  @Get('mine')
  async mine(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Query('status') status?: string,
  ) {
    const rows = await this.service.listForTenant(tenantId, {
      view: 'mine',
      callerUserId: actorUserId,
      status: parseStatus(status),
    });
    return { success: true, data: await this.withRequesterNames(tenantId, rows, actorUserId) };
  }

  // Detail — tenant-scoped (çapraz-tenant→404) + görünürlük: requester ∨ eligible-approver; aksi → 404 (existence-oracle yok).
  @Get(':id')
  async detail(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    const req = await this.service.getForReader(id, tenantId, actorUserId); // çapraz-tenant ya da görülemeyen dosya → 404
    const isRequester = req.requesterUserId === actorUserId;
    const direct = !isRequester && ((req.actionCode === ActionCode.CLIENT_PAYOUT_POST
      ? await this.service.isPayoutApproverEligible(actorUserId, tenantId)
      : await this.service.isApproverEligible(actorUserId, tenantId)) || await this.service.isStaffSecondApproverFor(req, actorUserId));
    const projection = !isRequester && !direct && req.status === OfficeApprovalStatus.PENDING_APPROVAL
      ? await this.service.approvalAvailability([req], actorUserId) : undefined;
    const eligible = direct || projection?.get(req.id)?.viaDelegation === true;
    if (!isRequester && !eligible) {
      throw approvalRequestNotFound(); // ilgisiz aynı-tenant kullanıcı → 404
    }
    // Finance approval detail payloads are masked server-side when the savedIntent contract requires it.
    return {
      success: true,
      data: await this.presentDetail(req, { actorUserId, tenantId, isRequester, isEligibleApprover: eligible }, projection),
    };
  }

  // Approve — status→APPROVED; EXECUTION TETİKLEMEZ (executionStatus NOT_RUN kalır → P4-5).
  @Post(':id/approve')
  async approve(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ApproveOfficeApprovalDto,
  ) {
    await this.service.getForDecision(id, tenantId, actorUserId);
    const r = await this.service.approve(id, actorUserId, dto.note);
    return { success: true, data: await this.presentDetail(r, {
        actorUserId,
        tenantId: r.tenantId,
        isRequester: r.requesterUserId === actorUserId,
        isEligibleApprover: r.requesterUserId !== actorUserId,
      }) };
  }

  // Reject — gerekçe ZORUNLU (DTO @MinLength + servis throw).
  @Post(':id/reject')
  async reject(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: RejectOfficeApprovalDto,
  ) {
    await this.service.getForDecision(id, tenantId, actorUserId);
    const r = await this.service.reject(id, actorUserId, dto.note);
    return { success: true, data: await this.presentDetail(r, {
        actorUserId,
        tenantId: r.tenantId,
        isRequester: r.requesterUserId === actorUserId,
        isEligibleApprover: r.requesterUserId !== actorUserId,
      }) };
  }

  // Request-revision — revizyon notu ZORUNLU; REVISION_REQUESTED ≠ REJECTED.
  @Post(':id/request-revision')
  async requestRevision(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: RequestRevisionOfficeApprovalDto,
  ) {
    await this.service.getForDecision(id, tenantId, actorUserId);
    const r = await this.service.requestRevision(id, actorUserId, dto.note);
    return { success: true, data: await this.presentDetail(r, {
        actorUserId,
        tenantId: r.tenantId,
        isRequester: r.requesterUserId === actorUserId,
        isEligibleApprover: r.requesterUserId !== actorUserId,
      }) };
  }

  // Approve-with-changes — replacementSavedIntent ZORUNLU (opaque); orijinal savedIntent ASLA ezilmez; status→APPROVED_WITH_CHANGES, execution YOK.
  @Post(':id/approve-with-changes')
  async approveWithChanges(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ApproveWithChangesOfficeApprovalDto,
  ) {
    await this.service.getForDecision(id, tenantId, actorUserId);
    const r = await this.service.approveWithChanges(id, actorUserId, dto.replacementSavedIntent, dto.note);
    return { success: true, data: await this.presentDetail(r, {
        actorUserId,
        tenantId: r.tenantId,
        isRequester: r.requesterUserId === actorUserId,
        isEligibleApprover: r.requesterUserId !== actorUserId,
      }) };
  }

  // Cancel — YALNIZ requester (servis ForbiddenException ile enforce); PENDING dışında 409. Execution yok.
  @Post(':id/cancel')
  async cancel(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    await this.service.getForReader(id, tenantId, actorUserId);
    const r = await this.service.cancel(id, actorUserId);
    return {
      success: true,
      data: await this.presentDetail(r, {
        actorUserId,
        tenantId: r.tenantId,
        isRequester: r.requesterUserId === actorUserId,
        isEligibleApprover: false,
      }),
    };
  }

  /** Liste satırlarına talep edenin adı (yalnız talebin kiracısından; okunamazsa null — liste bozulmaz). */
  private async withRequesterNames(tenantId: string, rows: OfficeApprovalRequest[], actorUserId: string, known?: Map<string, Availability>) {
    const availability = known ?? await this.service.approvalAvailability(rows, actorUserId);
    // Gerekçe serbest metindir, tutar taşıyabilir: mali izni olmayan kişiye, talebi kendisi açmış olsa da verilmez (soru 59-A).
    const hidden = rows.some(isClientFinanceApproval) ? await this.service.clientFinanceHidden(tenantId, rows, actorUserId) : undefined;
    const dtos = rows.map((row) => ({ ...toSummaryDto(row), ...(hidden?.has(row.id) ? { reason: null } : {}) }));
    let names = new Map<string, string>();
    if (this.displayContext && rows.length > 0) {
      try {
        names = await this.displayContext.userNames(tenantId, rows.map((row) => row.requesterUserId));
      } catch {
        this.logger.warn('Approval requester names unavailable; list returned without names.');
      }
    }
    return dtos.map((dto) => ({ ...dto, ...availability.get(dto.id), requesterName: names.get(dto.requesterUserId) ?? null }));
  }

  private async presentDetail(request: OfficeApprovalRequest, context: OfficeApprovalDetailViewerContext, known?: Map<string, Availability>) {
    // R06b: avans düzeltmesinin tutarları, dosyanın bütün masraflarını göremeyen kişiye hiçbir yanıtta dönmez (Y-76 ile aynı kural).
    // Soru 17: bütün mali taleplerde müvekkil mali izni de aranır; talep eden de tabidir.
    const clientFinanceHidden = isClientFinanceApproval(request) && (await this.service.clientFinanceHidden(request.tenantId, [request], context.actorUserId)).has(request.id);
    const ledgerEffectHidden = !clientFinanceHidden && isLedgerCorrection(request) && await this.service.ledgerEffectHidden(request, context.actorUserId);
    const detail = toDetailDtoForViewer(request, { ...context, ledgerEffectHidden, clientFinanceHidden });
    if (this.displayContext) {
      try {
        detail.displayContext = await this.displayContext.build(request, context.actorUserId, clientFinanceHidden);
      } catch {
        // Görünüm bağlamı yalnız bilgi amaçlıdır: okunamaması kararı / yanıtı bozmaz; web eksikliği açıkça gösterir.
        this.logger.warn('Approval display context unavailable; detail returned without it.');
      }
    }
    if (request.actionCode === ActionCode.CLIENT_PAYOUT_POST) {
      try {
        detail.payoutExecution = await this.service.payoutExecutionState(request, context.actorUserId);
      } catch {
        // A failed advisory read must not turn a committed decision into a false failure; missing metadata closes the UI action.
        this.logger.warn('Payout execution projection unavailable; refresh detail before execution.');
      }
    }
    if (request.status !== OfficeApprovalStatus.PENDING_APPROVAL) return detail;
    const availability = known ?? await this.service.approvalAvailability([request], context.actorUserId);
    return { ...detail, ...availability.get(request.id) };
  }
}
