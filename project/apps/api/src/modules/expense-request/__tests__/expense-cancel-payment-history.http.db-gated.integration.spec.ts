// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import { ClientStatementModule } from '../../client-statement/client-statement.module';
import { ExpenseRequestModule } from '../expense-request.module';
import { cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, D, RemainingWorld } from './expense-remaining-world.fixture';
import { correctExpensePayment } from './expense-correction.fixture';
import { ExpenseRequestService } from '../expense-request.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * Karar 19 (07.11.2026 kararı, OFFICE-EXPENSE-CANCEL-3C-SA01): ödeme görmüş masraf talebi, ödemesinin tamamı geri alınmış olsa da
 * iptal edilemez. Ödeme, ters kayıt, iptal ve ekstre GERÇEK HTTP komutlarıyla çalışır; yalnız dönem senaryosunun tarihleri ve
 * "yeni kural yürürlükteyken iptal edilmiş" geçmiş kayıt doğrudan satırla kurulur. Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Expense cancel payment history requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const PERIOD = { periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-10-31T23:59:59.999Z' };
const at = (value: string) => new Date(value);
const BLOCK = {
  code: 'EXPENSE_CANCEL_PAYMENT_HISTORY',
  message: 'Ödeme görmüş masraf talebi iptal edilemez; ödemenin tamamı geri alınmış olsa da talep açık kalır ve ödeme geçmişi korunur',
};
const REASON = 'Sentetik iptal gerekçesi';

describeDb('Karar 19 — ödeme görmüş masraf talebi iptal edilemez (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule, ClientStatementModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    await db.collectionDisposition.updateMany({ where: { tenantId: w.tenantId }, data: { postedAt: at('2026-10-02T09:00:00Z') } });
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { createdAt: at('2026-10-03T09:00:00Z') } });
  });
  afterEach(async () => {
    await db.clientStatementLine.deleteMany({ where: { statement: { tenantId: w.tenantId } } }).catch(() => undefined);
    await db.clientStatement.deleteMany({ where: { tenantId: w.tenantId } }).catch(() => undefined);
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
  });

  const cancel = (id = w.expenseRequestId, reason = REASON) => http.post(w.adminId, `/expense-requests/${id}/cancel`, { reason });
  const payRaw = (amount: number, id = w.expenseRequestId) => http.post(w.adminId, `/expense-requests/${id}/payment`, {
    idempotencyKey: `odeme-${randomUUID()}`, amount, paymentDate: '2026-10-05T10:00:00.000Z', method: 'BANK_TRANSFER',
  });
  const pay = async (amount: number, id = w.expenseRequestId) => {
    expect((await payRaw(amount, id)).status).toBe(201);
    return (await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: id }, orderBy: { createdAt: 'desc' } })).id;
  };
  const reverseRaw = (paymentId: string, id = w.expenseRequestId) =>
    correctExpensePayment(db, app.get(ExpenseRequestService), { tenantId: w.tenantId, requestId: id, paymentId, actorId: w.adminId });
  const reverse = async (paymentId: string, id = w.expenseRequestId) => {
    expect((await reverseRaw(paymentId, id)).status).toBe('COMPLETED');
    await db.expensePaymentReversal.updateMany({ where: { expensePaymentId: paymentId }, data: { completedAt: at('2026-10-20T10:00:00Z') } });
  };
  const finance = async (id = w.expenseRequestId) => {
    const res = await http.get(w.adminId, `/expense-requests/${id}/three-view`);
    expect(res.status).toBe(200);
    return res.body.finance;
  };
  /** Büronun bütün mali satırları (satırların tamamı): reddedilen komut hiçbirini değiştirmez. */
  const books = async () => {
    const where = { tenantId: w.tenantId };
    const orderBy = { id: 'asc' } as const;
    return {
      requests: await db.expenseRequest.findMany({ where, orderBy }),
      payments: await db.expensePayment.findMany({ where: { expenseRequest: where }, orderBy }),
      reversals: await db.expensePaymentReversal.findMany({ where, orderBy }),
      audits: await db.expenseAuditLog.findMany({ where: { expenseRequest: where }, orderBy }),
      ledger: await db.balanceLedger.findMany({ where, orderBy }),
      balances: await db.caseBalance.findMany({ where, orderBy }),
      journals: await db.accountingJournalEntry.findMany({ where, include: { lines: { orderBy } }, orderBy }),
      tasks: await db.task.findMany({ where, orderBy }),
    };
  };
  /** İptal reddedilir, kod ve metin okunur, okuma ucu aynı nedeni verir ve hiçbir satır değişmez. */
  const expectRefused = async (id = w.expenseRequestId) => {
    const before = await books();
    const refused = await cancel(id);
    expect([refused.status, refused.body.code, refused.body.message]).toEqual([400, BLOCK.code, BLOCK.message]);
    expect((await finance(id)).cancelBlock).toEqual(BLOCK);
    expect(await books()).toEqual(before);
  };
  /** Dönem ekstresi; aynı dönem yeniden istenirse gerçek yenileme (supersede) komutu çalışır. */
  const statement = async (clientId = w.clientId) => {
    const current = await db.clientStatement.findFirst({ where: { tenantId: w.tenantId, clientId, status: 'ACTIVE' } });
    const res = current
      ? await http.post(w.adminId, `/client-statements/${current.id}/supersede`, PERIOD)
      : await http.post(w.adminId, `/client-statements/client/${clientId}`, PERIOD);
    expect(res.status).toBe(201);
    return {
      opening: Number(res.body.openingBalance), closing: Number(res.body.closingBalance),
      payments: (res.body.lines as Array<Record<string, string>>).filter((l) => l.refType.startsWith('ExpensePayment'))
        .map((l) => [l.refType, Number(l.debit), Number(l.credit)]),
      requests: (res.body.lines as Array<Record<string, string>>).filter((l) => l.refType === 'ExpenseRequest').map((l) => l.refId),
    };
  };

  it('hiç ödeme görmemiş talep iptal edilir; okuma ucu engel bildirmez', async () => {
    expect(await finance()).toMatchObject({ hasPaymentHistory: false, cancelBlock: null });
    const done = await cancel();
    expect([done.status, done.body.status]).toEqual([201, 'CANCELLED']);
  });

  it('kısmi ödeme, tam ödeme ve tamamı geri alınmış ödeme: üçünde de iptal aynı kod ve metinle reddedilir, kayıt değişmez', async () => {
    const first = await pay(400);
    expect((await finance()).status).toBe('PARTIAL');
    await expectRefused();
    const second = await pay(600);
    expect((await finance()).status).toBe('PAID');
    await expectRefused();
    await reverse(first);
    await expectRefused(); // tek etkin ödeme
    await reverse(second);
    expect(await finance()).toMatchObject({ status: 'PENDING', paidAmount: 0, hasPaymentHistory: true, remaining: '1000.00' });
    await expectRefused();
  });

  it('tamamı geri alınmış talep kapanmaz ama yeniden ödenir; ödendikten sonra da iptal edilemez', async () => {
    await reverse(await pay(1000));
    await expectRefused();
    await pay(1000);
    expect(await finance()).toMatchObject({ status: 'PAID', paidAmount: 1000, remaining: '0.00' });
    await expectRefused();
    expect(await statement()).toMatchObject({
      closing: 6000, payments: expect.arrayContaining([['ExpensePayment', 0, 1000], ['ExpensePaymentReversal', 1000, 0]]),
    });
  });

  it('avans bakiyesi geri almaya yetmezse geri alma da iptal de yazılmaz', async () => {
    const paymentId = await pay(400);
    await db.caseBalance.update({ where: { caseId: w.caseId }, data: { balance: D(100) } });
    const before = await books();
    const refused = await http.post(w.adminId, `/expense-requests/${w.expenseRequestId}/payments/${paymentId}/reverse`, { reason: 'Sentetik ödeme düzeltmesi' });
    expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE']);
    expect(await books()).toEqual(before);
    await expectRefused();
  });

  it('aynı dosyada iki müvekkil: birinin ödeme geçmişi ötekinin talebini etkilemez; iptal öteki müvekkilin ekstresini değiştirmez', async () => {
    const otherClient = (await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Second' } })).id;
    await grantClientFinance(db, w.tenantId, w.adminId, otherClient);
    await db.caseClient.create({ data: { caseId: w.caseId, clientId: otherClient, role: 'ALACAKLI' } });
    const addRequest = async () => (await db.expenseRequest.create({ data: {
      tenantId: w.tenantId, caseId: w.caseId, clientId: otherClient, createdById: w.adminId, totalAmount: D(500), paidTotal: D(0),
      currency: 'TRY', status: 'SENT', createdAt: at('2026-10-04T09:00:00Z'),
    } })).id;
    const [unpaid, paid] = [await addRequest(), await addRequest()];
    await reverse(await pay(300));
    await pay(200, paid);
    const firstBefore = await statement();
    const secondBefore = await statement(otherClient);

    await expectRefused();
    await expectRefused(paid);
    const books1 = await books();
    const done = await cancel(unpaid);
    expect([done.status, done.body.status]).toEqual([201, 'CANCELLED']);
    const books2 = await books();
    for (const key of ['payments', 'reversals', 'ledger', 'balances', 'journals'] as const) expect(books2[key]).toEqual(books1[key]);
    expect(books2.requests.filter((r) => r.id !== unpaid)).toEqual(books1.requests.filter((r) => r.id !== unpaid));

    expect(await statement()).toEqual(firstBefore);
    // İptal edilen ödenmemiş talep yalnız kendi müvekkilinin ekstresinde bilgi satırı olmaktan çıkar; bakiye değişmez.
    const secondAfter = await statement(otherClient);
    expect(secondAfter).toEqual({ ...secondBefore, requests: [paid] });
    expect([secondAfter.closing, secondAfter.payments]).toEqual([200, [['ExpensePayment', 0, 200]]]);
  });

  describe('önceki kural yürürlükteyken iptal edilmiş, ödemesi geri alınmış geçmiş kayıt', () => {
    let beforeCancel: Awaited<ReturnType<typeof statement>>;
    beforeEach(async () => {
      await reverse(await pay(400));
      beforeCancel = await statement();
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { status: 'CANCELLED', responseNotes: REASON } });
      await db.expenseAuditLog.create({ data: { expenseRequestId: w.expenseRequestId, action: 'CANCELLED', userId: w.adminId,
        details: { statusBefore: 'PENDING', statusAfter: 'CANCELLED', reason: REASON } } });
    });

    it('okunur ve ekstresi bozulmaz: ödeme ile ters kaydı ekstrede ve caride kalır, bakiye değişmez; okuma kaydı yazmaz', async () => {
      const before = await books();
      const view = (await http.get(w.adminId, `/expense-requests/${w.expenseRequestId}/three-view`)).body;
      expect(view.finance).toMatchObject({ status: 'CANCELLED', paidAmount: 0, hasPaymentHistory: true, cancelBlock: null });
      expect(view.finance.payments).toEqual([expect.objectContaining({ amount: 400, reversedAt: '2026-10-20T10:00:00.000Z' })]);
      expect([view.task.status, view.clientRequest.status]).toEqual(['IPTAL', 'IPTAL']);
      expect(await statement()).toEqual({ ...beforeCancel, requests: [] });
      expect(beforeCancel).toMatchObject({ closing: 5000, payments: [['ExpensePayment', 0, 400], ['ExpensePaymentReversal', 400, 0]] });
      const movements = await http.get(w.adminId, `/clients/${w.clientId}/accounting/movements?pageSize=200`);
      expect(movements.status).toBe(200);
      expect(movements.body.data.items.filter((m: { sourceType: string }) => m.sourceType.startsWith('EXPENSE_PAYMENT'))
        .map((m: { sourceType: string; amount: string }) => [m.sourceType, Number(m.amount)]))
        .toEqual([['EXPENSE_PAYMENT_REVERSAL', 400], ['EXPENSE_PAYMENT', 400]]);
      expect(await books()).toEqual(before);
    });

    it('iptal kalır: aynı gerekçeli tekrar aynı kaydı döner, farklı gerekçe 409 alır, ödeme yazılamaz; hiçbiri kaydı değiştirmez', async () => {
      const before = await books();
      const replay = await cancel();
      expect([replay.status, replay.body.status]).toEqual([201, 'CANCELLED']);
      expect((await cancel(w.expenseRequestId, 'Başka bir gerekçe')).status).toBe(409);
      const paid = await payRaw(100);
      expect([paid.status, paid.body.code]).toEqual([409, 'EXPENSE_PAYMENT_PARENT_CANCELLED']);
      expect(await books()).toEqual(before);
    });
  });
});
