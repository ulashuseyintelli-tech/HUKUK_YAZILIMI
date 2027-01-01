import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { assertClientObjectScope } from '../client/client-object-scope';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { lockExpenseRequest } from '../expense-request/expense-request-lock';
import { capacityFromUser, isOfficeAdminCapacity } from '../policy-engine/effective-permission-mapping';
import {
  EXPENSE_SEND_ACTION, EXPENSE_SEND_CLOSED, expenseSendNotificationKey, expenseSendPurpose, legacyExpenseSendNotificationKey, type ExpenseSendPurpose,
} from './expense-send-approval.service';

/**
 * Sonucu yazılmamış gönderim bu süre dolmadan kapatılmaz: sağlayıcı çağrısı sürüyor ve birazdan kabul edilecek olabilir.
 * Mali bildirimdeki (F09 K1) süreyle aynıdır; e-posta istemcisinin en uzun beklemesinin üstündedir.
 */
export const EXPENSE_SEND_IN_PROGRESS_WINDOW_MS = 15 * 60 * 1000;

const CLOSE_DENIED = {
  code: 'EXPENSE_SEND_CLOSE_DENIED',
  message: 'Gönderim kapatılmadı. Sonucu belirsiz gönderimi yalnız büro ortağı ya da yöneticisi kapatabilir. İşlemi bir ortaktan ya da yöneticiden isteyin.',
};
const CHANGED = { code: 'EXPENSE_SEND_CHANGED', message: 'Gönderim kapatılmadı. Gönderimin durumu bu sırada değişti; sayfayı yenileyip yeniden bakın.' };

/** `AVAILABLE`: sonucu belirsiz, kapatılabilir. Kapatılan gönderim de belirsizdir: e-posta müvekkile ulaşmış olabilir. */
type UncertainState = 'AVAILABLE' | 'SEND_IN_PROGRESS' | 'CLOSED';

export interface ExpenseSendClosureItem {
  notificationId: string;
  purpose: ExpenseSendPurpose;
  state: UncertainState;
  /** Denemenin son izi. */
  attemptedAt: Date;
  /** Yalnız `SEND_IN_PROGRESS`: kapatılabileceği an. */
  availableAt?: Date;
  /** Yalnız `CLOSED`. */
  closedAt?: Date;
  reason?: string;
}

export interface ExpenseSendClosureView {
  /** Kullanıcı kapatmaya yetkili mi (büro ortağı ya da yöneticisi). */
  canClose: boolean;
  /** Talebin sonucu belirsiz kalmış gönderimleri; gönderildiği ya da gönderilmediği kesin olanlar listelenmez. */
  sends: ExpenseSendClosureItem[];
}

type Send = Omit<ExpenseSendClosureItem, 'state'> & {
  state: UncertainState | 'PROVIDER_ACCEPTED' | 'NOT_SENT';
  approvalRequestId: string | null;
};

/**
 * F07 K2 — sonucu belirsiz masraf gönderiminin gerekçeyle kapatılması. Kapatma hiçbir şey göndermez ve "gönderilmedi" demez:
 * bildirim satırı, eski denetim kayıtları ve iç onayın kararı değişmez; yalnız onayın yürütmesi sona erer (`STALE`) ve tek yeni
 * denetim kaydı yazılır. Aynı içerik ancak yeni iç onayla yeniden gönderilir (ExpenseSendApprovalService.prepare).
 */
@Injectable()
export class ExpenseSendClosureService {
  constructor(private readonly prisma: PrismaService) {}

  /** Caller: ExpenseSendClosureController.view → GET /expense-requests/:id/send-closure */
  async view(tenantId: string, actorUserId: string, id: string): Promise<ExpenseSendClosureView> {
    await this.assertInScope(this.prisma, tenantId, actorUserId, id);
    return this.present(this.prisma, tenantId, id, await this.mayClose(this.prisma, tenantId, actorUserId));
  }

