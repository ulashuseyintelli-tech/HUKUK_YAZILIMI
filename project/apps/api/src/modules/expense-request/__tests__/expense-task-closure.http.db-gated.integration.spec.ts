import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as http from 'supertest';
import { allowCaseTaskCreate } from '../../../../test/case-task-permission';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientOffsetService } from '../../client-settlement/client-offset.service';
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';
import { cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, D, offsetDto, remainingFootprint, RemainingWorld } from './expense-remaining-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-4 follow-up task link / closure requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-4 (§3.8, kabul 09) — takip görevinin talebe bağlanması ve kapanışı.
 *
 * Üç üretici ayrı izlenir:
 *  - A "Masraf Takibi": ilk gerçek gönderimde açılır, `EXPENSE_SENT_FOLLOWUP:<talep>` anahtarıyla talebe bağlanır.
 *  - B gecikme görevi: `EXPENSE_OVERDUE:<talep>:<sıra>` anahtarı + (anahtar öncesi düzenden) `taskId` bağı.
 *  - C gönderim hatası görevi: `EXPENSE_EMAIL_NOT_SENT:<talep>`; yalnız gerçek gönderim kanıtıyla kapanır.
 *
 * Ölçülen katman: gerçek HTTP + controller + rol koruması + gerçek `ExpenseRequestService` (ödeme, iptal, gönderim ön
 * kapısı, gönderim hatası görevi üreticisi) + gerçek `ExpenseNotificationService` (gönderim, gecikme görevi) + tek
 * kullanımlık PostgreSQL. Kimlik doğrulama (JWT) test kimliğiyle, CPE kararı "izinli" ikamesiyle değiştirilir. E-posta
 * sağlayıcısı çağrılmaz: dağıtıcı ikamedir ve gerçek dağıtıcının bıraktığı kalıcı izi (bildirim satırı; aynı anahtarda
 * mevcut satır varsa `skipped`) yazar. Mahsup GERÇEK `ClientOffsetService` ile yazılır. "Kontrolde" görev, olağan yoldan
 * yalnız anahtarsız kullanıcı görevinde oluşabildiği için satıra doğrudan kurulur. Bütün kayıtlar sentetiktir.
 *
 * Yarış testinde sıra denetlenir: ayrı bağlantı görev satırını kilitleyip kullanıcı kapanışını yazar (commit etmez), tam
 * ödeme isteğinin o kilidin ardında beklediği `pg_blocking_pids` ile doğrulanır, kilit bırakılır ve son durum okunur.
 */
