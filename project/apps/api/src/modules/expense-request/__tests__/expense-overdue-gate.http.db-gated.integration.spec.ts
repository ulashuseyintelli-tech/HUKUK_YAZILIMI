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
import { cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, D, offsetDto, RemainingWorld } from './expense-remaining-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-2 overdue gate requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-2 (§3.4, kabul 05) — ödenmemiş zorunlu OVERDUE talep masraf kapısını AÇMAZ; dosya özeti ve vade kuyruğu da
 * bu talebi taşır.
 *
 * Ölçülen katman: gerçek HTTP + controller + gerçek `ExpenseGateService` / `ExpenseRequestService` (özet) /
 * `ExpenseNotificationService` (vade kuyruğu) + tek kullanımlık PostgreSQL. Kimlik doğrulama (JWT) test kimliğiyle,
 * CPE kararı "izinli" ikamesiyle değiştirilir. E-posta sağlayıcısı ve dağıtıcı boş ikamedir: bu uçlar gönderim yapmaz.
 * Mahsup GERÇEK `ClientOffsetService` ile yazılır. Bütün kayıtlar sentetiktir. Talep doğrudan OVERDUE durumuna çekilir
 * (durumu üretim kodunda yalnız `create-overdue-task` yazar; o yol expense-overdue-task... testinde ölçülür).
 */
