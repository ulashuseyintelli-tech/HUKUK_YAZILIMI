import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientOffsetService } from '../../client-settlement/client-offset.service';
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { CollectionReversalService } from '../../client-settlement/collection-reversal.service';
import { DispositionPostingService } from '../../client-settlement/disposition-posting.service';
import { seedDefaultMessageTemplates } from '../../message-template/message-template-defaults';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { syncExpenseTasksWithRemaining } from '../expense-task-link';
import { ExpenseViewService } from '../expense-view.service';
import {
  cleanupRemainingWorld, createRemainingWorld, appointWorldFinanceAuthority, grantWorldFinance, D, offsetDto, remainingFootprint, RemainingWorld, seedApprovedReimbursement, seedPostedReimbursement,
} from './expense-remaining-world.fixture';
import { correctExpensePayment } from './expense-correction.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('FINAL R03 K-EK-05 settlement order requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * FINAL R03 B02-EK-3 (= K-EK-05) — mahsup / iade ile kapanan masraf talebi: ekran bilgisi, görev kapanışı, ters kayıt.
 *
 * Tek kural (`isExpenseClosedByOffsetOrReimbursement`): açık durumdaki talebin ortak kalanı bitmiş ve doğrudan ödenen toplamdan
 * küçükse talep mahsup / iade ile kapanmıştır. Kayıtlı durum DEĞİŞMEZ ("ödendi" yalnız nakit ödemeyi anlatır); görünüm, görev
 * kapanışı ve kısmi ödeme e-postası bu kurala uyar. Ters kayıt kalanı yeniden açarsa sistemin kapattığı görevler de açılır.
 *
 * Ölçülen katman: gerçek HTTP (masraf denetleyicisi) + gerçek ödeme / ters kayıt / görünüm / gecikme görevi servisleri + gerçek
 * `ClientOffsetService` (mahsup ve ters kaydı) + gerçek `DispositionPostingService.post` (iade) + tek kullanımlık PostgreSQL.
 * Kimlik doğrulama test kimliğiyle, CPE kararı "izinli" ikamesiyle değiştirilir; ödeme bildirimi dağıtıcısı ikamedir (e-posta
 * çıkmaz), e-posta metni gerçek varsayılan şablon + gerçek şablon doldurucuyla kurulur. Bütün kayıtlar sentetiktir.
 *
 * Son işlemi mahsup, iade ya da onların ters kaydı olan örneklerde görevi kapatan / açan çağrı client-settlement modülünün kendi
 * işlemindedir (`syncExpenseTasksWithRemaining`); iadenin ters kaydı gerçek `CollectionReversalService` (tahsilat iptali) ile yazılır.
 */
