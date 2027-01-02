import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma, type OfficeApprovalRequest } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { requireAdvanceEvidence } from '../case-balance/advance-evidence';
import { advanceClientNames, assertAdvanceActor } from '../case-balance/balance-ledger-owner';
import {
  assertLedgerCorrectionCurrent, ledgerCorrectionKey, ledgerCorrectionUnavailable, requireRequesterAuthority, UNOWNED_EXPENSE_TRANSFER_ACTION_CODE,
  UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE, type LedgerCorrectionIntent,
} from '../office-approval/ledger-correction-approval';
import { approvalRequestedMessage } from '../office-approval/office-approval-blocked-reason';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import { requireClosedCaseReason } from './expense-closed-case';
import { ExpenseRequestService } from './expense-request.service';
import { resolveExpenseTarget } from './expense-target';
import type { TransferUnownedExpenseDto } from './unowned-expense-transfer.dto';

interface TransferIntent extends LedgerCorrectionIntent {
  readonly unownedExpenseId: string;
  readonly target: 'CLIENT' | 'OFFICE';
  readonly clientId: string | null;
  readonly amount: string;
  readonly currency: string;
  readonly expenseDate: string;
  readonly description: string;
  readonly reason: string;
  readonly documentId: string;
}

const alreadyTransferred = () => new ConflictException({
  code: 'UNOWNED_EXPENSE_ALREADY_TRANSFERRED', message: 'Bu gider daha önce aktarılmış; ikinci kez aktarılmadı.',
});

/**
 * "Sahibi bekleyen gider"in aktarımı (owner kararı 31.12.2026, S33-A): belge, gerekçe ve iki kişinin onayıyla ya dosyaya BUGÜN bağlı bir
 * müvekkile ya da büroya. Müvekkile aktarımda olağan masraf talebi ve yevmiyesi yazılır, müvekkile ileti gitmez; büroya aktarımda gider
 * büro gideri olarak kapanır, hiçbir müvekkile borç yazılmaz. İlk kayıt değişmez ve bir kez aktarılır. Dosyadan ayrılmış müvekkile aktarım
 * kapalıdır: önce dosyaya yeniden eklenmesi gerekir. Görme ve yetki kuralı kaydın kendisiyle aynıdır (büronun bütün müvekkilleri).
 */
