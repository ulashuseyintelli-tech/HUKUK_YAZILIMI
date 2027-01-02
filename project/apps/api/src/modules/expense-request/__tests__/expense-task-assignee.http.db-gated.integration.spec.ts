// Modül grafiği Linux'ta yükleme sırasında process.exit çağıran pdf-poppler'ı içerebilir.
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { allowCaseTaskCreate } from '../../../../test/case-task-permission';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { turkeyToday } from '../../../common/turkey-calendar';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { PersonAvailabilityService } from '../../person-availability/person-availability.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { TaskAssignmentService } from '../../task/task-assignment.service';
import { TaskModule } from '../../task/task.module';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestModule } from '../expense-request.module';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';
import { cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, createWorldUser, D, RemainingWorld } from './expense-remaining-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('FINAL R03 F07 K7 follow-up task assignee requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;
const FLAGS = ['OFFICE_EXPENSE_VIEW_SCOPE_ENABLED', 'OFFICE_TASK_VIEW_SCOPE_ENABLED', 'OFFICE_CASE_VIEW_SCOPE_ENABLED'];

/**
 * FINAL R03 F07 K7 — gönderim takibi ve gecikme görevi dosya sorumlusuna (`Case.responsibleLawyer` / `responsibleStaff`) atanır;
 * sorumlu yoksa ya da atanamıyorsa görev havuza düşer (atanmamış, bekleyen görev).
 *
 * Gerçek HTTP + controller + ExpenseNotificationService + TaskAssignmentService + tek kullanımlık PostgreSQL. Kimlik doğrulama ve
 * CPE kararı ikamedir; e-posta sağlayıcısı çağrılmaz (dağıtıcı ikamesi kalıcı SENT satırını yazar). Bütün kayıtlar sentetiktir.
 */
