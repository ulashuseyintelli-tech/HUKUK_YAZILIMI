import { z } from 'zod/v3';
import { api } from './api';

const count = z.number().int().nonnegative();
const scope = z.enum(['OFFICE', 'VISIBLE']);
const report = z.object({
  success: z.literal(true),
  meta: z.object({
    asOf: z.string().datetime({ offset: true }),
    taskScope: scope,
    caseScope: scope,
    unassignedTasks: count,
  }),
});

// Bağ veya görünürlük eksikse ölçü null kalır. Sıfır yalnız doğrulanmış sayımdır.
const measures = z.object({
  openTasks: count.nullable(),
  overdueTasks: count.nullable(),
  awaitingReview: count.nullable(),
  activeCases: count.nullable(),
});

const personelReport = report.extend({
  data: z.array(measures.extend({
    personel: z.string(),
    personelId: z.string(),
    ownerId: z.string().optional(),
    ownerType: z.enum(['LAWYER', 'STAFF', 'LEGACY_USER']).optional(),
    totalCases: count.nullable(),
    closedCases: count.nullable(),
  })),
});

const lawyerWorkload = report.extend({
  data: z.array(measures.extend({ id: z.string(), name: z.string(), surname: z.string() })),
});

export type PersonelReportResponse = z.infer<typeof personelReport>;
export type WorkloadMeta = z.infer<typeof report>['meta'];

export async function getPersonelWorkload() {
  return personelReport.parse(await api.getPersonelReport());
}

export async function getLawyerWorkload() {
  const res = await api.get<unknown>('/reports/lawyer-workload');
  return lawyerWorkload.parse(res.data);
}
const delegationPath = '/approval-delegations';
const delegationId = z.string().trim().min(1);
const delegationAction = z.enum(['CHANGE_STATUS', 'EXPENSE_REQUEST_SEND']);
const instant = z.string().datetime({ offset: true });
const delegationCandidate = z.object({
  userId: delegationId, name: z.string(), surname: z.string(),
});
const delegation = z.object({
  id: delegationId,
  delegatorUserId: delegationId,
  delegateUserId: delegationId,
  delegatorName: z.string().nullish(),
  delegateName: z.string().nullish(),
  actionCodes: z.array(delegationAction).min(1).max(2).refine(codes => new Set(codes).size === codes.length),
  startsAt: instant,
  endsAt: instant,
  createdAt: instant,
  revokedAt: instant.nullable(),
  status: z.enum(['ACTIVE', 'SCHEDULED', 'EXPIRED', 'REVOKED', 'INVALID']),
}).refine(row => row.delegatorUserId !== row.delegateUserId && Date.parse(row.startsAt) < Date.parse(row.endsAt)
  && (row.status === 'REVOKED') === (row.revokedAt !== null));

const delegationResult = z.object({ success: z.literal(true), data: delegation });
const delegationList = delegationResult.extend({ data: z.array(delegation) });
const delegationCandidates = delegationResult.extend({ data: z.array(delegationCandidate) });

export type ApprovalDelegation = z.infer<typeof delegation>;
export type DelegationCandidate = z.infer<typeof delegationCandidate>;
export type CreateDelegation = Pick<ApprovalDelegation, 'delegateUserId' | 'actionCodes' | 'startsAt' | 'endsAt'>;

export async function getApprovalDelegations(actorId: string) {
  const response = await api.get<unknown>(delegationPath);
  const rows = delegationList.parse(response.data).data;
  if (rows.some(row => row.delegatorUserId !== actorId && row.delegateUserId !== actorId)) {
    throw new Error('Devir kapsamı doğrulanamadı.');
  }
  return rows;
}

export async function getDelegationCandidates() {
  const response = await api.get<unknown>(delegationPath + '/candidates');
  return delegationCandidates.parse(response.data).data;
}

export async function createApprovalDelegation(input: CreateDelegation) {
  const response = await api.post<unknown>(delegationPath, input);
  return delegationResult.parse(response.data).data;
}

export async function revokeApprovalDelegation(id: string) {
  const response = await api.post<unknown>(delegationPath + '/' + encodeURIComponent(id) + '/revoke', {});
  return delegationResult.parse(response.data).data;
}

