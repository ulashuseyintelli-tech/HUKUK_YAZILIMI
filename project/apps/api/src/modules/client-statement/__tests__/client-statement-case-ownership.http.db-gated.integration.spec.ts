// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseBalanceModule } from '../../case-balance/case-balance.module';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import { chargeInterestFromCollection,
  appointWorldFinanceAuthority, cleanupRemainingWorld, createRemainingWorld, createWorldUser, offsetDto, RemainingWorld, seedApprovedReimbursement,
} from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { ClientStatementModule } from '../client-statement.module';
import { buildClientStatementPdfDocument } from '../client-statement-pdf.document';
import { ClientStatementPdfService } from '../client-statement-pdf.service';
import { buildClientStatementRender } from '../client-statement-render.mapper';
import { correctExpensePayment } from '../../expense-request/__tests__/expense-correction.fixture';
import { ExpenseRequestService } from '../../expense-request/expense-request.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * Y-77 / karar 18-A — ortak alacaklılı dosyada müvekkile özel dosya ekstresi (gerçek HTTP + tek kullanımlık PostgreSQL).
 *
 * Kural: dosya ekstresi yalnız o müvekkile bağlanabilen hareketleri taşır; sahibi belirlenemeyen hareket açılışı ya da dönemi
 * etkiliyorsa ekstre 409 ile durur, tutar paylaştırılmaz ve hiçbir kayıt yazılmaz. Tek müvekkilli dosyanın davranışı değişmez.
 * Ödeme, ters kayıt, mahsup, avans ve dağıtım GERÇEK komutlarla yazılır; yalnız tarihleri dönem senaryosu için geriye alınır.
 * Bütün kayıtlar sentetiktir; hiçbir gönderim yoktur.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Y-77 requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const OCT = { periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-10-31T23:59:59.999Z' };
const NOV = { periodStart: '2026-11-01T00:00:00.000Z', periodEnd: '2026-11-30T23:59:59.999Z' };
const at = (value: string) => new Date(value);
const OWNER_CODE = 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED';
const B_ITEM = 'Sentetik gizli kalem';
const B_NAME = 'Ortakalacakli';

type Line = Record<string, string>;
type Statement = { id: string; openingBalance: string; closingBalance: string; lines: Line[] };

describeDb('Y-77 / 18-A — ortak alacaklı dosyasında müvekkile özel ekstre', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  /** Ortak alacaklı B: müvekkil, dosya bağı ve 777,43 tutarında kendi masraf talebi (kimlik ya da saatte rastlanmayacak tutar). */
  let b: { clientId: string; caseClientId: string; requestId: string };
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule, ClientStatementModule, CaseBalanceModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
    await grantClientFinance(db, w.tenantId, w.adminId, w.clientId); // soru 17-B: ekstreyi üreten yönetici mali izinlidir
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    await db.collectionDisposition.updateMany({ where: { tenantId: w.tenantId }, data: { postedAt: at('2026-10-02T09:00:00Z') } }); // A: 5.000 TRY
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { createdAt: at('2026-10-03T09:00:00Z') } });
  });
  afterEach(async () => {
    await db.clientStatementLine.deleteMany({ where: { statement: { tenantId: w.tenantId } } }).catch(() => undefined);
    await db.clientStatement.deleteMany({ where: { tenantId: w.tenantId } }).catch(() => undefined);
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } }).catch(() => undefined);
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
  });

  /** Yönetici her sentetik müvekkilde mali izinlidir (soru 17-B): ölçülen ret dosya–müvekkil ilişkisinden gelir. */
  const mkClient = async (lastName: string) => {
    const { id } = await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName } });
    await grantClientFinance(db, w.tenantId, w.adminId, id);
    return id;
  };
  const addB = async (currency = 'TRY') => {
    const clientId = await mkClient(B_NAME);
    const caseClientId = (await db.caseClient.create({ data: { caseId: w.caseId, clientId, role: 'ORTAK_ALACAKLI' } })).id;
    const requestId = (await db.expenseRequest.create({
      data: {
        tenantId: w.tenantId, caseId: w.caseId, clientId, createdById: w.adminId, totalAmount: new Prisma.Decimal(777.43), paidTotal: new Prisma.Decimal(0),
        currency, status: 'SENT', expenseApprovalStatus: 'APPROVED', createdAt: at('2026-10-04T09:00:00Z'),
        requestItems: { create: [{ itemCode: 'SENTETIK_KALEM', label: B_ITEM, suggestedAmount: 777.43, finalAmount: 777.43, sortOrder: 0 }] },
      } as never,
    })).id;
    b = { clientId, caseClientId, requestId };
  };

  const pay = async (requestId: string, amount: number, date: string) => {
    const res = await http.post(w.adminId, `/expense-requests/${requestId}/payment`, { idempotencyKey: `odeme-${randomUUID()}`, amount, paymentDate: date, method: 'BANK_TRANSFER' });
    expect(res.status).toBe(201);
    const id = (await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: requestId }, orderBy: { createdAt: 'desc' } })).id;
    const moved = await db.balanceLedger.updateMany({ where: { tenantId: w.tenantId, source: `expense_payment:${id}` }, data: { createdAt: at(date) } });
    expect(moved.count).toBe(1);
    return id;
  };
  const reverse = async (requestId: string, paymentId: string, date: string) => {
    await correctExpensePayment(db, app.get(ExpenseRequestService), { tenantId: w.tenantId, requestId, paymentId, actorId: w.adminId });
    const row = await db.expensePaymentReversal.findFirstOrThrow({ where: { expensePaymentId: paymentId } });
    await db.expensePaymentReversal.update({ where: { id: row.id }, data: { completedAt: at(date) } });
    await db.balanceLedger.update({ where: { id: row.reversalBalanceLedgerId! }, data: { createdAt: at(date) } });
  };
  /** Elle avans kredisi: gerçek uç; defter satırı müvekkil taşımaz. */
  const manualAdvance = async (amount: number, date: string) => {
    const res = await request(app.getHttpServer()).post(`/cases/${w.caseId}/balance/credit`).set('x-test-user-id', w.adminId).set('Idempotency-Key', `avans-${randomUUID()}`)
      .send({ amount, currency: 'TRY', source: 'manual', description: 'Sentetik elle avans' });
    expect(res.status).toBe(201);
    await db.balanceLedger.update({ where: { id: res.body.ledgerId }, data: { createdAt: at(date) } });
    return res.body.ledgerId as string;
  };
  const create = (clientId: string, period = OCT, extra: Record<string, unknown> = {}) =>
    http.post(w.adminId, `/client-statements/case/${w.caseId}`, { ...period, clientId, ...extra });
  const statement = async (clientId: string, period = OCT): Promise<Statement> => {
    const res = await create(clientId, period);
    expect([res.status, res.body.code]).toEqual([201, undefined]);
    return res.body;
  };
  const balances = (s: Statement) => [Number(s.openingBalance), Number(s.closingBalance)];
  const rows = (s: Statement) => s.lines.map((l) => [l.lineDate.slice(0, 10), l.refType, l.lineType, Number(l.debit), Number(l.credit)]);
  /**
   * A'nın çıktısında B'ye ait hiçbir iz yok: kalem adı, talep tutarı, ad, kimlikler. Yanıtın BÜTÜN metninde (saatler dahil) aranır
   * (owner kararı 27.12.2026, soru 4, satır 88): rastlantı aramayı daraltarak değil, ayırt edici tutarla önlenir.
   */
  const expectNoTraceOfB = (body: unknown, extra: string[] = []) => {
    const text = JSON.stringify(body);
    for (const trace of [B_ITEM, '777.43', '777,43', B_NAME, b.clientId, b.caseClientId, b.requestId, ...extra]) expect(text).not.toContain(trace);
  };
  const footprint = async () => [
    await db.clientStatement.count({ where: { tenantId: w.tenantId } }),
    await db.clientStatementLine.count({ where: { statement: { tenantId: w.tenantId } } }),
    await db.auditLog.count({ where: { tenantId: w.tenantId, entityType: 'ClientStatement' } }),
  ];
  const expectStopped = async (clientId: string, period = OCT, secrets: string[] = []) => {
    const before = await footprint();
    const res = await create(clientId, period);
    expect([res.status, res.body.code]).toEqual([409, OWNER_CODE]);
    expect(res.body.message).toMatch(/hangi müvekkile ait olduğu belirlenemeyen/);
    const text = JSON.stringify(res.body);
    for (const secret of ['Synthetic', B_NAME, B_ITEM, ...secrets]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/\d{2,}[.,]?\d*\s*(TL|TRY|USD)/);
    expect(await footprint()).toEqual(before);
  };

  /** S11: dosyayla bağı ve hareketi olmayan müvekkile belge yazılmaz; ret, dosyanın müvekkilini ya da tutarlarını anlatmaz. */
  const expectNoRelation = async (clientId: string, secrets: string[] = [], period = OCT) => {
    const before = await footprint();
    const res = await create(clientId, period);
    expect([res.status, res.body.code]).toEqual([409, 'CLIENT_STATEMENT_NO_CASE_RELATION']);
    expect(res.body.message).toMatch(/bu dosyayla bağı ve bu dosyada hareketi yok/);
    const text = JSON.stringify(res.body);
    for (const secret of ['Synthetic', B_NAME, B_ITEM, w.clientId, '5000', ...secrets]) expect(text).not.toContain(secret);
    expect(await footprint()).toEqual(before);
  };

  it('S11 — bağı ve hareketi olmayan kişiye sıfır bakiyeli belge üretilmez; eski belgesi yenilenemez ama okunur, dosyaya eklenince ekstre alır', async () => {
    const stranger = await mkClient('Ilgisiz');
    await expectNoRelation(stranger);
    await expectNoRelation(stranger, [], NOV);
    const old = await db.clientStatement.create({
      data: { tenantId: w.tenantId, clientId: stranger, caseId: w.caseId, currency: 'TRY', periodStart: at(OCT.periodStart), periodEnd: at(OCT.periodEnd), openingBalance: 0, closingBalance: 0, generatedById: w.adminId } as never,
    });
    const renewed = await http.post(w.adminId, `/client-statements/${old.id}/supersede`, OCT);
    expect([renewed.status, renewed.body.code]).toEqual([409, 'CLIENT_STATEMENT_NO_CASE_RELATION']);
    expect((await db.clientStatement.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('ACTIVE');
    expect((await http.get(w.adminId, `/client-statements/${old.id}`)).status).toBe(200);
    await db.clientStatement.update({ where: { id: old.id }, data: { status: 'VOID' } });
    const link = await db.caseClient.create({ data: { caseId: w.caseId, clientId: stranger, role: 'ALACAKLI' } });
    expect(balances(await statement(stranger))).toEqual([0, 0]);
    await db.caseClient.delete({ where: { id: link.id } });
    await expectNoRelation(stranger, [], NOV); // bağ kalktı, hareket hiç olmadı
  });

  it('R03 örneği: B masraf talebi ve 200 TL ödemesi A’nın 5.000 TL kapanışını değiştirmez, A’nın belgesine geçmez', async () => {
    await addB();
    expect(balances(await statement(w.clientId, { ...OCT, periodEnd: '2026-10-05T00:00:00.000Z' }))).toEqual([0, 5000]);
    const paymentId = await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');

    const a = await statement(w.clientId);
    expect(balances(a)).toEqual([0, 5000]);
    expect(rows(a)).toEqual([
      ['2026-10-02', 'CollectionDispositionLine', 'CASE_COLLECTION_PAYABLE', 0, 5000],
      ['2026-10-03', 'ExpenseRequest', 'EXPENSE_REQUESTED', 0, 0],
    ]);
    expectNoTraceOfB(a, [paymentId]);

    const other = await statement(b.clientId);
    expect(balances(other)).toEqual([0, 200]);
    expect(rows(other)).toEqual([
      ['2026-10-04', 'ExpenseRequest', 'EXPENSE_REQUESTED', 0, 0],
      ['2026-10-10', 'BalanceLedger', 'ADVANCE_CREDIT', 0, 200],
    ]);
    expect(JSON.stringify(other)).not.toContain(w.expenseRequestId);
    expect(JSON.stringify(other)).toMatch(/777[.,]43/); // olumlu kontrol: arama B'nin gerçek tutarını kendi ekstresinde bulur
  });

  it('ters yön: A’nın ödemesi yalnız A’nın ekstresini etkiler', async () => {
    await addB();
    await pay(w.expenseRequestId, 400, '2026-10-10T10:00:00.000Z');
    expect(balances(await statement(b.clientId))).toEqual([0, 0]);
    expect(balances(await statement(w.clientId))).toEqual([0, 5400]);
  });

  it('tek müvekkilli dosya: elle avans ve gerçekleşen masraf dahil bütün hareketler eskisi gibi sürer', async () => {
    await pay(w.expenseRequestId, 400, '2026-10-10T10:00:00.000Z');
    await manualAdvance(150, '2026-10-11T10:00:00Z');
    const debit = await http.post(w.adminId, `/cases/${w.caseId}/balance/debit`, { amount: 50, currency: 'TRY', source: 'operation:haciz' });
    expect(debit.status).toBe(201);
    await db.balanceLedger.update({ where: { id: debit.body.ledgerId }, data: { createdAt: at('2026-10-12T10:00:00Z') } });
    const october = await statement(w.clientId);
    expect(balances(october)).toEqual([0, 5500]);
    expect(rows(october).filter((r) => r[1] === 'BalanceLedger').map((r) => [r[2], r[3], r[4]])).toEqual([
      ['ADVANCE_CREDIT', 0, 400], ['ADVANCE_CREDIT', 0, 150], ['EXPENSE_ACTUAL', 50, 0],
    ]);
    expect(balances(await statement(w.clientId, NOV))).toEqual([5500, 5500]);
  });

  it('dönem geçişi: açılış devri de yalnız müvekkilin kendi hareketleridir; önceki kapanış = sonraki açılış', async () => {
    await addB();
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    await pay(w.expenseRequestId, 400, '2026-10-11T10:00:00.000Z');
    await pay(b.requestId, 60, '2026-11-05T10:00:00.000Z');
    expect(balances(await statement(w.clientId, OCT))).toEqual([0, 5400]);
    expect(balances(await statement(w.clientId, NOV))).toEqual([5400, 5400]);
    expect(balances(await statement(b.clientId, OCT))).toEqual([0, 200]);
    expect(balances(await statement(b.clientId, NOV))).toEqual([200, 260]);
  });

  it('ters ödeme: aynı ve farklı dönemde yalnız sahibinin ekstresinde düşer', async () => {
    await addB();
    const same = await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    const later = await pay(b.requestId, 70, '2026-10-11T10:00:00.000Z');
    await reverse(b.requestId, same, '2026-10-20T10:00:00Z');
    expect(balances(await statement(b.clientId, OCT))).toEqual([0, 70]);
    await reverse(b.requestId, later, '2026-11-05T10:00:00Z');
    const november = await statement(b.clientId, NOV);
    expect(balances(november)).toEqual([70, 0]);
    expect(rows(november)).toEqual([['2026-11-05', 'BalanceLedger', 'ADJUST', 70, 0]]);
    expect(balances(await statement(w.clientId, OCT))).toEqual([0, 5000]);
    const a = await statement(w.clientId, NOV);
    expect([balances(a), a.lines]).toEqual([[5000, 5000], []]);
  });

  it('kısmi mahsup: alacak ve masraf bacağı yalnız mahsubun müvekkilinde görünür', async () => {
    await addB();
    const res = await http.post(w.adminId, '/client-offsets', offsetDto(w, 300, 'mahsup'));
    expect(res.status).toBe(201);
    await db.clientOffset.updateMany({ where: { tenantId: w.tenantId }, data: { createdAt: at('2026-10-15T10:00:00Z') } });
    const a = await statement(w.clientId);
    expect(balances(a)).toEqual([0, 4700]);
    expect(a.lines.filter((l) => l.refType === 'ClientOffset').map((l) => l.lineType).sort()).toEqual(['CLIENT_OFFSET_EXPENSE_APPLIED', 'CLIENT_OFFSET_PAYABLE_APPLIED']);
    const other = await statement(b.clientId);
    expect([balances(other), other.lines.filter((l) => l.refType === 'ClientOffset')]).toEqual([[0, 0], []]);
    expect(balances(await statement(b.clientId, NOV))).toEqual([0, 0]);
    expect(balances(await statement(w.clientId, NOV))).toEqual([4700, 4700]);
  });

  it('avans sahibi belli (dağıtımın avans mahsubu): gerçek kesinleştirmeyle yazılan kredi yalnız dağıtımın alacaklısına bağlanır', async () => {
    await addB();
    await appointWorldFinanceAuthority(db, w); // soru 51-B: dağıtımı onaylayan yönetici mali yetki sahibidir, ikinci mali yetkili atanmıştır
    const dispositionId = await seedApprovedReimbursement(db, w, 100, 250);
    const posted = await http.post(w.adminId, `/collection-dispositions/${dispositionId}/post`, {});
    expect(posted.status).toBe(201);
    await db.collectionDisposition.update({ where: { id: dispositionId }, data: { postedAt: at('2026-10-15T10:00:00Z') } });
    const moved = await db.balanceLedger.updateMany({ where: { tenantId: w.tenantId, source: { startsWith: 'disposition_line:' } }, data: { createdAt: at('2026-10-15T10:00:00Z') } });
    expect(moved.count).toBe(1);
    expect(balances(await statement(w.clientId))).toEqual([0, 5350]); // 5.000 + 250 avans + 100 masraf iadesi
    expect(balances(await statement(b.clientId))).toEqual([0, 0]);
  });

  it('avukatın karşıladığı masrafın avans kredisi talebin müvekkiline bağlanır', async () => {
    await addB();
    const res = await http.post(w.adminId, '/expense-requests', {
      caseId: w.caseId, clientId: b.clientId, paidByLawyer: true, idempotencyKey: `karsilandi-${randomUUID()}`,
      items: [{ type: 'BASVURMA_HARCI', description: 'Sentetik', amount: 90 }],
    });
    expect(res.status).toBe(201);
    await db.balanceLedger.updateMany({ where: { tenantId: w.tenantId, source: { startsWith: 'expense_request:' } }, data: { createdAt: at('2026-10-15T10:00:00Z') } });
    expect(balances(await statement(w.clientId))).toEqual([0, 5000]);
    expect(balances(await statement(b.clientId))).toEqual([0, 90]);
  });

  it('eski biçim: `expense_payment:<talep kimliği>` kredisi de talebin müvekkiline bağlanır', async () => {
    await addB();
    const balance = await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } });
    await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: 80, source: `expense_payment:${b.requestId}`, sourceId: b.requestId, createdAt: at('2026-10-09T10:00:00Z') } });
    expect(balances(await statement(w.clientId))).toEqual([0, 5000]);
    expect(balances(await statement(b.clientId))).toEqual([0, 80]);
  });

  it('sahibi belirsiz avans dönemi ya da açılışı etkiliyorsa ekstre 409 ile durur; dönem sonrası hareket durdurmaz', async () => {
    await addB();
    await legacyAdvance(1234, '2026-11-10T10:00:00Z');
    expect(balances(await statement(w.clientId, OCT))).toEqual([0, 5000]); // hareket dönem sonundan sonra
    for (const clientId of [w.clientId, b.clientId]) {
      await expectStopped(clientId, NOV, ['1234', '1.234']); // dönem içi
      await expectStopped(clientId, { periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-31T23:59:59.999Z' }, ['1234', '1.234']); // açılış
    }
  });

  it('sahibi belirsiz: gerçekleşen masraf, doğrudan yazımda beyan edilen talep kaynağı ve bağı çözülemeyen satır da durdurur', async () => {
    await addB();
    const balance = await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } });
    const paymentOfB = await pay(b.requestId, 10, '2026-10-09T10:00:00.000Z');
    const base = { tenantId: w.tenantId, caseBalanceId: balance.id, amount: new Prisma.Decimal(5), createdAt: at('2026-10-10T10:00:00Z') };
    const undetermined = [
      { type: 'DEBIT', source: 'expense_actual:k1', sourceId: 'k1', postingKey: 'k1', entryKind: 'EXPENSE_ACTUAL' },
      { type: 'DEBIT', source: 'operation:haciz' },
      { type: 'ADJUST', source: 'manual_adjust' },
      { type: 'CREDIT', source: `expense_request:${b.requestId}`, sourceId: b.requestId, postingKey: 'advance-credit|elle' },
      { type: 'DEBIT', source: `expense_request:${b.requestId}`, sourceId: b.requestId },
      { type: 'CREDIT', source: 'expense_payment:yok', sourceId: 'yok' },
      { type: 'CREDIT', source: `expense_payment:${paymentOfB}`, sourceId: w.expenseRequestId }, // iki bağ çelişiyor
      { type: 'CREDIT', source: 'disposition_line:yok', sourceId: 'yok' },
    ];
    for (const seed of undetermined) {
      const row = await db.balanceLedger.create({ data: { ...base, ...seed } as never });
      await expectStopped(w.clientId);
      await db.balanceLedger.delete({ where: { id: row.id } });
    }
    expect(balances(await statement(w.clientId))).toEqual([0, 5000]);
  });

  it('para birimi kapısı aynı aidiyetle çalışır: B’nin döviz masrafı A’yı durdurmaz ve sızmaz; B’nin kendi ekstresi reddedilir', async () => {
    await addB('USD');
    await db.caseBalance.update({ where: { caseId: w.caseId }, data: { currency: 'USD' } });
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    const a = await statement(w.clientId);
    expect(balances(a)).toEqual([0, 5000]);
    expectNoTraceOfB(a, ['USD']);
    const other = await create(b.clientId);
    expect([other.status, other.body.code]).toEqual([400, 'CLIENT_STATEMENT_UNSUPPORTED_CURRENCY']);
  });

  it('iptal edilmiş talep iki müvekkilin ekstresinde de görünmez', async () => {
    await addB();
    await db.expenseRequest.update({ where: { id: b.requestId }, data: { status: 'CANCELLED' } });
    expectNoTraceOfB(await statement(w.clientId));
    expect((await statement(b.clientId)).lines).toEqual([]);
  });

  it('iptal (void) ve yenileme: eski belge değişmez, yeni belge yeni kuralla üretilir; belirsizlikte eski belge etkin kalır', async () => {
    await addB();
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    // Eski kuralla üretilmiş belge: B'nin ödemesi A'nın kapanışına katılmış.
    const old = await db.clientStatement.create({
      data: {
        tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, periodStart: at(OCT.periodStart), periodEnd: at(OCT.periodEnd),
        openingBalance: 0, closingBalance: 5200, generatedById: w.adminId,
        lines: { create: [{ lineDate: at('2026-10-10T10:00:00Z'), lineType: 'ADVANCE_CREDIT', refType: 'BalanceLedger', refId: 'eski', debit: 0, credit: 200, runningBalance: 5200, note: 'Eski satır' }] },
      } as never,
      include: { lines: true },
    });
    const content = async () => {
      const row = await db.clientStatement.findUniqueOrThrow({ where: { id: old.id }, include: { lines: true } });
      return JSON.stringify([row.openingBalance, row.closingBalance, row.lines]);
    };
    const before = await content();

    const advance = await legacyAdvance(1234, '2026-10-12T10:00:00Z');
    const stopped = await http.post(w.adminId, `/client-statements/${old.id}/supersede`, OCT);
    expect([stopped.status, stopped.body.code]).toEqual([409, OWNER_CODE]);
    expect((await db.clientStatement.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('ACTIVE');
    await db.balanceLedger.delete({ where: { id: advance } });

    const renewed = await http.post(w.adminId, `/client-statements/${old.id}/supersede`, OCT);
    expect(renewed.status).toBe(201);
    expect(balances(renewed.body)).toEqual([0, 5000]);
    expectNoTraceOfB(renewed.body);
    expect(await content()).toBe(before);
    expect((await db.clientStatement.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('SUPERSEDED');

    expect((await http.post(w.adminId, `/client-statements/${renewed.body.id}/void`, { note: 'Sentetik' })).status).toBe(201);
    expect(balances(await statement(w.clientId))).toEqual([0, 5000]);
  });

  it('eski / bağsız müvekkil: dosya bağı kalkmış B’nin izi sürer, ilgisiz müvekkil dosyanın hareketini almaz', async () => {
    await addB();
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    await db.caseClient.delete({ where: { id: b.caseClientId } });
    expect(balances(await statement(w.clientId))).toEqual([0, 5000]);
    expect(balances(await statement(b.clientId))).toEqual([0, 200]);
    expect(balances(await statement(b.clientId, { periodStart: '2026-09-01T00:00:00.000Z', periodEnd: '2026-09-30T00:00:00.000Z' }))).toEqual([0, 0]); // ayrılmış B'nin hareketi bu dönemden sonra
    await expectNoRelation(await mkClient('Ilgisiz'), ['200']);
    await legacyAdvance(1234, '2026-10-12T10:00:00Z');
    expect((await create(w.clientId, NOV)).status).toBe(409);
  });

  /** Doğrudan defter satırı: silinmiş kaynak ve eski yazım biçimleri ürün komutlarıyla üretilemez. */
  const ledgerRow = async (type: 'CREDIT' | 'DEBIT', amount: number, source: string, sourceId: string | null, date = '2026-10-10T10:00:00Z') => {
    const balance = await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } });
    return (await db.balanceLedger.create({
      data: { tenantId: w.tenantId, caseBalanceId: balance.id, type, amount: new Prisma.Decimal(type === 'DEBIT' ? -amount : amount), source, sourceId, createdAt: at(date) },
    })).id;
  };

  /** FINAL R04 K2-A öncesinden kalan, müvekkili kaydedilmemiş elle avans (bugün çok müvekkilli dosyada böyle yazılamaz). */
  const legacyAdvance = (amount: number, date: string) => ledgerRow('CREDIT', amount, 'manual', null, date);

  it('C2 — dosyayla bağı olmayan müvekkile sahipsiz avans yazılmaz: müvekkilsiz dosya herkese kapalıdır (soru 17-B, 403), bağ kurulunca eskisi gibi', async () => {
    await db.expenseRequest.deleteMany({ where: { tenantId: w.tenantId } });
    await db.collectionDisposition.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseClient.deleteMany({ where: { caseId: w.caseId } });
    await db.case.update({ where: { id: w.caseId }, data: { clientId: null } });
    const stranger = await mkClient('Ilgisiz');
    /** Müvekkili bilinmeyen dosyada mali uç, müvekkillerin hepsine izinli kişiye de kapalıdır; kayıt oluşmaz, tutar dönmez. */
    const expectClosed = async (call: () => PromiseLike<request.Response>) => {
      const before = [await footprint(), await db.balanceLedger.count({ where: { tenantId: w.tenantId } })];
      const res = await call();
      expect([res.status, res.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
      for (const secret of ['Synthetic', w.clientId, '150']) expect(JSON.stringify(res.body)).not.toContain(secret);
      expect([await footprint(), await db.balanceLedger.count({ where: { tenantId: w.tenantId } })]).toEqual(before);
    };
    await expectClosed(() => create(stranger, { ...OCT, periodEnd: '2026-10-05T00:00:00.000Z' })); // hareket yok
    await expectClosed(() => http.post(w.adminId, `/cases/${w.caseId}/balance/credit`, { amount: 150, currency: 'TRY', source: 'manual' }));
    await legacyAdvance(150, '2026-10-10T10:00:00Z'); // eski kayıt: kural öncesinde müvekkilsiz dosyaya yazılmış avans
    await expectClosed(() => create(stranger));
    await expectClosed(() => create(w.clientId, NOV)); // açılış
    // Olumlu bağın iki biçimi de yeterlidir: Case.clientId ya da CaseClient.
    await db.case.update({ where: { id: w.caseId }, data: { clientId: w.clientId } });
    expect(balances(await statement(w.clientId))).toEqual([0, 150]);
    await db.case.update({ where: { id: w.caseId }, data: { clientId: null } });
    await db.caseClient.create({ data: { caseId: w.caseId, clientId: w.clientId, role: 'ALACAKLI' } });
    expect(balances(await statement(w.clientId, NOV))).toEqual([150, 150]);
  });

  it('C1 — silinmiş müvekkilin ödemesi: talep ve ödeme zincirleme silinse de defter satırı ikinci müvekkil izidir, 409', async () => {
    await addB();
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    // Yevmiye kaydı ödemeyi kısıtlamaz; müvekkil silinince talep, ödeme ve dosya bağı zincirleme gider, defter satırı kalır.
    await db.client.delete({ where: { id: b.clientId } });
    expect(await db.expensePayment.count({ where: { expenseRequestId: b.requestId } })).toBe(0);
    await expectStopped(w.clientId, OCT, ['200']);
    await expectStopped(w.clientId, NOV, ['200']); // açılış
    expect(balances(await statement(w.clientId, { ...OCT, periodEnd: '2026-10-09T00:00:00.000Z' }))).toEqual([0, 5000]); // hareketten önce
  });

  it('C3 — dosyadan ayrılmış müvekkilin tek izi avans mahsubu satırıysa 409; A’nın kendi mahsubu durdurmaz', async () => {
    await appointWorldFinanceAuthority(db, w); // soru 51-B: dağıtımı onaylayan yönetici mali yetki sahibidir, ikinci mali yetkili atanmıştır
    const own = await seedApprovedReimbursement(db, w, 100, 250);
    expect((await http.post(w.adminId, `/collection-dispositions/${own}/post`, {})).status).toBe(201);
    await db.collectionDisposition.update({ where: { id: own }, data: { postedAt: at('2026-10-15T10:00:00Z') } });
    await db.balanceLedger.updateMany({ where: { tenantId: w.tenantId, source: { startsWith: 'disposition_line:' } }, data: { createdAt: at('2026-10-15T10:00:00Z') } });
    const early = { ...OCT, periodEnd: '2026-10-20T00:00:00.000Z' };
    expect(balances(await statement(w.clientId, early))).toEqual([0, 5350]);

    const other = await mkClient(B_NAME);
    const link = (await db.caseClient.create({ data: { caseId: w.caseId, clientId: other, role: 'ORTAK_ALACAKLI' } })).id;
    const line = await db.collectionDispositionLine.create({ data: { dispositionId: own, type: 'OFFSET_CLIENT_ADVANCE', amount: 55, caseClientId: link } as never });
    await db.collectionDisposition.update({ where: { id: own }, data: { beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null } });
    await db.collectionDispositionLine.updateMany({ where: { dispositionId: own, caseClientId: null }, data: { caseClientId: w.caseClientId } });
    await ledgerRow('CREDIT', 55, `disposition_line:${line.id}`, line.id, '2026-10-25T10:00:00Z');
    expect(balances(await statement(w.clientId))).toEqual([0, 5350]); // B bağlıyken sahibi belli
    await db.clientStatement.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'VOID' } });
    await db.caseClient.delete({ where: { id: link } });
    await expectStopped(w.clientId, OCT, ['55']);
  });

  it('eski tek müvekkilli veri 409 almaz: eski biçimler, bağ alanı boş satır, ters kayıt, iptal edilmiş talep, elle yazımlar', async () => {
    const cancelled = (await db.expenseRequest.create({
      data: { tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: 30, paidTotal: 0, status: 'CANCELLED', createdAt: at('2026-10-05T09:00:00Z') } as never,
    })).id;
    const paid = await pay(w.expenseRequestId, 400, '2026-10-10T10:00:00.000Z');
    await reverse(w.expenseRequestId, paid, '2026-10-11T10:00:00Z');
    await ledgerRow('CREDIT', 80, `expense_payment:${w.expenseRequestId}`, w.expenseRequestId); // 01.2026 – 07.2026 yazımı
    await ledgerRow('CREDIT', 70, `expense_request:${w.expenseRequestId}`, w.expenseRequestId); // 10.2026 öncesi tahsil yazımı
    await ledgerRow('CREDIT', 60, `expense_request:${w.expenseRequestId}`, null);
    await ledgerRow('CREDIT', 30, `expense_request:${cancelled}`, cancelled); // iptal edilmiş talep kayıt olarak durur
    await ledgerRow('CREDIT', 20, 'manual', null); // anahtarsız eski elle avans
    await ledgerRow('DEBIT', 10, 'operation:haciz', null);
    expect(balances(await statement(w.clientId))).toEqual([0, 5250]);
    expect(balances(await statement(w.clientId, NOV))).toEqual([5250, 5250]);
    await db.clientStatement.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'VOID' } });
    await ledgerRow('DEBIT', 5, `expense_request:${w.expenseRequestId}:reversal`, w.expenseRequestId); // S10: tanınmayan biçim, karşılığı olan ters kayıt yok
    await expectStopped(w.clientId, OCT, []);
  });

  it('silinmiş kayıt: tek müvekkilli dosyada da kaydı bulunamayan sistem bağı durdurur; veri C1 ile ayırt edilemez', async () => {
    await pay(w.expenseRequestId, 400, '2026-10-10T10:00:00.000Z');
    expect(balances(await statement(w.clientId))).toEqual([0, 5400]);
    await db.clientStatement.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'VOID' } });
    await db.expenseRequest.delete({ where: { id: w.expenseRequestId } }); // üründe silme yolu yok; yalnız doğrudan veritabanı müdahalesi
    await expectStopped(w.clientId, OCT, ['400']);
  });

  /** K7: kaynağı silinmiş / çelişen satır. Sahip kaydı (`recorded`), kaynağı doğrulanamayan satırı ekstreye sokmaz. */
  const brokenRows = (): [label: string, type: 'CREDIT' | 'DEBIT', source: string, sourceId: string | null, recorded?: boolean][] => [
    ['iki bağı çelişen kredi', 'CREDIT', `expense_payment:${w.expenseRequestId}`, 'celisen'],
    ['ikisi de bulunamayan çelişen kredi', 'CREDIT', 'expense_payment:yok-1', 'yok-2'],
    ['çelişen avans mahsubu', 'CREDIT', 'disposition_line:yok-1', 'yok-2'],
    ['silinmiş talebin tanınmayan biçimli ters kaydı', 'DEBIT', 'expense_request:yok:reversal', 'yok'],
    ['talebi doğrulanan ama bağı çelişen ters kayıt', 'DEBIT', `expense_request:${w.expenseRequestId}:reversal`, 'celisen'],
    ['silinmiş talebi gösteren borç', 'DEBIT', 'expense_request:yok', null],
    ['kimliği yalnız sourceId taşıyan, kaydı bulunamayan satır', 'CREDIT', 'expense_payment', 'yok'],
    ['önekli kimliği bulunamayan satır', 'CREDIT', 'expense_payment', 'expense_payment:yok'],
    ['önekli kimliği çelişen satır', 'CREDIT', `expense_payment:${w.expenseRequestId}`, 'expense_payment:yok'],
    ['doğrudan uçtan sahibi kaydedilerek yazılmış borç', 'DEBIT', 'expense_request:yok', 'baska', true],
  ];
  const seedBroken = async ([, type, source, sourceId, recorded]: ReturnType<typeof brokenRows>[number]) => {
    const id = await ledgerRow(type, 150, source, sourceId);
    if (recorded) await db.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId: id, clientId: w.clientId, basis: 'SOLE_CLIENT', createdById: w.adminId } });
    return id;
  };

  it('K7 — kaynağı silinmiş / çelişen satırda ekstre tek müvekkilli dosyada da durur (dönem içi ve açılış); satırdan önceki dönem sürer', async () => {
    for (const row of brokenRows()) {
      const id = await seedBroken(row);
      const got = [];
      for (const period of [OCT, NOV]) { const res = await create(w.clientId, period); got.push([res.status, res.body.code]); }
      expect([row[0], got]).toEqual([row[0], [[409, OWNER_CODE], [409, OWNER_CODE]]]);
      await expectStopped(w.clientId, OCT, ['150', 'celisen', 'yok-']);
      expect((await create(w.clientId)).body.message).toMatch(/kaydı silinmiş ya da kaynağı çelişen/);
      await db.balanceLedger.delete({ where: { id } });
    }
    await seedBroken(brokenRows()[0]);
    expect(balances(await statement(w.clientId, { ...OCT, periodEnd: '2026-10-09T00:00:00.000Z' }))).toEqual([0, 5000]);
  });

  /** Gerçek ödeme (ve istenirse tamamlanmış ters kaydı); sistemin yazdığı defter satırları silinir, yerlerine eski biçimli satır denenir. */
  const paymentWithoutRow = async (amount: number, reversed = false) => {
    const paymentId = await pay(w.expenseRequestId, amount, '2026-10-10T10:00:00.000Z');
    if (reversed) {
      await reverse(w.expenseRequestId, paymentId, '2026-10-11T10:00:00Z');
      await db.expensePaymentReversal.updateMany({ where: { expensePaymentId: paymentId }, data: { originalBalanceLedgerId: null, reversalBalanceLedgerId: null } });
    }
    await db.balanceLedger.deleteMany({ where: { tenantId: w.tenantId } });
    return paymentId;
  };
  type Attempt = [label: string, type: 'CREDIT' | 'DEBIT', amount: number, source: string, sourceId: string | null, closing: number | null];
  /** `closing` null ise ekstre 409 ile durur ve hiçbir kayıt yazılmaz. */
  const attempt = async (rows: Attempt[]) => {
    for (const [label, type, amount, source, sourceId, closing] of rows) {
      const id = await ledgerRow(type, amount, source, sourceId);
      if (closing === null) await expectStopped(w.clientId, OCT, [String(amount), ...(sourceId ? [sourceId] : [])]);
      else expect([label, balances(await statement(w.clientId))]).toEqual([label, [0, closing]]);
      await db.clientStatement.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'VOID' } });
      await db.balanceLedger.delete({ where: { id } });
    }
  };

  it('S10 (c) — biçimi tanınmayan satır yalnız kaydı, tutarı, yönü ve tekliği doğrulanırsa geçer; bir kuruş fark ya da ters kaydı olmayan borç durdurur', async () => {
    const id = await paymentWithoutRow(150);
    await attempt([
      ['kimliği önekiyle sourceId içinde', 'CREDIT', 150, 'expense_payment', `expense_payment:${id}`, 5150],
      ['iki alan da önekli', 'CREDIT', 150, `expense_payment:${id}`, `expense_payment:${id}`, 5150],
      ['tek ödemeli talep', 'CREDIT', 150, 'expense_payment', w.expenseRequestId, 5150],
      ['elle yazılmış ama ödemesiyle doğrulanan', 'CREDIT', 150, 'manual', id, 5150],
      ['bir kuruş eksik', 'CREDIT', 149.99, 'expense_payment', id, null],
      ['ters kaydı olmayan borç', 'DEBIT', 150, 'expense_payment', `expense_payment:${id}:reversal`, null],
      ['talebin borcu', 'DEBIT', 150, `expense_request:${w.expenseRequestId}:reversal`, `expense_request:${w.expenseRequestId}`, null],
      ['kredi yazılmış ters kayıt', 'CREDIT', 150, `expense_payment:${id}:reversal`, id, null],
    ]);
    await ledgerRow('CREDIT', 150, `expense_payment:${id}`, id); // sistemin kendi satırı da duruyor: aynı ödeme iki kez sayılamaz
    await attempt([['aynı ödemeyi ikinci kez sayan', 'CREDIT', 150, 'expense_payment', id, null]]);
    expect(balances(await statement(w.clientId))).toEqual([0, 5150]);
  });

  it('S10 (b) — kayıt numarası yazılmış satır, kaynağı serbest metin de olsa kaydıyla doğrulanır', async () => {
    const id = await paymentWithoutRow(150);
    for (const source of ['elden', 'elle', 'manuel', 'tahsilat', 'masraf_odemesi', 'manual_credit']) {
      await attempt([
        [`${source}: kaydı yok`, 'CREDIT', 150, source, 'yokkayit', null],
        [`${source}: tutarı farklı`, 'CREDIT', 999, source, id, null],
        [`${source}: yönü farklı`, 'DEBIT', 150, source, id, null],
        [`${source}: ödemesiyle doğrulanan`, 'CREDIT', 150, source, id, 5150],
        [`${source}: kayıt numarası yok`, 'CREDIT', 150, source, null, 5150],
      ]);
    }
  });

  it('S10 (c) — tamamlanmış ters kaydı olan borç geçer, tutarı tutmayan durdurur', async () => {
    const id = await paymentWithoutRow(150, true);
    await attempt([
      ['ters kayıt', 'DEBIT', 150, 'expense_payment', `expense_payment:${id}:reversal`, 4850],
      ['ters kaydın tutarı farklı', 'DEBIT', 151, 'expense_payment', id, null],
    ]);
  });

  it('S10 (a, b, d) — kaydı bulunamayan, bozuk yazılmış ya da kayıt numarası olmayan satır tek müvekkilli dosyada da durdurur; kayıt iddiası olmayan elle avans geçer', async () => {
    const id = await paymentWithoutRow(150);
    await attempt([
      ['elle yazılmış, kaydı yok', 'CREDIT', 150, 'manual', 'yokkayit', null],
      ['kaynağı boş, kaydı yok', 'CREDIT', 150, '', 'yokkayit', null],
      ['büyük harfli', 'CREDIT', 150, `Expense_Payment:${id}`, id, null],
      ['boşluklu', 'CREDIT', 150, ` expense_payment: ${id}`, id, null],
      ['ayracı farklı', 'CREDIT', 150, `expense-payment:${id}`, id, null],
      ['kimliği bozuk yazılmış', 'CREDIT', 150, 'manual', `EXPENSE_PAYMENT:${id}`, null],
      ['kayıt numarası yok', 'CREDIT', 150, 'expense_payment', null, null],
      ['iki nokta sonrası boş', 'CREDIT', 150, 'disposition_line:', '', null],
      ['elle avans', 'CREDIT', 150, 'manual', null, 5150],
      ['serbest açıklama', 'CREDIT', 150, 'banka havalesi', null, 5150],
      ['işlem kaynağı', 'DEBIT', 150, 'operation:haciz', null, 4850],
      ['kayıt numaralı işlem kaynağı', 'DEBIT', 150, 'operation:haciz', 'islem', 4850],
      ['sistemin gerçekleşen masrafı', 'DEBIT', 150, 'expense_actual:anahtar', 'anahtar', 4850],
    ]);
    const direct = async (over: object) => (await db.balanceLedger.create({
      data: { tenantId: w.tenantId, caseBalanceId: (await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } })).id, type: 'CREDIT', amount: 150, createdAt: at('2026-10-10T10:00:00Z'), ...over } as never,
    })).id;
    await direct({ source: 'expense_payment:yokkayit', sourceId: 'yokkayit', postingKey: `advance-credit|${randomUUID()}` });
    await expectStopped(w.clientId, OCT, ['150', 'yokkayit']);
    await expectStopped(w.clientId, NOV, ['150', 'yokkayit']); // açılış
    expect(balances(await statement(w.clientId, { ...OCT, periodEnd: '2026-10-09T00:00:00.000Z' }))).toEqual([0, 5000]); // satırdan önceki dönem
    expect((await create(w.clientId)).body.message).toMatch(/düzeltilmesi gereken: gösterdiği masraf ya da dağıtım kaydı bu dosyada bulunmayan hareket/);
  });

  it('S10 (e) — yazılı müvekkili kaydınkinden farklı satır iki tarafı da durdurur; yalnız B’nin sorunlu satırı A’nın ekstresini durdurmaz', async () => {
    await addB();
    const own = (balanceLedgerId: string, clientId: string) => db.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId, clientId, basis: 'SOLE_CLIENT', createdById: w.adminId } });
    const paymentId = await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    const real = await db.balanceLedger.findFirstOrThrow({ where: { tenantId: w.tenantId, source: `expense_payment:${paymentId}` } });
    const broken = await ledgerRow('CREDIT', 45.37, 'expense_payment', paymentId); // ödemesi 200, satır 45,37
    await own(broken, b.clientId);
    await expectStopped(b.clientId, OCT, ['45.37', '45,37', '200']);
    const a = await statement(w.clientId);
    expect(balances(a)).toEqual([0, 5000]);
    expectNoTraceOfB(a, [paymentId, '45.37', '45,37']);
    await db.clientStatement.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'VOID' } });

    await own(real.id, w.clientId); // ödeme B'nin, satıra yazılı müvekkil A
    for (const clientId of [w.clientId, b.clientId]) await expectStopped(clientId, OCT, ['45.37', '45,37', '200']);
  });

  it('K7 — aynı satırlar çok müvekkilli dosyada da durdurur; sahip kaydı bunu aşmaz', async () => {
    await addB();
    for (const row of brokenRows()) {
      const id = await seedBroken(row);
      for (const clientId of [w.clientId, b.clientId]) {
        const res = await create(clientId);
        expect([row[0], res.status, res.body.code]).toEqual([row[0], 409, OWNER_CODE]);
      }
      await db.balanceLedger.delete({ where: { id } });
    }
    expect(balances(await statement(w.clientId))).toEqual([0, 5000]);
  });

  it('K7 — etkin ekstre çelişen satırla yenilenmez, eski belge etkin kalır; satır elle avans yazımını ve genel / para birimi ekstresini etkilemez', async () => {
    const old = await statement(w.clientId);
    const general = async () => {
      const res = await http.post(w.adminId, `/client-statements/client/${w.clientId}`, OCT);
      expect(res.status).toBe(201);
      await db.clientStatement.update({ where: { id: res.body.id }, data: { status: 'VOID' } });
      return balances(res.body);
    };
    const before = await general();
    await seedBroken(brokenRows()[0]);
    const renewed = await http.post(w.adminId, `/client-statements/${old.id}/supersede`, OCT);
    expect([renewed.status, renewed.body.code]).toEqual([409, OWNER_CODE]);
    expect((await db.clientStatement.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('ACTIVE');
    expect(await general()).toEqual(before); // genel ekstre avans defterini okumaz
    await manualAdvance(20, '2026-10-12T10:00:00Z'); // müvekkil seçimi istenmez: çelişki ikinci müvekkil izi değildir
    await chargeInterestFromCollection(db, w, '2026-10-02');
    const set = await http.post(w.adminId, `/client-statement-sets/client/${w.clientId}`, { periodStart: '2026-09-30T21:00:00.000Z', periodEnd: '2026-10-31T20:59:59.999Z' });
    expect(set.status).toBe(201);
    expect(set.body.documents.map((d: { render: { currency: string; closingBalance: string } }) => [d.render.currency, Number(d.render.closingBalance)])).toEqual([['TRY', before[1]]]);
  });

  it('K7 — doğrudan avans uçları sistemin ürettiği kaynağı kabul etmez; hiçbir satır yazılmaz, elle kaynak sürer', async () => {
    await manualAdvance(150, '2026-10-10T10:00:00Z');
    const count = () => db.balanceLedger.count({ where: { tenantId: w.tenantId } });
    const before = await count();
    const direct = (route: string, source: string, sourceId?: string, key = randomUUID() as string | null) => {
      const req = request(app.getHttpServer()).post(`/cases/${w.caseId}/balance/${route}`).set('x-test-user-id', w.adminId);
      return (key ? req.set('Idempotency-Key', key) : req).send({ amount: 5, currency: 'TRY', source, sourceId });
    };
    for (const [route, key] of [['credit', 'k'], ['debit', 'k'], ['debit', null]] as const) {
      for (const [source, sourceId] of [
        ['expense_request:yok', 'baska'], [`expense_request:${w.expenseRequestId}`, w.expenseRequestId], ['expense_request'], ['manual', 'expense_request:yok'],
        ['expense_payment:yok', 'yok'], ['disposition_line:yok', 'yok'], ['expense_actual:k1', 'k1'],
        [' expense_request:yok'], ['EXPENSE_REQUEST:yok'], ['manual', ' Expense_Payment:yok'], ['manual', 'expense_actual'],
      ]) {
        const res = await direct(route, source, sourceId, key && randomUUID());
        expect([route, source, res.status, res.body.code]).toEqual([route, source, 400, 'ADVANCE_DIRECT_SOURCE_FORBIDDEN']);
      }
    }
    expect(await count()).toBe(before);
    expect((await direct('debit', 'operation:haciz', undefined, null)).status).toBe(201);
  });

  it('S10 — doğrudan avans uçları, ekstrenin doğrulayamayacağı kayıt numarasını kabul etmez: kabul edilen hiçbir satır ekstreyi durdurmaz', async () => {
    await manualAdvance(150, '2026-10-10T10:00:00Z');
    const count = () => db.balanceLedger.count({ where: { tenantId: w.tenantId } });
    const before = await count();
    const direct = (route: string, body: Record<string, unknown>) => http.post(w.adminId, `/cases/${w.caseId}/balance/${route}`, { amount: 5, currency: 'TRY', ...body });
    const credit = (body: Record<string, unknown>) => request(app.getHttpServer()).post(`/cases/${w.caseId}/balance/credit`)
      .set('x-test-user-id', w.adminId).set('Idempotency-Key', randomUUID()).send({ amount: 5, currency: 'TRY', ...body });
    for (const res of [
      await credit({ source: 'manual', sourceId: 'DEKONT-2026-15' }), await credit({ source: 'operation:haciz', sourceId: 'islem-1' }), await credit({ source: 'expense payment' }),
      await direct('debit', { source: 'manual', sourceId: 'DEKONT-2026-15' }),
    ]) {
      expect([res.status, res.body.code]).toEqual([400, 'ADVANCE_SOURCE_ID_UNSUPPORTED']);
      expect(res.body.message).toContain('açıklama');
    }
    expect(await count()).toBe(before);
    for (const res of [
      await credit({ source: 'manual', description: 'DEKONT-2026-15' }), await credit({ source: 'banka havalesi', sourceId: ' ' }), await direct('debit', { source: 'operation:haciz', sourceId: 'islem-1' }),
    ]) expect([res.status, res.body.code]).toEqual([201, undefined]);
    await statement(w.clientId, { ...OCT, periodEnd: new Date(Date.now() + 86_400_000).toISOString() });
  });

  it('eski tek müvekkilli veri 409 almaz: alacaklısı yazılmamış çok alacaklı mahsubun kredisi müvekkil adlandırmaz', async () => {
    await appointWorldFinanceAuthority(db, w); // soru 51-B: dağıtımı onaylayan yönetici mali yetki sahibidir, ikinci mali yetkili atanmıştır
    const id = await seedApprovedReimbursement(db, w, 100, 250);
    expect((await http.post(w.adminId, `/collection-dispositions/${id}/post`, {})).status).toBe(201);
    await db.collectionDisposition.update({ where: { id }, data: { postedAt: at('2026-10-15T10:00:00Z'), beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null } });
    const line = await db.collectionDispositionLine.findFirstOrThrow({ where: { dispositionId: id, type: 'OFFSET_CLIENT_ADVANCE' } });
    await db.collectionDispositionLine.update({ where: { id: line.id }, data: { caseClientId: null } });
    await db.balanceLedger.updateMany({ where: { tenantId: w.tenantId, source: `disposition_line:${line.id}` }, data: { createdAt: at('2026-10-15T10:00:00Z') } });
    expect((await statement(w.clientId)).lines.filter((l) => l.refType === 'BalanceLedger').map((l) => Number(l.credit))).toEqual([250]);
  });

  it('başka rolle bağlı müvekkil de ikinci ilişkidir; alacaklısı artık dosyada olmayan dağıtım payı sahipsizdir', async () => {
    const other = await mkClient(B_NAME);
    const link = await db.caseClient.create({ data: { caseId: w.caseId, clientId: other, role: 'DIGER' } });
    b = { clientId: other, caseClientId: link.id, requestId: '-' };
    await legacyAdvance(1234, '2026-11-10T10:00:00Z');
    await expectStopped(w.clientId, NOV, ['1234']);
    expect(balances(await statement(w.clientId, OCT))).toEqual([0, 5000]);

    await db.balanceLedger.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseClient.delete({ where: { id: w.caseClientId } });
    await expectStopped(other, OCT, ['5000', '5.000']);
  });

  it('yetkisiz erişim: kimliksiz 401, salt okur 403, başka büro 404; hiçbiri kayıt üretmez', async () => {
    await addB();
    const viewer = await createWorldUser(db, w, 'viewer', 'VIEWER');
    const before = await footprint();
    const path = `/client-statements/case/${w.caseId}`;
    expect((await request(app.getHttpServer()).post(path).send({ ...OCT, clientId: w.clientId })).status).toBe(401);
    expect((await http.post(viewer, path, { ...OCT, clientId: w.clientId })).status).toBe(403);
    expect((await http.post(w.foreignAdminId, path, { ...OCT, clientId: w.clientId })).status).toBe(404);
    expect(await footprint()).toEqual(before);
    const a = await statement(w.clientId);
    expect((await http.get(w.foreignAdminId, `/client-statements/${a.id}`)).status).toBe(404);
  });

  it('müvekkil düzeyi ekstre değişmez: B’nin ödemesinden ve sahibi belirsiz avanstan etkilenmez', async () => {
    const general = async () => {
      const res = await http.post(w.adminId, `/client-statements/client/${w.clientId}`, OCT);
      expect(res.status).toBe(201);
      expect((await http.post(w.adminId, `/client-statements/${res.body.id}/void`, {})).status).toBe(201);
      return [balances(res.body), rows(res.body)];
    };
    const before = await general();
    expect(before[0]).toEqual([0, 5000]);
    await addB();
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    await legacyAdvance(1234, '2026-10-12T10:00:00Z');
    expect(await general()).toEqual(before);
  });

  it('eşzamanlı üretim: aynı müvekkil için tek belge oluşur; iki müvekkilin belgeleri birbirini engellemez', async () => {
    await addB();
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    const results = await Promise.all([create(w.clientId), create(w.clientId), create(b.clientId), create(b.clientId)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 409, 409]);
    const active = await db.clientStatement.findMany({ where: { tenantId: w.tenantId, status: 'ACTIVE' }, select: { clientId: true, closingBalance: true } });
    expect(active.map((s) => [s.clientId, Number(s.closingBalance)]).sort()).toEqual([[w.clientId, 5000], [b.clientId, 200]].sort());
  });

  it('aynı veri, bütün yüzeyler: üretim yanıtı = detay = liste = belge modeli = PDF tanımı; cari müvekkilin kendi avansını verir', async () => {
    await addB();
    await pay(b.requestId, 200, '2026-10-10T10:00:00.000Z');
    await pay(w.expenseRequestId, 400, '2026-10-11T10:00:00.000Z');
    const a = await statement(w.clientId);
    expect(balances(a)).toEqual([0, 5400]);
    expect((await http.get(w.adminId, `/client-statements/${a.id}`)).body).toEqual(a);
    const listed = (await http.get(w.adminId, `/client-statements/case/${w.caseId}`)).body as Statement[];
    expect(listed.map((s) => [s.id, Number(s.closingBalance)])).toEqual([[a.id, 5400]]);

    const record = await db.clientStatement.findUniqueOrThrow({ where: { id: a.id }, include: { lines: { orderBy: { lineDate: 'asc' } } } });
    const render = buildClientStatementRender({ statement: record as never, officeName: 'Sentetik Büro', clientName: 'Sentetik Müvekkil', fileReferences: new Map() });
    expect([Number(render.openingBalance), Number(render.closingBalance), render.lines.length]).toEqual([0, 5400, a.lines.length]);
    const document = buildClientStatementPdfDocument(render);
    expect(JSON.stringify(document)).toContain('5.400,00');
    expectNoTraceOfB([render, document]);
    expect((await app.get(ClientStatementPdfService, { strict: false }).render(render, 'ACTIVE')).subarray(0, 4).toString()).toBe('%PDF');

    // Cari özet aynı verinin müvekkile özgü bileşenlerini verir; ortak dosyada avans da müvekkilin kendi kayıtlı avansıdır (S41).
    expect(balances(await statement(b.clientId))).toEqual([0, 200]);
    for (const [clientId, payable, paid] of [[w.clientId, 5000, 400], [b.clientId, 0, 200]] as const) {
      const summary = await http.get(w.adminId, `/clients/${clientId}/accounting/summary?currency=TRY`);
      expect(summary.status).toBe(200);
      const { clientScoped, caseScopedContext } = summary.body.data;
      expect([clientScoped.payableNet, clientScoped.expensePaid, caseScopedContext.advanceBalance].map(Number)).toEqual([payable, paid, paid]);
    }
    const caseBalance = await http.get(w.adminId, `/cases/${w.caseId}/balance`);
    expect([caseBalance.status, caseBalance.body.balance]).toEqual([200, null]); // dosya toplamı ortak dosyada yazılmaz (S41 / K-8)
    expect(Number((await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } })).balance)).toBe(600); // iki müvekkilin ödemesi
    for (const [clientId, own] of [[w.clientId, '400.00'], [b.clientId, '200.00']] as const) {
      expect((await http.get(w.adminId, `/cases/${w.caseId}/balance?clientId=${clientId}`)).body).toMatchObject({ balance: null, advanceShared: { registered: own } });
    }
  });
});
