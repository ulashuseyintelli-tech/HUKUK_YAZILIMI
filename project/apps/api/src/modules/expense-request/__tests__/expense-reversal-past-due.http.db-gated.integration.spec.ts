import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { allowCaseTaskCreate } from '../../../../test/case-task-permission';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { isExpensePastDue } from '../expense-overdue-eligibility';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';
import { cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, RemainingWorld } from './expense-remaining-world.fixture';
import { correctExpensePayment } from './expense-correction.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-3 reversal past-due requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-3 (§4 PR-3 son madde) — ödemenin ters kaydından sonra gecikme bilgisi.
 *
 * Ters kayıt talep durumunu ödeme öncesine göre yeniden hesaplar ve OVERDUE durumunu geri YAZMAZ (zamanlayıcı ve yeni
 * durum yok; K6). Gecikme, okuma anında hesaplanabilen vade göstergesiyle korunur: talebin vadesi, gönderim kanıtı ve
 * ortak kalanı ters kayıttan sonra yerindedir; `isExpensePastDue` (PR-2'nin tek vade yüklemi) aynı sonucu verir.
 *
 * FINAL R03 K-EK-05: ödemeyle sistemin kapattığı gecikme görevi, ters kayıt kalanı yeniden açınca YENİDEN AÇILIR (atanmamış).
 * Yeniden işaretleme bu görevi döner, ikinci görev açmaz.
 *
 * Ölçülen katman: gerçek HTTP + controller + gerçek ödeme, ters kayıt ve gecikme işaretleme komutları + tek kullanımlık
 * PostgreSQL. Kimlik doğrulama test kimliğiyle, CPE kararı "izinli" ikamesiyle değiştirilir; ödeme bildirimi dağıtıcısı
 * ikamedir (e-posta çıkmaz). "Gönderilmiş" kanıtı, gönderim yolunun bıraktığı SENT bildirim satırıyla kurulur. Bütün
 * kayıtlar sentetiktir.
 */
dbDescribe('F07 R03 PR-3 — ters kayıt sonrası vade göstergesi, yeniden açılan görev ve yeniden işaretleme (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  const DAY = 86_400_000;
  let db: PrismaService;
  let app: INestApplication;
  let w: RemainingWorld;
  let requests: ExpenseRequestService;
  const call = (method: 'post' | 'get', path: string, body?: object) => {
    const req = http(app.getHttpServer())[method](`/expense-requests/${w.expenseRequestId}${path}`).set('x-test-user-id', w.adminId);
    return method === 'post' ? req.send(body ?? {}) : req;
  };
  const mark = () => call('post', '/create-overdue-task');
  const pay = (amount: number, key: string) => call('post', '/payment', {
    idempotencyKey: `synthetic-${key}-${w.suffix}`, amount, paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER', reference: 'SYNTHETIC-REF',
  });
  const reverse = (paymentId: string) => correctExpensePayment(db, requests, { tenantId: w.tenantId, requestId: w.expenseRequestId, paymentId, actorId: w.adminId });
  const request = () => db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } });
  const overdueTasks = async () => (await db.task.findMany({
    where: { tenantId: w.tenantId, dedupeKey: { startsWith: `EXPENSE_OVERDUE:${w.expenseRequestId}:` } }, orderBy: { createdAt: 'asc' },
  })).map((t) => ({ id: t.id, status: t.status, key: t.dedupeKey, updatedAt: t.updatedAt.toISOString(), completedAt: t.completedAt?.toISOString() ?? null }));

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
    requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never,
      { sendExpenseRequest: jest.fn() } as never, { dispatch: jest.fn().mockResolvedValue({ status: 'sent' }) } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseNotificationService, useValue: new ExpenseNotificationService(db, {} as never, {} as never, {} as never, undefined, new WorkScopePermissionService(db, new AuditService(db))) },
      { provide: ExpenseGateService, useValue: new ExpenseGateService(db, new ClientSettlementReadService(db)) },
      ...[ExpenseViewService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    delete process.env[FLAG];
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    await allowCaseTaskCreate(db, w.tenantId, w.adminId); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    // Ters kayıt yetkisi dosyaya bağlı avukat ister (K16 nesne kapsamı).
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    // Gerçekten gönderilmiş (gönderim yolunun izi) + vadesi dün geçmiş talep; kalan 1.000,00 TRY.
    const notification = await db.clientNotification.create({ data: {
      tenantId: w.tenantId, clientId: w.clientId, caseId: w.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic',
      status: 'SENT', sentById: w.adminId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${w.expenseRequestId}:1`,
    } });
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { notificationId: notification.id, sentAt: new Date(), dueDate: new Date(Date.now() - 2 * DAY) } });
  });
  afterEach(async () => {
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseLawyer.deleteMany({ where: { caseId: w.caseId } });
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  it('tam ödeme + ters kayıt: durum OVERDUE yazılmaz, vade göstergesi korunur; sistemin kapattığı görev yeniden açılır; yeniden işaretleme ikinci görev açmaz', async () => {
    const marked = await mark();
    expect(marked.status).toBe(201);
    expect((await request()).status).toBe('OVERDUE');

    expect((await pay(1000, 'full')).status).toBe(201);
    const paid = await request();
    expect([paid.status, paid.paidTotal.toFixed(2)]).toEqual(['PAID', '1000.00']);
    const closed = await overdueTasks();
    expect(closed.map((t) => [t.id, t.status])).toEqual([[marked.body.id, 'COMPLETED']]);
    // Ödenmiş talep gecikmiş sayılmaz: işaretleme reddedilir.
    expect((await mark()).status).toBeGreaterThanOrEqual(400);

    const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId } });
    expect((await reverse(payment.id)).status).toBe('COMPLETED');

    // Ters kayıt durumu ödeme öncesine göre hesaplar; OVERDUE geri yazılmaz. Gösterge okuma anında hesaplanır.
    const after = await request();
    expect([after.status, after.paidTotal.toFixed(2)]).toEqual(['SENT', '0.00']);
    expect(after.dueDate).toBeInstanceOf(Date);
    expect(isExpensePastDue(after.dueDate, new Date())).toBe(true);
    const read = await call('get', '');
    expect(read.status).toBe(200);
    expect(isExpensePastDue(new Date(read.body.dueDate), new Date())).toBe(true);
    // Ödemeyle kapanmış görev ters kayıtla yeniden AÇILIR (K-EK-05): aynı satır, atanmamış, kapanış alanları boş.
    const reopened = await overdueTasks();
    expect(reopened.map((t) => [t.id, t.status, t.key, t.completedAt])).toEqual([[marked.body.id, 'PENDING', `EXPENSE_OVERDUE:${w.expenseRequestId}:1`, null]]);

    // Uygun talep yeniden işaretlenir: açık görev aynısıdır, ikinci görev açılmaz.
    const remarked = await mark();
    expect([remarked.status, remarked.body.id]).toEqual([201, marked.body.id]);
    expect(await overdueTasks()).toEqual(reopened);
    const final = await request();
    expect([final.status, final.taskId]).toEqual(['OVERDUE', marked.body.id]);
  });

  it('kısmi ödeme + ters kayıt: açık gecikme görevi açık kalır; yeniden işaretleme ikinci görev açmaz', async () => {
    const marked = await mark();
    expect(marked.status).toBe(201);
    expect((await pay(400, 'partial')).status).toBe(201);
    expect((await request()).status).toBe('PARTIAL');
    const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId } });
    expect((await reverse(payment.id)).status).toBe('COMPLETED');

    const after = await request();
    expect([after.status, after.paidTotal.toFixed(2)]).toEqual(['SENT', '0.00']);
    expect(isExpensePastDue(after.dueDate, new Date())).toBe(true);
    expect((await overdueTasks()).map((t) => [t.id, t.status])).toEqual([[marked.body.id, 'PENDING']]);

    const remarked = await mark();
    expect([remarked.status, remarked.body.id]).toEqual([201, marked.body.id]);
    expect((await overdueTasks()).map((t) => [t.id, t.status])).toEqual([[marked.body.id, 'PENDING']]);
    expect((await request()).status).toBe('OVERDUE');
  });
});
