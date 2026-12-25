// ReportModule grafiğinde pdf-poppler Linux'ta import sırasında process.exit(1) çağırır.
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }));

import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { ScopeWorld, createScopeWorld, scopeFlag, stopScopeAppScheduledJobs } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { TaskAssignmentService } from '../../task/task-assignment.service';
import { TaskModule } from '../../task/task.module';
import { TASK_VIEW_ALL_KEY, TASK_VIEW_SCOPE_FLAG } from '../../task/task-view-scope';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ReportModule } from '../report.module';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Work management requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const route = '/reports/work-management';

describeDb('F05 yönetim özeti — gerçek JWT, Nest ve PostgreSQL', () => {
  jest.setTimeout(300_000);
  const scope = scopeFlag(TASK_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let jwt: JwtService;
  let w: ScopeWorld;
  const get = (sub: string, path = route) => request(app.getHttpServer()).get(path)
    .set('Authorization', 'Bearer ' + jwt.sign({ sub, tokenVersion: 0 }, { expiresIn: '10m' }));
  const oldest = new Date('2024-01-15T02:00:00Z');
  const newer = new Date('2024-01-16T03:00:00Z');
  const key = (label: string) => w.suffix + '-' + label;

  beforeAll(async () => {
    const secret = randomUUID();
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: secret })] }),
        PassportModule.register({ defaultStrategy: 'jwt' }), JwtModule.register({ secret }),
        StorageModule, ErrorLogModule, MetricsRegistryModule, ReportModule, TaskModule,
      ],
      providers: [AuthService, JwtStrategy],
    }).overrideProvider(PrismaService).useValue(db).compile();
    app = mod.createNestApplication();
    app.useLogger(false);
    await app.init();
    stopScopeAppScheduledJobs(app);
    jwt = mod.get(JwtService);
    w = await createScopeWorld(db, 'f05-management');
    const grant = { tenantId: w.tA, permissionKey: TASK_VIEW_ALL_KEY, scope: 'GLOBAL' as const };
    await db.permissionGrant.createMany({
      data: [
        { ...grant, subjectUserId: w.u.creator },
        { ...grant, subjectUserId: w.v.allow, tenantId: w.tB },
        { ...grant, subjectUserId: w.u.deny },
        { ...grant, subjectUserId: w.u.deny, effect: 'DENY' },
        { ...grant, subjectUserId: w.u.link, validFrom: new Date('2000-01-01'), validUntil: new Date('2001-01-01') },
        { ...grant, subjectUserId: w.u.staff, validFrom: new Date('2100-01-01') },
        { ...grant, subjectUserId: w.u.noView, scope: 'TEAM' },
      ],
    });
    const dueDate = new Date('2000-01-01');
    const assigned = { tenantId: w.tA, caseId: w.c.c1, title: 'Gizli başlık', assigneeId: w.u.resp, createdById: w.u.link };
    const review = { ...assigned, reviewRequired: true, status: 'IN_PROGRESS' as const, reviewStatus: 'AWAITING' };
    await db.task.createMany({
      data: [
        ...Array.from({ length: 21 }, (_, i) => ({ ...assigned, id: key('pending-' + i), dueDate, reviewStatus: null })),
        { ...review, id: key('new'), reviewSubmittedAt: newer, dueDate },
        { ...review, id: key('old'), assigneeId: w.u.staff, reviewSubmittedAt: oldest },
        { ...review, id: key('unknown'), assigneeId: w.u.staff, reviewSubmittedAt: null },
        { ...assigned, id: key('rejected'), assigneeId: null, createdById: w.u.admin, caseId: null,
          reviewRequired: true, reviewStatus: 'REJECTED', reviewSubmittedAt: oldest },
        { ...assigned, id: key('late'), assigneeId: null, dueDate },
        { ...assigned, id: key('regular') },
        { ...assigned, id: key('closed'), status: 'COMPLETED', dueDate, completedByUserId: w.u.resp,
          resolutionType: 'MANUAL', completedAt: new Date() },
        { ...assigned, id: key('cancelled'), status: 'CANCELLED', dueDate },
        { ...assigned, id: key('mismatch'), caseId: w.c.b1, dueDate },
        { tenantId: w.tB, caseId: w.c.b1, title: 'Diğer büro', id: key('other'), status: 'IN_PROGRESS', dueDate },
      ],
    });
  });

  beforeEach(() => scope.off());

  afterAll(async () => {
    scope.restore();
    await app?.close();
    await w?.cleanup(async tenants => {
      await db.task.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await db.$disconnect();
  });

  it('JWT, kapsam ve göreve özel etkin GLOBAL ALLOW gerektirir', async () => {
    expect((await request(app.getHttpServer()).get(route)).status).toBe(401);
    for (const actor of [w.u.allow, w.u.deny, w.u.link, w.u.staff, w.u.noView, w.u.viewer, w.u.nobody]) {
      const res = await get(actor, route + '?tenantId=' + w.tB + '&actorId=' + w.u.creator);
      expect(res.status).toBe(403);
      expect(res.body).not.toHaveProperty('data');
    }
  });

  it.each([false, true])('20+ açık iş, NULL, kesişim ve en eski kontrol önce (bayrak %s)', async enabled => {
    if (enabled) scope.on();
    const res = await get(w.u.creator);
    expect(res.status).toBe(200);
    const { data, meta } = res.body;
    expect(res.body.success).toBe(true);
    expect(meta.taskScope).toBe('OFFICE');
    expect(data).toMatchObject({
      openTasks: 27, overdueTasks: 23, awaitingReview: 3, unassignedTasks: 2,
      byPerson: [
        { assigneeId: w.u.resp, displayName: 'resp P3', openTasks: 23, overdueTasks: 22, awaitingReview: 1 },
        { assigneeId: w.u.staff, displayName: 'staff P3', openTasks: 2, overdueTasks: 0, awaitingReview: 2 },
      ],
    });
    expect(data.tasks).toHaveLength(26);
    const ids = data.tasks.map((t: { taskId: string }) => t.taskId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice(0, 3)).toEqual([key('old'), key('new'), key('unknown')]);
    for (const [index, submitted] of [oldest, newer, null].entries()) {
      expect(data.tasks[index]).toMatchObject({
        awaitingReview: true, reviewSubmittedAt: submitted?.toISOString() ?? null,
        waitingMs: submitted ? Date.parse(meta.asOf) - submitted.getTime() : null,
      });
    }
    expect(data.tasks).toContainEqual({
      taskId: key('rejected'), taskUrl: '/tasks?taskId=' + key('rejected'),
      unassigned: true, overdue: false, awaitingReview: false, reviewSubmittedAt: null, waitingMs: null,
    });
    for (const task of data.tasks) expect(task.taskUrl).toBe('/tasks?taskId=' + encodeURIComponent(task.taskId));
    expect((await get(w.u.creator, '/tasks/' + data.tasks[0].taskId)).status).toBe(200);
    for (const hidden of [key('regular'), key('cancelled'), key('closed'), key('other'), key('mismatch'),
      w.tB, w.c.c1, w.fileNo('c1'), 'Gizli başlık', '@example.test', w.u.link]) {
      expect(JSON.stringify(res.body)).not.toContain(hidden);
    }
  });

  it('ADMIN rapor yetkisi nesne sınırını aşmaz, görünmeyen görev bağlantısı ve kişi adı dönmez', async () => {
    scope.on();
    const res = await get(w.u.admin);
    expect(res.status).toBe(200);
    expect(res.body.meta.taskScope).toBe('VISIBLE');
    expect(res.body.data).toMatchObject({
      openTasks: 1, overdueTasks: 0, awaitingReview: 0, unassignedTasks: 1, byPerson: [],
      tasks: [{ taskId: key('rejected') }],
    });
    expect((await get(w.u.admin, '/tasks/' + key('rejected'))).status).toBe(200);
    expect((await get(w.u.admin, '/tasks/' + key('old'))).status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('resp P3');
    expect(await db.permissionGrant.count({ where: { tenantId: w.tA, subjectUserId: w.u.admin } })).toBe(0);
  });

  it('uyarı motoru durumu yalnız yöneticiye döner; tur çalışmadıysa son çalışma bilinmiyor kalır', async () => {
    const previous = process.env.CASE_TASK_ESCALATION_ENABLED;
    try {
      delete process.env.CASE_TASK_ESCALATION_ENABLED;
      expect((await get(w.u.admin)).body.data.escalationEngine).toEqual({ enabled: false, lastRunAt: null, lastRunFailed: false });
      process.env.CASE_TASK_ESCALATION_ENABLED = 'true';
      expect((await get(w.u.admin)).body.data.escalationEngine).toEqual({ enabled: true, lastRunAt: null, lastRunFailed: false });
      const other = await get(w.u.creator);
      expect(other.status).toBe(200);
      expect(other.body.data).not.toHaveProperty('escalationEngine');
    } finally {
      if (previous === undefined) delete process.env.CASE_TASK_ESCALATION_ENABLED;
      else process.env.CASE_TASK_ESCALATION_ENABLED = previous;
    }
  });

  it('ADMIN açık DENY varken bayrak kapalı olsa da dar kapsamda kalır', async () => {
    const grant = await db.permissionGrant.create({
      data: { tenantId: w.tA, permissionKey: TASK_VIEW_ALL_KEY, subjectUserId: w.u.admin, scope: 'GLOBAL', effect: 'DENY' },
    });
    try {
      const res = await get(w.u.admin);
      expect(res.status).toBe(200);
      expect(res.body.meta.taskScope).toBe('VISIBLE');
      expect(res.body.data.openTasks).toBe(1);
    } finally {
      await db.permissionGrant.delete({ where: { id: grant.id } });
    }
  });

  it('başka büro yalnız kendi görevini görür, gerçek boş kapsam sıfır döner', async () => {
    const visible = await get(w.v.allow);
    expect(visible.status).toBe(200);
    expect(visible.body.data).toMatchObject({ openTasks: 1, overdueTasks: 1, unassignedTasks: 1, tasks: [{ taskId: key('other') }] });
    await db.task.update({ where: { id: key('other') }, data: { status: 'CANCELLED' } });
    try {
      const empty = await get(w.v.allow);
      expect(empty.status).toBe(200);
      expect(empty.body.data).toMatchObject({
        openTasks: 0, overdueTasks: 0, awaitingReview: 0, unassignedTasks: 0, byPerson: [], tasks: [],
      });
    } finally {
      await db.task.update({ where: { id: key('other') }, data: { status: 'IN_PROGRESS' } });
    }
  });

  it('bayat AWAITING kontrol sayılmaz, pasif ve başka büroya bağlı hesaplar ad veya kimlik açmaz', async () => {
    const inactive = await db.user.create({
      data: { tenantId: w.tA, name: 'Pasif', surname: 'Hesap', isActive: false, email: key('inactive') + '@example.test' },
    });
    const first = key('stale');
    const second = key('outside');
    try {
      await db.task.createMany({
        data: [
          { id: first, tenantId: w.tA, title: 'Eski durum', status: 'PENDING', reviewRequired: true,
            reviewStatus: 'AWAITING', reviewSubmittedAt: oldest, assigneeId: inactive.id },
          { id: second, tenantId: w.tA, title: 'Tutarsız hesap', assigneeId: w.v.nobody },
        ],
      });
      const res = await get(w.u.creator);
      expect(res.status).toBe(200);
      expect(res.body.data.awaitingReview).toBe(3);
      expect(res.body.data.byPerson).toHaveLength(2);
      for (const hidden of [first, second, 'Pasif Hesap', 'b-nobody', inactive.id, w.v.nobody]) {
        expect(JSON.stringify(res.body)).not.toContain(hidden);
      }
    } finally {
      await db.task.deleteMany({ where: { tenantId: w.tA, id: { in: [first, second] } } });
      await db.user.delete({ where: { id: inactive.id } });
    }
  });

  it('görev izni olan VIEWER için havuz kapsamını boş veri olarak göstermez', async () => {
    const grant = await db.permissionGrant.create({ data: {
      tenantId: w.tA, permissionKey: TASK_VIEW_ALL_KEY, subjectUserId: w.u.viewer, scope: 'GLOBAL',
    } });
    try {
      const response = await get(w.u.viewer);
      expect(response.status).toBe(200);
      expect(response.body.data.byPool).toBeNull();
      expect(response.body.data.withoutApprover.scope).toBe('OWN');
    } finally {
      await db.permissionGrant.delete({ where: { id: grant.id } });
    }
  });

  it('etkin hesapta pasif kart havuz dağılımını açmaz', async () => {
    const grant = await db.permissionGrant.create({ data: {
      tenantId: w.tA, permissionKey: TASK_VIEW_ALL_KEY, subjectUserId: w.u.link, scope: 'GLOBAL',
    } });
    try {
      await db.lawyer.update({ where: { id: w.lawyer.link }, data: { isActive: false } });
      const response = await get(w.u.link);
      expect(response.status).toBe(200);
      expect(response.body.data.byPool).toBeNull();
    } finally {
      await db.lawyer.update({ where: { id: w.lawyer.link }, data: { isActive: true } });
      await db.permissionGrant.delete({ where: { id: grant.id } });
    }
  });

  it('yalnız son atama havuza aitse mevcut görev havuza sayılır, görev görünümü ayrıca süzülür', async () => {
    const tenantId = w.tA;
    const office = await db.office.create({ data: { tenantId, name: key('office') } });
    await db.staffMember.update({ where: { id: w.staff.staff }, data: { officeId: office.id } });
    const post = (sub: string, path: string, payload: object) => request(app.getHttpServer()).post(path)
      .set('Authorization', 'Bearer ' + jwt.sign({ sub, tokenVersion: 0 }, { expiresIn: '10m' })).send(payload);
    const taskId = key('late');
    const assignment = app.get(TaskAssignmentService);
    const assign = (nextAssigneeId: string | null) =>
      db.$transaction(tx => assignment.assignInTx(tx, {
        tenantId, taskId, actorUserId: w.u.link, nextAssigneeId, reason: 'MANUAL',
      }));
    const created = await post(w.u.admin, '/assignment-pools', {
      idempotencyKey: randomUUID(), name: key('pool'), memberUserIds: [w.u.staff],
    });
    const pool = created.body.data;
    const blocker = new PrismaClient({ datasources: { db: { url } } });
    try {
      expect(created.status).toBe(201);
      expect(pool.memberUserIds).toEqual([w.u.staff]);
      const fromPool = () => post(w.u.link, '/tasks/' + taskId + '/assign-from-pool', {
        idempotencyKey: randomUUID(), poolId: pool.id,
      });
      expect((await fromPool()).status).toBe(201);
      const res = await get(w.u.creator);
      expect(res.status).toBe(200);
      expect(res.body.data.byPool).toEqual([{
        poolId: pool.id, displayName: pool.name, openTasks: 1, overdueTasks: 1, awaitingReview: 0,
      }]);
      await db.user.update({ where: { id: w.u.staff }, data: { isActive: false } });
      try {
        const summary = (await get(w.u.admin)).body.data;
        expect(summary.byPool).toEqual(res.body.data.byPool);
        expect(JSON.stringify(summary.byPerson)).not.toContain(w.u.staff);
      } finally {
        await db.user.update({ where: { id: w.u.staff }, data: { isActive: true } });
      }
      scope.on();
      expect((await get(w.u.admin)).body.data.byPool).toEqual([]);
      expect((await get(w.v.allow)).body.data.byPool).toEqual([]);
      // İlk havuz işleminin ardından elle kaldırıp aynı hesaba atamak, eski makbuzu canlandırmaz.
      await assign(null);
      await assign(w.u.staff);
      expect((await get(w.u.creator)).body.data.byPool).toEqual([]);
      // Atama havuz kilidinde beklerken elle kaldırma önce tamamlanır.
      let pending!: Promise<number>;
      await blocker.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "AssignmentPool" WHERE id = ${pool.id} FOR UPDATE`;
        pending = fromPool().then(response => response.status);
        let blocked = false;
        const until = Date.now() + 4_000;
        do {
          const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
          blocked = row.waiting;
          if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
        } while (!blocked && Date.now() < until);
        expect(blocked).toBe(true);
        await assign(null);
      }, { timeout: 10_000 });
      expect(await pending).toBe(201);
      const receipts = await db.auditLog.findMany({
        where: { tenantId, action: 'TASK_POOL_ASSIGNED', entityType: 'ASSIGNMENT_POOL', entityId: pool.id },
        select: { metadata: true },
      });
      expect(receipts.map(r => (r.metadata as { assignmentEventCount: number }).assignmentEventCount).sort()).toEqual([1, 5]);
      expect(await db.taskHistoryEvent.count({ where: { tenantId, taskId, eventType: 'ASSIGNEE_CHANGED' } })).toBe(5);
      expect((await get(w.u.creator)).body.data.byPool).toEqual(res.body.data.byPool);
    } finally {
      await blocker.$disconnect();
      await db.task.update({ where: { id: taskId }, data: { assigneeId: null } });
      await db.taskHistoryEvent.deleteMany({ where: { tenantId, taskId } });
      await db.auditLog.deleteMany({ where: { tenantId, entityId: { in: pool ? [taskId, pool.id] : [taskId] } } });
      if (pool) {
        await db.assignmentPool.update({ where: { id: pool.id }, data: { lastMemberId: null } });
        await db.assignmentPoolMember.deleteMany({ where: { tenantId, poolId: pool.id } });
        await db.assignmentPool.delete({ where: { id: pool.id } });
      }
      await db.staffMember.update({ where: { id: w.staff.staff }, data: { officeId: null } });
      await db.office.delete({ where: { id: office.id } });
    }
  });

  it('onaycı yokluğu yalnız kendi talepleri ve yetkili kutu içinde, gizli talep sayılmadan hesaplanır', async () => {
    const tenantId = w.tA;
    const create = (requesterUserId: string, actionCode = 'CHANGE_STATUS') =>
      db.officeApprovalRequest.create({ data: {
        tenantId, requesterUserId, actionCode, targetType: 'LegalCase', targetRef: w.c.c1,
        savedIntent: { status: 'ISLEMDE' }, payloadHash: 'synthetic',
      } });
    // FINAL-R01 B03-a: "onaycı yok" yalnız TAM 0'dır. Bu testin talep edenleri önceden kişi anahtarı olmayan hesaplardı
    // (kartsız / kartında kimlik numarası yok) ve sayılamayan talep 0 sayılarak listeye giriyordu. Gerçek sıfırı ölçmek
    // için talep edenlere sentetik kişi kanıtı verilir; kimliksiz talep eden (admin) aşağıda AYRI doğrulanır.
    const creatorCard = await db.lawyer.create({
      data: { tenantId, userId: w.u.creator, name: 'Av', surname: 'P3', isActive: true, tckn: '10000000146' },
    });
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { tckn: '20000000046' } });
    const mine = await create(w.u.creator);
    const hidden = await create(w.u.link);
    // Kartsız hesabın talebi: bağımsız onaycı SAYILAMAZ (null) ama kimliği doğrulanamadığı için hiç kimse karara bağlayamaz
    // (`blockedReason`); FINAL-R03 ile kendi görünümünde de yetkili kutuda da listelenir.
    const uncounted = await create(w.u.admin);
    const payout = await create(w.u.link, 'CLIENT_PAYOUT_POST');
    const closed = await create(w.u.creator);
    await db.officeApprovalRequest.update({ where: { id: closed.id }, data: { status: 'REJECTED' } });
    try {
      const result = await get(w.u.creator);
      expect(result.status).toBe(200);
      expect(result.body.data.withoutApprover).toEqual({ count: 1, scope: 'OWN', requests: [{ id: mine.id, actionCode: mine.actionCode, createdAt: mine.createdAt.toISOString() }] });
      expect(JSON.stringify(result.body)).not.toContain(hidden.id);
      expect((await get(w.u.admin)).body.data.withoutApprover).toEqual({ count: 1, scope: 'OWN', requests: [{ id: uncounted.id, actionCode: uncounted.actionCode, createdAt: uncounted.createdAt.toISOString() }] });
      expect((await get(w.v.allow)).body.data.withoutApprover).toEqual({ count: 0, scope: 'OWN', requests: [] });
      await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { lawyerRank: 'MANAGER' } });
      const grant = await db.permissionGrant.create({ data: {
        tenantId, permissionKey: TASK_VIEW_ALL_KEY, subjectUserId: w.u.resp, scope: 'GLOBAL',
      } });
      try {
        expect((await get(w.u.resp)).body.data.withoutApprover).toEqual({ count: 1, scope: 'OWN_AND_INBOX', requests: [{ id: payout.id, actionCode: payout.actionCode, createdAt: payout.createdAt.toISOString() }] });
        await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { lawyerRank: 'PARTNER' } });
        const requests = (await get(w.u.resp)).body.data.withoutApprover;
        expect(requests.count).toBe(4);
        expect(requests.scope).toBe('OWN_AND_INBOX');
        expect(requests.requests.map((r: { id: string }) => r.id).sort()).toEqual([mine.id, hidden.id, payout.id, uncounted.id].sort());
      } finally {
        await db.permissionGrant.delete({ where: { id: grant.id } });
      }
    } finally {
      await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { lawyerRank: 'LAWYER' } });
      await db.officeApprovalRequest.deleteMany({ where: { tenantId } });
      await db.lawyer.update({ where: { id: w.lawyer.link }, data: { tckn: null } });
      await db.lawyer.delete({ where: { id: creatorCard.id } });
    }
  });

  // FINAL-R03 M: hedef masraf kaydı okunamayan gönderim talebinde onaycı SAYILAMAZ (null), ama talebi hiç kimse karara
  // bağlayamaz (`blockedReason`). Liste bu yüzden yalnız TAM 0'ı değil, neden taşıyan talebi de gösterir.
  it('masraf hedefi bulunamayan talep de karara bağlanamayanlar listesindedir; onaycısı olan talep girmez', async () => {
    const tenantId = w.tA;
    const creatorCard = await db.lawyer.create({
      data: { tenantId, userId: w.u.creator, name: 'Av', surname: 'P3', isActive: true, tckn: '10000000146' },
    });
    try {
      const zero = await db.officeApprovalRequest.create({ data: {
        tenantId, requesterUserId: w.u.creator, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: w.c.c1,
        savedIntent: { status: 'ISLEMDE' }, payloadHash: 'synthetic',
      } });
      const targetless = await db.officeApprovalRequest.create({ data: {
        tenantId, requesterUserId: w.u.creator, actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest',
        targetRef: 'yok-o8-sentetik', savedIntent: { version: 1 }, payloadHash: 'synthetic',
      } });
      const listed = async () => (await get(w.u.creator)).body.data.withoutApprover;
      expect(await listed()).toEqual({
        count: 2, scope: 'OWN', requests: [zero, targetless].map(row => ({ id: row.id, actionCode: row.actionCode, createdAt: row.createdAt.toISOString() })),
      });
      // Bağımsız onaycı gelince sayısı bilinen talep listeden düşer; karara kapalı olan kalır.
      await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { lawyerRank: 'PARTNER', tckn: '20000000046' } });
      expect((await listed()).requests.map((row: { id: string }) => row.id)).toEqual([targetless.id]);
    } finally {
      await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { lawyerRank: 'LAWYER', tckn: null } });
      await db.officeApprovalRequest.deleteMany({ where: { tenantId } });
      await db.lawyer.delete({ where: { id: creatorCard.id } });
    }
  });

  it('teknik hata boş özet gibi gösterilmez', async () => {
    const spy = jest.spyOn(app.get(WorkScopePermissionService), 'resolve').mockRejectedValueOnce(new Error('test-resolver-error'));
    try {
      const res = await get(w.u.creator);
      expect(res.status).toBe(500);
      expect(res.body).not.toHaveProperty('data');
      expect(JSON.stringify(res.body)).not.toContain('test-resolver-error');
    } finally {
      spy.mockRestore();
    }
  });
});
