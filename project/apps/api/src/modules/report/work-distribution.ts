import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CASE_VIEW_ALL_KEY, caseViewWhereFor } from '../case/case-view-scope';
import { formatLawyer, formatStaff } from '../case/responsible-candidates.service';
import { TASK_REVIEW_STATUS } from '../task/task-review';
import { TASK_VIEW_ALL_KEY, isTaskViewScopeEnabled, taskViewWhereFor } from '../task/task-view-scope';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';

type OwnerType = 'LAWYER' | 'STAFF' | 'LEGACY_USER';
type Filters = { personelId?: string; startDate?: string; endDate?: string };
type CaseCounts = { totalCases: number; activeCases: number; closedCases: number };

/** Çağıranlar: readWorkDistribution, WorkManagementService.getWorkManagement. */
export async function resolveWorkTaskScope(
  db: Prisma.TransactionClient,
  permissions: WorkScopePermissionService,
  tenantId: string,
  actorId: string,
) {
  if (!actorId || !tenantId) throw new ForbiddenException('Yetkiniz yok');
  const asOf = new Date();
  const actor = await db.user.findFirst({ where: { tenantId, id: actorId, isActive: true }, select: { role: true } });
  if (!actor) throw new ForbiddenException('Yetkiniz yok');
  const grant = await permissions.resolve(db, tenantId, actorId, TASK_VIEW_ALL_KEY, asOf);
  if (actor.role !== 'ADMIN' && grant !== 'ALLOW') throw new ForbiddenException('Yetkiniz yok');

  // ADMIN raporu açar, görev listesindeki nesne sınırını aşamaz. DENY genişleme sağlamaz.
  const taskScope = isTaskViewScopeEnabled() || grant === 'DENY' ? taskViewWhereFor(grant, tenantId, actorId) : null;
  return { asOf, taskScope, role: actor.role };
}

