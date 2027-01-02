/**
 * V-1: para günü yazan uçlar bozuk, eksik ya da ISO dışı günü 400 ile geri çevirir (kayıt oluşmaz); saatli günü Türkiye gününe yazar.
 * Gerçek AppModule + HTTP + PostgreSQL; veri sentetik.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('kapsam dışı'); } }));
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseRecoveryWorld } from './case-recovery-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('V-1 DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const dbDescribe = url ? describe : describe.skip;

const BAD = ['2026', '2026-01', '1', '01.02.2026', '20260115', '2026-W03', '2026-015', '2026-02-30', '2026-02-30T10:00:00Z', 'Jan 15 2026', 'dün'];
/** Gönderilen → kaydedilen gün. İkisi web istemcisinin bugün gönderdiği biçimdir (tarih seçici; masraf ödemesinde 12.00Z). */
const GOOD: [string, string][] = [
  ['2026-01-15', '2026-01-15'], ['2026-01-15T12:00:00.000Z', '2026-01-15'], ['2026-01-01T23:30:00Z', '2026-01-02'], ['2026-01-02T01:30:00+03:00', '2026-01-02'],
];

dbDescribe('para günü girdisi', () => {
  jest.setTimeout(600_000);
  let db: PrismaClient; let w: CaseRecoveryWorld;
  const send = (verb: 'post' | 'put' | 'patch', path: string, body: object) =>
    request(w.server)[verb](`/api${path}`).set('Authorization', `Bearer ${w.admin.token}`).send(body);
  const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;
  const midnight = (day: string) => `${day}T00:00:00.000Z`;
  const newKey = () => `v1-${randomUUID()}`;
  const expense = () => db.expenseRequest.create({
    data: { tenantId: w.tenantId, caseId: w.own.id, clientId: w.a, createdById: w.admin.userId, totalAmount: new Prisma.Decimal('777.43'), currency: 'TRY', status: 'SENT', sentAt: new Date() } as never,
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    w = new CaseRecoveryWorld(db, url!, false);
    await w.start();
    await w.appoint(w.admin, w.second);
    for (const who of [w.admin, w.second]) for (const client of [w.a, w.b]) await w.allow(who, client);
  });
  afterAll(async () => { await w?.stop(); await db?.$disconnect(); });

  type Route = [string, (day: string, key: string) => Promise<request.Response>, (key: string, body: any) => Promise<(string | null)[]>];
  const byKey = async (key: string) => (await db.collection.findFirst({ where: { tenantId: w.tenantId, OR: [{ idempotencyKey: key }, { receiptNo: key }] } }))!;
  const receipt = (key: string, date: string) => ({ idempotencyKey: key, amount: 7.43, channel: 'BANKA', date, valueDate: date, description: 'Sentetik' });
  const ledgerDay = async (id: string) => iso((await db.ledgerEntry.findFirst({ where: { collectionId: id } }))?.entryDate);

  const collected = async (key: string) => { const row = await byKey(key); return [iso(row.date), iso(row.valueDate), await ledgerDay(row.id)]; };
  const paid = async (_key: string, body: any) => [iso((await db.expensePayment.findFirst({ where: { expenseRequestId: body.testId } }))?.paymentDate)];
  const pay = (route: 'payment' | 'receive', field: string) => async (day: string, key: string) => {
    const { id } = await expense();
    const res = await send('post', `/expense-requests/${id}/${route}`, { [field]: 777.43, paymentDate: day, method: 'BANK_TRANSFER', idempotencyKey: key });
    return Object.assign(res, { body: { ...res.body, testId: id } });
  };
  const deposit = (day: string) => send('post', `/cases/${w.own.id}/security-deposits`, { basis: 'OTHER', form: 'CASH', amount: 7.43, currency: 'TRY', depositedAt: day, depositorName: 'Sentetik', heldBy: 'Sentetik' });

  const ROUTES: Route[] = [
    ['POST /cases/:id/collections', async (day, key) => send('post', `/cases/${w.own.id}/collections`, { ...receipt(key, day), type: 'TAHSILAT' }), collected],
    ['POST /collections', async (day, key) => send('post', '/collections', { ...receipt(key, day), caseId: w.own.id, type: 'BANK_TRANSFER' }), collected],
    ['POST /external-cases/:id/collection', async (day, key) => send('post', `/external-cases/${w.own.ids[3]}/collection`, { idempotencyKey: key, amount: 7.43, date: day }),
      async () => { const row = await db.collection.findFirst({ where: { caseId: w.own.id, sourceType: 'EXTERNAL_CASE' }, orderBy: { createdAt: 'desc' } }); return [iso(row?.date), await ledgerDay(row!.id)]; }],
    ['POST /expense-requests/:id/payment', pay('payment', 'amount'), paid],
    ['POST /expense-requests/:id/receive', pay('receive', 'paidAmount'), paid],
    ['PUT /expense-requests/:id (son ödeme günü)', async (day) => { const { id } = await expense(); const res = await send('put', `/expense-requests/${id}`, { dueDate: day }); return Object.assign(res, { body: { testId: id, message: res.body.message } }); },
      async (_key, body) => [iso((await db.expenseRequest.findUnique({ where: { id: body.testId } }))?.dueDate)]],
    ['POST /cases/:id/security-deposits', async (day) => deposit(day), async (_key, body) => [iso((await db.caseSecurityDeposit.findUnique({ where: { id: body.id } }))?.depositedAt)]],
    ['POST /cases/:id/security-deposits/:id/close', async (day) => {
      const { body } = await deposit('2025-12-01');
      return send('post', `/cases/${w.own.id}/security-deposits/${body.id}/close`, { outcome: 'RETURNED', closedAt: day, reason: 'Sentetik iade' });
    }, async (_key, body) => [iso((await db.caseSecurityDeposit.findUnique({ where: { id: body.id } }))?.closedAt)]],
  ];
  const written = () => Promise.all([
    db.collection.count({ where: { tenantId: w.tenantId } }), db.ledgerEntry.count({ where: { tenantId: w.tenantId } }), db.expensePayment.count({ where: { expenseRequest: { tenantId: w.tenantId } } }),
    db.caseSecurityDeposit.count({ where: { tenantId: w.tenantId, closedAt: { not: null } } }), db.expenseRequest.count({ where: { tenantId: w.tenantId, dueDate: { not: null } } }),
  ]);

  it.each(ROUTES)('%s: bozuk gün 400, kayıt oluşmaz', async (_name, call) => {
    const before = await written();
    const seen: [string, number][] = [];
    for (const day of BAD) seen.push([day, (await call(day, newKey())).status]);
    expect(seen).toEqual(BAD.map((day) => [day, 400]));
    expect(await written()).toEqual(before);
  });

  it.each(ROUTES)('%s: geçerli gün Türkiye gününe yazılır', async (_name, call, read) => {
    for (const [day, stored] of GOOD) {
      const key = newKey();
      const res = await call(day, key);
      expect([day, res.status < 300, res.status < 300 ? '' : res.text]).toEqual([day, true, '']);
      const days = await read(key, res.body);
      expect([day, days]).toEqual([day, days.map(() => midnight(stored))]);
    }
  });

  it('tahsilat düzeltmesinin günü de denetlenir', async () => {
    const key = newKey();
    const { status } = await send('post', `/cases/${w.own.id}/collections`, { ...receipt(key, '2026-01-15'), type: 'TAHSILAT' });
    expect(status).toBe(201);
    const { id } = await byKey(key);
    // Bekleyen tahsilat günü düzeltilebilen tek durumdur; ürün yolu kesinleşmiş yazdığı için durum doğrudan konur.
    await db.collection.update({ where: { id }, data: { status: 'PENDING' } });
    for (const day of [...BAD, '', null]) for (const field of ['date', 'valueDate'])
      expect([day, field, (await send('patch', `/cases/${w.own.id}/collections/${id}`, { [field]: day })).status]).toEqual([day, field, 400]);
    for (const day of [...BAD, '', null]) expect([day, (await send('put', `/collections/${id}`, { date: day })).status]).toEqual([day, 400]);
    expect((await send('patch', `/cases/${w.own.id}/collections/${id}`, { date: '2026-01-19T23:30:00Z' })).status).toBe(200);
    expect(iso((await db.collection.findUnique({ where: { id } }))?.date)).toBe(midnight('2026-01-20'));
    expect((await send('put', `/collections/${id}`, { date: '2026-01-20T23:30:00Z' })).status).toBe(200);
    expect(iso((await db.collection.findUnique({ where: { id } }))?.date)).toBe(midnight('2026-01-21'));
  });

  it('günü hiç yazılmayan ödeme ve tahsilat 400; boş valör yazılmamış sayılır', async () => {
    const { date: _date, ...noDay } = { ...receipt(newKey(), '2026-01-15'), type: 'TAHSILAT' };
    expect((await send('post', `/cases/${w.own.id}/collections`, noDay)).status).toBe(400);
    const key = newKey();
    expect((await send('post', `/cases/${w.own.id}/collections`, { ...receipt(key, '2026-01-15'), type: 'TAHSILAT', valueDate: '' })).status).toBe(201);
    expect((await byKey(key)).valueDate).toBeNull();
  });

  it('alacak kalemi, ilam, masraf talebi ve ücret sözleşmesi günleri de denetlenir', async () => {
    const caseId = w.own.id;
    const item = { caseId, itemType: 'PRINCIPAL', amount: 7.43, currency: 'TRY', description: 'Sentetik' };
    const link = await db.caseClient.findFirst({ where: { caseId } });
    const judgment = { caseId, courtName: 'Sentetik Mahkeme', caseNo: '2026/1', decisionNo: '2026/2', decisionDate: '2026-01-15', judgmentAmount: 7.43 };
    const line = { itemCode: 'POSTA', label: 'Sentetik', suggestedAmount: 7.43, finalAmount: 7.43 };
    const cases: [string, 'post' | 'put', string, object][] = [
      ...['dueDate', 'issueDate', 'interestStartDate', 'interestEndDate'].map((field): [string, 'post', string, object] => [field, 'post', '/claim-items', item]),
      ...['dueDate', 'issueDate', 'interestStartDate', 'interestEndDate'].map((field): [string, 'put', string, object] => [field, 'put', `/claim-items/${w.own.ids[0]}`, {}]),
      ['issueDate', 'post', `/claim-items/case/${caseId}/add-expense`, { amount: 7.43, description: 'Sentetik' }],
      ...['decisionDate', 'finalizationDate', 'interestStartDate', 'nafakaStartDate'].map((field): [string, 'post', string, object] => [field, 'post', '/case-judgments', judgment]),
      ['dueDate', 'post', '/expense-requests', { caseId, clientId: w.a, items: [{ type: 'POSTA', description: 'Sentetik', amount: 7.43 }], idempotencyKey: newKey() }],
      ['dueDate', 'post', '/expense-requests/from-package', { caseId, clientId: w.a, packageCode: 'SENTETIK', items: [line], idempotencyKey: newKey() }],
      ['entryDate', 'post', `/summary-engine/case/${caseId}/payment`, { amount: 7.43 }],
      ['effectiveFrom', 'post', '/case-fee-agreements', { caseClientId: link!.id, feeType: 'PERCENTAGE_OF_COLLECTION', percentageBps: 1000 }],
    ];
    const wrong: unknown[] = [];
    for (const [field, verb, path, body] of cases) for (const day of BAD) {
      const res = await send(verb, path, { ...body, [field]: day });
      if (res.status !== 400 || !/takvimde olan bir gün|geçerli bir gün değil/.test(JSON.stringify(res.body.message))) wrong.push([verb, path, field, day, res.status, res.body.message]);
    }
    expect(wrong).toEqual([]);
  });
});