dbDescribe('F07 R03 PR-2 — OVERDUE masraf kapısı, dosya özeti ve vade kuyruğu (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const GATE_FLAG = 'EXPENSE_REMAINING_GATE_ENABLED';
  const originalFlag = process.env[GATE_FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let offsets: ClientOffsetService;
  let w: RemainingWorld;
  const CASE_NOT_FOUND = { statusCode: 404, message: 'Takip bulunamadı', error: 'Not Found' };

  const get = (path: string, actor = w.adminId) => http(app.getHttpServer()).get(`/expense-requests/${path}`).set('x-test-user-id', actor);
  const gateStatus = async () => (await get(`case/${w.caseId}/gate-status`)).body;
  const gateSummary = async () => (await get(`case/${w.caseId}/gate-summary`)).body;
  const canPerform = async (action: string) => (await get(`case/${w.caseId}/can-perform/${action}`)).body;
  const summary = async () => (await get(`case/${w.caseId}/summary`)).body;
  const dueIds = async (actor = w.adminId) => ((await get('due-reminders?days=0', actor)).body as Array<{ id: string }>).map((row) => row.id);
  const setRequest = (data: Record<string, unknown>) => db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: data as never });
  const applyOffset = (amount: number, key: string) => offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, amount, key) as never);
  const blockedRow = (status: string, remaining: number, paidTotal = 0) => ({
    id: w.expenseRequestId, stageCode: null, totalAmount: 1000, paidTotal, remaining, status,
  });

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
    const requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never, {} as never, {} as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseGateService, useValue: new ExpenseGateService(db, settlementRead) },
      { provide: ExpenseNotificationService, useValue: new ExpenseNotificationService(db, {} as never, {} as never, {} as never) },
      ...[ExpenseViewService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    offsets = new ClientOffsetService(db, new AuditService(db), settlementRead);
  });
  beforeEach(async () => {
    delete process.env[GATE_FLAG];
    w = await createRemainingWorld(db, { status: 'OVERDUE' });
    await grantWorldFinance(db, w, w.adminId);
  });
  afterEach(async () => {
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[GATE_FLAG]; else process.env[GATE_FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  describe('kalan-bazlı karar KAPALI (varsayılan; eski kural)', () => {
    it('ödenmemiş zorunlu OVERDUE talep kapıyı kilitler: gate-status, gate-summary ve can-perform aynı kararı verir; okuma muaf kalır', async () => {
      expect(await gateStatus()).toEqual({
        isBlocked: true, blockingExpenses: [blockedRow('OVERDUE', 1000)], totalPending: 1000,
        message: '1 adet ödenmemiş masraf talebi var. Toplam: 1000.00 TL',
      });
      expect(await gateSummary()).toMatchObject({ isBlocked: true, blockingCount: 1, totalPending: 1000, canSubmitToUyap: false, canSendNotification: false });
      expect(await canPerform('SEND')).toEqual({ canPerform: false, actionType: 'SEND' }); // eski yol (count)
      expect(await canPerform('VIEW')).toEqual({ canPerform: true, actionType: 'VIEW' });
    });

    it('kısmi ödenmiş zorunlu OVERDUE talep de kilitler; gösterilen kalan toplam − ödenen', async () => {
      await setRequest({ paidTotal: D(400) });

      expect(await gateStatus()).toMatchObject({ isBlocked: true, blockingExpenses: [blockedRow('OVERDUE', 600, 400)], totalPending: 600 });
      expect(await canPerform('SEND')).toEqual({ canPerform: false, actionType: 'SEND' });
    });

    it('tam mahsuplu OVERDUE talep bayrak kapalıyken yine kilitler (eski davranış korunur)', async () => {
      await applyOffset(1000, 'off-full');

      expect((await gateStatus()).isBlocked).toBe(true);
      expect(await canPerform('SEND')).toEqual({ canPerform: false, actionType: 'SEND' });
    });

    it('kontrol: aynı talep PAID ise kapı açıktır; NON_BLOCKING OVERDUE talep kapıyı kilitlemez', async () => {
      await setRequest({ gateType: 'NON_BLOCKING' });
      expect(await gateStatus()).toEqual({ isBlocked: false, blockingExpenses: [], totalPending: 0 });
      expect(await canPerform('SEND')).toEqual({ canPerform: true, actionType: 'SEND' });

      await setRequest({ gateType: 'BLOCKING', status: 'PAID', paidTotal: D(1000) });
      expect(await gateStatus()).toEqual({ isBlocked: false, blockingExpenses: [], totalPending: 0 });
      expect(await gateSummary()).toMatchObject({ isBlocked: false, canSubmitToUyap: true, message: 'UYAP işlemleri için hazır.' });
    });
  });

  // Nihai kapanış B02 (rutin kol): kapı iletisi talebin para birimiyle yazılır; farklı para birimleri tek sayıda toplanmaz.
  // Dövizli talep satırı doğrudan satırla kurulur (ölçülen katman OKUMA ucudur); kayıtlar sentetiktir.
  describe('kapı iletisi ve toplamı para birimiyle (nihai kapanış B02)', () => {
    const addBlocking = (currency: string, total: number) => db.expenseRequest.create({
      data: { tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(total), paidTotal: D(0), currency, status: 'SENT', gateType: 'BLOCKING' } as never,
    });

    it('tek USD talep: gate-status ve gate-summary "TL" yazmaz; toplam USD olarak bildirilir', async () => {
      await setRequest({ currency: 'USD' });

      const status = await gateStatus();
      expect(status).toEqual({
        isBlocked: true, blockingExpenses: [{ ...blockedRow('OVERDUE', 1000), currency: 'USD' }], totalPending: 1000,
        totalPendingByCurrency: [{ currency: 'USD', amount: 1000 }],
        message: '1 adet ödenmemiş masraf talebi var. Toplam: 1000.00 USD',
      });
      expect(await gateSummary()).toMatchObject({
        isBlocked: true, totalPending: 1000, totalPendingByCurrency: [{ currency: 'USD', amount: 1000 }],
        message: 'Masraf ödenmeden UYAP işlemi yapılamaz. Bekleyen: 1000.00 USD',
      });
      expect(JSON.stringify([status.message, (await gateSummary()).message])).not.toContain('TL');
    });

    it('aynı dosyada TRY ve USD bloklayan talep: tek "TL" toplamı üretilmez; para birimi başına ayrı; karar değişmez', async () => {
      const usd = await addBlocking('USD', 250);

      const status = await gateStatus();
      expect(status.isBlocked).toBe(true);
      expect(status.totalPending).toBeNull();
      expect(status.totalPendingByCurrency).toEqual([{ currency: 'TRY', amount: 1000 }, { currency: 'USD', amount: 250 }]);
      expect(status.message).toBe('2 adet ödenmemiş masraf talebi var. Toplam: 1000.00 TL + 250.00 USD');
      expect((status.blockingExpenses as Array<{ id: string; currency: string }>).map((row) => [row.id, row.currency]).sort())
        .toEqual([[usd.id, 'USD'], [w.expenseRequestId, 'TRY']].sort());
      expect((await gateSummary()).message).toBe('Masraf ödenmeden UYAP işlemi yapılamaz. Bekleyen: 1000.00 TL + 250.00 USD');
      expect(await canPerform('SEND')).toEqual({ canPerform: false, actionType: 'SEND' });
    });

    it('karşı örnek: iki TRY talepte yanıt eski biçimdedir (para birimi alanı yok, tek TL toplamı)', async () => {
      await addBlocking('TRY', 250);

      const status = await gateStatus();
      expect(status).toMatchObject({ isBlocked: true, totalPending: 1250, message: '2 adet ödenmemiş masraf talebi var. Toplam: 1250.00 TL' });
      expect(status).not.toHaveProperty('totalPendingByCurrency');
      for (const row of status.blockingExpenses as object[]) expect(row).not.toHaveProperty('currency');
    });

    it('bayrak açık: ortak kalanı sıfır olan USD talep bloklamaz; bloklayan TRY talebin yanıtı eski biçimdedir', async () => {
      process.env[GATE_FLAG] = 'true';
      await addBlocking('USD', 250);
      await db.expenseRequest.updateMany({ where: { tenantId: w.tenantId, currency: 'USD' }, data: { paidTotal: D(250) } });

      expect(await gateStatus()).toEqual({
        isBlocked: true, blockingExpenses: [blockedRow('OVERDUE', 1000)], totalPending: 1000,
        message: '1 adet ödenmemiş masraf talebi var. Toplam: 1000.00 TL',
      });
    });
  });

  describe('kalan-bazlı karar AÇIK', () => {
    beforeEach(() => {
      process.env[GATE_FLAG] = 'true';
    });

    it('ortak kalanı pozitif OVERDUE talep kilitler; gösterilen kalan mahsubu düşer; eski yol aynı kararı verir', async () => {
      await applyOffset(300, 'off-part');

      expect(await gateStatus()).toMatchObject({ isBlocked: true, blockingExpenses: [blockedRow('OVERDUE', 700)], totalPending: 700 });
      expect(await gateSummary()).toMatchObject({ isBlocked: true, blockingCount: 1, canSubmitToUyap: false });
      expect(await canPerform('SEND')).toEqual({ canPerform: false, actionType: 'SEND' });
    });

    it('tam mahsuplu OVERDUE talep kilitlemez; aynı veri bayrak kapalıyken kilitler', async () => {
      await applyOffset(1000, 'off-full');

      expect(await gateStatus()).toEqual({ isBlocked: false, blockingExpenses: [], totalPending: 0 });
      expect(await canPerform('SEND')).toEqual({ canPerform: true, actionType: 'SEND' });

      delete process.env[GATE_FLAG];
      expect((await gateStatus()).isBlocked).toBe(true);
    });
  });

  describe('dosya özeti', () => {
    it('zorunlu OVERDUE talep bekleyen sayılır ve zorunlu ödenmemiş tutara girer', async () => {
      await setRequest({ paidTotal: D(400) });

      expect(await summary()).toEqual({
        totalRequested: 1000, totalPaid: 400, totalPending: 600, requestCount: 1, paidCount: 0, pendingCount: 1, blockingUnpaid: 600,
      });
    });

    it('NON_BLOCKING OVERDUE talep bekleyen sayılır, zorunlu ödenmemiş tutara girmez; LAWYER_PAID bekleyen sayılmaz (K5 — değişmedi)', async () => {
      await setRequest({ gateType: 'NON_BLOCKING' });
      expect(await summary()).toMatchObject({ requestCount: 1, pendingCount: 1, blockingUnpaid: 0 });

      await setRequest({ gateType: 'BLOCKING', status: 'LAWYER_PAID' });
      expect(await summary()).toMatchObject({ requestCount: 1, pendingCount: 0, paidCount: 0, blockingUnpaid: 0 });
    });
  });

  describe('vade kuyruğu', () => {
    it('vadesi geçmiş OVERDUE talep kuyrukta kalır; vadesiz OVERDUE ve vadesi geçmiş PENDING / PARTIAL / LAWYER_PAID talep listelenmez', async () => {
      const past = new Date(Date.now() - 86_400_000);
      await setRequest({ dueDate: past });
      const extra = async (status: string, dueDate: Date | null) => (await db.expenseRequest.create({ data: {
        tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(50), paidTotal: D(0),
        currency: 'TRY', status: status as never, dueDate,
      } })).id;
      const undated = await extra('OVERDUE', null);
      const sent = await extra('SENT', past);
      await extra('PENDING', past);
      await extra('PARTIAL', past);
      await extra('LAWYER_PAID', past);

      expect((await dueIds()).sort()).toEqual([w.expenseRequestId, sent].sort());
      expect(await dueIds()).not.toContain(undated);
      expect(await dueIds(w.foreignAdminId)).toEqual([]); // başka büro bu talepleri görmez
    });
  });

  it('başka büronun kullanıcısı kapı ve özet uçlarında var olmayan dosyayla aynı yanıtı alır', async () => {
    for (const path of ['gate-status', 'gate-summary', 'can-perform/SEND']) {
      const res = await get(`case/${w.caseId}/${path}`, w.foreignAdminId);
      expect([res.status, res.body]).toEqual([404, CASE_NOT_FOUND]);
    }
    const foreignSummary = await get(`case/${w.caseId}/summary`, w.foreignAdminId);
    expect(foreignSummary.body).toMatchObject({ requestCount: 0, pendingCount: 0, blockingUnpaid: 0 }); // büro süzgeci: talep sızmaz
  });
});