/** ReportService.getPersonelReport ve getLawyerWorkload aynı anlık görüntüyü ve izinleri kullanır. */
export async function readWorkDistribution(
  db: Prisma.TransactionClient,
  permissions: WorkScopePermissionService,
  tenantId: string,
  actorId: string,
  filters: Filters = {},
) {
  const { asOf, taskScope } = await resolveWorkTaskScope(db, permissions, tenantId, actorId);
  const caseGrant = await permissions.resolve(db, tenantId, actorId, CASE_VIEW_ALL_KEY, asOf);
  const caseScope = caseViewWhereFor(caseGrant, tenantId, actorId);
  const { startDate, endDate } = filters;
  const createdAt = startDate || endDate
    ? { gte: startDate ? new Date(startDate) : undefined, lte: endDate ? new Date(endDate) : undefined }
    : undefined;
  const open: Prisma.TaskWhereInput = {
    tenantId, createdAt, status: { in: ['PENDING', 'IN_PROGRESS'] },
    OR: [{ caseId: null }, { case: { tenantId } }],
    AND: taskScope ? [taskScope] : undefined,
  };
  const countByAssignee = async (extra: Prisma.TaskWhereInput) => {
    const groups = await db.task.groupBy({
      by: ['assigneeId'], where: { ...open, ...extra }, _count: { _all: true },
    });
    return new Map(groups.map(group => [group.assigneeId, group._count._all]));
  };
  const openTasks = await countByAssignee({});
  const overdue = await countByAssignee({ dueDate: { lt: asOf } });
  const awaiting = await countByAssignee({ status: 'IN_PROGRESS', reviewStatus: TASK_REVIEW_STATUS.AWAITING });

  // M2-G5b: gerçek sahip varsa eski User sütunundan aynı dosya tekrar sayılmaz.
  const groups = await db.case.groupBy({
    by: ['responsibleLawyerId', 'responsibleStaffId', 'sorumluPersonelId', 'caseStatus'],
    where: { tenantId, createdAt, ...caseScope }, _count: { _all: true },
  });
  const cases = new Map<string, CaseCounts>();
  for (const group of groups) {
    const add = (type: OwnerType, id: string) => {
      const key = type + ':' + id;
      const row = cases.get(key) ?? { totalCases: 0, activeCases: 0, closedCases: 0 };
      row.totalCases += group._count._all;
      if (['DERDEST', 'ISLEMDE', 'DERKENAR'].includes(group.caseStatus)) row.activeCases += group._count._all;
      if (['HITAM', 'INFAZ'].includes(group.caseStatus)) row.closedCases += group._count._all;
      cases.set(key, row);
    };
    if (group.responsibleLawyerId) add('LAWYER', group.responsibleLawyerId);
    if (group.responsibleStaffId) add('STAFF', group.responsibleStaffId);
    if (!group.responsibleLawyerId && !group.responsibleStaffId && group.sorumluPersonelId) {
      add('LEGACY_USER', group.sorumluPersonelId);
    }
  }
  const where = { tenantId, isActive: true };
  const lawyers = await db.lawyer.findMany({
    where, select: { id: true, userId: true, name: true, surname: true, title: true, lawyerRank: true },
  });
  const staff = await db.staffMember.findMany({
    where, select: { id: true, userId: true, firstName: true, lastName: true, staffType: true },
  });
  const users = await db.user.findMany({ where, select: { id: true, name: true, surname: true } });
  if (filters.personelId && ![...lawyers, ...staff, ...users].some(person => person.id === filters.personelId)) {
    throw new NotFoundException('Kişi bulunamadı');
  }
  const accounts = new Set(users.map(u => u.id));
  // Tek hesabı iki karta veya aynı anda bir de legacy satırına yazma. Belirsiz bağda tahmin etme.
  // Çakışan kartlarda görev yalnız doğrudan atandığı User hesabında kalır.
  const bindings = new Map<string, string | null>();
  for (const card of [...lawyers, ...staff]) {
    if (card.userId && accounts.has(card.userId)) {
      bindings.set(card.userId, bindings.has(card.userId) ? null : card.id);
    }
  }
  const counts = (ownerType: OwnerType, ownerId: string, account: string | null) => {
    const linked = account && accounts.has(account) &&
      (ownerType === 'LEGACY_USER' ? !bindings.get(account) : bindings.get(account) === ownerId);
    const visible = cases.get(ownerType + ':' + ownerId);
    const missing = caseScope ? null : 0;
    return {
      totalCases: visible?.totalCases ?? missing,
      activeCases: visible?.activeCases ?? missing,
      closedCases: visible?.closedCases ?? missing,
      openTasks: linked ? openTasks.get(account) ?? 0 : null,
      overdueTasks: linked ? overdue.get(account) ?? 0 : null,
      awaitingReview: linked ? awaiting.get(account) ?? 0 : null,
    };
  };
  const row = (ownerType: OwnerType, ownerId: string, account: string | null, personel: string, sortName: string) =>
    ({ ownerType, ownerId, personelId: ownerId, personel, sortName, ...counts(ownerType, ownerId, account) });
  const people = [
    ...lawyers.map(l => row('LAWYER', l.id, l.userId, formatLawyer(l).displayName, l.name + ' ' + l.surname)),
    ...staff.map(s => row('STAFF', s.id, s.userId, formatStaff(s).displayName, s.firstName + ' ' + s.lastName)),
    ...users.map(u => row('LEGACY_USER', u.id, u.id, (u.name + ' ' + u.surname).trim(), u.name + ' ' + u.surname)),
  ].filter(r => (!filters.personelId || filters.personelId === r.ownerId) && (r.totalCases || r.openTasks))
    .sort((a, b) => a.sortName.localeCompare(b.sortName, 'tr') || a.ownerId.localeCompare(b.ownerId))
    .map(({ sortName, ...r }) => r);
  const workload = lawyers.map(({ id, name, surname, userId }) => {
    const { activeCases, openTasks, overdueTasks, awaitingReview } = counts('LAWYER', id, userId);
    return { id, name, surname, activeCases, openTasks, overdueTasks, awaitingReview };
  }).sort((a, b) => a.name.localeCompare(b.name, 'tr') || a.surname.localeCompare(b.surname, 'tr') || a.id.localeCompare(b.id));
  return {
    people, workload,
    meta: {
      asOf: asOf.toISOString(),
      taskScope: taskScope ? 'VISIBLE' : 'OFFICE',
      caseScope: caseScope ? 'VISIBLE' : 'OFFICE',
      unassignedTasks: openTasks.get(null) ?? 0,
    },
  };
}
