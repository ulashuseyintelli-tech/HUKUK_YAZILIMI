import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { LegalCaseStatus, OfficeApprovalRequest } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { approvalBlockedMessage, approvalBlockedReasonOf } from '../office-approval/office-approval-blocked-reason';
import { buildGuardedEdgeOutcome } from '../permission-diagnostics/guided-edge/guarded-edge-outcome.envelope';
import { GuidedOpenDecision } from '../policy-engine/types/effective-permission.types';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import {
  CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE,
  PENDING_FINANCIAL_CLOSE_REFUSAL,
  lockCaseStatus,
  recordFinancialCloseRefusal,
} from './pending-financial-close';
import {
  FINANCIAL_CASE_CLOSE_ACTION_CODE,
  FINANCIAL_CASE_CLOSE_INTENT_VERSION,
  FINANCIAL_CASE_CLOSE_STATUSES,
  FINANCIAL_CASE_CLOSE_TARGET_TYPE,
  INTEREST_GATED_CLOSE_STATUSES,
  type FinancialCaseCloseSavedIntent,
} from './financial-case-close.constants';
import { assertCloseRequestClear, CASE_CLOSE_FINANCE_SCOPE_REVIEW, CASE_CLOSE_INTEREST_UNSETTLED, CLOSE_REVIEW_MESSAGES, closeFinanceHidden, closeReviewReason, closeReviewReasonOf } from './case-close-interest-gate';

interface RequestFinancialCaseCloseApprovalInput {
  actorUserId: string;
  tenantId: string;
  caseId: string;
  status: LegalCaseStatus;
  reason?: string | null;
}

@Injectable()
export class FinancialCaseCloseApprovalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly officeApproval: OfficeApprovalService,
    // K-EK-04 ret kaydı (AuditModule küreseldir; uygulamada her zaman vardır).
    @Optional() private readonly audit?: AuditService,
    // Bağlı değilse işlemiş faiz ölçülemez ve yazılmamış sayılır (kapalı kural).
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {}

  isFinancialCloseStatus(status: LegalCaseStatus): boolean {
    return FINANCIAL_CASE_CLOSE_STATUSES.has(status);
  }

  /**
   * Soru 19-A: işlemiş faizi yazılmamış dosyada Sulh, Feragat ve Azil de avukat onayına gider. Soru 61-A: mali izni eksik kişinin isteği
   * dosyanın durumu okunmadan her zaman onaya gider. Çağıran: CaseStatusController.changeStatus().
   */
  async closeNeedsApproval(tenantId: string, caseId: string, status: LegalCaseStatus, actorUserId: string): Promise<boolean> {
    if (this.isFinancialCloseStatus(status)) return true;
    return INTEREST_GATED_CLOSE_STATUSES.has(status) && (await closeReviewReason(this.prisma, this.caseBalance, { tenantId, caseId, actorUserId })) !== null;
  }

  async requestApproval(input: RequestFinancialCaseCloseApprovalInput) {
    const caseRow = await this.prisma.case.findFirst({
      where: { id: input.caseId, tenantId: input.tenantId },
      select: { id: true },
    });
    if (!caseRow) {
      throw new NotFoundException('Dosya bulunamadı');
    }
    // Soru 49-A: bekleyen iptal, mahsup ya da açıklanamayan bakiye varken kapanış talebi de açılmaz
    await assertCloseRequestClear(this.prisma, this.caseBalance, input);

    const savedIntent: FinancialCaseCloseSavedIntent = {
      version: FINANCIAL_CASE_CLOSE_INTENT_VERSION,
      caseId: input.caseId,
      status: input.status,
      reason: input.reason ?? null,
    };
    const idempotencyKey = `financial-case-close:${input.caseId}`;
    const reviewReason = !INTEREST_GATED_CLOSE_STATUSES.has(input.status)
      ? null
      : (await closeFinanceHidden(this.prisma, input)) ? CASE_CLOSE_FINANCE_SCOPE_REVIEW : CASE_CLOSE_INTEREST_UNSETTLED;
    // K-EK-04: talep, statü değişikliğiyle aynı dosya kilidinde sıralanır; biri ötekini görmeden yazamaz.
    const request = await this.prisma.$transaction(async (tx) => {
      await lockCaseStatus(tx, input.tenantId, input.caseId);
      return this.officeApproval.createPendingRequestInTransaction(
        {
          tenantId: input.tenantId,
          actionCode: FINANCIAL_CASE_CLOSE_ACTION_CODE,
          targetType: FINANCIAL_CASE_CLOSE_TARGET_TYPE,
          targetRef: input.caseId,
          requesterUserId: input.actorUserId,
          savedIntent,
          reason: reviewReason ? CLOSE_REVIEW_MESSAGES[reviewReason] : 'Finansal dosya kapanışı yetkili onayı gerektirir.',
          idempotencyKey,
        },
        tx,
      );
    });

    if (
      request.status === 'PENDING_APPROVAL' &&
      request.payloadHash !== stableJsonHash(savedIntent)
    ) {
      // K-EK-04: bekleyen kapanış başka bir kapanış isteğiyle değişmez; öteki statü redleri gibi denetime yazılır.
      await recordFinancialCloseRefusal(
        this.audit,
        { tenantId: input.tenantId, caseId: input.caseId, actorUserId: input.actorUserId, refusedStatus: input.status },
        { code: CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE, approvalRequestId: request.id, refusal: PENDING_FINANCIAL_CLOSE_REFUSAL },
      );
      return this.buildEnvelope(request, input.caseId, 'FINANCIAL_CASE_CLOSE_PENDING_EXISTS');
    }

    return this.buildEnvelope(request, input.caseId, reviewReason ?? 'FINANCIAL_CASE_CLOSE_REQUIRES_APPROVAL');
  }

  /** K-EK-03: talep şu an karara kapalıysa (ör. tek kişilik büro) ileti nedeni ve çözümü yazar; ekran bunu `blockedReason` ile ayırır. */
  private buildEnvelope(request: OfficeApprovalRequest, caseId: string, reasonCode: string) {
    const blockedReason = approvalBlockedReasonOf(request);
    const reviewReason = closeReviewReasonOf(reasonCode);
    return buildGuardedEdgeOutcome({
      outcome: GuidedOpenDecision.APPROVAL_REQUIRED,
      actionCode: ActionCode.FINANCIAL_CASE_CLOSE,
      target: { resourceType: FINANCIAL_CASE_CLOSE_TARGET_TYPE, caseId },
      reasonCode,
      message: [
        reviewReason ? CLOSE_REVIEW_MESSAGES[reviewReason] : null,
        approvalBlockedMessage(request),
      ].filter(Boolean).join(' ') || 'Finansal dosya kapanışı için yetkili onayı gerekiyor.',
      approval: { requestId: request.id, status: 'PENDING_APPROVAL', ...(blockedReason ? { blockedReason } : {}) },
    });
  }
}
