import { Controller, Get, Post, Body, Param, Query, UseGuards } from '@nestjs/common';
import { CaseStatusService } from './case-status.service';
import { ChangeCaseStatusDto } from './dto/change-case-status.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { GuidedOpenObserveService } from '../permission-diagnostics/guided-open-observe.service';
import { GuidedEdgeGateService } from '../permission-diagnostics/guided-edge/guided-edge-gate.service';
import { OfficeApprovalShadowService } from '../office-approval/office-approval-shadow.service';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { LegalCaseStatus } from '@prisma/client';
import { FinancialCaseCloseApprovalService } from './financial-case-close-approval.service';
import { CaseViewScoped } from '../case/case-view-scope.guard';

// P3-2C: confirm token binding'in sabit yüzey kimliği (issue↔consume aynı olmalı).
const CHANGE_STATUS_SURFACE = 'POST /case-status/:caseId/change';

@Controller('case-status')
export class CaseStatusController {
  constructor(
    private readonly caseStatusService: CaseStatusService,
    // P2b-2c-2: CHANGE_STATUS Guided-Open observe adapter (diagnostic only; engelleme yok)
    private readonly guidedOpenObserve: GuidedOpenObserveService,
    // P3-2C: guarded-edge confirm gate (VARSAYILAN OFF → PROCEED → mevcut davranış)
    private readonly guidedEdgeGate: GuidedEdgeGateService,
    // P4-2: OfficeApproval shadow (observe-only; davranış DEĞİŞTİRMEZ, OfficeApprovalRequest OLUŞTURMAZ)
    private readonly officeApprovalShadow: OfficeApprovalShadowService,
    private readonly financialCaseCloseApproval: FinancialCaseCloseApprovalService,
  ) {}

