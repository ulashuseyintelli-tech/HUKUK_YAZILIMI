import { PersonAvailabilityService } from '../person-availability/person-availability.service';
import { isDirectOfficeApprover, readApprovalAvailability } from '../office-approval/office-approval-availability';
import { readApprovalCaseAccess } from '../office-approval/office-approval-case-scope';
import { isPayoutApprover } from '../office-approval/client-payout-approval.policy';
import { CaseViewScopeService } from '../case/case-view-scope.service';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { caseTaskEscalationStatus } from '../escalation/case-task-escalation-status';
import { isAwaitingReview } from '../task/task-review';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import { isStaffSecondFinanceApprover, STAFF_SECOND_APPROVER_ACTIONS } from '../work-scope-permission/second-finance-approver';
import { resolveWorkTaskScope } from './work-distribution';

type DigestTask = {
  taskId: string;
  taskUrl: string;
  unassigned: boolean;
  overdue: boolean;
  awaitingReview: boolean;
  reviewSubmittedAt: string | null;
  waitingMs: number | null;
};

@Injectable()
export class WorkManagementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cases: CaseViewScopeService,
    private readonly availability: PersonAvailabilityService,
    private readonly permissions: WorkScopePermissionService,
  ) {}

  /** Çağıran: WorkManagementController.getWorkManagement → GET /reports/work-management. */
  getWorkManagement(tenantId: string, actorId: string) {
    return this.prisma.$transaction(async db => {
      const { asOf, taskScope, role } = await resolveWorkTaskScope(db, this.permissions, tenantId, actorId);
      const open: Prisma.TaskWhereInput = {
        tenantId, status: { in: ['PENDING', 'IN_PROGRESS'] },
        OR: [{ caseId: null }, { case: { tenantId } }],
        AND: taskScope ? [taskScope] : undefined,
      };
      // Tek görüntüde tüm açık görevler. Başlık, açıklama, mali alan veya dosya nesnesi okunmaz.
      const rows = await db.task.findMany({
        where: open,
        select: { id: true, assigneeId: true, status: true, dueDate: true, reviewStatus: true, reviewSubmittedAt: true },
      });
      const people = await db.user.findMany({
        where: { tenantId, isActive: true, assignedTasks: { some: open } },
        select: { id: true, name: true, surname: true },
      });
      const byPerson = people.map(person => ({
        assigneeId: person.id, displayName: (person.name + ' ' + person.surname).trim(),
        openTasks: 0, overdueTasks: 0, awaitingReview: 0,
      })).sort((a, b) => a.displayName.localeCompare(b.displayName, 'tr') || a.assigneeId.localeCompare(b.assigneeId));
      const counts = new Map(byPerson.map(person => [person.assigneeId, person]));
      const withoutApprover = await this.missingApprovers(db, tenantId, actorId, asOf);
      // Atama havuzu üyeliğinden bağımsız olarak okuyucunun kartı geçerli olmalı.
      const reader = role !== 'VIEWER'
        ? (await this.availability.getAvailability(db, tenantId, [actorId], asOf)).get(actorId) : null;
      const canReadPools = reader?.eligible || reader?.reason === 'ON_LEAVE';
      const assigned = await this.poolAttributions(db, tenantId,
        canReadPools ? rows.filter(r => r.assigneeId).map(r => r.id) : [], role === 'ADMIN');
      const pools = new Map<string, { poolId: string; displayName: string; openTasks: number; overdueTasks: number; awaitingReview: number }>();
      const tasks: DigestTask[] = [];
      let overdueTasks = 0;
      let awaitingReview = 0;
      let unassignedTasks = 0;
      for (const row of rows) {
        const overdue = row.dueDate !== null && row.dueDate < asOf;
        const awaiting = isAwaitingReview(row);
        const { assigneeId } = row;
        const unassigned = assigneeId === null;
        if (overdue) overdueTasks++;
        if (awaiting) awaitingReview++;
        if (unassigned) unassignedTasks++;
        const count = unassigned ? undefined : counts.get(assigneeId);
        if (count) {
          count.openTasks++;
          if (overdue) count.overdueTasks++;
          if (awaiting) count.awaitingReview++;
        }
        const source = assigned.get(row.id);
        if (source) {
          const stat = pools.get(source.poolId) ?? { ...source, openTasks: 0, overdueTasks: 0, awaitingReview: 0 };
          stat.openTasks++;
          if (overdue) stat.overdueTasks++;
          if (awaiting) stat.awaitingReview++;
          pools.set(source.poolId, stat);
        }
        if (unassigned || overdue || awaiting) {
          const submitted = awaiting ? row.reviewSubmittedAt : null;
          tasks.push({
            taskId: row.id, taskUrl: '/tasks?taskId=' + encodeURIComponent(row.id),
            unassigned, overdue, awaitingReview: awaiting,
            reviewSubmittedAt: submitted?.toISOString() ?? null,
            waitingMs: submitted ? Math.max(0, asOf.getTime() - submitted.getTime()) : null,
          });
        }
      }
      // Tarihi bilinmeyen kontroller, tarihi bilinenlerden sonra ve diğer açık işlerden önce gelir.
      tasks.sort((a, b) => Number(b.awaitingReview) - Number(a.awaitingReview)
        || (b.waitingMs ?? -1) - (a.waitingMs ?? -1) || a.taskId.localeCompare(b.taskId));
      const byPool = [...pools.values()].sort((a, b) => a.displayName.localeCompare(b.displayName, 'tr') || a.poolId.localeCompare(b.poolId));
      return {
        data: { byPool: canReadPools ? byPool : null, withoutApprover, openTasks: rows.length, unassignedTasks, overdueTasks, awaitingReview, byPerson, tasks,
          ...(role === 'ADMIN' ? { escalationEngine: caseTaskEscalationStatus() } : {}) },
        meta: { asOf: asOf.toISOString(), taskScope: taskScope ? 'VISIBLE' : 'OFFICE' },
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  // İşlem başlangıcı kilit bekleme sırasını göstermez. Atama sırasında görev kilidi
  // altında kaydedilen olay sayısını karşılaştır. Aynı kişiye elle dönüş de bağı keser.
  private async poolAttributions(db: Prisma.TransactionClient, tenantId: string, taskIds: string[], admin: boolean) {
    const rows = new Map<string, { poolId: string; displayName: string }>();
    if (!taskIds.length) return rows;
    const assigned = await db.$queryRaw<{ taskId: string; poolId: string; displayName: string }[]>`
      SELECT t.id AS "taskId", p.id AS "poolId", p.name AS "displayName"
      FROM "Task" t
      JOIN "User" u ON u."tenantId" = t."tenantId" AND u.id = t."assigneeId"
      JOIN "AuditLog" a ON a."tenantId" = t."tenantId" AND a."entityType" = 'ASSIGNMENT_POOL'
        AND a.action = 'TASK_POOL_ASSIGNED' AND a.metadata->>'operation' = 'ASSIGN'
        AND a.metadata->'result'->>'taskId' = t.id AND a.metadata->'result'->>'assigneeId' = u.id
        AND a.metadata->'result'->>'poolId' = a."entityId"
      JOIN "AssignmentPool" p ON p."tenantId" = t."tenantId" AND p.id = a."entityId"
      WHERE t."tenantId" = ${tenantId} AND t.id = ANY(${taskIds}::text[]) AND (p."isActive" OR ${admin})
        AND a.metadata->'assignmentEventCount' = (
          SELECT to_jsonb(count(*)) FROM "TaskHistoryEvent" h
          WHERE h."tenantId" = t."tenantId" AND h."taskId" = t.id AND h."eventType" = 'ASSIGNEE_CHANGED'
          HAVING count(*) > 0
        )`;
    for (const { taskId, ...pool } of assigned) rows.set(taskId, pool);
    return rows;
  }

  // Yalnız görünür talepler. Bir devirle erişilen talepte zaten en az bir
  // bağımsız onaycı vardır. Kutuya genel erişim yalnız doğrudan yetkiden gelir.
  private async missingApprovers(db: Prisma.TransactionClient, tenantId: string, actor: string, asOf: Date) {
    const account = await db.user.findFirst({
      where: { id: actor, tenantId, isActive: true },
      select: { tenantId: true, isActive: true, staffMember: { select: { id: true } },
        lawyer: { select: { lawyerRank: true, canApproveOfficeActions: true, tenantId: true, isActive: true } } },
    });
    const lawyer = account?.lawyer;
    const linked = lawyer?.tenantId === tenantId && lawyer.isActive;
    const direct = linked && isDirectOfficeApprover(account, tenantId);
    const payout = linked && isPayoutApprover(account, tenantId);
    const visible: Prisma.OfficeApprovalRequestWhereInput[] = [{ requesterUserId: actor }];
    if (direct) visible.push({ actionCode: { not: ActionCode.CLIENT_PAYOUT_POST } });
    if (payout) visible.push({ actionCode: ActionCode.CLIENT_PAYOUT_POST });
    // S2: ikinci mali yetkili personel, onay kutusunda gördüğü para işlemlerini burada da görür.
    const staffApprover = !direct && !payout && await isStaffSecondFinanceApprover(db, tenantId, actor);
    if (staffApprover) visible.push({ actionCode: { in: [...STAFF_SECOND_APPROVER_ACTIONS] } });
    const pending = await db.officeApprovalRequest.findMany({
      where: { tenantId, status: 'PENDING_APPROVAL', AND: [
        { OR: visible }, { OR: [{ expiresAt: null }, { expiresAt: { gt: asOf } }] },
      ] },
      select: { id: true, tenantId: true, requesterUserId: true, actionCode: true, targetType: true,
        targetRef: true, createdAt: true, payloadHash: true, savedIntent: true, expiresAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const counts = await readApprovalAvailability(db, pending, actor, this.cases);
    // Sayısı bilinmese de (null) `blockedReason` taşıyan talebi şu an hiç kimse karara bağlayamaz; o da listelenir.
    const stuck = (id: string) => counts.get(id)?.independentApproverCount === 0 || !!counts.get(id)?.blockedReason;
    // Soru 17 (B): başkasının mali talebi, mali izni olmayan kişiye varlığıyla da gösterilmez (onay kutusuyla aynı kural).
    const access = await readApprovalCaseAccess(db, tenantId, pending, undefined);
    const hidden = new Set<string>();
    for (const row of pending) if (row.requesterUserId !== actor && await access.isFinanceHidden(actor, row.id)) hidden.add(row.id);
    const requests = pending.filter(row => stuck(row.id) && !hidden.has(row.id))
      .map(({ id, createdAt, actionCode }) => ({ id, actionCode, createdAt: createdAt.toISOString() }));
    return { count: requests.length, scope: direct || payout || staffApprover ? 'OWN_AND_INBOX' : 'OWN', requests };
  }
}
