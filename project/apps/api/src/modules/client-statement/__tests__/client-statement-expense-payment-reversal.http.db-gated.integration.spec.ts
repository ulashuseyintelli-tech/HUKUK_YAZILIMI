// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import { chargeInterestFromCollection, cleanupRemainingWorld, createRemainingWorld, RemainingWorld } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { ClientStatementModule } from '../client-statement.module';
import { ClientStatementService } from '../client-statement.service';
import { correctExpensePayment } from '../../expense-request/__tests__/expense-correction.fixture';
import { ExpenseRequestService } from '../../expense-request/expense-request.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * Y-55 — kesinleşmiş ödeme ters kaydı müvekkil ekstresinde ve cari hareketlerde.
 *
 * Ödeme ve ters kaydı GERÇEK HTTP komutlarıyla yazılır (`POST /expense-requests/:id/payment`, `…/payments/:paymentId/reverse`);
 * yalnız tarihleri dönem senaryosu için geriye alınır. Ölçülen: ters kayıt kendi tarihinde ayrı satırdır, ödeme satırı kalır,
 * devir dönemine göre düşer, iki para birimi karışmaz, ekstre kapanışı cari bakiyeye eşittir, önceki ekstre değişmez.
 * Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Y-55 requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const OCT = { periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-10-31T23:59:59.999Z' };
const NOV = { periodStart: '2026-11-01T00:00:00.000Z', periodEnd: '2026-11-30T23:59:59.999Z' };
const at = (value: string) => new Date(value);

describeDb('Y-55 — ödeme ters kaydı ekstre ve caride (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  const http = scopeHttp(() => app);
  /** Ters kayıt komutu, işlemi yapanın dosyaya bağlı olmasını ister. */
  const linkAdmin = async (caseId: string) => {
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule, ClientStatementModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
    await grantClientFinance(db, w.tenantId, w.adminId, w.clientId); // soru 17-B: ekstreyi üreten yönetici mali izinlidir
    await linkAdmin(w.caseId);
    await db.collectionDisposition.updateMany({ where: { tenantId: w.tenantId }, data: { postedAt: at('2026-10-02T09:00:00Z') } }); // 5.000 TRY müvekkile borç
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { createdAt: at('2026-10-03T09:00:00Z') } });
  });
  afterEach(async () => {
    await db.clientStatementLine.deleteMany({ where: { statement: { tenantId: w.tenantId } } }).catch(() => undefined);
    await db.clientStatement.deleteMany({ where: { tenantId: w.tenantId } }).catch(() => undefined);
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
  });

  const pay = async (amount: number, paymentDate: string, requestId = w.expenseRequestId) => {
    const res = await http.post(w.adminId, `/expense-requests/${requestId}/payment`, { idempotencyKey: `odeme-${randomUUID()}`, amount, paymentDate, method: 'BANK_TRANSFER' });
    expect(res.status).toBe(201);
    return (await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: requestId }, orderBy: { createdAt: 'desc' } })).id;
  };
  const reverse = async (paymentId: string, completedAt: string, requestId = w.expenseRequestId) => {
    await correctExpensePayment(db, app.get(ExpenseRequestService), { tenantId: w.tenantId, requestId, paymentId, actorId: w.adminId });
    const row = await db.expensePaymentReversal.findFirstOrThrow({ where: { expensePaymentId: paymentId } });
    expect(row.status).toBe('COMPLETED');
    await db.expensePaymentReversal.update({ where: { id: row.id }, data: { completedAt: at(completedAt) } });
    await db.balanceLedger.update({ where: { id: row.reversalBalanceLedgerId! }, data: { createdAt: at(completedAt) } });
    return row.id;
  };
  const statement = async (period: typeof OCT) => {
    const res = await http.post(w.adminId, `/client-statements/client/${w.clientId}`, period);
    expect(res.status).toBe(201);
    return res.body as { id: string; openingBalance: string; closingBalance: string; lines: Array<Record<string, string>> };
  };
  const expenseLines = (s: { lines: Array<Record<string, string>> }) =>
    s.lines.filter((l) => l.refType.startsWith('ExpensePayment')).map((l) => [l.lineDate.slice(0, 10), l.refType, l.lineType, Number(l.debit), Number(l.credit), l.note]);
  type Movement = { id: string; sourceType: string; occurredAt: string; amount: string; currency: string; clientEffect: string; status: string; label: string };
  const movements = async (query = '') => {
    const res = await http.get(w.adminId, `/clients/${w.clientId}/accounting/movements?pageSize=200${query}`);
    expect(res.status).toBe(200);
    expect(res.body.data).not.toHaveProperty('expensePaymentReversalsUnavailable'); // yalnız kısıtlı profilde
    return res.body.data.items as Movement[];
  };
  const expenseMoves = (rows: Movement[]) =>
    rows.filter((m) => m.sourceType.startsWith('EXPENSE_PAYMENT')).map((m) => [m.occurredAt.slice(0, 10), m.sourceType, Number(m.amount), m.currency, m.clientEffect]);
  /** Cari bakiye: müvekkile borç hareketleri + masraf tahsilatı − geri alma (talep satırı bilgidir; W4 MODEL-1). */
  const cariBalance = (rows: Movement[], currency = 'TRY') =>
    rows.filter((m) => m.currency === currency && m.sourceType !== 'EXPENSE_REQUEST').reduce((sum, m) => {
      const sign = { INCREASE_CLIENT_PAYABLE: 1, DECREASE_CLIENT_PAYABLE: -1, DECREASE_CLIENT_EXPENSE_DEBT: 1, INCREASE_CLIENT_EXPENSE_DEBT: -1 }[m.clientEffect] ?? 0;
      return sum + sign * Number(m.amount);
    }, 0);
  const summary = async () => (await http.get(w.adminId, `/clients/${w.clientId}/accounting/summary`)).body.data.clientScoped as Record<string, string>;

  it('aynı dönem: ödeme satırı kalır, ters kayıt kendi tarihinde ayrı borç satırıdır; kapanış = cari bakiye', async () => {
    const kept = await pay(400, '2026-10-05T10:00:00.000Z');
    const reversed = await pay(300, '2026-10-06T10:00:00.000Z');
    const reversalId = await reverse(reversed, '2026-10-20T10:00:00Z');

    const s = await statement(OCT);
    expect(expenseLines(s)).toEqual([
      ['2026-10-05', 'ExpensePayment', 'CLIENT_PAYMENT', 0, 400, 'Müvekkilden masraf tahsilatı'],
      ['2026-10-06', 'ExpensePayment', 'CLIENT_PAYMENT', 0, 300, 'Müvekkilden masraf tahsilatı'],
      ['2026-10-20', 'ExpensePaymentReversal', 'ADJUST', 300, 0, 'Masraf tahsilatı geri alındı (tahsilat tarihi 06.10.2026)'],
    ]);
    const line = s.lines.find((l) => l.refId === reversalId)!;
    expect([line.caseId, Number(line.runningBalance)]).toEqual([w.caseId, 5400]);
    expect([Number(s.openingBalance), Number(s.closingBalance)]).toEqual([0, 5400]);

    const rows = await movements();
    expect(expenseMoves(rows)).toEqual([
      ['2026-10-20', 'EXPENSE_PAYMENT_REVERSAL', 300, 'TRY', 'INCREASE_CLIENT_EXPENSE_DEBT'],
      ['2026-10-06', 'EXPENSE_PAYMENT', 300, 'TRY', 'DECREASE_CLIENT_EXPENSE_DEBT'],
      ['2026-10-05', 'EXPENSE_PAYMENT', 400, 'TRY', 'DECREASE_CLIENT_EXPENSE_DEBT'],
    ]);
    expect(rows.find((m) => m.id === `ep-rev:${reversalId}`)).toMatchObject({ label: 'Masraf tahsilatı geri alındı', status: 'REVERSED' });
    expect(rows.find((m) => m.id === `ep:${kept}`)?.status).toBe('PAID');
    expect(cariBalance(rows)).toBe(Number(s.closingBalance));
    const total = await summary();
    expect(Number(total.payableNet) + Number(total.expensePaid)).toBe(Number(s.closingBalance));
    // Tarih süzgeci ters kaydın kendi tarihine bakar.
    expect(expenseMoves(await movements('&from=2026-10-10T00:00:00.000Z'))).toEqual([['2026-10-20', 'EXPENSE_PAYMENT_REVERSAL', 300, 'TRY', 'INCREASE_CLIENT_EXPENSE_DEBT']]);
    expect(expenseMoves(await movements(`&scope=case&caseId=${w.caseId}`))).toHaveLength(3);
  });

  it('sonraki dönem: önceki ekstre değişmez, ters kayıt kendi döneminde borç olur, sonraki devir düşer', async () => {
    const paymentId = await pay(400, '2026-10-05T10:00:00.000Z');
    const october = await statement(OCT);
    expect(Number(october.closingBalance)).toBe(5400);
    await reverse(paymentId, '2026-11-10T10:00:00Z');

    const frozen = (await http.get(w.adminId, `/client-statements/${october.id}`)).body;
    expect(frozen).toEqual(october); // üretilmiş belge dönüştürülmez
    const november = await statement(NOV);
    expect([Number(november.openingBalance), Number(november.closingBalance)]).toEqual([5400, 5000]);
    expect(expenseLines(november)).toEqual([['2026-11-10', 'ExpensePaymentReversal', 'ADJUST', 400, 0, 'Masraf tahsilatı geri alındı (tahsilat tarihi 05.10.2026)']]);
    const december = await statement({ periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-31T23:59:59.999Z' });
    expect([Number(december.openingBalance), expenseLines(december)]).toEqual([5000, []]);
    expect(cariBalance(await movements())).toBe(5000);
  });

  it('kesinleşmemiş ters kayıt hiçbir yerde "geri alındı" sayılmaz', async () => {
    const paymentId = await pay(400, '2026-10-05T10:00:00.000Z');
    const reversalId = await reverse(paymentId, '2026-10-20T10:00:00Z');
    await db.expensePaymentReversal.update({ where: { id: reversalId }, data: { status: 'FAILED' } });
    expect(expenseLines(await statement(OCT)).map((l) => l[1])).toEqual(['ExpensePayment']);
    expect(expenseMoves(await movements()).map((m) => m[1])).toEqual(['EXPENSE_PAYMENT']);
  });

  it('iki para birimi: her belge yalnız kendi biriminin ters kaydını taşır; kapanışlar carinin aynı birimine eşittir', async () => {
    const usdCase = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P1-USD-${w.suffix}`, clientId: w.clientId, currency: 'USD' } })).id;
    await db.caseClient.create({ data: { caseId: usdCase, clientId: w.clientId, role: 'ALACAKLI' } });
    await linkAdmin(usdCase);
    await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId: usdCase, balance: 0, currency: 'USD' } });
    const usdRequest = (await db.expenseRequest.create({
      data: { tenantId: w.tenantId, caseId: usdCase, clientId: w.clientId, createdById: w.adminId, totalAmount: new Prisma.Decimal(500), paidTotal: new Prisma.Decimal(0), currency: 'USD', status: 'SENT', expenseApprovalStatus: 'APPROVED', createdAt: at('2026-10-03T09:00:00Z') } as never,
    })).id;
    const tl = await pay(400, '2026-10-05T10:00:00.000Z');
    const usdKept = await pay(120, '2026-10-05T10:00:00.000Z', usdRequest);
    const usdReversed = await pay(80, '2026-10-06T10:00:00.000Z', usdRequest);
    await reverse(tl, '2026-10-20T10:00:00Z');
    await reverse(usdReversed, '2026-11-10T10:00:00Z', usdRequest);
    expect(usdKept).toBeTruthy();

    await chargeInterestFromCollection(db, w, '2026-10-02');
    const native = async (period: typeof OCT) => {
      const service = app.get(ClientStatementService, { strict: false });
      const set = await db.$transaction((tx) => service.collectNativeClientLevel(tx, w.tenantId, w.clientId, at(period.periodStart), at(period.periodEnd)), { timeout: 60_000 });
      return set.documents.map((d) => [d.currency, Number(d.opening), Number(d.closing), d.lines.filter((l) => l.refType === 'ExpensePaymentReversal').map((l) => Number(l.debit))]);
    };
    expect(await native(OCT)).toEqual([['TRY', 0, 5000, [400]], ['USD', 0, 200, []]]);
    expect(await native(NOV)).toEqual([['TRY', 5000, 5000, []], ['USD', 200, 120, [80]]]);
    const rows = await movements();
    expect([cariBalance(rows, 'TRY'), cariBalance(rows, 'USD')]).toEqual([5000, 120]);
    expect(rows.filter((m) => m.sourceType === 'EXPENSE_PAYMENT_REVERSAL').map((m) => [m.currency, Number(m.amount)]).sort()).toEqual([['TRY', 400], ['USD', 80]]);
  });

  it('dosya ekstresi: ters kayıt defter satırıyla kendi tarihinde bir kez düşer ve "gerçekleşen masraf" diye adlandırılmaz', async () => {
    const paymentId = await pay(400, '2026-10-05T10:00:00.000Z');
    await db.balanceLedger.updateMany({ where: { tenantId: w.tenantId }, data: { createdAt: at('2026-10-05T10:00:00Z') } });
    await reverse(paymentId, '2026-10-20T10:00:00Z');
    const res = await http.post(w.adminId, `/client-statements/case/${w.caseId}`, { ...OCT, clientId: w.clientId });
    expect(res.status).toBe(201);
    const ledger = res.body.lines.filter((l: Record<string, string>) => l.refType === 'BalanceLedger').map((l: Record<string, string>) => [l.lineDate.slice(0, 10), l.lineType, Number(l.debit), Number(l.credit)]);
    expect(ledger).toEqual([['2026-10-05', 'ADVANCE_CREDIT', 0, 400], ['2026-10-20', 'ADJUST', 400, 0]]);
    expect(res.body.lines.find((l: Record<string, string>) => l.lineType === 'ADJUST').note).toBe('Masraf tahsilatı geri alındı');
    expect(Number(res.body.closingBalance)).toBe(5000);
  });
});