dbDescribe('FINAL R03 F07 K7 — masraf takip görevinin sorumlusu (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const originalFlags = FLAGS.map((name) => process.env[name]);
  let db: PrismaService;
  let app: INestApplication;
  let notification: ExpenseNotificationService;
  let w: RemainingWorld;
  let version = 0;
  const DAY = 86_400_000;
  const sendDispatcher = { dispatch: async (tenantId: string, _userId: string, input: { clientId: string; caseId?: string; refId: string }) => {
    const dedupeKey = `EXPENSE_REQUEST:ExpenseRequest:${input.refId}:${++version}`;
    const row = await db.clientNotification.create({ data: {
      tenantId, clientId: input.clientId, caseId: input.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic',
      status: 'SENT', sentById: w.adminId, dedupeKey,
    } });
    return { status: 'sent' as const, notificationId: row.id, dedupeKey };
  } };

  const post = (action: string, actor = w.adminId) => http(app.getHttpServer()).post(`/expense-requests/${w.expenseRequestId}/${action}`).set('x-test-user-id', actor).send({});
  const taskByKey = (dedupeKey: string) => db.task.findUniqueOrThrow({ where: { dedupeKey } });
  /** İki üretici aynı kuralı uygular: gönderim takibi ve gecikme görevi. */
  const PRODUCERS = {
    EXPENSE_SENT_FOLLOWUP: async () => {
      const sent = await post('send-email');
      expect([sent.status, sent.body]).toEqual([201, expect.objectContaining({ success: true })]);
      return taskByKey(`EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}`);
    },
    EXPENSE_OVERDUE_FOLLOWUP: async () => {
      await db.clientNotification.create({ data: {
        tenantId: w.tenantId, clientId: w.clientId, caseId: w.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic',
        status: 'SENT', sentById: w.adminId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${w.expenseRequestId}:${++version}`,
      } });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { dueDate: new Date(Date.now() - 2 * DAY) } });
      const marked = await post('create-overdue-task');
      expect(marked.status).toBe(201);
      return taskByKey(`EXPENSE_OVERDUE:${w.expenseRequestId}:1`);
    },
  };
  type Producer = keyof typeof PRODUCERS;
  const producers = Object.keys(PRODUCERS) as Producer[];

  const lawyerOf = async (key: string, role: 'USER' | 'VIEWER' = 'USER') => {
    const userId = await createWorldUser(db, w, key, role);
    const card = await db.lawyer.create({ data: { tenantId: w.tenantId, name: 'Synthetic', surname: key, userId } });
    return { userId, cardId: card.id };
  };
  const setResponsible = (data: { responsibleLawyerId?: string; responsibleStaffId?: string }) => db.case.update({ where: { id: w.caseId }, data });
  const responsibleLawyer = async (role: 'USER' | 'VIEWER' = 'USER') => {
    const person = await lawyerOf('responsible', role);
    await setResponsible({ responsibleLawyerId: person.cardId });
    return person;
  };
  const assignments = (taskId: string) => db.taskHistoryEvent.findMany({ where: { tenantId: w.tenantId, taskId, eventType: 'ASSIGNEE_CHANGED' } });
  const expectAssigned = async (producer: Producer, taskId: string, userId: string) => {
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect([task.assigneeId, task.status, task.createdById]).toEqual([userId, 'PENDING', w.adminId]);
    expect(await assignments(taskId)).toEqual([expect.objectContaining({
      actorType: 'SYSTEM', actorUserId: null, authoritySource: 'SYSTEM_PRODUCER', fromValue: null, toValue: userId, details: { producer },
    })]);
  };
  const expectPool = async (taskId: string) => {
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect([task.assigneeId, task.status]).toEqual([null, 'PENDING']);
    expect(await assignments(taskId)).toEqual([]);
  };

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
    class Identity implements CanActivate {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id'] ?? '') } });
        if (!user?.isActive) throw new UnauthorizedException();
        req.user = user; return true;
      }
    }
    const writer = new AccountingJournalWriterService(db);
    const audit = new AuditService(db);
    const scope = new WorkScopePermissionService(db, audit);
    notification = new ExpenseNotificationService(db, {} as never, { get: () => undefined } as never, sendDispatcher as never,
      new TaskAssignmentService(audit, new PersonAvailabilityService(), scope), scope);
    const requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never, notification, { dispatch: jest.fn() } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer, undefined, scope,
      undefined, undefined, undefined, new CaseViewScopeService(db, scope));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseNotificationService, useValue: notification },
      ...[ExpenseGateService, ExpenseViewService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    for (const name of FLAGS) delete process.env[name];
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    await allowCaseTaskCreate(db, w.tenantId, w.adminId); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    await db.office.create({ data: { tenantId: w.tenantId, name: 'Synthetic Office',
      bankAccounts: { create: { bankName: 'Synthetic Bank', iban: 'TR000000000000000000000000', accountName: 'Synthetic Office', isDefault: true } } } });
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id, isResponsible: true } });
    await db.expenseRequestItem.create({ data: {
      expenseRequestId: w.expenseRequestId, itemCode: 'SYNTHETIC_ITEM', label: 'Sentetik kalem', suggestedAmount: D(1000), finalAmount: D(1000),
    } });
  });
  afterEach(async () => {
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } });
    await db.personAbsence.deleteMany({ where: { tenantId: w.tenantId } });
    await db.case.updateMany({ where: { tenantId: w.tenantId }, data: { responsibleLawyerId: null, responsibleStaffId: null } });
    await db.staffMember.deleteMany({ where: { tenantId: w.tenantId } });
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    FLAGS.forEach((name, i) => { if (originalFlags[i] === undefined) delete process.env[name]; else process.env[name] = originalFlags[i]; });
    await app?.close();
    await db?.$disconnect();
  });

  describe.each(producers)('%s', (producer) => {
    it('sorumlu avukat → görev ona atanır; atama görev geçmişinde ve talep başına tek görev', async () => {
      const { userId } = await responsibleLawyer();
      const task = await PRODUCERS[producer]();
      await expectAssigned(producer, task.id, userId);
      expect(await db.task.count({ where: { tenantId: w.tenantId } })).toBe(1);
    });

    it('sorumlu personel → görev ona atanır', async () => {
      const userId = await createWorldUser(db, w, 'staff');
      const card = await db.staffMember.create({ data: { tenantId: w.tenantId, firstName: 'Synthetic', lastName: 'Staff', staffType: 'OFIS_KATIBI', userId } });
      await setResponsible({ responsibleStaffId: card.id });
      const task = await PRODUCERS[producer]();
      await expectAssigned(producer, task.id, userId);
    });

    it('Dosya Sorumlusu yoksa görev havuza düşer; hukuki sorumlu avukat onun yerine geçmez', async () => {
      const task = await PRODUCERS[producer]();
      await expectPool(task.id);
    });

    it.each(['pasif kart', 'pasif hesap', 'hesabı olmayan kart', 'izinli', 'görüntüleyici', 'ayrılışı süren'])('%s sorumlu → görev havuza düşer', async (state) => {
      const { userId, cardId } = await responsibleLawyer(state === 'görüntüleyici' ? 'VIEWER' : 'USER');
      if (state === 'pasif kart') await db.lawyer.update({ where: { id: cardId }, data: { isActive: false } });
      if (state === 'pasif hesap') await db.user.update({ where: { id: userId }, data: { isActive: false } });
      if (state === 'hesabı olmayan kart') await db.lawyer.update({ where: { id: cardId }, data: { userId: null } });
      if (state === 'izinli') await db.personAbsence.create({ data: { tenantId: w.tenantId, lawyerId: cardId, startsAt: new Date(`${turkeyToday()}T00:00:00.000Z`), createdById: w.adminId } });
      if (state === 'ayrılışı süren') await db.auditLog.create({ data: { tenantId: w.tenantId, userId: w.adminId, action: 'OFFICE_ACCESS_FROZEN', entityType: 'LAWYER', entityId: cardId, decisionResult: 'SUCCESS', actorType: 'USER' } });
      const task = await PRODUCERS[producer]();
      await expectPool(task.id);
    });

    it('görünüm kapsamı bayrakları açıkken de Dosya Sorumlusuna atanır', async () => {
      const { userId } = await responsibleLawyer();
      for (const name of FLAGS) process.env[name] = 'true';
      const task = await PRODUCERS[producer]();
      await expectAssigned(producer, task.id, userId);
    });

    it('sorumlu, işlemi yapan kişinin kendisi olabilir', async () => {
      const own = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
      await setResponsible({ responsibleLawyerId: own.id });
      const task = await PRODUCERS[producer]();
      await expectAssigned(producer, task.id, w.adminId);
    });

    it('eşzamanlı iki çağrı tek görev ve tek atama üretir', async () => {
      const { userId } = await responsibleLawyer();
      if (producer === 'EXPENSE_OVERDUE_FOLLOWUP') {
        await db.clientNotification.create({ data: {
          tenantId: w.tenantId, clientId: w.clientId, caseId: w.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic',
          status: 'SENT', sentById: w.adminId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${w.expenseRequestId}:${++version}`,
        } });
        await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { dueDate: new Date(Date.now() - 2 * DAY) } });
      }
      const action = producer === 'EXPENSE_OVERDUE_FOLLOWUP' ? 'create-overdue-task' : 'send-email';
      const responses = await Promise.all([post(action).then((r) => r), post(action).then((r) => r)]);
      expect(responses.map((r) => r.status)).toEqual([201, 201]);
      const tasks = await db.task.findMany({ where: { tenantId: w.tenantId } });
      expect(tasks).toHaveLength(1);
      await expectAssigned(producer, tasks[0].id, userId);
    });
  });

  it('açık gecikme görevi varken yeniden işaretleme atamayı değiştirmez', async () => {
    const { userId } = await responsibleLawyer();
    const task = await PRODUCERS.EXPENSE_OVERDUE_FOLLOWUP();
    const other = await lawyerOf('other');
    await setResponsible({ responsibleLawyerId: other.cardId });
    const again = await post('create-overdue-task');
    expect([again.status, again.body.id]).toEqual([201, task.id]);
    await expectAssigned('EXPENSE_OVERDUE_FOLLOWUP', task.id, userId);
  });

  it('uygulama modülü ortak atama servisini gerçekten sağlar (isteğe bağlı bağımlılık sessizce boş kalmaz)', async () => {
    const module = await Test.createTestingModule({ imports: [TaskModule] }).overrideProvider(PrismaService).useValue(db)
      .useMocker((token) => (token === PrismaService ? db : {})).compile();
    expect(module.get(TaskAssignmentService)).toBeInstanceOf(TaskAssignmentService);
    expect(Reflect.getMetadata('imports', ExpenseRequestModule)).toContain(TaskModule);
    expect(Reflect.getMetadata('exports', TaskModule)).toContain(TaskAssignmentService);
  });

  it('sorumlunun dosya kapsamı doğrulanamazsa atama yapılmaz; gönderim izi yine yazılır', async () => {
    await responsibleLawyer();
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = 'true';
    // İzin servisi verilmeyen atama servisi: `candidateCanWrite` kapsamı çözemez ve reddeder.
    const unresolved = new ExpenseNotificationService(db, {} as never, { get: () => undefined } as never, sendDispatcher as never, new TaskAssignmentService());
    expect((await unresolved.sendExpenseRequest(w.tenantId, w.expenseRequestId, w.adminId)).success).toBe(true);
    await expectPool((await taskByKey(`EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}`)).id);
    expect(await db.expenseAuditLog.count({ where: { expenseRequestId: w.expenseRequestId, action: 'EMAIL_SENT' } })).toBe(1);
  });

  it('sistem aktörlü gönderimde de görev sorumluya atanır', async () => {
    const { userId } = await responsibleLawyer();
    expect((await notification.sendExpenseRequest(w.tenantId, w.expenseRequestId, 'system')).success).toBe(true);
    const task = await taskByKey(`EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}`);
    expect([task.assigneeId, task.createdById]).toEqual([userId, null]);
    expect(await assignments(task.id)).toHaveLength(1);
  });

  it('kart kilidi beklenirken Dosya Sorumlusu değişirse görev eski sorumluya atanmaz (havuza düşer)', async () => {
    const { cardId } = await responsibleLawyer();
    const other = await lawyerOf('other');
    let sending: Promise<unknown> = Promise.resolve();
    await db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM "Lawyer" WHERE id = ${cardId} FOR UPDATE`;
      sending = post('send-email').then((r) => r.status);
      for (let i = 0; ; i++) {
        const [block] = await tx.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
        if (block.waiting) break;
        if (i > 200) throw new Error('Kilit beklemesi gözlenmedi');
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      await tx.case.update({ where: { id: w.caseId }, data: { responsibleLawyerId: other.cardId } });
    }, { timeout: 15_000 });
    expect(await sending).toBe(201);
    await expectPool((await taskByKey(`EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}`)).id);
  });
});