const poolPath = '/assignment-pools';
const poolId = z.string().min(1);
const poolOption = z.object({ id: poolId, name: z.string().trim().min(1) });
const assignmentPool = poolOption.extend({
  memberUserIds: z.array(poolId).max(200).refine(ids => new Set(ids).size === ids.length),
  isActive: z.boolean(),
  version: z.number().int().positive(),
});
const editablePool = assignmentPool.extend({
  selectionRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
const poolCandidate = z.object({ userId: poolId, displayName: z.string().trim().min(1) });
const assignment = z.object({ taskId: poolId, poolId, assigneeId: poolId });
const poolEnvelope = z.object({ success: z.literal(true), data: z.unknown() });

export type AssignmentPool = z.infer<typeof editablePool>;
export type PoolOption = z.infer<typeof poolOption>;
export type PoolCandidate = z.infer<typeof poolCandidate>;
export type PoolIntent =
  | { operation: 'CREATE'; input: Pick<AssignmentPool, 'name' | 'memberUserIds'> }
  | { operation: 'UPDATE'; poolId: string; input: Omit<AssignmentPool, 'id'> }
  | { operation: 'ASSIGN'; taskId: string; input: { poolId: string } };
export type PoolCommand = PoolIntent & { idempotencyKey: string };
export type PoolOutcome =
  | { state: 'confirmed' }
  | { state: 'rejected'; message: string }
  | { state: 'pending'; message: string; canRetry: boolean };

export async function getAssignmentPools(admin: boolean): Promise<(PoolOption | AssignmentPool)[]> {
  const response = await api.get<unknown>(poolPath);
  const data = poolEnvelope.parse(response.data).data;
  if (admin) return z.array(editablePool).parse(data);
  return z.array(poolOption.extend({ isActive: z.boolean().optional() })).parse(data)
    .filter(row => row.isActive !== false).map(({ id, name }) => ({ id, name }));
}

export async function getPoolCandidates() {
  const response = await api.get<unknown>(poolPath + '/candidates');
  return z.array(poolCandidate).parse(poolEnvelope.parse(response.data).data);
}

// Aynı anahtar tek başına yeterli değildir. İşlem türü, hedef ve sıralı içerik birlikte doğrulanır.
function matchesPoolResult(command: PoolCommand, raw: unknown) {
  if (command.operation === 'ASSIGN') {
    const result = assignment.parse(raw);
    return result.taskId === command.taskId && result.poolId === command.input.poolId;
  }
  const pool = assignmentPool.parse(raw);
  return pool.name === command.input.name && pool.memberUserIds.length === command.input.memberUserIds.length
    && pool.memberUserIds.every((id, i) => id === command.input.memberUserIds[i])
    && (command.operation === 'CREATE' ? pool.version === 1 && pool.isActive
      : pool.id === command.poolId && pool.version === command.input.version + 1 && pool.isActive === command.input.isActive);
}

async function readPoolOperation(command: PoolCommand): Promise<PoolOutcome> {
  try {
    const res = await api.get<unknown>(poolPath + '/operations/' + encodeURIComponent(command.idempotencyKey));
    const receipt = z.object({ operation: z.string(), result: z.unknown() }).parse(poolEnvelope.parse(res.data).data);
    if (receipt.operation === command.operation && matchesPoolResult(command, receipt.result)) return { state: 'confirmed' };
    return { state: 'pending', canRetry: false, message: 'İşlem kaydı bu istekle eşleşmiyor.' };
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status === 404) {
      return { state: 'pending', canRetry: true, message: 'İşlem kaydı henüz bulunamadı. Sonuç belirsiz.' };
    }
    return { state: 'pending', canRetry: false, message: status === 403
      ? 'İşlem sonucunu görme yetkiniz yok.' : 'İşlem sonucu doğrulanamadı.' };
  }
}

export async function submitPoolOperation(
  command: PoolCommand, mode: 'submit' | 'check' | 'retry', isCurrent: () => boolean,
): Promise<PoolOutcome> {
  if (mode !== 'submit') {
    const check = await readPoolOperation(command);
    if (!isCurrent() || mode === 'check' || check.state !== 'pending' || !check.canRetry) return check;
  }
  const body = { ...command.input, idempotencyKey: command.idempotencyKey };
  try {
    const response = command.operation === 'CREATE'
      ? await api.post<unknown>(poolPath, body)
      : command.operation === 'UPDATE'
        ? await api.put<unknown>(poolPath + '/' + encodeURIComponent(command.poolId), body)
        : await api.post<unknown>('/tasks/' + encodeURIComponent(command.taskId) + '/assign-from-pool', body);
    if (matchesPoolResult(command, poolEnvelope.parse(response.data).data)) return { state: 'confirmed' };
  } catch (error) {
    const failure = error as { status?: number; body?: { code?: string } };
    if (failure?.status === 409) {
      return { state: 'rejected', message: failure.body?.code === 'NO_ELIGIBLE_MEMBER'
        ? 'Uygun üye yok. Görev atanmadı.' : 'İşlem çakıştı. Listeyi yenileyin ve seçiminizi kontrol edin.' };
    }
    if (failure?.status === 403 || failure?.status === 401) {
      return { state: 'rejected', message: 'Bu işlem için yetkiniz yok.' };
    }
    if ([400, 404, 422].includes(failure?.status ?? 0)) {
      return { state: 'rejected', message: 'İşlem reddedildi. Listeyi yenileyin ve seçiminizi kontrol edin.' };
    }
  }
  // Ağ hatası, 5xx veya beklenmeyen başarılı yanıt yazımın gerçekleşmediğini kanıtlamaz.
  if (!isCurrent()) return { state: 'pending', canRetry: false, message: 'İşlem kapsamı değişti.' };
  return readPoolOperation(command);
}

const taskLinkId = z.string().regex(/^[A-Za-z0-9_:-]+$/);
const distribution = z.object({
  displayName: z.string(), openTasks: count, overdueTasks: count, awaitingReview: count,
});
const management = z.object({
  success: z.literal(true),
  meta: report.shape.meta.pick({ asOf: true, taskScope: true }),
  data: z.object({
    openTasks: count, unassignedTasks: count, overdueTasks: count, awaitingReview: count,
    byPerson: z.array(distribution.extend({ assigneeId: z.string() })),
    byPool: z.array(distribution.extend({ poolId: z.string() })).nullable(),
    withoutApprover: z.object({
      count,
      scope: z.enum(['OWN', 'OWN_AND_INBOX']),
      requests: z.array(z.object({
        id: taskLinkId, actionCode: z.string().min(1), createdAt: z.string().datetime({ offset: true }),
      })),
    }).refine(group => group.count === group.requests.length).nullable(),
    tasks: z.array(z.object({
      taskId: taskLinkId, taskUrl: z.string(), unassigned: z.boolean(), overdue: z.boolean(),
      awaitingReview: z.boolean(), reviewSubmittedAt: z.string().datetime({ offset: true }).nullable(),
      waitingMs: count.nullable(),
    }).refine(task => task.taskUrl === '/tasks?taskId=' + encodeURIComponent(task.taskId))),
    // Yalnız yöneticiye gelir (owner kararı 2-A). `lastRunAt: null`: sunucu süreci başladığından beri biten tur yok.
    escalationEngine: z.object({
      enabled: z.boolean(), lastRunAt: z.string().datetime({ offset: true }).nullable(), lastRunFailed: z.boolean(),
    }).optional(),
  }),
});

export async function getWorkManagement() {
  const res = await api.get<unknown>('/reports/work-management');
  return management.parse(res.data);
}

// Tek görev ucu doğrudan görev döndürür. İlişkiler ve serbest açıklama bu görünümün parçası değildir.
const linkedTask = z.object({
  id: taskLinkId, tenantId: z.string().min(1), title: z.string(),
  status: z.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']),
  dueDate: z.string().datetime({ offset: true }).nullable(),
  reviewStatus: z.string().nullable(),
  scopeRestricted: z.boolean().optional(),
  caseId: z.string().nullish(), case: z.object({ id: z.string() }).nullish(),
  clientId: z.string().nullish(), debtorId: z.string().nullish(), addressId: z.string().nullish(),
  dedupeKey: z.string().nullish(), taskSubType: z.string().nullish(),
  serviceDateWarnings: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  noticeTaskNote: z.string().optional(),
});

export function isLinkedTaskId(value: string) {
  return taskLinkId.safeParse(value).success;
}

export async function getLinkedTask(taskId: string, tenantId: string) {
  const response = await api.get<unknown>('/tasks/' + encodeURIComponent(taskLinkId.parse(taskId)));
  const row = linkedTask.parse(response.data);
  if (row.id !== taskId || row.tenantId !== tenantId) throw new Error('Görev kapsamı doğrulanamadı.');
  // Eski sunucularda scopeRestricted yok. Başlığın saklı kayda ait metin taşıyabildiği satırlarda nötr kal.
  const restricted = row.scopeRestricted || (row.caseId && row.case?.id !== row.caseId)
    || (row.scopeRestricted === undefined && (row.clientId || row.debtorId || row.addressId || row.dedupeKey || row.taskSubType));
  const { status, priority, dueDate, reviewStatus, serviceDateWarnings, noticeTaskNote } = row;
  return { title: restricted ? 'Kapsamı sınırlı görev' : row.title, status, priority, dueDate, reviewStatus, ...(!restricted && serviceDateWarnings && { serviceDateWarnings }), ...(!restricted && noticeTaskNote && { noticeTaskNote }) };
}
