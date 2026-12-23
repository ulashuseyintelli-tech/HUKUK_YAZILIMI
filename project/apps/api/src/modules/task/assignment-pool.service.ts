import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { PersonAvailabilityService } from '../person-availability/person-availability.service';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { decisionTime } from '../office-approval/approval-delegation-policy';
import { TaskAssignmentService } from './task-assignment.service';
import { CASE_VIEW_ALL_KEY, caseViewWhereFor, isCaseViewScopeEnabled } from '../case/case-view-scope';
import { TASK_VIEW_ALL_KEY, isTaskViewScopeEnabled, taskViewWhereFor, taskWriteWhere } from './task-view-scope';
import { TASK_HISTORY_EVENT } from './task-history';
import { isAwaitingReview } from './task-review';
import { afterCursor, poolPeople, retiredPosition } from './assignment-pool-policy';

type Tx = Prisma.TransactionClient;
type Save = { selectionRevision?: string; name: string; memberUserIds: string[]; isActive?: boolean; version?: number; idempotencyKey: string };
type Assign = { poolId: string; idempotencyKey: string };
type Pool = { id: string; name: string; memberUserIds: string[]; isActive: boolean; version: number };
type Result = { operation: 'CREATE' | 'UPDATE'; result: Pool } |
  { operation: 'ASSIGN'; assignmentEventCount: number; result: { taskId: string; poolId: string; assigneeId: string } };
const active = { where: { isActive: true }, orderBy: { position: 'asc' } } as const;
const actions = { CREATE: 'ASSIGNMENT_POOL_CREATED', UPDATE: 'ASSIGNMENT_POOL_UPDATED', ASSIGN: 'TASK_POOL_ASSIGNED' };
const missing = () => new NotFoundException('Kayıt bulunamadı.');
const conflict = () => new ConflictException('Kayıt değişti. Lütfen yenileyin.');
const receiptKey = (tenantId: string, actor: string, key: string) =>
  stableJsonHash({ tenantId, actor, key: key.toLowerCase(), domain: 'ASSIGNMENT_POOL' });

// Sürümün değişmediği eski kart kapatma yolları için iyimser denetim.
// Yeni kişi bağı eski seçimle kaydedilemez. Geçersiz bağlar formda seçili dönmez.
function selection(
  pool: { id: string; version: number; members: { userId: string; proof: string }[] },
  people: Awaited<ReturnType<typeof poolPeople>>,
) {
  const memberUserIds: string[] = [];
  const stale: [string, string | null][] = [];
  for (const m of pool.members) {
    const person = people.get(m.userId);
    if (person?.proof === m.proof) memberUserIds.push(m.userId);
    else stale.push([m.userId, person?.proof ?? null]);
  }
  const selectionRevision = stale.length
    ? stableJsonHash({ id: pool.id, version: pool.version, stale }) : undefined;
  return { memberUserIds, selectionRevision };
}