  // Tüm statüleri listele
  @Get('list')
  getStatusList() {
    return {
      success: true,
      data: this.caseStatusService.getStatusList(),
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseStatusController.changeStatus() → POST /case-status/:caseId/change (frontend BulkOperationsPanel → api.changeCaseStatus)
  /// P2b-2c-1 hardening: METHOD-level JwtAuthGuard + truthful @CurrentUser actor/tenant; body.userId YOK SAYILIR; cross-tenant → 404.
  /// P2b-2c-2: PRE-action CHANGE_STATUS observe (diagnostic only; enforced=false, best-effort; mutation davranışı/response DEĞİŞMEDİ).
  /// P4-3A: OfficeApproval 'create' modu — non-PARTNER requester'da OfficeApprovalRequest PENDING PERSIST edilir (best-effort);
  ///        SADECE persist → response/statü/akış DEĞİŞMEZ (dönüş discard). Bloklama + typed APPROVAL_REQUIRED = P4-6.
  /// </remarks>
  // Dosya statüsünü değiştir
  @Post(':caseId/change')
  @CaseViewScoped() // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok 404); kimlik metot düzeyinde → bu satır @UseGuards'ın ÜSTÜNDE kalır
  // F02-D / J-27: VIEWER dosya statüsü değiştiremez (finansal kapanış talebi dahil); kapalı kural, B4/B6 yüklemi.
  @UseGuards(JwtAuthGuard, F03ReadGuard, ViewerWriteDenyGuard)
  async changeStatus(
    @CurrentUser('id') actorUserId: string,
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    // body.userId DEPRECATED: artık OTORİTER DEĞİL, YOK SAYILIR (truthful actor @CurrentUser("id")'dan gelir).
    // P3-2C: body.confirmationToken OPSİYONEL; yalnız confirm-gate AÇIKKEN retry için anlamlı (default OFF → yok sayılır).
    // OFFICE-A07: satir-ici tip literali RUNTIME'DA SILINIR ve global ValidationPipe
    // metatype `Object` gordugu icin HIC calismazdi. Tipli DTO ile istemci
    // `approvalRequestId`/`approvalAttempt` GONDEREMEZ (forbidNonWhitelisted -> 400).
    @Body() body: ChangeCaseStatusDto,
  ) {
    // P2b-2c-2 CHANGE_STATUS observe (PRE-action; JwtAuthGuard'dan SONRA; enforced=false, best-effort, engelleme YOK).
    // GİZLİLİK: body.status/reason observe'a GEÇMEZ (yalnız actionCode + caseId). body.userId YOK SAYILIR.
    await this.guidedOpenObserve.observe({
      actorUserId,
      tenantId,
      caseId,
      actionCode: ActionCode.CHANGE_STATUS,
    });
    if (await this.financialCaseCloseApproval.closeNeedsApproval(tenantId, caseId, body.status, actorUserId)) {
      return this.financialCaseCloseApproval.requestApproval({
        actorUserId,
        tenantId,
        caseId,
        status: body.status,
        reason: body.reason ?? null,
      });
    }
    // K-EK-04: mali kapanış onayı beklerken statü başka yoldan değişmez (409); onay talebi / teyit isteği üretilmeden önce.
    await this.caseStatusService.assertNoPendingFinancialClose(tenantId, caseId, body.status, actorUserId);
    // P4-2/P4-3A/P4-3B: OfficeApproval gate (flag OFFICE_APPROVAL_CHANGE_STATUS_GATE; observe'den SONRA, P3 confirm gate ÖNCESİ).
    //  - off (varsayılan) → no-op → mevcut davranış AYNEN.   - observe (P4-2) → GÖLGE (audit; akış/statü DEĞİŞMEZ).
    //  - create (P4-3A)   → PERSIST-ONLY: request PENDING oluşturulur, DÖNÜŞ KULLANILMAZ (statü yine değişir).
    //  - enforce (P4-3B)  → BLOK: non-PARTNER → request CREATE + block → typed APPROVAL_REQUIRED envelope DÖNER, changeStatus
    //                       ÇAĞRILMAZ (statü DEĞİŞMEZ). PARTNER → ALLOW → akış devam. FAIL-CLOSED: evaluate throw (typed 5xx) →
    //                       changeStatus'a DÜŞMEZ (statü değişmez). Approval, P3 confirm gate'ten ÖNCE (yetkisiz aktör self-confirm edemez).
    // GİZLİLİK: ham status/reason audit'e GİRMEZ (yalnız payloadHash); envelope'ta ham savedIntent YOK (yalnız requestId+status).
    const shadow = await this.officeApprovalShadow.evaluate({
      actorUserId,
      tenantId,
      actionCode: ActionCode.CHANGE_STATUS,
      targetType: 'LegalCase',
      targetRef: caseId,
      payload: { status: body.status, reason: body.reason ?? null },
    });
    if (shadow.block && shadow.envelope) {
      return shadow.envelope; // P4-3B enforce: structured-200 APPROVAL_REQUIRED; statü DEĞİŞMEDİ, changeStatus çağrılmadı
    }
    // P3-2C: guarded-edge confirm gate. VARSAYILAN OFF → {kind:'PROCEED'} → statü AYNEN değişir (davranış değişmez).
    // Flag AÇIKKEN: CONFIRM_REQUIRED → structured-200 envelope (statü DEĞİŞMEZ, token issue edilir);
    //              geçerli token retry → consume → PROCEED; geçersiz/expired token → typed 400 (NO 500).
    const gate = await this.guidedEdgeGate.evaluate({
      actorUserId,
      tenantId,
      actionCode: ActionCode.CHANGE_STATUS,
      caseId,
      surface: CHANGE_STATUS_SURFACE,
      payload: { status: body.status, reason: body.reason ?? null },
      confirmationToken: body.confirmationToken,
      message: 'Bu statü değişikliği için onay gerekiyor.',
    });
    if (gate.kind === 'ENVELOPE') {
      return gate.envelope; // structured-200; statü DEĞİŞMEDİ
    }
    const result = await this.caseStatusService.changeStatus(
      tenantId,
      caseId,
      body.status,
      actorUserId,
      body.reason,
    );
    return {
      success: true,
      data: result,
      message: 'Statü başarıyla değiştirildi',
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseStatusController.getStatusHistory() → GET /case-status/:caseId/history
  /// H5 hardening: METHOD-level JwtAuthGuard + truthful @CurrentUser tenantId;
  /// changeStatus (P2b-2c-1) ile aynı desen (önceden guard'sızdı).
  /// </remarks>
  // Statü geçmişi
  @Get(':caseId/history')
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @UseGuards(JwtAuthGuard)
  async getStatusHistory(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
  ) {
    const history = await this.caseStatusService.getStatusHistory(tenantId, caseId);
    return {
      success: true,
      data: history,
    };
  }
}
