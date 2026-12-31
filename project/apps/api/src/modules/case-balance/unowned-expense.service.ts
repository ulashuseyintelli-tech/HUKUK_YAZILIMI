import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma, type OfficeApprovalRequest } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { lockCaseOwnership } from '../client-statement/client-statement-case-ownership';
import {
  assertLedgerCorrectionCurrent, ledgerCorrectionKey, ledgerCorrectionUnavailable, requireRequesterAuthority, UNOWNED_EXPENSE_ACTION_CODE,
  UNOWNED_EXPENSE_TARGET_TYPE, UNOWNED_EXPENSE_TRANSFER_ACTION_CODE, type LedgerCorrectionIntent,
} from '../office-approval/ledger-correction-approval';
import { approvalRequestedMessage } from '../office-approval/office-approval-blocked-reason';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { loadExpenseTargetStatus } from '../expense-request/expense-target';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import { listAdvanceEvidence, requireAdvanceEvidence } from './advance-evidence';
import { assertAdvanceActor, isAdvanceActor } from './balance-ledger-owner';
import type { RecordUnownedExpenseDto } from './unowned-expense.dto';

interface UnownedExpenseIntent extends LedgerCorrectionIntent {
  readonly amount: string;
  readonly currency: string;
  readonly expenseDate: string;
  readonly description: string;
  readonly reason: string;
  readonly documentId: string;
}

const duplicate = () => new ConflictException({
  code: 'UNOWNED_EXPENSE_DUPLICATE', message: 'Bu evrakın aynı tarihli ve aynı tutarlı gideri bu dosyada zaten kayıtlı. İkinci kayıt yapılmadı.',
});
const istanbulToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/**
 * "Sahibi bekleyen gider" (owner kararı 27.12.2026, soru 14-A): müvekkili kalmamış dosyada sonradan bulunan makbuz unutulmasın diye
 * belgeli, gerekçeli ve iki kişi onaylı kayıt. Kimseye borç yazmaz: masraf talebi, avans hareketi, yevmiye ve bildirim doğurmaz, hiçbir
 * toplama girmez. Görmek, talep etmek ve onaylamak büronun BÜTÜN müvekkillerine mali izin ister; izni eksik kişiye kayıt olsa da olmasa
 * da aynı ret döner. Değiştirme ve silme yolu yoktur; sahibi belli olunca `UnownedExpenseTransferService` (S33-A) aktarır.
 */