  /** Caller: ExpenseSendClosureController.close → POST /expense-requests/:id/close-send */
  async close(tenantId: string, actorUserId: string, id: string, command: { notificationId: string; reason: string }): Promise<ExpenseSendClosureView> {
    return this.prisma.$transaction(async tx => {
      await lockExpenseRequest(tx, tenantId, id);
      await this.assertInScope(tx, tenantId, actorUserId, id);
      if (!(await this.mayClose(tx, tenantId, actorUserId))) throw new ForbiddenException(CLOSE_DENIED);
      // Kabulü yazan gönderim süreci talep kilidini almaz: yarış bu satırın kilidinde çözülür, önce yazılan kabul görülür.
      await tx.$queryRaw`SELECT "id" FROM "ClientNotification" WHERE "id" = ${command.notificationId} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const send = (await this.loadSends(tx, tenantId, id)).find(row => row.notificationId === command.notificationId);
      if (!send) throw new NotFoundException('Gönderim kaydı bulunamadı');
      this.assertClosable(send);
      if (send.approvalRequestId) {
        const ended = await tx.officeApprovalRequest.updateMany({
          where: { id: send.approvalRequestId, tenantId, status: 'APPROVED', executionStatus: { in: ['RUNNING', 'NOT_RUN', 'FAILED'] } },
          data: { executionStatus: 'STALE' },
        });
        if (ended.count !== 1) throw new ConflictException(CHANGED);
      }
      await tx.expenseAuditLog.create({ data: {
        expenseRequestId: id, userId: actorUserId, action: EXPENSE_SEND_CLOSED,
        details: {
          notificationId: send.notificationId, approvalRequestId: send.approvalRequestId, purpose: send.purpose,
          attemptedAt: send.attemptedAt.toISOString(), reason: command.reason.trim(), mayHaveReachedClient: true,
        },
      } });
      return this.present(tx, tenantId, id, true);
    });
  }

  private assertClosable(send: Send): void {
    switch (send.state) {
      case 'AVAILABLE': return;
      case 'PROVIDER_ACCEPTED': throw new ConflictException({
        code: 'EXPENSE_SEND_PROVIDER_ACCEPTED',
        message: 'Gönderim kapatılmadı. E-posta sunucusu bu e-postayı kabul etmiş; e-posta gönderilmiş sayılır.',
      });
      case 'NOT_SENT': throw new ConflictException({
        code: 'EXPENSE_SEND_NOT_UNCERTAIN',
        message: 'Gönderim kapatılmadı. Bu e-postanın gönderilmediği kesin; kapatmaya gerek yok, yeniden gönderebilirsiniz.',
      });
      case 'CLOSED': throw new ConflictException({
        code: 'EXPENSE_SEND_ALREADY_CLOSED', message: 'Bu gönderim daha önce kapatılmış. Sayfayı yenileyin.',
      });
      case 'SEND_IN_PROGRESS': {
        const when = send.availableAt!.toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', dateStyle: 'short', timeStyle: 'short' });
        throw new ConflictException({
          code: 'EXPENSE_SEND_IN_PROGRESS', availableAt: send.availableAt!.toISOString(),
          message: `Gönderim kapatılmadı. E-posta hâlâ gönderiliyor olabilir; sonucu yazılmazsa ${when} sonrasında kapatılabilir.`,
        });
      }
    }
  }

  /** Dosyaya bağlı olmayan kullanıcı, müvekkil kartını göremeyen kişi (görüntüleyici) ve başka büro, var olmayan taleple aynı yanıtı alır. */
  private async assertInScope(db: Prisma.TransactionClient, tenantId: string, actorUserId: string, id: string): Promise<void> {
    const request = await db.expenseRequest.findFirst({ where: { id, tenantId }, select: { clientId: true, caseId: true } });
    const missing = () => new NotFoundException('Masraf talebi bulunamadı');
    if (!request) throw missing();
    await assertClientObjectScope(db, tenantId, actorUserId, request.clientId, request.caseId).catch((error: unknown) => {
      throw error instanceof NotFoundException || error instanceof ForbiddenException ? missing() : error;
    });
    // Soru 17 (B): gönderimin varlığı da müvekkilin mali bilgisidir.
    if (await isClientFinanceHidden(db, tenantId, actorUserId, { clientIds: [request.clientId] })) throw missing();
  }

  private async mayClose(db: Prisma.TransactionClient, tenantId: string, actorUserId: string): Promise<boolean> {
    const actor = await db.user.findFirst({
      where: { id: actorUserId, tenantId, isActive: true, role: { in: ['USER', 'ADMIN'] } }, include: { lawyer: true, staffMember: true },
    });
    const profile = actor?.lawyer ?? actor?.staffMember;
    return !!actor && !!profile && profile.tenantId === tenantId && profile.isActive && isOfficeAdminCapacity(capacityFromUser(actor));
  }

  private async present(db: Prisma.TransactionClient, tenantId: string, id: string, canClose: boolean): Promise<ExpenseSendClosureView> {
    const sends = (await this.loadSends(db, tenantId, id)).flatMap(({ approvalRequestId: _approval, state, ...send }) =>
      state === 'PROVIDER_ACCEPTED' || state === 'NOT_SENT' ? [] : [{ ...send, state }]);
    return { canClose, sends };
  }

  /** Talebin onaylı gönderimleri ile iç onaydan önceki ilk gönderimi; her birinin durumu kalıcı kayıtlardan okunur. */
  private async loadSends(db: Prisma.TransactionClient, tenantId: string, id: string): Promise<Send[]> {
    const approvals = await db.officeApprovalRequest.findMany({
      where: { tenantId, actionCode: EXPENSE_SEND_ACTION, targetType: 'ExpenseRequest', targetRef: id, status: 'APPROVED' },
      select: { id: true, savedIntent: true, executionStatus: true, runningStartedAt: true },
    });
    const approvalOf = new Map(approvals.map(row => [expenseSendNotificationKey(id, row), row]));
    const [notifications, trail] = await Promise.all([
      db.clientNotification.findMany({
        where: { tenantId, dedupeKey: { in: [...approvalOf.keys(), legacyExpenseSendNotificationKey(id)] } },
        orderBy: { createdAt: 'asc' }, select: { id: true, dedupeKey: true, status: true, updatedAt: true },
      }),
      db.expenseAuditLog.findMany({
        where: { expenseRequestId: id, action: { in: [EXPENSE_SEND_CLOSED, 'EMAIL_SENT', 'REMINDER_SENT'] } },
        select: { action: true, details: true, createdAt: true },
      }),
    ]);
    return notifications.map(({ id: notificationId, dedupeKey, status, updatedAt }) => {
      const approval = approvalOf.get(dedupeKey ?? '');
      const traces = trail.filter(row => (row.details as { notificationId?: unknown } | null)?.notificationId === notificationId);
      const closure = traces.find(row => row.action === EXPENSE_SEND_CLOSED);
      const attemptedAt = new Date(Math.max(updatedAt.getTime(), approval?.runningStartedAt?.getTime() ?? 0));
      const availableAt = new Date(attemptedAt.getTime() + EXPENSE_SEND_IN_PROGRESS_WINDOW_MS);
      const send = { notificationId, purpose: expenseSendPurpose(approval?.savedIntent), attemptedAt, approvalRequestId: approval?.id ?? null };
      // Kabulün tek bir izi bile yeter.
      if (status === 'SENT' || approval?.executionStatus === 'SUCCEEDED' || traces.some(row => row !== closure)) return { ...send, state: 'PROVIDER_ACCEPTED' };
      if (status !== 'PENDING') return { ...send, state: 'NOT_SENT' };
      if (closure) return { ...send, state: 'CLOSED', closedAt: closure.createdAt, reason: String((closure.details as { reason?: unknown }).reason) };
      return availableAt > new Date() ? { ...send, state: 'SEND_IN_PROGRESS', availableAt } : { ...send, state: 'AVAILABLE' };
    });
  }
}