dbDescribe('F07 R03 PR-4 — takip görevi: açılış anahtarı, tekillik ve kapanış (HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let requests: ExpenseRequestService;
  let offsets: ClientOffsetService;
  let w: RemainingWorld;
  const DAY = 86_400_000;
  const FIXED = new Date('2026-01-02T08:00:00.000Z');
  const paymentDispatch = jest.fn().mockResolvedValue({ status: 'sent' });
  /** Dağıtıcı ikamesinin bu çağrıda yazacağı kalıcı bildirim durumu; `contentVersion` yeni içerik (yeni anahtar) demektir. */
  let delivery: 'SENT' | 'PENDING' | 'FAILED' = 'SENT';
  let contentVersion = 1;
  const sendDispatcher = { dispatch: async (tenantId: string, _userId: string, input: { clientId: string; caseId?: string; refId: string }) => {
    const dedupeKey = `EXPENSE_REQUEST:ExpenseRequest:${input.refId}:${contentVersion}`;
    const existing = await db.clientNotification.findFirst({ where: { tenantId, dedupeKey } });
    if (existing) return { status: 'skipped' as const, notificationId: existing.id, dedupeKey };
    const row = await db.clientNotification.create({ data: {
      tenantId, clientId: input.clientId, caseId: input.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic',
      status: delivery, sentById: w.adminId, dedupeKey,
    } });
    return delivery === 'SENT'
      ? { status: 'sent' as const, notificationId: row.id, dedupeKey }
      : { status: 'failed' as const, notificationId: row.id, dedupeKey, error: 'synthetic' };
  } };

  const call = (path: string, body: object = {}, actor = w.adminId) => http(app.getHttpServer()).post(path).set('x-test-user-id', actor).send(body);
  const send = (requestId = w.expenseRequestId) => call(`/expense-requests/${requestId}/send-email`);
  const mark = (requestId = w.expenseRequestId) => call(`/expense-requests/${requestId}/create-overdue-task`);
  const cancel = (reason = 'Sentetik iptal gerekçesi', requestId = w.expenseRequestId) => call(`/expense-requests/${requestId}/cancel`, { reason });
  const pay = (amount: number, key: string, requestId = w.expenseRequestId) => call(`/expense-requests/${requestId}/payment`, {
    idempotencyKey: `synthetic-${key}-${w.suffix}`, amount, paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER', reference: 'SYNTHETIC-REF',
  });
  const followupKey = (requestId = w.expenseRequestId) => `EXPENSE_SENT_FOLLOWUP:${requestId}`;
  const overdueKey = (sequence: number, requestId = w.expenseRequestId) => `EXPENSE_OVERDUE:${requestId}:${sequence}`;
  const notSentKey = (requestId = w.expenseRequestId) => `EXPENSE_EMAIL_NOT_SENT:${requestId}`;
  const requestRow = (id = w.expenseRequestId) => db.expenseRequest.findUniqueOrThrow({ where: { id } });
  const taskRow = (id: string) => db.task.findUniqueOrThrow({ where: { id } });
  const taskByKey = (dedupeKey: string) => db.task.findUnique({ where: { dedupeKey } });
  const seedTask = async (data: Record<string, unknown> = {}) => (await db.task.create({ data: {
    tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik görev', status: 'PENDING', createdById: w.adminId, ...data,
  } as never })).id;
  /** Aynı dosyada, aynı müvekkile ait ikinci (başka) masraf talebi. */
  const otherRequest = async () => (await db.expenseRequest.create({ data: {
    tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(250), paidTotal: D(0), currency: 'TRY',
    status: 'SENT', expenseApprovalStatus: 'APPROVED',
  } })).id;
  const closedBySystem = { status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM', completedByUserId: null };
  const completedEvents = (id: string) => db.taskHistoryEvent.findMany({
    where: { tenantId: w.tenantId, taskId: id, eventType: 'STATUS_CHANGED' },
  });
  const expectTrace = async (id: string, producer: string, fromValue = 'PENDING') => {
    expect(await completedEvents(id)).toEqual([expect.objectContaining({
      actorType: 'SYSTEM', actorUserId: null, authoritySource: 'SYSTEM_PRODUCER',
      fromValue, toValue: 'COMPLETED', details: { producer },
    })]);
  };
  const expectClosedBySystem = async (id: string) => {
    const task = await taskRow(id);
    expect({ status: task.status, resolutionType: task.resolutionType, completedByUserId: task.completedByUserId }).toEqual(closedBySystem);
    expect(task.completedAt).toBeInstanceOf(Date);
    // Sistem kapanışı inceleme alanlarına ve atamaya yazmaz.
    expect([task.reviewStatus, task.reviewedAt, task.reviewedByUserId, task.assigneeId]).toEqual([null, null, null, null]);
  };
  /** Gerçek ilk gönderim (dağıtıcı ikamesi SENT satırını yazar) → A görevi. */
  const realFirstSend = async (requestId = w.expenseRequestId) => {
    const sent = await send(requestId);
    expect([sent.status, sent.body.success, sent.body.newlySent]).toEqual([201, true, true]);
    const task = await taskByKey(followupKey(requestId));
    return task!;
  };
  /** Gerçek gönderim + vadesi geçmiş talepte gerçek gecikme işaretlemesi → A ve B görevleri. */
  const sendAndMarkOverdue = async () => {
    const a = await realFirstSend();
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { dueDate: new Date(Date.now() - DAY) } });
    const marked = await mark();
    expect(marked.status).toBe(201);
    return { a: a.id, b: marked.body.id as string };
  };
  /** Kullanıcının bıraktığı, sistemin DOKUNMAYACAĞI üç görev durumu. */
  const PROTECTED: Record<string, Record<string, unknown>> = {
    'kullanıcının tamamladığı': { status: 'COMPLETED', completedAt: FIXED, resolutionType: 'MANUAL', completedByUserId: 'ACTOR' },
    'kullanıcının iptal ettiği': { status: 'CANCELLED' },
    'Kontrolde bekleyen': { status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'AWAITING', reviewSubmittedAt: FIXED, reviewSubmittedByUserId: 'ACTOR' },
  };
  const protectedState = (name: string) => Object.fromEntries(Object.entries(PROTECTED[name]).map(([k, v]) => [k, v === 'ACTOR' ? w.adminId : v]));
  /** Talebe üç ayrı yoldan bağlı (takip anahtarı, gecikme anahtarı, `taskId`) ve verilen durumda üç görev kurar. */
  const seedBoundTasks = async (state: Record<string, unknown>) => {
    const ids = [
      await seedTask({ ...state, dedupeKey: followupKey() }),
      await seedTask({ ...state, dedupeKey: overdueKey(1) }),
      await seedTask({ ...state }),
    ];
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: ids[2] } });
    return ids;
  };
  const snapshot = (ids: string[]) => db.task.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
  const allTasks = () => db.task.findMany({ where: { tenantId: { in: [w.tenantId, w.foreignTenantId] } }, orderBy: { id: 'asc' } });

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
    const settlementRead = new ClientSettlementReadService(db);
    const notification = new ExpenseNotificationService(db, {} as never, { get: () => undefined } as never, sendDispatcher as never,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never,
      notification, { dispatch: paymentDispatch } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseNotificationService, useValue: notification },
      { provide: ExpenseGateService, useValue: new ExpenseGateService(db, settlementRead) },
      ...[ExpenseViewService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    offsets = new ClientOffsetService(db, new AuditService(db), settlementRead);
  });
  beforeEach(async () => {
    delete process.env[FLAG];
    delivery = 'SENT';
    contentVersion = 1;
    paymentDispatch.mockClear();
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    await allowCaseTaskCreate(db, w.tenantId, w.adminId); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    // F07 K1: masraf e-postası yalnız büronun kendi varsayılan hesabıyla gider.
    await db.office.create({ data: { tenantId: w.tenantId, name: 'Synthetic Office',
      bankAccounts: { create: { bankName: 'Synthetic Bank', iban: 'TR000000000000000000000000', accountName: 'Synthetic Office', isDefault: true } } } });
    // Gönderim ön kapısı (PR-3) dosyaya bağlı avukat ister: yönetici hesabının avukat kartı dosyaya bağlanır; talebe kalem eklenir.
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    await db.expenseRequestItem.create({ data: {
      expenseRequestId: w.expenseRequestId, itemCode: 'SYNTHETIC_ITEM', label: 'Sentetik kalem', suggestedAmount: D(1000), finalAmount: D(1000),
    } });
  });
  afterEach(async () => {
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } }).catch(() => undefined);
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  describe('A — "Masraf Takibi" görevi talebe üretici anahtarıyla bağlanır; talep başına tek görev', () => {
    it('ilk gerçek gönderim görevi EXPENSE_SENT_FOLLOWUP:<talep> anahtarıyla açar; atama davranışı değişmez', async () => {
      const task = await realFirstSend();
      expect(task).not.toBeNull();
      const kase = await db.case.findUniqueOrThrow({ where: { id: w.caseId } });
      expect({ tenantId: task.tenantId, caseId: task.caseId, title: task.title, status: task.status, createdById: task.createdById, assigneeId: task.assigneeId })
        .toEqual({ tenantId: w.tenantId, caseId: w.caseId, title: `Masraf Takibi - ${kase.fileNumber}`, status: 'PENDING', createdById: w.adminId, assigneeId: null });
      // Bağ yalnız anahtardır: gecikme görevi bağı (`taskId`) gönderimle yazılmaz.
      expect((await requestRow()).taskId).toBeNull();
      expect(await db.task.count({ where: { tenantId: w.tenantId } })).toBe(1);
    });

    it('aynı içerikle tekrar çağrı ve yeni içerikle ikinci gerçek gönderim ikinci takip görevi açmaz', async () => {
      const first = await realFirstSend();
      const again = await send();
      expect([again.status, again.body.success, again.body.newlySent]).toEqual([201, true, false]);
      contentVersion = 2;
      const resent = await send();
      expect([resent.status, resent.body.success, resent.body.newlySent]).toEqual([201, true, true]);
      expect(await db.expenseAuditLog.count({ where: { expenseRequestId: w.expenseRequestId, action: 'EMAIL_SENT' } })).toBe(2);
      const tasks = await db.task.findMany({ where: { tenantId: w.tenantId } });
      expect(tasks.map((t) => [t.id, t.dedupeKey, t.status])).toEqual([[first.id, followupKey(), 'PENDING']]);
    });

    it.each(['User', 'Case'])('teslim izi %s kilidini beklerken eski görev satırını tutmaz', async parent => {
      const old = await seedTask({ dedupeKey: notSentKey() });
      const dispatch = sendDispatcher.dispatch;
      let ready!: () => void;
      const delivered = new Promise<void>(resolve => { ready = resolve; });
      let resume!: () => void;
      const proceed = new Promise<void>(resolve => { resume = resolve; });
      sendDispatcher.dispatch = async (...args) => {
        const receipt = await dispatch(...args);
        ready();
        await proceed;
        return receipt;
      };
      const sending = send().then(res => res.status);
      try {
        await Promise.race([delivered, sending.then(() => { throw new Error('Teslimden önce yanıt'); })]);
        const available = await db.$transaction(async tx => {
          const [{ pid }] = parent === 'User'
            ? await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM "User" WHERE id = ${w.adminId} FOR UPDATE`
            : await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM "Case" WHERE id = ${w.caseId} FOR UPDATE`;
          resume();
          for (let i = 0; i < 100; i++) {
            const [block] = await tx.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
              SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
            if (block.waiting) return tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Task" WHERE id = ${old} FOR UPDATE SKIP LOCKED`;
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          throw new Error('Kilit beklemesi gözlenmedi');
        }, { timeout: 15_000 });
        expect(await sending).toBe(201);
        expect(available).toEqual([{ id: old }]);
        await expectTrace(old, 'EXPENSE_EMAIL_SENT');
      } finally {
        resume();
        sendDispatcher.dispatch = dispatch;
        await sending;
      }
    });

    it('eşzamanlı iki gerçek gönderim (iki ayrı teslim) tek takip görevi üretir', async () => {
      // İki ayrı bildirim satırı = iki ayrı kalıcı teslim; ikisi de teslim işlemine girer, talep satırı kilidi sıraya koyar.
      const dispatch = sendDispatcher.dispatch;
      let version = 0;
      sendDispatcher.dispatch = async (tenantId, userId, input) => { contentVersion = ++version; return dispatch(tenantId, userId, input); };
      try {
        const [a, b] = await Promise.all([send().then((res) => res), send().then((res) => res)]);
        expect([a.status, a.body.success, b.status, b.body.success]).toEqual([201, true, 201, true]);
        expect(a.body.notificationId).not.toBe(b.body.notificationId);
      } finally { sendDispatcher.dispatch = dispatch; }
      expect(await db.expenseAuditLog.count({ where: { expenseRequestId: w.expenseRequestId, action: 'EMAIL_SENT' } })).toBe(2);
      const tasks = await db.task.findMany({ where: { tenantId: w.tenantId } });
      expect(tasks.map((t) => [t.dedupeKey, t.status])).toEqual([[followupKey(), 'PENDING']]);
    });

    it('talebin anahtarını taşıyan görev zaten varsa (gönderim kaydı olmasa da) gönderim geçer ve ikinci görev açılmaz', async () => {
      const existing = await seedTask({ title: 'Masraf Takibi - önceden bağlı', dedupeKey: followupKey(), status: 'COMPLETED', completedAt: FIXED, resolutionType: 'MANUAL', completedByUserId: w.adminId });
      const before = await taskRow(existing);
      const sent = await send();
      expect([sent.status, sent.body.success, sent.body.newlySent]).toEqual([201, true, true]);
      expect(await db.expenseAuditLog.count({ where: { expenseRequestId: w.expenseRequestId, action: 'EMAIL_SENT' } })).toBe(1);
      expect((await requestRow()).status).toBe('SENT');
      // Kapanmış görev yeniden açılmaz, yenisi de açılmaz.
      expect(await db.task.findMany({ where: { tenantId: w.tenantId } })).toEqual([before]);
    });

    it('başka talebin gönderimi kendi anahtarıyla ayrı görev açar (anahtar talep kimliğini taşır)', async () => {
      const first = await realFirstSend();
      const other = await otherRequest();
      await db.expenseRequestItem.create({ data: { expenseRequestId: other, itemCode: 'SYNTHETIC_ITEM', label: 'Sentetik kalem', suggestedAmount: D(250), finalAmount: D(250) } });
      const second = await realFirstSend(other);
      expect(second.id).not.toBe(first.id);
      expect((await db.task.findMany({ where: { tenantId: w.tenantId }, orderBy: { createdAt: 'asc' } })).map((t) => t.dedupeKey)).toEqual([followupKey(), followupKey(other)]);
    });
  });

  describe('tam ödeme: yalnız bu talebe bağlı AÇIK takip / gecikme görevleri kapanır (kabul 09)', () => {
    it('A ve B kapanır; başka talebin görevleri, ilgisiz görev, anahtarsız eski "Masraf Takibi" ve gönderim hatası görevi değişmez', async () => {
      const { a, b } = await sendAndMarkOverdue();
      expect([(await requestRow()).status, (await requestRow()).taskId, (await taskRow(b)).dedupeKey]).toEqual(['OVERDUE', b, overdueKey(1)]);
      const other = await otherRequest();
      const kase = await db.case.findUniqueOrThrow({ where: { id: w.caseId } });
      const untouched = [
        await seedTask({ dedupeKey: followupKey(other) }),
        await seedTask({ dedupeKey: overdueKey(1, other) }),
        await seedTask({ title: 'İlgisiz elle görev' }),
        // Anahtar öncesi düzenden kalan görev: ad benzerliğiyle talebe bağlanmaz.
        await seedTask({ title: `Masraf Takibi - ${kase.fileNumber}` }),
        await seedTask({ dedupeKey: notSentKey(), createdById: null }),
      ];
      const before = await snapshot(untouched);

      const paid = await pay(1000, 'full');
      expect([paid.status, paid.body.status]).toEqual([201, 'PAID']);
      await expectClosedBySystem(a);
      await expectTrace(a, 'EXPENSE_PAYMENT');
      await expectClosedBySystem(b);
      await expectTrace(b, 'EXPENSE_PAYMENT');
      expect(await snapshot(untouched)).toEqual(before);
      expect((await requestRow()).taskId).toBe(b);
    });

    it('anahtar öncesi düzenden kalan, yalnız `taskId` ile bağlı açık görev de kapanır', async () => {
      const legacy = await seedTask({ title: 'Masraf takibi - eski bağ' });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: legacy } });
      expect((await pay(1000, 'legacy')).status).toBe(201);
      await expectClosedBySystem(legacy);
      await expectTrace(legacy, 'EXPENSE_PAYMENT');
    });

    it.each([
      ['inceleme durumu boş', { status: 'IN_PROGRESS', reviewStatus: null }],
      ['incelemesi reddedilmiş', { status: 'IN_PROGRESS', reviewStatus: 'REJECTED' }],
      ['revizyon istenmiş', { status: 'IN_PROGRESS', reviewStatus: 'REVISION_REQUESTED' }],
    ])('devam eden ve Kontrolde OLMAYAN görev (%s) açıktır: üç bağ yolunda da kapanır', async (_name, state) => {
      const ids = await seedBoundTasks(state);
      expect((await pay(1000, 'in-progress')).status).toBe(201);
      for (const id of ids) {
        const task = await taskRow(id);
        expect({ status: task.status, resolutionType: task.resolutionType, completedByUserId: task.completedByUserId }).toEqual(closedBySystem);
        // İnceleme alanına yazılmaz: önceki değer aynen kalır.
        expect(task.reviewStatus).toBe(state.reviewStatus);
        await expectTrace(id, 'EXPENSE_PAYMENT', 'IN_PROGRESS');
      }
    });

    it.each(Object.keys(PROTECTED))('%s görev değişmez ve ödemeyi engellemez (üç bağ yolunda da satır bayt bayt aynı)', async (name) => {
      const ids = await seedBoundTasks(protectedState(name));
      const before = await snapshot(ids);
      const paid = await pay(1000, 'protected');
      expect([paid.status, paid.body.status]).toEqual([201, 'PAID']);
      expect(await snapshot(ids)).toEqual(before);
      for (const id of ids) expect(await completedEvents(id)).toEqual([]);
      expect(await db.expensePayment.count({ where: { expenseRequestId: w.expenseRequestId } })).toBe(1);
    });

    it('kısmi ödeme hiçbir görevi kapatmaz; kalan tutarın ödenmesiyle kapanır', async () => {
      const { a, b } = await sendAndMarkOverdue();
      const before = await snapshot([a, b]);
      const partial = await pay(400, 'partial');
      expect([partial.status, partial.body.status]).toEqual([201, 'PARTIAL']);
      expect(await snapshot([a, b])).toEqual(before);
      const rest = await pay(600, 'rest');
      expect([rest.status, rest.body.status]).toEqual([201, 'PAID']);
      await expectClosedBySystem(a);
      await expectTrace(a, 'EXPENSE_PAYMENT');
      await expectClosedBySystem(b);
      await expectTrace(b, 'EXPENSE_PAYMENT');
    });

    it('aynı anahtarla tekrarlanan tam ödeme görevlere ikinci kez yazmaz', async () => {
      const { a, b } = await sendAndMarkOverdue();
      expect((await pay(1000, 'replay')).status).toBe(201);
      const before = await snapshot([a, b]);
      const replay = await pay(1000, 'replay');
      expect([replay.status, replay.body.idempotentReplay]).toEqual([201, true]);
      for (const id of [a, b]) await expectTrace(id, 'EXPENSE_PAYMENT');
      expect(await snapshot([a, b])).toEqual(before);
    });
  });

  describe('tam ödeme: `taskId` bağı başka büro ya da dosyayı gösteriyorsa 409 ile işlem geri alınır', () => {
    const refused = async (taskId: string) => {
      const a = await realFirstSend();
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId } });
      const before = { money: await remainingFootprint(db, w), tasks: await allTasks(), request: await requestRow() };
      const res = await pay(1000, 'scope');
      expect([res.status, res.body.code]).toEqual([409, 'EXPENSE_PAYMENT_TASK_SCOPE_MISMATCH']);
      expect({ money: await remainingFootprint(db, w), tasks: await allTasks(), request: await requestRow() }).toEqual(before);
      // Doğru kapsamdaki açık takip görevi de geri alınan işlemle açık kalır.
      expect((await taskRow(a.id)).status).toBe('PENDING');
      expect(paymentDispatch).not.toHaveBeenCalled();
    };

    it('aynı büroda başka dosyanın görevi', async () => {
      const otherCase = await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P4-OTHER-${w.suffix}` } });
      await refused(await seedTask({ caseId: otherCase.id }));
    });

    it('başka büronun görevi', async () => {
      const foreignCase = await db.case.create({ data: { tenantId: w.foreignTenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P4-FOREIGN-${w.suffix}` } });
      const foreignTask = await db.task.create({ data: { tenantId: w.foreignTenantId, caseId: foreignCase.id, title: 'Sentetik yabancı görev', createdById: w.foreignAdminId } });
      try { await refused(foreignTask.id); } finally {
        await db.task.deleteMany({ where: { tenantId: w.foreignTenantId } });
        await db.case.deleteMany({ where: { tenantId: w.foreignTenantId } });
      }
    });

    it('var olmayan görev kimliği', async () => {
      await refused('synthetic-missing-task');
    });
  });

  it.each([false, true])('rol değişimi işlemi bekleyen gecikme komutunu durdurur (açık görev %s)', async existing => {
    await realFirstSend();
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { dueDate: new Date(Date.now() - DAY) } });
    if (existing) await seedTask({ dedupeKey: overdueKey(1) });
    const before = await requestRow();
    const count = await db.taskHistoryEvent.count({ where: { tenantId: w.tenantId } });
    let result!: Promise<number>;
    let waiting = false;
    await db.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM "User"
        WHERE "tenantId" = ${w.tenantId} AND id = ${w.adminId} FOR UPDATE`;
      await tx.user.update({ where: { id: w.adminId }, data: { role: 'VIEWER' } });
      result = mark().then(res => res.status);
      for (let attempt = 0; attempt < 100; attempt++) {
        const [block] = await tx.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
        if (block.waiting) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    }, { timeout: 15_000 });
    expect(await result).toBe(403);
    expect(waiting).toBe(true);
    expect(await requestRow()).toEqual(before);
    expect(await db.taskHistoryEvent.count({ where: { tenantId: w.tenantId } })).toBe(count);
    expect(!!(await taskByKey(overdueKey(1)))).toBe(existing);
  });

  describe('yarış: kullanıcı görevi kapatırken gelen tam ödeme', () => {
    it.each(['açık', 'yeniden açma', 'bağlama'])('ödeme kilidi bekler. Kullanıcı kapanışı korunur. İkinci görev %s', async kind => {
      const reopen = kind !== 'açık';
      const { a, b } = reopen ? {
        b: await seedTask({ id: w.suffix + '-1', dedupeKey: overdueKey(1) }),
        a: await seedTask({ id: w.suffix + '-2', dedupeKey: followupKey(), ...(kind === 'bağlama' ? { caseId: null } : { status: 'CANCELLED' }) }),
      } : await sendAndMarkOverdue();
      if (reopen) await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: b } });
      const holder = new PrismaClient({ datasources: { db: { url } } });
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => { locked = resolve; });
      let holderPid = 0;
      const hold = holder.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${b} FOR UPDATE`;
        await tx.task.update({ where: { id: b }, data: { status: 'COMPLETED', completedAt: FIXED, resolutionType: 'MANUAL', completedByUserId: w.adminId } });
        holderPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        locked();
        await released;
        if (reopen) await tx.task.update({ where: { id: a }, data: kind === 'bağlama' ? { caseId: w.caseId } : { status: 'PENDING' } });
      }, { timeout: 60_000, maxWait: 20_000 });
      const waiters = async () => Number((await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`)[0].n);
      try {
        await holding;
        // supertest isteği `then` çağrılınca gönderir; yanıt kilit bırakılınca gelir.
        const paying = pay(1000, 'race').then((res) => res);
        let waiting = 0;
        for (let attempt = 0; attempt < 200 && waiting !== 1; attempt += 1) {
          waiting = await waiters();
          if (waiting !== 1) await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(waiting).toBe(1);
        // Kilit tutulurken ödeme commit olmadı.
        expect(await db.expensePayment.count({ where: { expenseRequestId: w.expenseRequestId } })).toBe(0);

        release();
        await hold;
        let paid = await paying;
        if (kind === 'bağlama') {
          expect(paid.status).toBe(409);
          expect(await db.expensePayment.count({ where: { expenseRequestId: w.expenseRequestId } })).toBe(0);
          expect((await remainingFootprint(db, w)).ledger).toEqual([]);
          expect(await completedEvents(a)).toEqual([]);
          paid = await pay(1000, 'race');
        }
        expect([paid.status, paid.body.status]).toEqual([201, 'PAID']);
      } finally {
        release();
        await hold.catch(() => undefined);
        await holder.$disconnect();
      }
      expect(await db.expensePayment.count({ where: { expenseRequestId: w.expenseRequestId } })).toBe(1);
      expect((await remainingFootprint(db, w)).ledger).toEqual(['CREDIT:1000.00']);
      const kept = await taskRow(b);
      expect(await completedEvents(b)).toEqual([]);
      expect({ status: kept.status, resolutionType: kept.resolutionType, completedByUserId: kept.completedByUserId, completedAt: kept.completedAt })
        .toEqual({ status: 'COMPLETED', resolutionType: 'MANUAL', completedByUserId: w.adminId, completedAt: FIXED });
      // Aynı talebin açık takip görevi aynı ödemede kapanır.
      await expectClosedBySystem(a);
      await expectTrace(a, 'EXPENSE_PAYMENT');
    });
  });

  describe('iptal: yalnız bu talebe bağlı AÇIK takip / gecikme görevleri kapanır', () => {
    it('A ve B kapanır; başka talebin görevi, ilgisiz görev ve gönderim hatası görevi değişmez; aynı gerekçeyle tekrar yazmaz', async () => {
      const { a, b } = await sendAndMarkOverdue();
      const other = await otherRequest();
      const untouched = [
        await seedTask({ dedupeKey: followupKey(other) }),
        await seedTask({ title: 'İlgisiz elle görev' }),
        await seedTask({ dedupeKey: notSentKey(), createdById: null }),
      ];
      const before = await snapshot(untouched);

      const cancelled = await cancel();
      expect([cancelled.status, cancelled.body.status]).toEqual([201, 'CANCELLED']);
      await expectClosedBySystem(a);
      await expectTrace(a, 'EXPENSE_CANCEL');
      await expectClosedBySystem(b);
      await expectTrace(b, 'EXPENSE_CANCEL');
      expect(await snapshot(untouched)).toEqual(before);

      const closed = await snapshot([a, b]);
      const again = await cancel();
      expect([again.status, again.body.status]).toEqual([201, 'CANCELLED']);
      expect(await snapshot([a, b])).toEqual(closed);
    });

    it('anahtar öncesi düzenden kalan, yalnız `taskId` ile bağlı açık görev iptalde de kapanır; aynı dosyadaki anahtarsız başka görev değişmez', async () => {
      const legacy = await seedTask({ title: 'Masraf takibi - eski bağ' });
      const unrelated = await seedTask({ title: 'İlgisiz elle görev' });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: legacy } });
      const before = await taskRow(unrelated);
      const cancelled = await cancel();
      expect([cancelled.status, cancelled.body.status]).toEqual([201, 'CANCELLED']);
      await expectClosedBySystem(legacy);
      await expectTrace(legacy, 'EXPENSE_CANCEL');
      expect(await taskRow(unrelated)).toEqual(before);
      expect((await requestRow()).taskId).toBe(legacy);
    });

    it.each(Object.keys(PROTECTED))('%s görev iptalde değişmez (üç bağ yolunda da satır bayt bayt aynı)', async (name) => {
      const ids = await seedBoundTasks(protectedState(name));
      const before = await snapshot(ids);
      expect((await cancel()).status).toBe(201);
      expect((await requestRow()).status).toBe('CANCELLED');
      expect(await snapshot(ids)).toEqual(before);
      for (const id of ids) expect(await completedEvents(id)).toEqual([]);
    });

    it('`taskId` bağı başka dosyanın görevini gösteriyorsa o görev kapatılmaz; iptal geçer, talebin kendi takip görevi kapanır', async () => {
      const a = await realFirstSend();
      const otherCase = await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P4-OTHER-${w.suffix}` } });
      const foreign = await seedTask({ caseId: otherCase.id });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: foreign } });
      const before = await taskRow(foreign);
      expect((await cancel()).status).toBe(201);
      expect(await taskRow(foreign)).toEqual(before);
      await expectClosedBySystem(a.id);
      await expectTrace(a.id, 'EXPENSE_CANCEL');
    });

    it('reddedilen iptal (etkin mahsup) hiçbir görevi değiştirmez', async () => {
      const { a, b } = await sendAndMarkOverdue();
      await offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, 100, 'cancel-refused') as never);
      const before = await snapshot([a, b]);
      const refused = await cancel();
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_CANCEL_ACTIVE_OFFSET']);
      expect(await snapshot([a, b])).toEqual(before);
      expect((await requestRow()).status).toBe('OVERDUE');
    });
  });

  describe('C — gönderim hatası görevi yalnız gerçek gönderim kanıtıyla kapanır', () => {
    /** GERÇEK üretici: dosya açılışında e-posta gönderilemediğinde yazılan görev. */
    const openNotSentTask = async (requestId = w.expenseRequestId) => {
      await requests.recordOpeningExpenseEmailNotSent(w.tenantId, requestId);
      const task = await taskByKey(notSentKey(requestId));
      expect(task?.status).toBe('PENDING');
      return task!.id;
    };

    it('sağlayıcının kabul ettiği gerçek gönderim görevi kapatır; başka talebin gönderim hatası görevi açık kalır', async () => {
      const c = await openNotSentTask();
      const other = await otherRequest();
      const otherC = await openNotSentTask(other);
      const before = await taskRow(otherC);
      await realFirstSend();
      await expectClosedBySystem(c);
      await expectTrace(c, 'EXPENSE_EMAIL_SENT');
      expect(await taskRow(otherC)).toEqual(before);
    });

    it.each(['PENDING', 'FAILED'] as const)('teslimi doğrulanmayan deneme (bildirim %s) görevi kapatmaz; kalıcı SENT kanıtı gelince kapanır', async (status) => {
      const c = await openNotSentTask();
      const before = await taskRow(c);
      delivery = status;
      const failed = await send();
      expect([failed.status, failed.body.success]).toEqual([201, false]);
      // Aynı içerikle tekrar: dağıtıcı mevcut satırı bulur (`skipped`), yeniden göndermez.
      const skipped = await send();
      expect([skipped.status, skipped.body.success]).toEqual([201, false]);
      expect(await taskRow(c)).toEqual(before);
      expect(await db.expenseAuditLog.count({ where: { expenseRequestId: w.expenseRequestId, action: 'EMAIL_SENT' } })).toBe(0);
      expect(await taskByKey(followupKey())).toBeNull();

      // Önceki denemenin teslimi sonradan kalıcı SENT olur: uzlaştırılan gerçek başarı görevi kapatır.
      await db.clientNotification.updateMany({ where: { tenantId: w.tenantId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${w.expenseRequestId}:1` }, data: { status: 'SENT' } });
      delivery = 'SENT';
      const reconciled = await send();
      expect([reconciled.status, reconciled.body.success, reconciled.body.newlySent]).toEqual([201, true, false]);
      await expectClosedBySystem(c);
      await expectTrace(c, 'EXPENSE_EMAIL_SENT');
    });

    it.each(Object.keys(PROTECTED).slice(0, 2))('%s gönderim hatası görevi gerçek gönderimde değişmez', async (name) => {
      const c = await openNotSentTask();
      await db.task.update({ where: { id: c }, data: protectedState(name) as never });
      const before = await taskRow(c);
      await realFirstSend();
      expect(await taskRow(c)).toEqual(before);
    });

    it('tam ödeme gönderim hatası görevini kapatmaz (o görev yalnız gönderim kanıtıyla kapanır; iptal için bkz. iptal bölümü)', async () => {
      const c = await openNotSentTask();
      const before = await taskRow(c);
      expect((await pay(1000, 'not-sent')).status).toBe(201);
      expect(await taskRow(c)).toEqual(before);
    });
  });
});