dbDescribe('FINAL R03 K-EK-05 — ödeme, mahsup ve iadenin her sırası aynı bilgiyi verir ve görevi kapatır (HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  const DAY = 86_400_000;
  const FIXED = new Date('2026-01-02T08:00:00.000Z');
  const dispatch = jest.fn().mockResolvedValue({ status: 'sent' });
  let db: PrismaService;
  let app: INestApplication;
  let offsets: ClientOffsetService;
  let posting: DispositionPostingService;
  let w: RemainingWorld;
  let requests: ExpenseRequestService;

  type Step = 'ödeme' | 'mahsup' | 'iade';
  /** Toplam 1.000: ödeme 500 + mahsup 300 + iade 200 → her sırada kalan 0, doğrudan ödenen 500. */
  const ORDERS: Array<[Step, Step, Step]> = [
    ['mahsup', 'iade', 'ödeme'], ['iade', 'mahsup', 'ödeme'],
    ['ödeme', 'iade', 'mahsup'], ['iade', 'ödeme', 'mahsup'],
    ['ödeme', 'mahsup', 'iade'], ['mahsup', 'ödeme', 'iade'],
  ];
  const endingWith = (step: Step) => ORDERS.filter((order) => order[2] === step);

  const call = (method: 'post' | 'get', path: string, body?: object) => {
    const req = http(app.getHttpServer())[method](`/expense-requests${path}`).set('x-test-user-id', w.adminId);
    return method === 'post' ? req.send(body ?? {}) : req;
  };
  let keySeq = 0;
  const pay = (amount: number) => call('post', `/${w.expenseRequestId}/payment`, {
    idempotencyKey: `synthetic-order-${++keySeq}-${w.suffix}`, amount, paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER', reference: 'SYNTHETIC-REF',
  });
  const reversePayment = async () => {
    const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId }, orderBy: { createdAt: 'desc' } });
    return correctExpensePayment(db, requests, { tenantId: w.tenantId, requestId: w.expenseRequestId, paymentId: payment.id, actorId: w.adminId });
  };
  const applyOffset = async (amount: number) =>
    (await offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, amount, `order-${++keySeq}`) as never) as { offsetId: string }).offsetId;
  const reverseOffset = (offsetId: string) => offsets.reverseOffset(
    w.tenantId, w.adminId, offsetId, { reason: 'Sentetik mahsup ters kaydı', idempotencyKey: `order-rev-${++keySeq}-${w.suffix}` } as never,
  );
  const run = async (step: Step) => {
    if (step === 'ödeme') expect((await pay(500)).status).toBe(201);
    else if (step === 'mahsup') await applyOffset(300);
    else await posting.post(w.tenantId, await seedApprovedReimbursement(db, w, 200), { userId: w.adminId });
  };

  const view = async () => {
    const res = await call('get', `/${w.expenseRequestId}/three-view`);
    expect(res.status).toBe(200);
    return res.body as { task: any; finance: any; clientRequest: any };
  };
  /** Ekranın okuduğu alanlar (üç görünüm): sıralar arasında birebir karşılaştırılır. */
  const screen = async () => {
    const { task, finance, clientRequest } = await view();
    const queue = await call('get', '/pending-tasks');
    expect(queue.status).toBe(200);
    return {
      finance: {
        status: finance.status, totalAmount: finance.totalAmount, paidAmount: finance.paidAmount, currency: finance.currency,
        remaining: finance.remaining, remainingAmount: finance.remainingAmount, remainingNeedsReview: finance.remainingNeedsReview, pastDue: finance.pastDue,
      },
      task: { status: task.status, priority: task.priority, description: task.description },
      clientRequest: { status: clientRequest.status, content: clientRequest.content },
      queued: (queue.body as Array<{ id: string }>).some((row) => row.id === w.expenseRequestId),
    };
  };
  const CLOSED_SCREEN = {
    finance: { status: 'PARTIAL', totalAmount: 1000, paidAmount: 500, currency: 'TRY', remaining: '0.00', remainingAmount: 0, remainingNeedsReview: false, pastDue: false },
    task: { status: 'YAPILDI', priority: 'MEDIUM', description: 'Toplam: 1.000,00 TL - Kalan: 0,00 TL' },
    clientRequest: { status: 'TAMAMLANDI', content: 'Masraf Talebi - 1.000,00 TL (Kalan: 0,00 TL; mahsup / iade ile kapandı)' },
    queued: false,
  };

  const seedTask = async (data: Record<string, unknown> = {}) => (await db.task.create({ data: {
    tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik görev', status: 'PENDING', createdById: w.adminId, ...data,
  } as never })).id;
  /** Talebe üç ayrı yoldan bağlı görevler: takip anahtarı, gecikme anahtarı, (anahtar öncesi düzenden) `taskId`. */
  const seedBoundTasks = async (state: Record<string, unknown> = {}) => {
    const ids = [
      await seedTask({ ...state, dedupeKey: `EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}` }),
      await seedTask({ ...state, dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:1` }),
      await seedTask({ ...state }),
    ];
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: ids[2] } });
    return ids;
  };
  const snapshot = (ids: string[]) => db.task.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
  const states = async (ids: string[]) => Promise.all(ids.map(async (id) => {
    const task = await db.task.findUniqueOrThrow({ where: { id } });
    return [task.status, task.resolutionType, task.completedByUserId, task.assigneeId];
  }));
  const CLOSED = ['COMPLETED', 'AUTO_SYSTEM', null, null];
  const OPEN = ['PENDING', null, null, null];
  const events = async (id: string) => (await db.taskHistoryEvent.findMany({ where: { tenantId: w.tenantId, taskId: id }, orderBy: { createdAt: 'asc' } }))
    .map((e) => ({ type: e.eventType, actor: e.actorType, from: e.fromValue, to: e.toValue, producer: (e.details as { producer?: string } | null)?.producer }));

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
    const settlementRead = new ClientSettlementReadService(db);
    requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never,
      { sendExpenseRequest: jest.fn() } as never, { dispatch } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(db, audit));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseViewService, useValue: new ExpenseViewService(db) },
      { provide: ExpenseNotificationService, useValue: new ExpenseNotificationService(db, {} as never, {} as never, {} as never) },
      ...[ExpenseGateService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    offsets = new ClientOffsetService(db, audit, settlementRead);
    posting = new DispositionPostingService(db, new OfficeApprovalService(db, audit), settlementRead);
  });
  beforeEach(async () => {
    delete process.env[FLAG];
    dispatch.mockClear();
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId); await appointWorldFinanceAuthority(db, w);
    // Ödeme ters kaydı dosyaya bağlı avukat ister (K16 nesne kapsamı).
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
  });
  afterEach(async () => {
    await db.messageTemplate.deleteMany({ where: { tenantId: w.tenantId } });
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseLawyer.deleteMany({ where: { caseId: w.caseId } });
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  describe('ekran bilgisi: her sıra aynı sonucu verir; "ödendi" yalnız nakit ödemede yazılır', () => {
    it.each(ORDERS)('%s → %s → %s: son işlemle kalan biter; üç görünüm aynıdır, kayıtlı durum PARTIAL kalır', async (first, second, last) => {
      await run(first);
      await run(second);
      // Kalan bitmeden iş açık görünür.
      const before = await screen();
      expect([before.task.status, before.clientRequest.status === 'TAMAMLANDI', before.queued]).toEqual(['BEKLIYOR', false, true]);
      await run(last);
      expect(await screen()).toEqual(CLOSED_SCREEN);
      const row = await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } });
      expect([row.status, row.paidTotal.toFixed(2), row.paidAt]).toEqual(['PARTIAL', '500.00', null]);
    });

    it('yalnız mahsupla kapanan talepte kayıtlı durum SENT kalır; tamamı nakit ödenen talep PAID olur ve kapanış cümlesi taşımaz', async () => {
      const offsetId = await applyOffset(1000);
      const closed = await screen();
      expect([closed.finance.status, closed.finance.paidAmount, closed.task.status, closed.clientRequest.status]).toEqual(['SENT', 0, 'YAPILDI', 'TAMAMLANDI']);
      await reverseOffset(offsetId);
      expect((await pay(1000)).status).toBe(201);
      const paid = await screen();
      expect([paid.finance.status, paid.task.status, paid.clientRequest.status, paid.clientRequest.content])
        .toEqual(['PAID', 'YAPILDI', 'TAMAMLANDI', 'Masraf Talebi - 1.000,00 TL']);
    });

    it('vadesi geçmiş (OVERDUE) talep mahsupla kapanınca acil iş görünmez', async () => {
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { status: 'OVERDUE', dueDate: new Date(Date.now() - 2 * DAY) } });
      expect((await screen()).task).toMatchObject({ status: 'BEKLIYOR', priority: 'URGENT' });
      await applyOffset(1000);
      const closed = await screen();
      expect([closed.task.status, closed.task.priority, closed.finance.pastDue, closed.finance.status, closed.queued]).toEqual(['YAPILDI', 'MEDIUM', false, 'OVERDUE', false]);
    });

    it.each(ORDERS)('%s → %s → %s: sıfır kalana yeni ödeme yine reddedilir ve hiçbir satır yazmaz', async (...order) => {
      for (const step of order) await run(step);
      const before = await remainingFootprint(db, w);
      const res = await pay(0.01);
      expect([res.status, res.body.message]).toEqual([400, 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 0.00 TRY']);
      expect(await remainingFootprint(db, w)).toEqual(before);
    });
  });

  describe('görev kapanışı', () => {
    const closes = async (order: [Step, Step, Step], producer: string) => {
      const ids = await seedBoundTasks({ assigneeId: null });
      await run(order[0]);
      await run(order[1]);
      // Kalan varken hiçbir görev kapanmaz.
      expect(await states(ids)).toEqual([OPEN, OPEN, OPEN]);
      await run(order[2]);
      expect(await states(ids)).toEqual([CLOSED, CLOSED, CLOSED]);
      for (const id of ids) {
        expect(await events(id)).toEqual([{ type: 'STATUS_CHANGED', actor: 'SYSTEM', from: 'PENDING', to: 'COMPLETED', producer }]);
      }
    };
    it.each(endingWith('ödeme'))('%s → %s → %s: talebe bağlı üç görev de sistemce kapanır', async (...order) => closes(order, 'EXPENSE_PAYMENT'));
    it.each(endingWith('mahsup'))('%s → %s → %s: talebe bağlı üç görev de sistemce kapanır', async (...order) => closes(order, 'EXPENSE_OFFSET'));
    it.each(endingWith('iade'))('%s → %s → %s: talebe bağlı üç görev de sistemce kapanır', async (...order) => closes(order, 'EXPENSE_REIMBURSEMENT'));

    it('kapanış kullanıcının tamamladığı, iptal ettiği ve Kontrolde bekleyen göreve dokunmaz', async () => {
      await run('mahsup');
      await run('iade');
      const ids = [
        await seedTask({ dedupeKey: `EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}`, status: 'COMPLETED', completedAt: FIXED, resolutionType: 'MANUAL', completedByUserId: w.adminId }),
        await seedTask({ dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:1`, status: 'CANCELLED' }),
        await seedTask({ dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:2`, status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'AWAITING', reviewSubmittedAt: FIXED, reviewSubmittedByUserId: w.adminId }),
      ];
      const before = await snapshot(ids);
      await run('ödeme');
      expect(await snapshot(ids)).toEqual(before);
    });
  });

  describe('kısmi ödeme iletisi tutar yazmaz; kalan hesabı aynı kuralla yapılır (owner kararı 27.12.2026, soru 15-A)', () => {
    /** Gerçek varsayılan şablon satırı + gerçek doldurucu. */
    const lastEmail = async () => {
      await seedDefaultMessageTemplates(db, w.tenantId);
      const templates = new MessageTemplateService(db);
      const template = await templates.findByCode(w.tenantId, 'PARTIAL_PAYMENT_BALANCE');
      const input = dispatch.mock.calls[dispatch.mock.calls.length - 1][2] as { templateCode: string; tokens: Record<string, string> };
      expect(input.templateCode).toBe('PARTIAL_PAYMENT_BALANCE');
      return { amounts: input.tokens, ...templates.renderTemplate({ subject: template.subject, body: template.body }, input.tokens) };
    };

    it('kalanı bitiren ödeme: kalan 0.00 ve mahsup / iade payı hesaplanır, müvekkile giden metinde hiçbiri yoktur', async () => {
      await run('mahsup');
      await run('iade');
      await run('ödeme');
      const email = await lastEmail();
      expect(email.amounts).toMatchObject({ paidAmount: '500.00', remainingAmount: '0.00', settlementClause: ' (500.00 TL mahsup / iade ile kapandı)' });
      expect(`${email.subject}\n${email.body}`).not.toMatch(/\d+[.,]\d{2}|mahsup/);
    });

    it('kalan varken kapanış payı hesaplanmaz; metinde yine tutar yoktur', async () => {
      await run('mahsup');
      await run('ödeme');
      const email = await lastEmail();
      expect(email.amounts).toMatchObject({ paidAmount: '500.00', remainingAmount: '200.00', settlementClause: '' });
      expect(`${email.subject}\n${email.body}`).not.toMatch(/\d+[.,]\d{2}|mahsup/);
    });
  });

  describe('ters kayıt görevi yeniden açar', () => {
    const REOPENED_EVENTS = (producer: string, reversalProducer: string) => [
      { type: 'STATUS_CHANGED', actor: 'SYSTEM', from: 'PENDING', to: 'COMPLETED', producer },
      { type: 'REOPENED', actor: 'SYSTEM', from: 'COMPLETED', to: 'PENDING', producer: reversalProducer },
    ];

    it('kalanı bitiren ödeme ters çevrilince: üç görev atanmamış açılır, geçmiş yazılır, talep yeniden bekleyen iştir', async () => {
      const ids = await seedBoundTasks();
      await run('mahsup');
      await run('iade');
      await run('ödeme');
      expect(await states(ids)).toEqual([CLOSED, CLOSED, CLOSED]);
      expect((await reversePayment()).status).toBe('COMPLETED');
      expect(await states(ids)).toEqual([OPEN, OPEN, OPEN]);
      for (const id of ids) {
        expect(await events(id)).toEqual(REOPENED_EVENTS('EXPENSE_PAYMENT', 'EXPENSE_PAYMENT_REVERSAL'));
        expect((await db.task.findUniqueOrThrow({ where: { id } })).completedAt).toBeNull();
      }
      const after = await screen();
      expect([after.finance.remaining, after.finance.status, after.task.status, after.clientRequest.status, after.queued])
        .toEqual(['500.00', 'PENDING', 'BEKLIYOR', 'BEKLIYOR', true]);
    });

    it('tamamı nakit ödenmiş talebin ödemesi ters çevrilince de görev açılır; ikinci kez ödeme yeniden kapatır', async () => {
      const ids = await seedBoundTasks();
      expect((await pay(1000)).status).toBe(201);
      expect(await states(ids)).toEqual([CLOSED, CLOSED, CLOSED]);
      expect((await reversePayment()).status).toBe('COMPLETED');
      expect(await states(ids)).toEqual([OPEN, OPEN, OPEN]);
      expect((await pay(1000)).status).toBe(201);
      expect(await states(ids)).toEqual([CLOSED, CLOSED, CLOSED]);
    });

    it('ters kayıttan sonra kalan hâlâ yoksa (fazla uygulama) görev kapalı kalır', async () => {
      const ids = await seedBoundTasks();
      expect((await pay(500)).status).toBe(201);
      await applyOffset(500);
      // Kalanı aşan iade kaydı (eski veri): kalan −500; ödeme ters çevrilince kalan 0 olur, açılacak iş yoktur.
      await seedPostedReimbursement(db, w, 500);
      await db.task.updateMany({ where: { id: { in: ids } }, data: { status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM', completedAt: FIXED } });
      const before = await snapshot(ids);
      expect((await reversePayment()).status).toBe('COMPLETED');
      expect((await view()).finance).toMatchObject({ remaining: '0.00', remainingNeedsReview: false });
      expect(await snapshot(ids)).toEqual(before);
    });

    it('önceki atama devralınmaz ve atamanın kalkması geçmişe yazılır; vade ve öncelik değişmez', async () => {
      const dueDate = new Date('2026-02-03T00:00:00.000Z');
      const [followup] = await seedBoundTasks({ assigneeId: w.adminId, dueDate, priority: 'HIGH' });
      expect((await pay(1000)).status).toBe(201);
      expect((await db.task.findUniqueOrThrow({ where: { id: followup } })).assigneeId).toBe(w.adminId);
      expect((await reversePayment()).status).toBe('COMPLETED');
      const task = await db.task.findUniqueOrThrow({ where: { id: followup } });
      expect([task.status, task.assigneeId, task.dueDate, task.priority]).toEqual(['PENDING', null, dueDate, 'HIGH']);
      const rows = await db.taskHistoryEvent.findMany({ where: { tenantId: w.tenantId, taskId: followup }, orderBy: { createdAt: 'asc' } });
      const reopening = rows.filter((row) => row.eventType !== 'STATUS_CHANGED');
      expect(reopening.map((row) => [row.eventType, row.fromValue, row.toValue]).sort()).toEqual([
        ['ASSIGNEE_CHANGED', w.adminId, null], ['REOPENED', 'COMPLETED', 'PENDING'],
      ]);
      expect(new Set(reopening.map((row) => row.correlationId)).size).toBe(1);
      expect(reopening.find((row) => row.eventType === 'REOPENED')?.details).toMatchObject({
        producer: 'EXPENSE_PAYMENT_REVERSAL', previousResolutionType: 'AUTO_SYSTEM', previousCompletedByUserId: null, previousCompletedAt: expect.any(String),
      });
    });

    it.each([
      ['kullanıcının tamamladığı', () => ({ status: 'COMPLETED', completedAt: FIXED, resolutionType: 'MANUAL', completedByUserId: w.adminId })],
      ['kullanıcının iptal ettiği', () => ({ status: 'CANCELLED' })],
      ['Kontrolde bekleyen', () => ({ status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'AWAITING', reviewSubmittedAt: FIXED, reviewSubmittedByUserId: w.adminId })],
    ])('%s görev ters kayıtla değişmez', async (_label, state) => {
      const ids = await seedBoundTasks(state());
      expect((await pay(1000)).status).toBe(201);
      const before = await snapshot(ids);
      expect((await reversePayment()).status).toBe('COMPLETED');
      expect(await snapshot(ids)).toEqual(before);
    });

    it('yalnız son kapanışta kapanan görevler açılır: daha eski sistem kapanışı kapalı kalır', async () => {
      const old = await seedTask({ dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:1`, status: 'COMPLETED', completedAt: FIXED, resolutionType: 'AUTO_SYSTEM' });
      const recent = await seedTask({ dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:2` });
      expect((await pay(1000)).status).toBe(201);
      expect((await reversePayment()).status).toBe('COMPLETED');
      expect(await states([old, recent])).toEqual([CLOSED, OPEN]);
    });

    it('talebin açık gecikme görevi varken ikinci gecikme görevi açılmaz; takip görevi açılır', async () => {
      const followup = await seedTask({ dedupeKey: `EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}` });
      const first = await seedTask({ dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:1` });
      expect((await pay(1000)).status).toBe(201);
      const second = await seedTask({ dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:2`, assigneeId: w.adminId });
      expect((await reversePayment()).status).toBe('COMPLETED');
      expect(await states([followup, first, second])).toEqual([OPEN, CLOSED, ['PENDING', null, null, w.adminId]]);
    });

    it('aynı dosyadaki başka talebin ve başka dosyanın sistemce kapanmış görevi açılmaz', async () => {
      const other = (await db.expenseRequest.create({ data: {
        tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(250), paidTotal: D(0), currency: 'TRY',
        status: 'SENT', expenseApprovalStatus: 'APPROVED',
      } })).id;
      const closed = { status: 'COMPLETED', completedAt: new Date(Date.now() + DAY), resolutionType: 'AUTO_SYSTEM' };
      const untouched = [
        await seedTask({ ...closed, dedupeKey: `EXPENSE_SENT_FOLLOWUP:${other}` }),
        await seedTask({ ...closed }),
        // Anahtarı bu talebi gösterse de dosyası farklı olan görev bağlı sayılmaz.
        await seedTask({ ...closed, caseId: null, dedupeKey: `EXPENSE_OVERDUE:${w.expenseRequestId}:9` }),
      ];
      const [bound] = await seedBoundTasks();
      const before = await snapshot(untouched);
      expect((await pay(1000)).status).toBe(201);
      expect((await reversePayment()).status).toBe('COMPLETED');
      expect(await snapshot(untouched)).toEqual(before);
      expect(await states([bound])).toEqual([OPEN]);
    });

    it('ödemeyle kapanan talepte mahsup ters çevrilince görev yeniden açılır', async () => {
      const ids = await seedBoundTasks();
      const offsetId = await applyOffset(500);
      expect((await pay(500)).status).toBe(201);
      expect(await states(ids)).toEqual([CLOSED, CLOSED, CLOSED]);
      await reverseOffset(offsetId);
      expect((await view()).finance.remaining).toBe('500.00');
      expect(await states(ids)).toEqual([OPEN, OPEN, OPEN]);
      for (const id of ids) expect(await events(id)).toEqual(REOPENED_EVENTS('EXPENSE_PAYMENT', 'EXPENSE_OFFSET_REVERSAL'));
    });

    it('iadeyle kapanan talepte tahsilat iptal edilince iade geri alınır ve görev yeniden açılır; iptalin ikinci teslimi yeni olay üretmez', async () => {
      const ids = await seedBoundTasks();
      await run('ödeme');
      await applyOffset(300);
      const dispositionId = await seedApprovedReimbursement(db, w, 200);
      await posting.post(w.tenantId, dispositionId, { userId: w.adminId });
      expect(await states(ids)).toEqual([CLOSED, CLOSED, CLOSED]);
      const { collectionId } = await db.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId } });
      const deliver = (actionId: string) => new CollectionReversalService(db).reverseFromPaymentReversed(
        { collectionId }, w.caseId, { actionId, tenantId: w.tenantId, actionType: 'EVENT_PUBLISHED:PAYMENT_REVERSED' } as never);
      await deliver('synthetic-reversal-1');
      expect((await view()).finance.remaining).toBe('200.00');
      expect(await states(ids)).toEqual([OPEN, OPEN, OPEN]);
      await deliver('synthetic-reversal-2');
      expect((await remainingFootprint(db, w)).applications.sort()).toEqual(['APPLY:200.00', 'REVERSAL:200.00']);
      for (const id of ids) expect(await events(id)).toEqual(REOPENED_EVENTS('EXPENSE_REIMBURSEMENT', 'EXPENSE_REIMBURSEMENT_REVERSAL'));
    });
  });

  describe('kalanı değiştiren öteki komutların çağıracağı ortak adım: syncExpenseTasksWithRemaining', () => {
    type Change = Parameters<typeof syncExpenseTasksWithRemaining>[2];
    const sync = (before: number, after: number, producer: Change['producer'], tenantId = w.tenantId) => db.$transaction((tx) =>
      syncExpenseTasksWithRemaining(tx, tenantId, { expenseRequestId: w.expenseRequestId, remainingBefore: D(before), remainingAfter: D(after), producer }));

    it('mahsup kalanı bitirince kapatır, mahsup ters kaydı kalanı açınca yeniden açar', async () => {
      const ids = await seedBoundTasks();
      const offsetId = await applyOffset(1000);
      expect(await states(ids)).toEqual([CLOSED, CLOSED, CLOSED]);
      await reverseOffset(offsetId);
      expect(await states(ids)).toEqual([OPEN, OPEN, OPEN]);
      expect((await events(ids[0])).map((e) => [e.type, e.producer])).toEqual([['STATUS_CHANGED', 'EXPENSE_OFFSET'], ['REOPENED', 'EXPENSE_OFFSET_REVERSAL']]);
    });

    it('kalanı bitirmeyen değişiklik ve başka büro kimliği hiçbir görevi değiştirmez', async () => {
      const ids = await seedBoundTasks();
      const before = await snapshot(ids);
      await sync(1000, 700, 'EXPENSE_OFFSET');
      await sync(1000, 0, 'EXPENSE_OFFSET', w.foreignTenantId);
      expect(await snapshot(ids)).toEqual(before);
    });

    it.each(['CANCELLED', 'LAWYER_PAID', 'RECEIVED'])('açık olmayan talepte (%s) görev açılmaz ve kapatılmaz', async (status) => {
      const [followup, overdue, bound] = await seedBoundTasks();
      await db.task.update({ where: { id: overdue }, data: { status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM', completedAt: FIXED } });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { status: status as never } });
      const before = await snapshot([followup, overdue, bound]);
      await sync(1000, 0, 'EXPENSE_REIMBURSEMENT');
      await sync(0, 1000, 'EXPENSE_REIMBURSEMENT_REVERSAL');
      expect(await snapshot([followup, overdue, bound])).toEqual(before);
    });
  });
});
