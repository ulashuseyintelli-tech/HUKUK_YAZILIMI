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
import { DispositionPostingService } from '../../client-settlement/disposition-posting.service';
import { OfficeApprovalDomainSyncService } from '../../office-approval/office-approval-domain-sync.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';
import {
  cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, createWorldPartner, createWorldUser, D, offsetDto, RemainingWorld, remainingFootprint,
  seedApprovedReimbursement, seedHeldReimbursement, seedPostedReimbursement,
} from './expense-remaining-world.fixture';
import { correctExpensePayment } from './expense-correction.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-1 payment / cancel safety requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-1 — ödeme, mahsup ve iade için TEK kalan; iptal ve "avukat karşıladı" korumaları; yazım uçlarında okuma kapsamı.
 *
 * Ölçülen katman: gerçek HTTP + controller + rol koruması + gerçek `ExpenseRequestService` işlemleri + tek kullanımlık
 * PostgreSQL. Kimlik doğrulama (JWT) test kimliğiyle, CPE kararı "izinli" ikamesiyle değiştirilir (CPE sözleşmesi
 * #3151 testlerinde ölçülür). E-posta dağıtıcısı ikamedir: hiçbir gerçek gönderim yapılmaz; yalnız dağıtıcıya verilen
 * şablon ve alanlar ölçülür. Mahsup satırları GERÇEK `ClientOffsetService` ile, iade uygulaması doğrudan satırla kurulur
 * (gerçek `post` yarışı: expense-payment-remaining-race.db-gated.integration.spec.ts). Bütün kayıtlar sentetiktir.
 *
 * Servis, #3151 / #3110 testlerindeki gibi `ClientSettlementReadService` VERİLMEDEN kurulur: kalan hesabı o durumda da
 * aynı ortak hesaptır (varsayılan örnek); DI ile verilen örnek aynı sınıftır.
 */
dbDescribe('F07 R03 PR-1 — ödeme / iptal güvenliği: tek kalan, etkin mahsup ve iade, LAWYER_PAID, yazım kapsamı (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let active: ExpenseRequestService;
  let offsets: ClientOffsetService;
  let w: RemainingWorld;
  const dispatch = jest.fn().mockResolvedValue({ status: 'sent' });
  const NOT_FOUND = { statusCode: 404, message: 'Masraf talebi bulunamadı', error: 'Not Found' };

  function service(prisma = db) {
    const writer = new AccountingJournalWriterService(prisma);
    return new ExpenseRequestService(prisma, new CaseBalanceService(prisma, writer), {} as never,
      { sendExpenseRequest: jest.fn() } as never, { dispatch } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(prisma, new AuditService(prisma)));
  }
  const post = (path: string, body: unknown, actor = w.adminId, requestId = w.expenseRequestId) => http(app.getHttpServer())
    .post(`/expense-requests/${requestId}/${path}`).set('x-test-user-id', actor).send(body as never);
  let keySeq = 0;
  const paymentBody = (amount: number, key = `synthetic-pay-${++keySeq}`, field: 'amount' | 'paidAmount' = 'amount') => ({
    idempotencyKey: key, [field]: amount, paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER', reference: 'SYNTHETIC-REF',
  });
  const pay = (amount: number, key?: string, actor?: string) => post('payment', paymentBody(amount, key), actor);
  const receive = (amount: number, key?: string, actor?: string) => post('receive', paymentBody(amount, key, 'paidAmount'), actor);
  const cancel = (actor?: string, reason = 'Sentetik iptal gerekçesi') => post('cancel', { reason }, actor);
  const footprint = () => remainingFootprint(db, w);
  const remaining = async () => {
    const row = await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } });
    return (await new ClientSettlementReadService(db).computeExpenseRemaining(db, w.tenantId, row.id, row.totalAmount, row.paidTotal)).toFixed(2);
  };
  const applyOffset = async (amount: number, key: string) =>
    (await offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, amount, key) as never) as { offsetId: string }).offsetId;
  const reverseOffset = (offsetId: string, key: string) => offsets.reverseOffset(w.tenantId, w.adminId, offsetId,
    { reason: 'Sentetik mahsup ters kaydı', idempotencyKey: `${key}-${w.suffix}` } as never);
  /** Paket §4 örneği: 300 net mahsup (300 + 100 − 100) ve 200 net iade (200 + 50 − 50). */
  async function netOffset300AndReimbursement200() {
    await applyOffset(300, 'off-a');
    await reverseOffset(await applyOffset(100, 'off-b'), 'off-b-rev');
    await seedPostedReimbursement(db, w, 200);
    await (await seedPostedReimbursement(db, w, 50)).reverse();
  }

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
    const commands = {
      assertRequestInWriteScope: (...args: Parameters<ExpenseRequestService['assertRequestInWriteScope']>) => active.assertRequestInWriteScope(...args),
      recordPayment: (...args: Parameters<ExpenseRequestService['recordPayment']>) => active.recordPayment(...args),
      markAsReceived: (...args: Parameters<ExpenseRequestService['markAsReceived']>) => active.markAsReceived(...args),
      cancel: (...args: Parameters<ExpenseRequestService['cancel']>) => active.cancel(...args),
    };
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: commands },
      ...[ExpenseViewService, ExpenseGateService, ExpenseNotificationService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    delete process.env[FLAG];
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    active = service();
    offsets = new ClientOffsetService(db, new AuditService(db), new ClientSettlementReadService(db));
    dispatch.mockClear();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  describe('§3.1 — yeni ödemenin tavanı ortak kalan hesabıdır (toplam − ödenen − net mahsup − net iade)', () => {
    it('1.000 TL örneği: 500,01 reddedilir; 500 kabul edilir ve kalan sıfırlanır; aynı anahtar ikinci kayıt yaratmaz; yeni 0,01 reddedilir; doğrudan ödenen 500 kalır', async () => {
      await netOffset300AndReimbursement200();
      expect(await remaining()).toBe('500.00');
      const before = await footprint();

      const over = await pay(500.01);
      expect([over.status, over.body.message]).toEqual([400, 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 500.00 TRY']);
      expect(await footprint()).toEqual(before);
      expect(dispatch).not.toHaveBeenCalled();

      const accepted = await pay(500, 'synthetic-500');
      expect([accepted.status, accepted.body.idempotentReplay, Number(accepted.body.paidTotal)]).toEqual([201, false, 500]);
      expect(await remaining()).toBe('0.00');

      const replay = await pay(500, 'synthetic-500');
      expect([replay.status, replay.body.idempotentReplay, Number(replay.body.paidTotal)]).toEqual([201, true, 500]);

      const extra = await pay(0.01);
      expect([extra.status, extra.body.message]).toEqual([400, 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 0.00 TRY']);

      const after = await footprint();
      // Mahsup ve iade nakit ödemeye EKLENMEZ: doğrudan ödenen ve avansa yazılan yalnız 500.
      expect([after.paidTotal, after.payments, after.balance]).toEqual(['500.00', ['500.00'], '500.00']);
      expect(after.ledger).toEqual(['CREDIT:500.00']);
      expect(after.paymentJournals).toBe(1);
      expect(after.audits.filter((a) => a === 'PAYMENT_RECORDED')).toHaveLength(1);
      expect([after.offsets, after.applications]).toEqual([before.offsets, before.applications]);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('karma kapanış (kalan 0, doğrudan ödenen < toplam): kayıtlı durum PARTIAL kalır, görev kapanır, kısmi ödeme e-postası kalan 0,00 ı ve mahsup / iade ile kapanan tutarı taşır', async () => {
      // FINAL R03 B02-EK-3 / K-EK-05: kayıtlı durum değişmez (PAID yalnız doğrudan ödenen = toplam); iş bittiği için görev kapanır.
      const task = await db.task.create({ data: { tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik masraf görevi', status: 'PENDING' } as never });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: task.id } });
      await netOffset300AndReimbursement200();
      expect((await pay(500)).status).toBe(201);
      const after = await footprint();
      expect([after.status, after.paidTotal, await remaining(), after.tasks]).toEqual(['PARTIAL', '500.00', '0.00', ['COMPLETED:AUTO_SYSTEM']]);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0][2]).toMatchObject({
        templateCode: 'PARTIAL_PAYMENT_BALANCE',
        tokens: { paidAmount: '500.00', remainingAmount: '0.00', totalAmount: '1000.00', settlementClause: ' (500.00 TL mahsup / iade ile kapandı)' },
      });
    });

    it('kısmi ödeme e-postası aynı kalan hesabını kullanır: 300 net mahsup + 200 net iade varken 200 ödeme → kalan 300,00 (toplam − ödenen değil)', async () => {
      await netOffset300AndReimbursement200();
      expect((await pay(200)).status).toBe(201);
      expect(await remaining()).toBe('300.00');
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0][2]).toMatchObject({
        templateCode: 'PARTIAL_PAYMENT_BALANCE', refType: 'ExpensePayment',
        tokens: { paidAmount: '200.00', remainingAmount: '300.00', totalAmount: '1000.00', currency: 'TRY', settlementClause: '' },
      });
    });

    it('eski "alındı" ucu (POST :id/receive) aynı tavanı uygular', async () => {
      await netOffset300AndReimbursement200();
      const before = await footprint();
      const over = await receive(500.01);
      expect([over.status, over.body.message]).toEqual([400, 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 500.00 TRY']);
      expect(await footprint()).toEqual(before);
      expect((await receive(500)).status).toBe(201);
      expect((await footprint()).paidTotal).toBe('500.00');
    });

    it('tam mahsupla ya da tam iadeyle kapanmış talebe yeni ödeme yazılmaz', async () => {
      await applyOffset(1000, 'off-full');
      const before = await footprint();
      expect((await pay(0.01)).status).toBe(400);
      expect(await footprint()).toEqual(before);
    });

    it('tam iadeyle kapanmış talebe yeni ödeme yazılmaz; iade ters çevrilince tavan yeniden toplam olur', async () => {
      const reimbursement = await seedPostedReimbursement(db, w, 1000);
      const before = await footprint();
      expect((await pay(1)).status).toBe(400);
      expect(await footprint()).toEqual(before);
      await reimbursement.reverse();
      expect(await remaining()).toBe('1000.00');
      expect((await pay(1000)).status).toBe(201);
      expect((await footprint()).status).toBe('PAID');
    });

    it('mahsup ters çevrilince tavan yeniden toplam olur; doğrudan tam ödeme PAID yapar, görevi kapatır ve PAYMENT_RECEIVED e-postası üretir', async () => {
      const task = await db.task.create({ data: { tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik masraf görevi', status: 'PENDING' } as never });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: task.id } });
      await reverseOffset(await applyOffset(400, 'off-rev'), 'off-rev-r');
      expect(await remaining()).toBe('1000.00');
      const over = await pay(1000.01);
      expect([over.status, over.body.message]).toEqual([400, 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 1000.00 TRY']);
      const paid = await pay(1000);
      expect([paid.status, paid.body.status]).toEqual([201, 'PAID']);
      const after = await footprint();
      expect([after.status, after.paidTotal, after.balance, after.tasks]).toEqual(['PAID', '1000.00', '1000.00', ['COMPLETED:AUTO_SYSTEM']]);
      expect(dispatch.mock.calls[0][2]).toMatchObject({ templateCode: 'PAYMENT_RECEIVED' });
    });
  });

  describe('§3.3 — LAWYER_PAID: ödeme, alındı ve iptal 409; avans ve defter değişmez', () => {
    beforeEach(async () => {
      // Avukatın karşıladığı talep: oluşturma anındaki avans kredisi sentetik satırla temsil edilir.
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { status: 'LAWYER_PAID' } });
      const balance = await db.caseBalance.update({ where: { caseId: w.caseId }, data: { balance: D(1000) } });
      await db.balanceLedger.create({ data: {
        tenantId: w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: D(1000), currency: 'TRY',
        source: 'synthetic-lawyer-paid-credit', sourceId: w.expenseRequestId,
      } as never });
    });

    it.each([
      ['POST :id/payment', 'EXPENSE_PAYMENT_LAWYER_PAID_BLOCKED', () => pay(100)],
      ['POST :id/receive', 'EXPENSE_PAYMENT_LAWYER_PAID_BLOCKED', () => receive(100)],
      ['POST :id/cancel', 'EXPENSE_CANCEL_LAWYER_PAID_BLOCKED', () => cancel()],
    ] as Array<[string, string, () => http.Test]>)('%s → 409 %s; talep, ödeme, avans bakiyesi, defter, yevmiye ve denetim değişmez', async (_route, code, run) => {
      const before = await footprint();
      const response = await run();
      expect([response.status, response.body.code]).toEqual([409, code]);
      const after = await footprint();
      expect(after).toEqual(before);
      expect([after.status, after.balance, after.ledger]).toEqual(['LAWYER_PAID', '1000.00', ['CREDIT:1000.00']]);
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  describe('§3.2 — iptal: ters çevrilmemiş mahsup ya da iade uygulaması varken reddedilir; otomatik ters kayıt yok', () => {
    it('etkin mahsup → 409 EXPENSE_CANCEL_ACTIVE_OFFSET; mahsup ters çevrilince aynı iptal geçer', async () => {
      const offsetId = await applyOffset(300, 'off-cancel');
      const before = await footprint();
      const refused = await cancel();
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_CANCEL_ACTIVE_OFFSET']);
      expect(await footprint()).toEqual(before); // otomatik ters kayıt yok
      await reverseOffset(offsetId, 'off-cancel-rev');
      const done = await cancel();
      expect([done.status, done.body.status]).toEqual([201, 'CANCELLED']);
      const after = await footprint();
      expect([after.status, after.audits, after.offsets]).toEqual(['CANCELLED', ['CANCELLED'], ['APPLY:300.00', 'REVERSAL:300.00']]);
    });

    it('etkin iade uygulaması → 409 EXPENSE_CANCEL_ACTIVE_REIMBURSEMENT (mahsuptan ayrı kod); iade ters çevrilince aynı iptal geçer', async () => {
      const reimbursement = await seedPostedReimbursement(db, w, 200);
      const before = await footprint();
      const refused = await cancel();
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_CANCEL_ACTIVE_REIMBURSEMENT']);
      expect(await footprint()).toEqual(before);
      await reimbursement.reverse();
      const done = await cancel();
      expect([done.status, done.body.status]).toEqual([201, 'CANCELLED']);
      expect((await footprint()).applications).toEqual(['APPLY:200.00', 'REVERSAL:200.00']);
    });

    it('geçmişte ters çevrilmiş bir APPLY tek başına engel değildir; kalan etkin mahsup engeldir (net tutara bakılır)', async () => {
      await reverseOffset(await applyOffset(100, 'off-old'), 'off-old-rev');
      const second = await applyOffset(50, 'off-live');
      expect((await cancel()).body.code).toBe('EXPENSE_CANCEL_ACTIVE_OFFSET');
      await reverseOffset(second, 'off-live-rev');
      expect((await cancel()).status).toBe(201);
    });

    it('Karar 19: ödemesi tümüyle ters çevrilmiş talep, mahsup ve iade de ters çevrilse bile iptal edilemez; hiçbir kayıt değişmez', async () => {
      const offsetId = await applyOffset(300, 'off-hist');
      const reimbursement = await seedPostedReimbursement(db, w, 200);
      expect((await pay(100, 'synthetic-hist')).status).toBe(201);
      const refused = async () => {
        const before = await footprint(); const res = await cancel();
        expect([res.status, res.body.code]).toEqual([400, 'EXPENSE_CANCEL_PAYMENT_HISTORY']); expect(await footprint()).toEqual(before);
      };
      await refused(); // tek etkin ödeme
      const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId } });
      const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
      await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } }); // düzeltme dosyaya bağlı avukat ister
      await correctExpensePayment(db, active, { tenantId: w.tenantId, requestId: w.expenseRequestId, paymentId: payment.id, actorId: w.adminId });
      await db.caseLawyer.deleteMany({ where: { caseId: w.caseId } });
      await refused();
      await reverseOffset(offsetId, 'off-hist-rev');
      await reimbursement.reverse();
      const settled = await footprint();
      // Kurulumda gönderim anı yok → ters kayıt sonrası durum mevcut kuralla PENDING.
      expect([settled.status, settled.paidTotal, settled.balance, await remaining()]).toEqual(['PENDING', '0.00', '0.00', '1000.00']);
      await refused();
    });

    describe('B02-EK-2 — açık (kesinleşmemiş) dağıtım satırı varken iptal reddedilir', () => {
      const distributions = async () => ({
        dispositions: await db.collectionDisposition.findMany({ where: { tenantId: w.tenantId }, include: { lines: { orderBy: { id: 'asc' } } }, orderBy: { id: 'asc' } }),
        approvals: await db.officeApprovalRequest.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
        history: await db.taskHistoryEvent.count({ where: { tenantId: w.tenantId } }),
      });
      /** Gerçek öneri + gerçek onay motoru (karar, dağıtım durumunu aynı işlemde eşitler). */
      function distribution() {
        const audit = new AuditService(db);
        const approvals = new OfficeApprovalService(db, audit, new OfficeApprovalDomainSyncService(undefined, undefined, audit));
        const posting = new DispositionPostingService(db, approvals, new ClientSettlementReadService(db));
        return {
          approvals, posting,
          recommend: async (amount: number) => {
            const { dispositionId, lines } = await seedHeldReimbursement(db, w, amount);
            const { approvalRequestId } = await posting.recommend(w.tenantId, dispositionId, { lines } as never, { userId: w.adminId });
            return { dispositionId, lines, approvalRequestId };
          },
        };
      }
      const statusOf = async (dispositionId: string) => (await db.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId } })).status;

      it.each([
        ['reddedilince', async (d: ReturnType<typeof distribution>, approvalId: string) => {
          const approverId = await createWorldPartner(db, w, 'approver');
          await grantWorldFinance(db, w, approverId);
          return d.approvals.reject(approvalId, approverId, 'Sentetik ret');
        }],
        ['geri çekilince', (d: ReturnType<typeof distribution>, approvalId: string) => d.approvals.cancel(approvalId, w.adminId)],
      ] as const)('önerilmiş dağıtım → 409 EXPENSE_CANCEL_OPEN_DISTRIBUTION ve iz kalmaz; dağıtım %s aynı iptal geçer', async (_label, resolve) => {
        const task = await db.task.create({ data: { tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik masraf görevi', status: 'PENDING' } as never });
        await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: task.id } });
        const d = distribution();
        const { dispositionId, lines, approvalRequestId } = await d.recommend(400);
        expect(await statusOf(dispositionId)).toBe('DISTRIBUTION_RECOMMENDED');
        const before = [await footprint(), await distributions()];

        const refused = await cancel();
        expect([refused.status, refused.body.code, refused.body.message]).toEqual([409, 'EXPENSE_CANCEL_OPEN_DISTRIBUTION', expect.stringContaining('400.00 TRY')]);
        expect([await footprint(), await distributions()]).toEqual(before);

        await resolve(d, approvalRequestId);
        expect(await statusOf(dispositionId)).toBe('HELD_PENDING_DISTRIBUTION'); // satırlar durur, artık tutar ayırmaz
        const done = await cancel();
        expect([done.status, done.body.status]).toEqual([201, 'CANCELLED']);
        expect((await footprint()).tasks).toEqual(['COMPLETED:AUTO_SYSTEM']);
        // Çözülen dağıtım, iptal edilmiş talebe yeniden önerilemez (mevcut hedef doğrulaması).
        await expect(d.posting.recommend(w.tenantId, dispositionId, { lines } as never, { userId: w.adminId }))
          .rejects.toMatchObject({ response: { code: 'EXPENSE_REIMBURSEMENT_CANCELLED' } });
      });

      it('onaylanmış, kesinleşmemiş dağıtım da engeldir (409, iz yok)', async () => {
        await seedApprovedReimbursement(db, w, 250);
        const before = [await footprint(), await distributions()];
        const refused = await cancel();
        expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_CANCEL_OPEN_DISTRIBUTION']);
        expect([await footprint(), await distributions()]).toEqual(before);
      });

      it('başka talebin ya da başka büronun açık dağıtımı engel değildir', async () => {
        const other = await db.expenseRequest.create({ data: {
          tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(500), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED',
        } });
        const dispositionId = await seedApprovedReimbursement(db, w, 250);
        await db.collectionDispositionLine.updateMany({ where: { dispositionId }, data: { expenseRequestId: other.id } });
        // Satırın talep alanı yabancı anahtar taşımaz: başka büronun satırı aynı kimliği gösterse de bu büronun iptalini etkilemez.
        const foreign = await createRemainingWorld(db);
        try {
          const foreignDisposition = await seedApprovedReimbursement(db, foreign, 100);
          await db.collectionDispositionLine.updateMany({ where: { dispositionId: foreignDisposition }, data: { expenseRequestId: w.expenseRequestId } });
          const done = await cancel();
          expect([done.status, done.body.status]).toEqual([201, 'CANCELLED']);
        } finally {
          await cleanupRemainingWorld(db, foreign);
        }
      });
    });

    it('iptal edilmiş talebin aynı gerekçeli tekrarı yine mevcut kaydı döndürür (ikinci denetim satırı yok)', async () => {
      expect((await cancel()).status).toBe(201);
      const again = await cancel();
      expect([again.status, again.body.status]).toEqual([201, 'CANCELLED']);
      expect((await footprint()).audits).toEqual(['CANCELLED']);
    });
  });

  describe('§3.12 — ödeme, eski alındı yolu ve iptalde okuma kapsamı (mevcut bayrak; roller değişmez)', () => {
    let linkedId: string;
    let outsiderId: string;
    /** F07 K12: iptal ortak / yönetici yetkisi ister; burada ölçülen KAPSAM olduğu için aktöre yönetici kartı verilir (kart kapsam açmaz). */
    const cancelAsManager = async (userId: string) => {
      if (userId !== w.foreignAdminId) {
        await db.lawyer.upsert({
          where: { userId }, update: { lawyerRank: 'MANAGER' },
          create: { tenantId: w.tenantId, userId, name: 'Synthetic', surname: 'Manager', lawyerRank: 'MANAGER' },
        });
      }
      return cancel(userId);
    };
    const ROUTES: Array<[string, (actor: string) => PromiseLike<http.Response>, number]> = [
      ['POST :id/payment', (actor) => pay(100, undefined, actor), 201],
      ['POST :id/receive', (actor) => receive(100, undefined, actor), 201],
      ['POST :id/cancel', cancelAsManager, 201],
    ];
    beforeEach(async () => {
      // Dosya bağı olan hesap (CaseLawyer) ve aynı büroda ilişkisiz hesap; talebi yönetici oluşturdu.
      linkedId = await createWorldUser(db, w, 'linked');
      outsiderId = await createWorldUser(db, w, 'outsider');
      await grantWorldFinance(db, w, linkedId, outsiderId); // ret ya da kabul yalnız dosya kapsamından doğar
      const lawyer = await db.lawyer.create({ data: { tenantId: w.tenantId, userId: linkedId, name: 'Synthetic', surname: 'Linked', isActive: true } });
      await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    });

    describe.each(ROUTES)('%s', (_route, run, ok) => {
      it('bayrak KAPALI: dosya bağı olan ve aynı bürodaki ilişkisiz hesap bugünkü gibi işlem yapar; başka büro 404', async () => {
        const foreign = await run(w.foreignAdminId);
        expect([foreign.status, foreign.body]).toEqual([404, NOT_FOUND]);
        const world = w;
        expect((await run(outsiderId)).status).toBe(ok);
        await cleanupRemainingWorld(db, world);
        w = await createRemainingWorld(db);
        const linked = await createWorldUser(db, w, 'linked');
        await grantWorldFinance(db, w, w.adminId, linked);
        expect((await run(linked)).status).toBe(ok);
      });

      it('bayrak AÇIK: kapsam dışı hesap var olmayan taleple AYNI 404 alır ve hiçbir mali yazım / görev değişikliği oluşmaz; başka büro 404; dosya bağı olan işlem yapar', async () => {
        process.env[FLAG] = 'true';
        const task = await db.task.create({ data: { tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik masraf görevi', status: 'PENDING' } as never });
        await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: task.id } });
        const before = await footprint();
        const hidden = await run(outsiderId);
        expect([hidden.status, hidden.body]).toEqual([404, NOT_FOUND]);
        const foreign = await run(w.foreignAdminId);
        expect([foreign.status, foreign.body]).toEqual([404, NOT_FOUND]);
        expect(await footprint()).toEqual(before);
        expect(dispatch).not.toHaveBeenCalled();
        // Talebi oluşturan yönetici kapsamdadır (oluşturan dalı); dosya bağı olan hesap da.
        expect((await run(linkedId)).status).toBe(ok);
      });
    });

    it('bayrak AÇIK + büro geneli masraf izni (office.expenses.view_all ALLOW): ilişkisiz hesap işlem yapar', async () => {
      process.env[FLAG] = 'true';
      await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: outsiderId, permissionKey: 'office.expenses.view_all', effect: 'ALLOW', scope: 'GLOBAL' } as never });
      expect((await pay(100, undefined, outsiderId)).status).toBe(201);
    });

    it('bayrak AÇIK: VIEWER rolü kapsamda olsa da yazamaz (mevcut rol kuralı değişmez)', async () => {
      process.env[FLAG] = 'true';
      const viewerId = await createWorldUser(db, w, 'viewer', 'VIEWER');
      await grantWorldFinance(db, w, viewerId);
      const before = await footprint();
      for (const [, run] of ROUTES) expect((await run(viewerId)).status).toBe(403);
      expect(await footprint()).toEqual(before);
    });
  });
});