@Injectable()
export class AssignmentPoolService {
  constructor(
    private readonly db: PrismaService,
    private readonly tasks: TaskAssignmentService,
    private readonly availability: PersonAvailabilityService,
    private readonly scope: WorkScopePermissionService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  private async admin(tx: Tx, tenantId: string, actor: string) {
    if ((await this.tasks.historyActor(tx, tenantId, actor)).role !== 'ADMIN') throw new ForbiddenException();
  }

  /**
   * Çağıranlar: list, candidates, receipt (okuma veya mevcut sonuç). Yeni yazımda
   * kişi kilitleri havuzdan sonra alındığı için ön okumada bu yol kullanılmaz.
   */
  private async readActor(tx: Tx, tenantId: string, actor: string) {
    const statuses = await this.availability.getAvailability(tx, tenantId, [actor], await decisionTime(tx));
    const writer = statuses.get(actor);
    if (!writer?.eligible && writer?.reason !== 'ON_LEAVE') throw new ForbiddenException();
    return this.tasks.historyActor(tx, tenantId, actor);
  }

  /** Çağıran: AssignmentPoolController.list. Üye listesi yöneticiye özeldir. */
  async list(tenantId: string, actor: string) {
    return this.db.$transaction(async tx => {
      if ((await this.readActor(tx, tenantId, actor)).role !== 'ADMIN') {
        return tx.assignmentPool.findMany({
          where: { tenantId, isActive: true }, select: { id: true, name: true }, orderBy: { nameKey: 'asc' },
        });
      }
      const rows = await tx.assignmentPool.findMany({
        where: { tenantId }, orderBy: { nameKey: 'asc' },
        select: { id: true, name: true, isActive: true, version: true,
          members: { ...active, where: { tenantId, isActive: true }, select: { userId: true, proof: true } } },
      });
      const ids = [...new Set(rows.flatMap(row => row.members.map(m => m.userId)))];
      const people = await poolPeople(tx, tenantId, ids);
      return rows.map(row => {
        const { members, ...pool } = row;
        return { ...pool, ...selection(row, people) };
      });
    }, { isolationLevel: 'RepeatableRead' });
  }

  /** Çağıran: AssignmentPoolController.candidates. Geçici izin, üyeliği değiştirmez. */
  async candidates(tenantId: string, actor: string) {
    return this.db.$transaction(async tx => {
      if ((await this.readActor(tx, tenantId, actor)).role !== 'ADMIN') throw new ForbiddenException();
      return [...await poolPeople(tx, tenantId)].map(([userId, { displayName }]) => ({ userId, displayName }));
    }, { isolationLevel: 'RepeatableRead' });
  }

  /** Çağıran: receipt (önceki sonucun okunması). Görev görünüm kapsamı listeyle aynıdır. */
  private async visibleTask(tx: Tx, tenantId: string, actor: string, id: string, cases: Prisma.CaseWhereInput | null = null) {
    const view = isTaskViewScopeEnabled()
      ? taskViewWhereFor(await this.scope.resolve(tx, tenantId, actor, TASK_VIEW_ALL_KEY), tenantId, actor) : null;
    return tx.task.findFirst({ where: { tenantId, id, OR: [{ caseId: null }, { case: { tenantId } }],
      AND: taskWriteWhere(tenantId, view, cases) } });
  }

  /**
   * Çağıran: assign (atayan aktör ve kontrol edebilecek kişiler). K-EK-09: yazma, görev görünümüne ek olarak bağlı dosyanın
   * görünümünü ister; kural `taskWriteWhere` içindedir. Bayrak kapalı → bugünkü davranış.
   */
  private async writableTask(tx: Tx, tenantId: string, actor: string, id: string) {
    const cases = isCaseViewScopeEnabled()
      ? caseViewWhereFor(await this.scope.resolve(tx, tenantId, actor, CASE_VIEW_ALL_KEY), tenantId, actor) : null;
    return this.visibleTask(tx, tenantId, actor, id, cases);
  }

  private async receipt(tx: Tx, tenantId: string, actor: string, correlationId: string, fingerprint?: string) {
    const row = await tx.auditLog.findFirst({
      where: { tenantId, userId: actor, correlationId, entityType: 'ASSIGNMENT_POOL', action: { in: Object.values(actions) } },
      select: { metadata: true, action: true },
    });
    if (!row && fingerprint !== undefined) {
      // Yeni yazım. Havuz kilidinden önce yalnız hesap ve rol denetlenir.
      await this.tasks.historyActor(tx, tenantId, actor);
      return null;
    }
    const user = await this.readActor(tx, tenantId, actor);
    if (!row) return null;
    const data = row.metadata as unknown as Result & { fingerprint: string };
    if (!data?.result || row.action !== actions[data.operation]) throw conflict();
    if (data.operation === 'ASSIGN') {
      if (!await this.visibleTask(tx, tenantId, actor, data.result.taskId)) throw missing();
    } else if (user.role !== 'ADMIN') throw missing();
    if (fingerprint && data.fingerprint !== fingerprint) throw new ConflictException('İşlem anahtarı farklı bir istek için kullanılmış.');
    return { operation: data.operation, result: data.result };
  }

  /** Çağıran: AssignmentPoolController.operation. Kayıt yalnız aynı aktör ve güncel kapsamla okunur. */
  async operation(tenantId: string, actor: string, key: string) {
    return this.db.$transaction(async tx => {
      const data = await this.receipt(tx, tenantId, actor, receiptKey(tenantId, actor, key));
      if (!data) throw missing();
      return data;
    }, { isolationLevel: 'RepeatableRead' });
  }

  /** Tüm süreçlerde aynı anahtar aynı transaction kilidini kullanır. Kalıcı sonuç zorunlu denetim satırındadır. */
  private async execute(tenantId: string, actor: string, key: string, command: object, run: (tx: Tx) => Promise<Result>) {
    const audit = this.audit;
    if (!audit) throw new ServiceUnavailableException('İşlem kaydı kullanılamıyor.');
    const correlationId = receiptKey(tenantId, actor, key);
    const fingerprint = stableJsonHash(command);
    try {
      return await this.db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${correlationId}, 0))`;
        const prior = await this.receipt(tx, tenantId, actor, correlationId, fingerprint);
        if (prior) return prior.result;
        const data = await run(tx);
        const entityId = data.operation === 'ASSIGN' ? data.result.poolId : data.result.id;
        await audit.logInTransaction(tx, {
          tenantId, userId: actor, entityType: 'ASSIGNMENT_POOL', entityId, correlationId,
          action: actions[data.operation], metadata: { ...data, fingerprint },
        });
        return data.result;
      }, { isolationLevel: 'ReadCommitted', maxWait: 15000, timeout: 30000 });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError &&
          (['P2002', 'P2034', 'P2025'].includes(error.code) ||
           (error.code === 'P2010' && ['40P01', '40001', '55P03'].includes(String(error.meta?.code))))) throw conflict();
      throw error;
    }
  }

  private async lockPool(tx: Tx, tenantId: string, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "AssignmentPool" WHERE "tenantId" = ${tenantId} AND id = ${id} FOR UPDATE`;
    if (!rows.length) throw missing();
    return tx.assignmentPool.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id } },
      include: { members: { ...active, where: { tenantId, isActive: true } }, lastMember: true },
    });
  }

  /** Çağıran: AssignmentPoolController.create/update. Sürüm yalnız yapılandırma değişince ilerler. */
  async save(tenantId: string, actor: string, id: string | undefined, body: Save) {
    const { name, memberUserIds, idempotencyKey } = body;
    const operation = id ? 'UPDATE' : 'CREATE';
    const command = { operation, id: id ?? null, name, memberUserIds, isActive: body.isActive ?? true, version: body.version ?? null,
      ...(body.selectionRevision && { selectionRevision: body.selectionRevision }) };
    return this.execute(tenantId, actor, idempotencyKey, command, async tx => {
      await this.admin(tx, tenantId, actor);
      if (!name.trim()) throw new BadRequestException('Havuz adı boş bırakılamaz.');
      const offices = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Office" WHERE "tenantId" = ${tenantId} FOR UPDATE`;
      if (!offices.length) throw missing();
      const old = id ? await this.lockPool(tx, tenantId, id) : null;
      if (old && old.version !== body.version) throw conflict();
      const ids = [...new Set([actor, ...memberUserIds, ...(old?.members.map(m => m.userId) ?? [])])];
      const available = await this.availability.getAvailability(tx, tenantId, ids, await decisionTime(tx));
      const writer = available.get(actor);
      if (!writer?.eligible && writer?.reason !== 'ON_LEAVE') throw new ForbiddenException();
      await this.admin(tx, tenantId, actor);
      const people = await poolPeople(tx, tenantId, ids);
      if (old && selection(old, people).selectionRevision !== body.selectionRevision) throw conflict();
      for (const uid of memberUserIds) {
        const status = available.get(uid);
        if (!people.has(uid) || !(status?.eligible || status?.reason === 'ON_LEAVE')) {
          if (!await tx.user.findFirst({ where: { tenantId, id: uid }, select: { id: true } })) throw missing();
          throw new BadRequestException('Etkin hesap ve tek bir büro kartı gereklidir.');
        }
      }
      const fields = { name: name.trim(), nameKey: name.trim().normalize('NFC').toLocaleLowerCase('tr-TR'), isActive: command.isActive };
      const pool = old ? await tx.assignmentPool.update({
        where: { tenantId_id: { tenantId, id: old.id } }, data: { ...fields, version: { increment: 1 } },
      }) : await tx.assignmentPool.create({ data: { tenantId, ...fields } });
      const poolId = pool.id;
      if (old) {
        await tx.assignmentPoolMember.updateMany({ where: { tenantId, poolId, isActive: true }, data: { isActive: false } });
        if (old.lastMember && !memberUserIds.includes(old.lastMember.userId)) {
          await tx.assignmentPoolMember.update({ where: { id: old.lastMember.id, tenantId, poolId },
            data: { position: retiredPosition(old.members, old.lastMember, memberUserIds) } });
        }
      }
      for (const [index, userId] of memberUserIds.entries()) {
        const data = { position: (index + 1) * 2, isActive: true, proof: people.get(userId)!.proof };
        await tx.assignmentPoolMember.upsert({
          where: { tenantId_poolId_userId: { tenantId, poolId, userId } },
          create: { tenantId, poolId, userId, ...data }, update: data,
        });
      }
      return { operation, result: { id: poolId, name: pool.name, memberUserIds, version: pool.version, isActive: pool.isActive } };
    });
  }

  /** Çağıran: TaskPoolAssignmentController.assign. Yalnız kullanıcının başlattığı tek görev ataması. */
  async assign(tenantId: string, actor: string, taskId: string, body: Assign) {
    const { poolId, idempotencyKey } = body;
    return this.execute(tenantId, actor, idempotencyKey, { operation: 'ASSIGN', taskId, poolId }, async tx => {
      const pool = await this.lockPool(tx, tenantId, poolId);
      if (!pool.isActive) throw missing();
      const before = await this.writableTask(tx, tenantId, actor, taskId);
      if (!before) throw missing();
      const reviewers = before.reviewRequired ? await tx.user.findMany({
        where: { tenantId, isActive: true, OR: [{ role: 'ADMIN' }, { id: before.createdById ?? '' }] },
        select: { id: true },
      }) : [];
      const ids = [...new Set([actor, ...pool.members.map(m => m.userId), ...reviewers.map(u => u.id)])];
      const checkedAt = await decisionTime(tx);
      const availability = await this.availability.getAvailability(tx, tenantId, ids, checkedAt);
      const writer = availability.get(actor);
      if (!writer?.eligible && writer?.reason !== 'ON_LEAVE') throw new ForbiddenException();
      const user = await this.tasks.historyActor(tx, tenantId, actor);
      await this.tasks.lockCasesInTx(tx, tenantId, before.caseId);
      await this.tasks.lockTaskInTx(tx, tenantId, taskId);
      const task = await this.writableTask(tx, tenantId, actor, taskId);
      if (!task) throw missing();
      this.tasks.assertUnchanged(before, task);
      if (task.assigneeId !== null || !['PENDING', 'IN_PROGRESS'].includes(task.status) || isAwaitingReview(task) ||
          before.reviewRequired !== task.reviewRequired || before.createdById !== task.createdById) throw conflict();

      const people = await poolPeople(tx, tenantId, ids);
      // Atanmamış görevde kontrolcünün görünümü, başka kişiye atamadan sonra değişmez.
      // F04'ün son denetiminden önce kanıtsız veya aynı kişiye bağlı hesapları da ele.
      const independent = new Set<number>();
      for (const { id } of reviewers) {
        const reviewer = people.get(id);
        if (reviewer?.person == null || (reviewer.role !== 'ADMIN' && id !== task.createdById)) continue;
        if (await this.writableTask(tx, tenantId, id, taskId)) independent.add(reviewer.person);
      }
      // Kilit beklerken izin günü değişmişse eski sırayla seçim yapma.
      const day = turkeyCalendarDate(checkedAt);
      if (turkeyCalendarDate(await decisionTime(tx)) !== day) throw conflict();
      const skipped: { userId: string; reason: string }[] = [];
      for (const member of afterCursor(pool.members, pool.lastMember)) {
        const userId = member.userId;
        const status = availability.get(userId);
        const candidate = people.get(userId);
        if (!status?.eligible || !candidate || candidate.proof !== member.proof) {
          skipped.push({ userId, reason: !status?.eligible ? status?.reason ?? 'NOT_FOUND' : 'INACTIVE' });
          continue;
        }
        // K-EK-09: bağlı dosyayı göremeyen kişi atanırsa görevi tamamlayamaz, iade ya da devir edemez. Kural, atanmış hâliyle sınanır.
        if (!await this.tasks.candidateCanWrite(tx, tenantId, userId, { ...task, assigneeId: userId })) {
          skipped.push({ userId, reason: 'CASE_NOT_VISIBLE' });
          continue;
        }
        if (task.reviewRequired && (candidate.person == null || ![...independent].some(id => id !== candidate.person))) {
          skipped.push({ userId, reason: 'NO_INDEPENDENT_REVIEWER' });
          continue;
        }
        const written = await this.tasks.assignInTx(tx, {
          tenantId, actorUserId: actor, taskId, reason: 'POOL', reasonRef: poolId,
          nextAssigneeId: userId, expectedAssigneeId: null,
        });
        if (!written.changed || turkeyCalendarDate(await decisionTime(tx)) !== day) throw conflict();
        await tx.assignmentPool.update({
          where: { tenantId_id: { tenantId, id: poolId } }, data: { lastMemberId: member.id },
        });
        // Bekleyen transaction daha erken başlamış olabilir. Kilit altındaki eklemeli
        // geçmişin uzunluğu bu atamayı daha sonraki elle değişikliklerden ayırır.
        const assignmentEventCount = await tx.taskHistoryEvent.count({
          where: { tenantId, taskId, eventType: TASK_HISTORY_EVENT.ASSIGNEE_CHANGED },
        });
        return { operation: 'ASSIGN', assignmentEventCount, result: { taskId, poolId, assigneeId: userId } };
      }
      throw new ConflictException({
        code: 'NO_ELIGIBLE_MEMBER', message: 'Havuzda bu göreve uygun üye yok.',
        skipped: user.role === 'ADMIN' ? skipped : [{ reason: 'UNAVAILABLE' }],
      });
    });
  }
}
