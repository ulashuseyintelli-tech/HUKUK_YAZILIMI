import { createHash, randomUUID } from 'node:crypto';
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
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';
import {
  cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, createWorldUser, D, offsetDto, RemainingWorld, seedPostedReimbursement,
} from './expense-remaining-world.fixture';
import { correctExpensePayment } from './expense-correction.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-5 expense view status requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-5 — dosya ekranı masraf satırı: ortak kalan, para birimi, okuma anındaki vade göstergesi, son gönderim sonucu,
 * gönderim kanıtı, ters çevrilmiş ödeme ve işlem anahtarı özeti; iptal satırının kalıcılığı; dosya listesi kovaları.
 *
 * Ölçülen katman: gerçek HTTP + controller + gerçek `ExpenseViewService` / `ExpenseRequestService` (ödeme ve ters kayıt
 * komutları dahil) + gerçek `ClientOffsetService` (mahsup) + tek kullanımlık PostgreSQL. Kimlik doğrulama test kimliğiyle,
 * CPE kararı "izinli" ikamesiyle değiştirilir; ödeme bildirimi dağıtıcısı ikamedir (e-posta çıkmaz). İade uygulaması,
 * e-posta denemesi denetim kayıtları ve gönderim bildirimi satırları doğrudan satırla kurulur (ölçülen katman OKUMA ucudur).
 * Bütün kayıtlar sentetiktir.
 */