@Injectable()
export class UnownedExpenseTransferService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly expenses: ExpenseRequestService,
    @Optional() private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly domainSync?: OfficeApprovalDomainSyncService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  onModuleInit(): void {
    this.domainSync?.registerLedgerCorrectionHandler(UNOWNED_EXPENSE_TRANSFER_ACTION_CODE, (tx, req) => this.apply(tx, req));
  }

  /** Caller: UnownedExpenseTransferController.request → POST /cases/:caseId/unowned-expenses/:expenseId/transfer. */
  async request(tenantId: string, caseId: string, expenseId: string, dto: TransferUnownedExpenseDto, userId: string) {
    if (limited) throw readOnlyRefusal();
    if (!this.officeApproval) throw ledgerCorrectionUnavailable();
    const officeApproval = this.officeApproval;
    return this.prisma.$transaction(async (tx) => {
      const { intent } = await this.prepare(tx, tenantId, caseId, expenseId, dto, userId);
      const request = await officeApproval.createPendingRequestInTransaction({
        tenantId, actionCode: UNOWNED_EXPENSE_TRANSFER_ACTION_CODE, targetType: UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE, targetRef: expenseId, requesterUserId: userId,
        savedIntent: intent, reason: dto.reason, idempotencyKey: ledgerCorrectionKey(UNOWNED_EXPENSE_TRANSFER_ACTION_CODE, expenseId, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, message: approvalRequestedMessage(request) };
    });
  }

  private async apply(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as TransferIntent;
    const { tenantId, requesterUserId: userId } = req;
    if (saved.unownedExpenseId !== req.targetRef) throw ledgerCorrectionUnavailable();
    await requireRequesterAuthority(async () => {
      await assertAdvanceActor(tx, tenantId, userId);
      await requireCaseViewScope(this.caseViewScope)?.assertCaseVisible(tenantId, userId, saved.caseId);
      await assertClientFinanceVisible(tx, tenantId, userId, { office: true });
    });
    const { intent, closedCase } = await this.prepare(tx, tenantId, saved.caseId, saved.unownedExpenseId, {
      target: saved.target, clientId: saved.clientId ?? undefined, reason: saved.reason, documentRef: saved.documentId,
    }, userId);
    assertLedgerCorrectionCurrent(req, intent);
    const expenseRequest = intent.clientId ? await this.expenses.createFromUnownedExpense(tx, {
      tenantId, userId, caseId: intent.caseId, clientId: intent.clientId, amount: new Prisma.Decimal(intent.amount), currency: intent.currency,
      description: `${intent.description} (belge tarihi ${intent.expenseDate.split('-').reverse().join('.')})`,
      auditDetails: { unownedExpenseId: intent.unownedExpenseId, officeApprovalRequestId: req.id, approvedById: req.approverUserId, ...closedCase },
    }) : null;
    await tx.unownedExpenseTransfer.create({
      data: {
        tenantId, unownedExpenseId: intent.unownedExpenseId, target: intent.target, expenseRequestId: expenseRequest?.id ?? null, reason: intent.reason,
        documentRef: intent.documentId, approvalRequestId: req.id, createdById: userId, approvedById: req.approverUserId!,
      },
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw alreadyTransferred();
      throw error;
    });
    await this.audit.logInTransaction(tx, {
      tenantId, userId, action: 'UNOWNED_EXPENSE_TRANSFERRED', entityType: 'UnownedExpense', entityId: intent.unownedExpenseId,
      description: intent.target === 'CLIENT' ? 'Sahibi bekleyen gider müvekkile aktarıldı' : 'Sahibi bekleyen gider büro gideri olarak kapatıldı',
      metadata: {
        caseId: intent.caseId, target: intent.target, clientId: intent.clientId, expenseRequestId: expenseRequest?.id ?? null, amount: intent.amount, currency: intent.currency,
        reason: intent.reason, documentRef: intent.documentId, officeApprovalRequestId: req.id, approvedById: req.approverUserId,
      },
    });
  }

  /** Talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. */
  private async prepare(tx: Prisma.TransactionClient, tenantId: string, caseId: string, expenseId: string, dto: TransferUnownedExpenseDto, userId: string) {
    // İzin ilk denetimdir: izni eksik kişi giderin var olup olmadığını yanıttan öğrenemez.
    await assertClientFinanceVisibleInTx(tx, tenantId, userId, { office: true });
    await assertAdvanceActor(tx, tenantId, userId);
    const expense = await tx.unownedExpense.findFirst({ where: { id: expenseId, tenantId, caseId }, include: { transfer: { select: { id: true } } } });
    if (!expense) throw new NotFoundException('Sahibi bekleyen gider bulunamadı');
    if (expense.transfer) throw alreadyTransferred();
    if (dto.target === 'CLIENT' && !dto.clientId) {
      throw new BadRequestException({ code: 'UNOWNED_EXPENSE_CLIENT_REQUIRED', message: 'Giderin aktarılacağı müvekkili seçin. Müvekkil dosyada kayıtlı değilse önce dosyaya ekleyin.' });
    }
    if (dto.target === 'OFFICE' && dto.clientId) {
      throw new BadRequestException({ code: 'UNOWNED_EXPENSE_CLIENT_NOT_ALLOWED', message: 'Büroya aktarılan giderde müvekkil seçilmez.' });
    }
    // Müvekkile aktarımda olağan masraf talebinin hedef ve kapalı dosya kuralları (dosya ve bağ satırları kilitlenir).
    const clientId = dto.target === 'CLIENT' ? await resolveExpenseTarget(tx, caseId, tenantId, dto.clientId) : null;
    const closedCase = clientId ? await requireClosedCaseReason(tx, tenantId, caseId, dto.reason) : {};
    const document = await requireAdvanceEvidence(tx, { tenantId, caseId, userId, ...(clientId ? { clientIds: [clientId] } : {}) }, dto.documentRef);
    const names = clientId ? await advanceClientNames(tx, tenantId, [clientId]) : null;
    const intent: TransferIntent = {
      version: 'UNOWNED_EXPENSE_TRANSFER_V1', caseId, unownedExpenseId: expense.id, target: dto.target, clientId, amount: expense.amount.toFixed(2), currency: expense.currency,
      expenseDate: expense.expenseDate.toISOString().slice(0, 10), description: expense.description, reason: dto.reason, documentId: document.id,
      display: { documentTitle: document.title, clientName: clientId ? names!.get(clientId)! : null },
    };
    return { intent, closedCase };
  }
}