@Injectable()
export class UnownedExpenseService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly domainSync?: OfficeApprovalDomainSyncService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  onModuleInit(): void {
    this.domainSync?.registerLedgerCorrectionHandler(UNOWNED_EXPENSE_ACTION_CODE, (tx, req) => this.apply(tx, req));
  }

  /** Caller: UnownedExpenseController.list. */
  async list(tenantId: string, caseId: string, userId: string) {
    if (limited) throw readOnlyRefusal();
    await assertClientFinanceVisible(this.prisma, tenantId, userId, { office: true });
    const clientless = await this.isClientless(this.prisma, tenantId, caseId);
    const rows = await this.prisma.unownedExpense.findMany({ where: { tenantId, caseId }, orderBy: [{ expenseDate: 'desc' }, { id: 'asc' }], include: { transfer: { include: { expenseRequest: { select: { client: { select: { displayName: true, name: true } } } } } } } });
    const actor = await isAdvanceActor(this.prisma, tenantId, userId);
    const canRecord = clientless && actor;
    const canTransfer = actor && rows.some((row) => !row.transfer);
    const waiting = new Set((rows.length === 0 ? [] : await this.prisma.officeApprovalRequest.findMany({
      where: { tenantId, actionCode: UNOWNED_EXPENSE_TRANSFER_ACTION_CODE, targetRef: { in: rows.map((row) => row.id) }, status: 'PENDING_APPROVAL' }, select: { targetRef: true },
    })).map((request) => request.targetRef));
    const documents = clientless || rows.length ? await listAdvanceEvidence(this.prisma, { tenantId, caseId, userId }) : [];
    const titles = new Map(documents.map((row) => [row.id, row.title]));
    return {
      clientless, canRecord, canTransfer,
      /** Aktarımda seçilebilecek, bugün dosyaya bağlı alacaklılar. */
      ...(canTransfer ? { clients: (await loadExpenseTargetStatus(this.prisma, caseId, tenantId)).candidates.map(({ clientId, name }) => ({ id: clientId, name })) } : {}),
      pending: await this.prisma.officeApprovalRequest.count({ where: { tenantId, actionCode: UNOWNED_EXPENSE_ACTION_CODE, targetRef: caseId, status: 'PENDING_APPROVAL' } }),
      ...(canRecord || canTransfer ? { documents: documents.map(({ id, title, createdAt }) => ({ id, title, createdAt })) } : {}),
      rows: rows.map((row) => ({
        id: row.id, amount: row.amount.toFixed(2), currency: row.currency, expenseDate: row.expenseDate.toISOString().slice(0, 10), description: row.description,
        reason: row.reason, documentRef: titles.get(row.documentRef) ?? 'Evrak artık görüntülenemiyor', createdAt: row.createdAt,
        transferPending: !row.transfer && waiting.has(row.id),
        ...(row.transfer ? { transfer: {
          target: row.transfer.target, reason: row.transfer.reason, createdAt: row.transfer.createdAt, documentRef: titles.get(row.transfer.documentRef) ?? 'Evrak artık görüntülenemiyor',
          clientName: row.transfer.expenseRequest ? row.transfer.expenseRequest.client.displayName || row.transfer.expenseRequest.client.name || 'Müvekkil' : null,
        } } : {}),
      })),
    };
  }

  /** Caller: UnownedExpenseController.request → POST /cases/:caseId/unowned-expenses. */
  async request(tenantId: string, caseId: string, dto: RecordUnownedExpenseDto, userId: string) {
    if (limited) throw readOnlyRefusal();
    if (!this.officeApproval) throw ledgerCorrectionUnavailable();
    const officeApproval = this.officeApproval;
    return this.prisma.$transaction(async (tx) => {
      const { intent } = await this.prepare(tx, tenantId, caseId, dto, userId);
      const request = await officeApproval.createPendingRequestInTransaction({
        tenantId, actionCode: UNOWNED_EXPENSE_ACTION_CODE, targetType: UNOWNED_EXPENSE_TARGET_TYPE, targetRef: caseId, requesterUserId: userId,
        savedIntent: intent, reason: dto.reason, idempotencyKey: ledgerCorrectionKey(UNOWNED_EXPENSE_ACTION_CODE, caseId, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, message: approvalRequestedMessage(request) };
    });
  }

  private async apply(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as UnownedExpenseIntent;
    const { tenantId, requesterUserId: userId } = req;
    if (saved.caseId !== req.targetRef) throw ledgerCorrectionUnavailable();
    await requireRequesterAuthority(async () => {
      await assertAdvanceActor(tx, tenantId, userId);
      await requireCaseViewScope(this.caseViewScope)?.assertCaseVisible(tenantId, userId, saved.caseId);
      await assertClientFinanceVisible(tx, tenantId, userId, { office: true });
    });
    const { intent, createdAt } = await this.prepare(tx, tenantId, saved.caseId, { ...saved, documentRef: saved.documentId }, userId);
    assertLedgerCorrectionCurrent(req, intent);
    const row = await tx.unownedExpense.create({
      data: {
        tenantId, caseId: intent.caseId, amount: intent.amount, currency: intent.currency, expenseDate: new Date(`${intent.expenseDate}T00:00:00.000Z`),
        description: intent.description, reason: intent.reason, documentRef: intent.documentId, approvalRequestId: req.id, createdById: userId,
        approvedById: req.approverUserId!, createdAt,
      },
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw duplicate();
      throw error;
    });
    await this.audit.logInTransaction(tx, {
      tenantId, userId, action: 'UNOWNED_EXPENSE_RECORDED', entityType: 'UnownedExpense', entityId: row.id,
      description: 'Müvekkili kalmamış dosyanın sahibi bekleyen gideri kaydedildi',
      metadata: {
        caseId: intent.caseId, amount: intent.amount, currency: intent.currency, expenseDate: intent.expenseDate, description: intent.description,
        reason: intent.reason, documentRef: intent.documentId, officeApprovalRequestId: req.id, approvedById: req.approverUserId,
      },
    });
  }

  /** Talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. */
  private async prepare(tx: Prisma.TransactionClient, tenantId: string, caseId: string, dto: RecordUnownedExpenseDto, userId: string) {
    // İzin ilk denetimdir: izni eksik kişi müvekkil, evrak ya da kayıt durumunu yanıttan öğrenemez.
    await assertClientFinanceVisibleInTx(tx, tenantId, userId, { office: true });
    await assertAdvanceActor(tx, tenantId, userId);
    const createdAt = await lockCaseOwnership(tx, tenantId, caseId);
    if (!(await this.isClientless(tx, tenantId, caseId))) {
      throw new ConflictException({
        code: 'UNOWNED_EXPENSE_CLIENT_PRESENT', message: 'Dosyada müvekkil kayıtlı; gider o müvekkil adına olağan masraf yolundan yazılır. Sahibi bekleyen gider kaydedilmedi.',
      });
    }
    const amount = new Prisma.Decimal(dto.amount);
    if (amount.lte(0)) throw new BadRequestException({ code: 'UNOWNED_EXPENSE_AMOUNT_INVALID', message: 'Tutar sıfırdan büyük olmalıdır. Kayıt yapılmadı.' });
    const day = new Date(`${dto.expenseDate}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== dto.expenseDate || dto.expenseDate > istanbulToday()) {
      throw new BadRequestException({ code: 'UNOWNED_EXPENSE_DATE_INVALID', message: 'Gider tarihi geçerli bir gün olmalı ve bugünden ileri olmamalıdır. Kayıt yapılmadı.' });
    }
    const document = await requireAdvanceEvidence(tx, { tenantId, caseId, userId }, dto.documentRef);
    if (await tx.unownedExpense.findFirst({ where: { tenantId, caseId, documentRef: document.id, expenseDate: day, amount, currency: dto.currency }, select: { id: true } })) throw duplicate();
    const intent: UnownedExpenseIntent = {
      version: 'UNOWNED_EXPENSE_V1', caseId, amount: amount.toFixed(2), currency: dto.currency, expenseDate: dto.expenseDate, description: dto.description,
      reason: dto.reason, documentId: document.id, display: { documentTitle: document.title },
    };
    return { intent, createdAt };
  }

  /** Dosyada bugün bağlı müvekkil yok (ayrılmış müvekkil sayılmaz). */
  private async isClientless(db: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<boolean> {
    const found = await db.case.findFirst({ where: { id: caseId, tenantId }, select: { clientId: true, _count: { select: { caseClients: true } } } });
    if (!found) throw new NotFoundException('Dosya bulunamadı');
    return !found.clientId && found._count.caseClients === 0;
  }
}