dbDescribe('F07 R03 PR-5 — masraf görünümü: kalan, para birimi, vade, son gönderim, ödeme izi, iptal satırı, dosya kovaları (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  const DAY = 86_400_000;
  const NOT_FOUND = { statusCode: 404, message: 'Masraf talebi bulunamadı', error: 'Not Found' };
  let db: PrismaService;
  let app: INestApplication;
  let offsets: ClientOffsetService;
  let w: RemainingWorld;
  let requests: ExpenseRequestService;
  const extraTenantRows: Array<() => Promise<unknown>> = [];

  const get = (path: string, actor = w.adminId) => http(app.getHttpServer()).get(`/expense-requests${path}`).set('x-test-user-id', actor);
  const post = (path: string, body: object, actor = w.adminId) =>
    http(app.getHttpServer()).post(`/expense-requests/${w.expenseRequestId}${path}`).set('x-test-user-id', actor).send(body);
  const single = async (id = w.expenseRequestId, actor = w.adminId) => {
    const res = await get(`/${id}/three-view`, actor);
    expect(res.status).toBe(200);
    return res.body as { task: any; finance: any; clientRequest: any };
  };
  const forCase = async (caseId = w.caseId, actor = w.adminId) => {
    const res = await get(`/case/${caseId}/three-view`, actor);
    expect(res.status).toBe(200);
    return res.body as Array<{ task: any; finance: any; clientRequest: any }>;
  };
  const financeItems = async (caseId = w.caseId) => {
    const res = await get(`/case/${caseId}/finance-items`);
    expect(res.status).toBe(200);
    return res.body as any[];
  };
  const updateRequest = (data: Record<string, unknown>, id = w.expenseRequestId) => db.expenseRequest.update({ where: { id }, data: data as never });
  const addRequest = (data: Record<string, unknown> = {}, caseId = w.caseId) => db.expenseRequest.create({
    data: { tenantId: w.tenantId, caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(1000), paidTotal: D(0), currency: 'TRY', status: 'SENT', ...data } as never,
  });
  const addCase = async (key: string) => (await db.case.create({
    data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P5-${key}-${w.suffix}`, clientId: w.clientId, currency: 'TRY' },
  })).id;
  const audit = (action: string, details: object | null, createdAt: Date, expenseRequestId = w.expenseRequestId) =>
    db.expenseAuditLog.create({ data: { expenseRequestId, action, details: details as never, createdAt } });
  const sentNotification = (tenantId: string, clientId: string, caseId: string | null, status = 'SENT', requestId = w.expenseRequestId) =>
    db.clientNotification.create({ data: {
      tenantId, clientId, caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic', status, sentById: tenantId === w.tenantId ? w.adminId : w.foreignAdminId,
      dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${requestId}:${randomUUID().slice(0, 8)}`,
    } as never });
  const pay = (amount: number, key: string) => post('/payment', {
    idempotencyKey: key, amount, paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER', reference: 'SYNTHETIC-REF',
  });
  const linkAdminToCase = async () => {
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
  };
  const sharedRemaining = async (id = w.expenseRequestId) => {
    const row = await db.expenseRequest.findUniqueOrThrow({ where: { id } });
    return new ClientSettlementReadService(db).computeExpenseRemaining(db, w.tenantId, row.id, row.totalAmount, row.paidTotal);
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
    requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never,
      { sendExpenseRequest: jest.fn() } as never, { dispatch: jest.fn().mockResolvedValue({ status: 'sent' }) } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseViewService, useValue: new ExpenseViewService(db) },
      ...[ExpenseGateService, ExpenseNotificationService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    delete process.env[FLAG];
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    offsets = new ClientOffsetService(db, new AuditService(db), new ClientSettlementReadService(db));
  });
  afterEach(async () => {
    for (const remove of extraTenantRows.splice(0).reverse()) await remove().catch(() => undefined);
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  describe('kalan ortak hesaptır (toplam − ödenen − net mahsup − net iade) ve talebin para birimiyle döner', () => {
    it('300 mahsup + 200 iade: kalan 500,00 TRY; üç okuma ucu aynı değeri verir; mahsup ters kaydı kalanı 800,00 e geri açar', async () => {
      const offset = await offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, 300, 'p5-off') as never) as { offsetId: string };
      await seedPostedReimbursement(db, w, 200);
      expect((await sharedRemaining()).toFixed(2)).toBe('500.00');

      const one = await single();
      expect(one.finance).toMatchObject({ currency: 'TRY', remaining: '500.00', remainingAmount: 500, remainingNeedsReview: false, totalAmount: 1000, paidAmount: 0 });
      expect(one.task.metadata.remainingAmount).toBe(500);
      expect(one.task.description).toBe('Toplam: 1.000,00 TL - Kalan: 500,00 TL');
      const [fromCase] = await forCase();
      expect(fromCase.finance).toMatchObject({ id: w.expenseRequestId, currency: 'TRY', remaining: '500.00', remainingAmount: 500 });
      const [item] = await financeItems();
      expect(item).toMatchObject({ id: w.expenseRequestId, currency: 'TRY', remaining: '500.00', remainingAmount: 500 });

      await offsets.reverseOffset(w.tenantId, w.adminId, offset.offsetId, { reason: 'Sentetik mahsup ters kaydı', idempotencyKey: `p5-off-rev-${w.suffix}` } as never);
      expect((await single()).finance).toMatchObject({ remaining: '800.00', remainingAmount: 800, remainingNeedsReview: false });
      expect((await sharedRemaining()).toFixed(2)).toBe('800.00');
    });

    // Nihai kapanış B02 (rutin kol): görev kuyruğu ve müvekkil talepleri listesi de ORTAK kalanı verir. Önceden bu iki uç
    // "toplam − ödenen" yazıyor, mahsup ve iadeyle azalmış / kapanmış talebi tam borçlu gösteriyordu.
    describe('görev kuyruğu ve müvekkil talepleri listesi de ortak kalanı verir (nihai kapanış B02)', () => {
      const queueRow = async (id = w.expenseRequestId) => {
        const res = await get('/pending-tasks');
        expect(res.status).toBe(200);
        return (res.body as Array<{ id: string; description: string; metadata: { totalAmount: number; paidAmount: number; remainingAmount: number } }>)
          .find((row) => row.id === id);
      };
      const clientRow = async (id = w.expenseRequestId) => {
        const res = await get(`/client/${w.clientId}/requests`);
        expect(res.status).toBe(200);
        return (res.body as Array<{ id: string; content: string; amount: number; status: string }>).find((row) => row.id === id);
      };

      it('300 mahsup + 200 iade: iki liste de 500,00 yazar ve tek talep okumasıyla aynıdır; mahsup ters kaydı kalanı 800,00 e geri açar', async () => {
        const offset = await offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, 300, 'b02-off') as never) as { offsetId: string };
        await seedPostedReimbursement(db, w, 200);
        expect((await sharedRemaining()).toFixed(2)).toBe('500.00');

        const one = await single();
        const queued = await queueRow();
        expect(queued?.description).toBe('Toplam: 1.000,00 TL - Kalan: 500,00 TL');
        expect(queued?.description).toBe(one.task.description);
        expect(queued?.metadata).toMatchObject({ totalAmount: 1000, paidAmount: 0, remainingAmount: 500 });
        const requested = await clientRow();
        expect(requested?.content).toBe('Masraf Talebi - 1.000,00 TL (Kalan: 500,00 TL)');
        expect(requested?.content).toBe(one.clientRequest.content);
        expect(requested?.amount).toBe(1000);

        await offsets.reverseOffset(w.tenantId, w.adminId, offset.offsetId, { reason: 'Sentetik mahsup ters kaydı', idempotencyKey: `b02-off-rev-${w.suffix}` } as never);
        expect((await queueRow())?.metadata.remainingAmount).toBe(800);
        expect((await clientRow())?.content).toBe('Masraf Talebi - 1.000,00 TL (Kalan: 800,00 TL)');
      });

      it('tam mahsupla kapanmış talep: görev kuyruğundan çıkar; müvekkil satırı listede kalır, tamamlandı görünür ve kapanışı yazar (kayıtlı durum değişmez)', async () => {
        // Kontrol: dokunulmamış (hiç ödenmemiş) talebin müvekkil satırı.
        const untouched = await clientRow();
        expect(untouched).toMatchObject({ content: 'Masraf Talebi - 1.000,00 TL', amount: 1000, status: 'BEKLIYOR' });

        await offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, 1000, 'b02-full') as never);
        expect((await sharedRemaining()).toFixed(2)).toBe('0.00');

        // FINAL R03 B02-EK-3 / K-EK-05: kalan yok → bekleyen iş değildir (kuyrukta yok, görev görünümü YAPILDI).
        expect(await queueRow()).toBeUndefined();
        const one = await single();
        expect(one.task).toMatchObject({ status: 'YAPILDI', priority: 'MEDIUM', description: 'Toplam: 1.000,00 TL - Kalan: 0,00 TL' });
        const requested = await clientRow();
        // Müvekkil satırı listede kalır; "ödendi" yazmaz, kapanışın mahsup / iade ile olduğunu söyler.
        expect(requested).toMatchObject({ content: 'Masraf Talebi - 1.000,00 TL (Kalan: 0,00 TL; mahsup / iade ile kapandı)', amount: 1000, status: 'TAMAMLANDI' });
        expect(requested?.content).not.toBe(untouched?.content);
        expect(requested?.content).toBe(one.clientRequest.content);
        expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } })).status).toBe('SENT');
      });

      it('fazla uygulama: kalan sıfırın altına inmez; talep yine mahsup / iade ile kapanmış görünür', async () => {
        await seedPostedReimbursement(db, w, 1200);
        expect((await sharedRemaining()).toFixed(2)).toBe('-200.00');
        expect(await queueRow()).toBeUndefined();
        expect((await single()).task.metadata.remainingAmount).toBe(0);
        // İnceleme F-2: fazla uygulamada da müvekkil satırı kalanı (kırpılmış 0,00) yazar; eksi tutar yazılmaz.
        expect((await clientRow())?.content).toBe('Masraf Talebi - 1.000,00 TL (Kalan: 0,00 TL; mahsup / iade ile kapandı)');
      });

      it('karşı örnek (F-2): tam ÖDENMİŞ talebin müvekkil satırı eskisiyle aynıdır (durum TAMAMLANDI, "Kalan" eklenmez)', async () => {
        expect((await pay(1000, `f2-paid-${w.suffix}`)).status).toBe(201);
        expect((await sharedRemaining()).toFixed(2)).toBe('0.00');
        const requested = await clientRow();
        expect(requested).toMatchObject({ content: 'Masraf Talebi - 1.000,00 TL', amount: 1000, status: 'TAMAMLANDI' });
        expect(requested?.content).toBe((await single()).clientRequest.content);
      });

      it('karşı örnek: mahsup ve iadesi olmayan talepte çıktı eskisiyle aynıdır (dokunulmamış ve kısmi ödenmiş)', async () => {
        expect((await queueRow())?.description).toBe('Toplam: 1.000,00 TL - Kalan: 1.000,00 TL');
        expect((await clientRow())?.content).toBe('Masraf Talebi - 1.000,00 TL');

        expect((await pay(400, `b02-pay-${w.suffix}`)).status).toBe(201);
        const queued = await queueRow();
        expect(queued?.description).toBe('Toplam: 1.000,00 TL - Kalan: 600,00 TL');
        expect(queued?.metadata).toMatchObject({ totalAmount: 1000, paidAmount: 400, remainingAmount: 600 });
        expect((await clientRow())?.content).toBe('Masraf Talebi - 1.000,00 TL (Kalan: 600,00 TL)');
      });

      it('başka büronun mahsubu ve iadesi bu büronun listelerindeki kalanı değiştirmez', async () => {
        const foreign = await createRemainingWorld(db);
        await grantWorldFinance(db, foreign, foreign.adminId);
        extraTenantRows.push(() => cleanupRemainingWorld(db, foreign));
        await new ClientOffsetService(db, new AuditService(db), new ClientSettlementReadService(db))
          .createOffset(foreign.tenantId, foreign.adminId, offsetDto(foreign, 700, 'b02-foreign') as never);

        expect((await queueRow())?.metadata.remainingAmount).toBe(1000);
        expect((await queueRow(foreign.expenseRequestId))).toBeUndefined();
        expect((await clientRow(foreign.expenseRequestId))).toBeUndefined();
      });
    });

    it('fazla uygulama: kalan sıfırın altına inmez (0,00) ve inceleme gerektiği ayrıca bildirilir', async () => {
      await seedPostedReimbursement(db, w, 1200);
      expect((await sharedRemaining()).toFixed(2)).toBe('-200.00');
      await updateRequest({ dueDate: new Date(Date.now() - 2 * DAY) });
      expect((await single()).finance).toMatchObject({ remaining: '0.00', remainingAmount: 0, remainingNeedsReview: true, pastDue: false });
    });

    it('USD talep: para birimi USD döner; görev ve müvekkil talebi metinlerinde "TL" yazmaz', async () => {
      const usd = await addRequest({ currency: 'USD', totalAmount: D(250), paidTotal: D(100), status: 'PARTIAL' });
      const view = await single(usd.id);
      expect(view.finance).toMatchObject({ currency: 'USD', remaining: '150.00', remainingAmount: 150 });
      expect(view.task.description).toBe('Toplam: 250,00 USD - Kalan: 150,00 USD');
      expect(view.clientRequest.content).toBe('Masraf Talebi - 250,00 USD (Kalan: 150,00 USD)');
      expect(JSON.stringify([view.task.description, view.clientRequest.content])).not.toContain('TL');
      const queue = (await get('/pending-tasks')).body as Array<{ id: string; description: string }>;
      expect(queue.find((row) => row.id === usd.id)?.description).toBe('Toplam: 250,00 USD - Kalan: 150,00 USD');
      const requests = (await get(`/client/${w.clientId}/requests`)).body as Array<{ id: string; content: string }>;
      expect(requests.find((row) => row.id === usd.id)?.content).toBe('Masraf Talebi - 250,00 USD (Kalan: 150,00 USD)');
    });
  });

  describe('ödeme izi: ters çevrilmiş ödeme ve işlem anahtarı özeti', () => {
    it('ters çevrilen ödeme satırı işaretlidir; anahtar yalnız özet olarak döner; günlük kaydı olmayan ödemede özet yoktur', async () => {
      await linkAdminToCase(); // ters kayıt yetkisi dosyaya bağlı avukat ister (K16)
      const firstKey = `synthetic-p5-first-${w.suffix}`;
      const secondKey = `synthetic-p5-second-${w.suffix}`;
      expect((await pay(400, firstKey)).status).toBe(201);
      const first = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId } });
      expect((await correctExpensePayment(db, requests, { tenantId: w.tenantId, requestId: w.expenseRequestId, paymentId: first.id, actorId: w.adminId })).status).toBe('COMPLETED');
      expect((await pay(100, secondKey)).status).toBe(201);
      const legacy = await db.expensePayment.create({ data: { expenseRequestId: w.expenseRequestId, amount: 5, paymentDate: new Date('2026-01-02T10:00:00.000Z'), method: 'CASH' } });

      const res = await get(`/${w.expenseRequestId}/three-view`);
      const finance = res.body.finance;
      const row = (id: string) => finance.payments.find((p: { id: string }) => p.id === id);
      const second = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId, id: { notIn: [first.id, legacy.id] } } });
      const reversal = await db.expensePaymentReversal.findFirstOrThrow({ where: { tenantId: w.tenantId, expensePaymentId: first.id } });
      expect(reversal.status).toBe('COMPLETED');
      expect(row(first.id)).toMatchObject({ amount: 400, reversedAt: reversal.completedAt?.toISOString(), idempotencyKeyDigest: createHash('sha256').update(firstKey).digest('hex') });
      expect(row(second.id)).toMatchObject({ amount: 100, reversedAt: null, idempotencyKeyDigest: createHash('sha256').update(secondKey).digest('hex') });
      expect(row(legacy.id)).toMatchObject({ reversedAt: null, idempotencyKeyDigest: null });
      expect(finance).toMatchObject({ status: 'PARTIAL', paidAmount: 100, remaining: '900.00', remainingAmount: 900 });
      for (const body of [res.text, (await get(`/case/${w.caseId}/three-view`)).text, (await get(`/case/${w.caseId}/finance-items`)).text]) {
        expect(body).not.toContain(firstKey);
        expect(body).not.toContain(secondKey);
        expect(body).toContain(createHash('sha256').update(firstKey).digest('hex'));
      }
    });
  });

  describe('son gönderim sonucu talebin ödeme durumundan ayrıdır (bütün talepler; son EMAIL_* kaydı)', () => {
    it('açılış dışı SENT talepte EMAIL_SENT; sonraki EMAIL_FAILED son kayıttır; hatırlatma kaydı sonucu değiştirmez; durum alanı değişmez', async () => {
      expect((await single()).finance.lastEmailAttempt).toBeNull();

      const sentAt = new Date(Date.now() - 3 * DAY);
      await audit('EMAIL_SENT', { channel: 'EMAIL' }, sentAt);
      expect((await single()).finance).toMatchObject({ status: 'SENT', lastEmailAttempt: { result: 'SENT', at: sentAt.toISOString() } });

      await updateRequest({ status: 'PARTIAL', paidTotal: D(100) });
      const failedAt = new Date(Date.now() - 2 * DAY);
      await audit('EMAIL_FAILED', { outcome: 'iban-missing-fail-closed' }, failedAt);
      await audit('REMINDER_FAILED', { reason: 'DELIVERY_REJECTED' }, new Date(Date.now() - DAY));
      const failed = (await single()).finance;
      expect(failed.status).toBe('PARTIAL');
      expect(failed.lastEmailAttempt).toMatchObject({ result: 'NOT_SENT', at: failedAt.toISOString(), reasonCode: 'PAYMENT_IBAN_MISSING' });
      expect(failed.lastEmailAttempt.message).toContain('IBAN');
      expect((await forCase())[0].finance.lastEmailAttempt).toEqual(failed.lastEmailAttempt);

      await audit('EMAIL_FAILED', { outcome: 'delivery-not-confirmed', reason: 'DELIVERY_UNCERTAIN' }, new Date(Date.now() - DAY / 2));
      expect((await single()).finance.lastEmailAttempt).toMatchObject({ result: 'UNCERTAIN', reasonCode: 'DELIVERY_UNCERTAIN' });
    });

    it('hatırlatma sayısı ve tarihi talep satırından döner', async () => {
      const lastReminderAt = new Date(Date.now() - DAY);
      await updateRequest({ status: 'REMINDED', reminderCount: 2, lastReminderAt });
      expect((await single()).finance).toMatchObject({ status: 'REMINDED', reminderCount: 2, lastReminderAt: lastReminderAt.toISOString() });
    });

    it('gönderim kanıtı: SENT durumlu ama bildirimsiz talepte yok; aynı büronun SENT bildirimiyle var; başka büro / PENDING bildirim sayılmaz', async () => {
      expect((await single()).finance).toMatchObject({ status: 'SENT', hasSendEvidence: false });
      const foreignClient = await db.client.create({ data: { tenantId: w.foreignTenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Foreign' } });
      extraTenantRows.push(() => db.client.deleteMany({ where: { tenantId: w.foreignTenantId } }));
      await sentNotification(w.foreignTenantId, foreignClient.id, null);
      extraTenantRows.push(() => db.clientNotification.deleteMany({ where: { tenantId: w.foreignTenantId } }));
      await sentNotification(w.tenantId, w.clientId, w.caseId, 'PENDING');
      expect((await single()).finance.hasSendEvidence).toBe(false);
      await sentNotification(w.tenantId, w.clientId, w.caseId);
      expect((await single()).finance.hasSendEvidence).toBe(true);
    });
  });

  describe('vade göstergesi okuma anında oluşur; kayıtlı durumu değiştirmez', () => {
    it('vadesiz talep işaret almaz; dün vadeli açık talep alır; ödenmiş talep almaz; gönderim kanıtına bağlı değildir', async () => {
      expect((await single()).finance).toMatchObject({ status: 'SENT', dueDate: null, pastDue: false });

      const dueDate = new Date(Date.now() - 2 * DAY);
      await updateRequest({ dueDate });
      expect((await single()).finance).toMatchObject({ status: 'SENT', dueDate: dueDate.toISOString(), pastDue: true, hasSendEvidence: false });
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } })).status).toBe('SENT');

      await updateRequest({ status: 'PENDING' });
      expect((await single()).finance).toMatchObject({ status: 'PENDING', pastDue: true, hasSendEvidence: false });

      await updateRequest({ status: 'PAID', paidTotal: D(1000) });
      expect((await single()).finance).toMatchObject({ status: 'PAID', pastDue: false });

      await updateRequest({ status: 'SENT', paidTotal: D(0), dueDate: new Date(Date.now() + 5 * DAY) });
      expect((await single()).finance.pastDue).toBe(false);
    });

    it('vadesiz OVERDUE: kayıtlı durum döner, işaret üretilmez; LAWYER_PAID ve eski RECEIVED işaret almaz', async () => {
      await updateRequest({ status: 'OVERDUE', dueDate: null });
      expect((await single()).finance).toMatchObject({ status: 'OVERDUE', pastDue: false });
      for (const status of ['LAWYER_PAID', 'RECEIVED']) {
        await updateRequest({ status, dueDate: new Date(Date.now() - 2 * DAY) });
        expect((await single()).finance).toMatchObject({ status, pastDue: false });
      }
    });

    it('ödeme + ters kayıt: durum SENT e döner, işaret yeniden doğar', async () => {
      await linkAdminToCase();
      // Ters kayıt durumu ödeme öncesine göre hesaplar: gönderim anı kayıtlı talep SENT e döner.
      await updateRequest({ dueDate: new Date(Date.now() - 2 * DAY), sentAt: new Date(Date.now() - 5 * DAY) });
      expect((await pay(1000, `synthetic-p5-full-${w.suffix}`)).status).toBe(201);
      expect((await single()).finance).toMatchObject({ status: 'PAID', pastDue: false, remaining: '0.00' });
      const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId } });
      expect((await correctExpensePayment(db, requests, { tenantId: w.tenantId, requestId: w.expenseRequestId, paymentId: payment.id, actorId: w.adminId })).status).toBe('COMPLETED');
      expect((await single()).finance).toMatchObject({ status: 'SENT', pastDue: true, remaining: '1000.00', paidAmount: 0 });
    });
  });

  describe('iptal satırı dosya ekranına sunucudan gelir; bekleyen iş / talep olarak gelmez', () => {
    it('iptal edilmiş talep dosya üç görünümünde İPTAL durumlarıyla yer alır; açık talep etkilenmez', async () => {
      const cancelled = await addRequest({ status: 'CANCELLED', totalAmount: D(300) });
      const rows = await forCase();
      expect(rows.map((row) => row.finance.id).sort()).toEqual([cancelled.id, w.expenseRequestId].sort());
      const row = rows.find((entry) => entry.finance.id === cancelled.id)!;
      expect([row.finance.status, row.task.status, row.clientRequest.status]).toEqual(['CANCELLED', 'IPTAL', 'IPTAL']);
      expect(row.finance.pastDue).toBe(false);
      const open = rows.find((entry) => entry.finance.id === w.expenseRequestId)!;
      expect([open.finance.status, open.task.status, open.clientRequest.status]).toEqual(['SENT', 'BEKLIYOR', 'BEKLIYOR']);
      // Müvekkil talepleri ucu (dosya ekranı dışı) iptal talebi taşımamayı sürdürür.
      const clientRequests = (await get(`/client/${w.clientId}/requests`)).body as Array<{ id: string }>;
      expect(clientRequests.map((entry) => entry.id)).toEqual([w.expenseRequestId]);
    });
  });

  describe('büro sınırı ve görünüm kapsamı', () => {
    it('başka büro kullanıcısı: tek talep okuması var olmayan taleple aynı 404; dosya uçları boş döner, veri sızmaz', async () => {
      await audit('EMAIL_FAILED', { outcome: 'iban-missing-fail-closed' }, new Date());
      await sentNotification(w.tenantId, w.clientId, w.caseId);
      const foreign = await get(`/${w.expenseRequestId}/three-view`, w.foreignAdminId);
      const missing = await get(`/yok-${randomUUID()}/three-view`, w.foreignAdminId);
      expect([foreign.status, foreign.body]).toEqual([404, NOT_FOUND]);
      expect([missing.status, missing.body]).toEqual([404, NOT_FOUND]);
      for (const path of [`/case/${w.caseId}/three-view`, `/case/${w.caseId}/finance-items`]) {
        const res = await get(path, w.foreignAdminId);
        expect([path, res.status, res.body]).toEqual([path, 200, []]);
      }
    });

    it('görünüm bayrağı açık: kapsam dışı kullanıcı 404 alır; dosyaya bağlı kullanıcı yeni alanlarla okur; bayrak kapalıyken herkes okur', async () => {
      const outsider = await createWorldUser(db, w, 'outsider');
      await grantWorldFinance(db, w, outsider);
      expect((await get(`/${w.expenseRequestId}/three-view`, outsider)).status).toBe(200);
      process.env[FLAG] = 'true';
      const hidden = await get(`/${w.expenseRequestId}/three-view`, outsider);
      expect([hidden.status, hidden.body]).toEqual([404, NOT_FOUND]);
      expect((await get(`/case/${w.caseId}/three-view`, outsider)).status).toBe(404);
      expect((await get(`/case/${w.caseId}/finance-items`, outsider)).status).toBe(404);
      await linkAdminToCase();
      expect((await single()).finance).toMatchObject({ currency: 'TRY', remaining: '1000.00', pastDue: false, hasSendEvidence: false, lastEmailAttempt: null });
      expect((await forCase())[0].finance).toMatchObject({ id: w.expenseRequestId, remaining: '1000.00' });
    });
  });

  describe('GET /expense-requests/case-buckets — dosya listesinin masraf kovaları (salt okuma)', () => {
    const buckets = async (ids: string[], actor = w.adminId) => get(`/case-buckets?caseIds=${ids.join(',')}`, actor);
    const byCase = (body: Array<{ caseId: string; statuses: string[] }>) => Object.fromEntries(body.map((row) => [row.caseId, row.statuses]));

    it('rota ":id" gölgesinde değildir; dosyanın BÜTÜN taleplerinin durum kümesi döner; dosya kova başına bir kez; başka büro ve bilinmeyen kimlik yanıtta yok', async () => {
      const caseA = await addCase('A');
      const caseB = await addCase('B');
      const caseC = await addCase('C');
      // A: eski gecikmiş + daha yeni bekleyen (son kayıt önceki gecikmeyi gizlememeli)
      await addRequest({ status: 'OVERDUE', createdAt: new Date(Date.now() - 5 * DAY) }, caseA);
      await addRequest({ status: 'PENDING', createdAt: new Date(Date.now() - DAY) }, caseA);
      // B: iki gecikmiş talep (çift sayım olmamalı)
      await addRequest({ status: 'OVERDUE' }, caseB);
      await addRequest({ status: 'OVERDUE' }, caseB);
      // C: yalnız eski "alındı" kaydı (ödeme sayılmaz)
      await addRequest({ status: 'RECEIVED' }, caseC);
      const foreignClient = await db.client.create({ data: { tenantId: w.foreignTenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Foreign' } });
      const foreignCase = await db.case.create({ data: { tenantId: w.foreignTenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P5-X-${w.suffix}`, clientId: foreignClient.id, currency: 'TRY' } });
      await db.expenseRequest.create({ data: { tenantId: w.foreignTenantId, caseId: foreignCase.id, clientId: foreignClient.id, createdById: w.foreignAdminId, totalAmount: D(10), paidTotal: D(0), currency: 'TRY', status: 'OVERDUE' } as never });
      extraTenantRows.push(() => db.client.deleteMany({ where: { tenantId: w.foreignTenantId } }));
      extraTenantRows.push(() => db.case.deleteMany({ where: { tenantId: w.foreignTenantId } }));
      extraTenantRows.push(() => db.expenseRequest.deleteMany({ where: { tenantId: w.foreignTenantId } }));

      const res = await buckets([caseA, caseB, caseC, foreignCase.id, `yok-${randomUUID()}`, w.caseId]);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(byCase(res.body)).toEqual({ [caseA]: ['OVERDUE', 'PENDING'], [caseB]: ['OVERDUE'], [caseC]: ['RECEIVED'], [w.caseId]: ['SENT'] });
      expect(res.text).not.toContain(foreignCase.id);
      // Başka büro kullanıcısı bu büronun dosyaları için hiçbir satır alamaz.
      const foreign = await buckets([caseA, caseB, caseC], w.foreignAdminId);
      expect([foreign.status, foreign.body]).toEqual([200, []]);
    });

    it('kimlik listesi zorunludur ve en çok 100 kimlik taşır', async () => {
      const none = await get('/case-buckets');
      expect(none.status).toBe(400);
      const tooMany = await buckets(Array.from({ length: 101 }, (_, index) => `case-${index}`));
      expect(tooMany.status).toBe(400);
      const limit = await buckets(Array.from({ length: 100 }, (_, index) => `case-${index}`));
      expect([limit.status, limit.body]).toEqual([200, []]);
    });

    it('görünüm bayrağı açık: kapsam dışı kullanıcı satır almaz; talebi oluşturan kendi talebinin durumunu görür', async () => {
      const outsider = await createWorldUser(db, w, 'outsider');
      const creator = await createWorldUser(db, w, 'creator');
      await grantWorldFinance(db, w, outsider, creator);
      const caseA = await addCase('A');
      await addRequest({ status: 'OVERDUE' }, caseA);
      await addRequest({ status: 'PENDING', createdById: creator }, caseA);
      expect(byCase((await buckets([caseA], outsider)).body)).toEqual({ [caseA]: ['OVERDUE', 'PENDING'] });
      process.env[FLAG] = 'true';
      const hidden = await buckets([caseA], outsider);
      expect([hidden.status, hidden.body]).toEqual([200, []]);
      expect(byCase((await buckets([caseA], creator)).body)).toEqual({ [caseA]: ['PENDING'] });
    });
  });
});
