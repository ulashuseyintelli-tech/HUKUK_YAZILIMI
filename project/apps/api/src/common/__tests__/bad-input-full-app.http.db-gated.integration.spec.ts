/**
 * Kaydedilemeyen karakter, sığmayan tutar ve çok büyük gövde: istek veritabanına gitmeden açık 4xx alır; 500 dönmez, kayıt oluşmaz.
 * Gerçek AppModule, HTTP ve PostgreSQL; bütün veriler sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { ClientFinanceWorld } from '../../modules/work-scope-permission/__tests__/client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Hatalı girdi testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const NUL = String.fromCharCode(0);

dbDescribe('hatalı girdi (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let evidence: string;
  const call = (verb: 'get' | 'post' | 'put', path: string, body?: object) => {
    const req = request(w.server)[verb](`/api${path}`).set('Authorization', `Bearer ${w.admin.token}`);
    return body ? req.send(body) : req;
  };
  const count = async () => [
    await db.caseSecurityDeposit.count({ where: { tenantId: w.tenantId } }), await db.officeApprovalRequest.count({ where: { tenantId: w.tenantId } }),
    await db.errorLog.count(),
  ];
  const deposit = () => ({ basis: 'STAY_OF_EXECUTION', form: 'CASH', amount: 777.43, currency: 'TRY', depositedAt: '2026-11-02', depositorName: 'Sentetik', heldBy: 'Sentetik' });
  const line = (direction: string) => ({ accountCode: direction === 'DEBIT' ? 'CLIENT_PAYABLE' : 'CASH_CLEARING', direction, amount: '777.43', caseId: w.ka, clientId: w.a, caseClientId: w.ids.get('caseClient:KA') });
  const journal = () => ({
    idempotencyKey: 'hatali-girdi', sourceName: 'deneme', reason: 'Sentetik deneme gerekçesi', caseId: w.ka, evidenceRef: evidence, amount: '777.43', currency: 'TRY',
    lines: [line('DEBIT'), line('CREDIT')],
  });

  beforeAll(async () => {
    await w.start();
    evidence = (await db.caseDocument.create({ data: { caseId: w.ka, documentType: 'OTHER', title: 'Sentetik evrak', mimeType: 'application/pdf' } as never })).id;
    await w.appoint(w.admin, w.second);
    for (const client of [w.a, w.b]) await w.allow(w.admin, client);
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  it('kimliğinde NUL karakteri olan hiçbir okuma isteği 500 dönmez', async () => {
    const instance = w.app.getHttpAdapter().getInstance();
    const stack = (instance._router ?? instance.router).stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    const paths = [...new Set(stack.flatMap((layer) => (layer.route?.methods.get ? [layer.route.path] : [])))].filter((path) => path.startsWith('/api') && path.includes(':'));
    expect(paths.length).toBeGreaterThan(200);
    const other: string[] = [];
    for (const path of paths) {
      const res = await call('get', path.replace(/^\/api/, '').replace(/:\w+/g, 'a%00b'));
      if (res.status !== 400) other.push(`${path} ${res.status}`);
    }
    expect(other).toEqual([]);
    expect((await call('get', '/cases?search=a%00b')).body).toMatchObject({ statusCode: 400, code: 'INVALID_CHARACTER' });
  });

  it('metin alanında kaydedilemeyen karakter 400 alır; kayıt oluşmaz', async () => {
    const order = (await db.precautionaryOrder.create({ data: { tenantId: w.tenantId, caseId: w.ka, courtName: 'Sentetik Mahkeme', decisionDate: new Date('2026-01-05'), securedAmount: 777.43 } as never })).id;
    const before = await count();
    for (const text of [`a${NUL}b`, '\ud800']) {
      const attempts: Array<[string, object]> = [
        ...['depositorName', 'heldBy', 'documentNo', 'notes'].map((key): [string, object] => [`/cases/${w.ka}/security-deposits`, { ...deposit(), [key]: text }]),
        ...['idempotencyKey', 'sourceName', 'evidenceRef'].map((key): [string, object] => ['/accounting-journal/entries/manual-adjustments', { ...journal(), [key]: text }]),
        ...['caseId', 'clientId', 'caseClientId'].map((key): [string, object] => ['/accounting-journal/entries/manual-adjustments', { ...journal(), lines: [{ ...line('DEBIT'), [key]: text }, line('CREDIT')] }]),
        ['/office/view-all-permissions/revoke', { personType: 'lawyer', personId: text, key: 'office.finance.second_approver', reason: 'x' }],
        ...[{ name: text }, { items: [{ itemCode: 'A', label: text, defaultAmount: 7.43 }] }].map((part): [string, object] => ['/cost-packages', { code: 'SENTETIK_NUL', name: 'Sentetik', items: [], ...part }]),
        ...['description', 'label', 'currency'].map((key): [string, object] => [`/precautionary-orders/${order}/costs`, { costType: 'POSTA', amount: 7.43, isClaimedInEnforcement: false, [key]: text }]),
        ['/case-instruments', { caseId: w.ka, instrumentType: 'CEK', serialNo: text, issueDate: '2026-10-01', amount: 777.43 }],
      ];
      for (const [path, body] of attempts) {
        const res = await call('post', path, body);
        expect([path, res.status, res.body.code]).toEqual([path, 400, 'INVALID_CHARACTER']);
      }
      expect((await call('put', `/lawyers/${w.partner.lawyerId}`, { name: text })).status).toBe(400);
    }
    expect(await count()).toEqual(before);
    // Geçerli Türkçe metin, satır sonu ve emoji etkilenmez.
    expect((await call('post', `/cases/${w.ka}/security-deposits`, { ...deposit(), notes: 'İğne\n\tşüphe \u{1F600}' })).status).toBe(201);
  });

  it('sütuna sığmayan tutar ve aşırı uzun alan 400, izin verilenden büyük gövde 413 alır', async () => {
    const before = await count();
    for (const amount of [1e14, 1e30]) expect([amount, (await call('post', `/cases/${w.ka}/security-deposits`, { ...deposit(), amount })).status]).toEqual([amount, 400]);
    const large = '99999999999999.00';
    expect((await call('post', '/accounting-journal/entries/manual-adjustments', { ...journal(), amount: large, lines: [{ ...line('DEBIT'), amount: large }, { ...line('CREDIT'), amount: large }] })).status).toBe(400);
    for (const key of ['idempotencyKey', 'sourceName', 'reason', 'caseId', 'evidenceRef']) {
      expect([key, (await call('post', '/accounting-journal/entries/manual-adjustments', { ...journal(), [key]: 'x'.repeat(70_000) })).status]).toEqual([key, 400]);
    }
    const tooLarge = await call('post', '/accounting-journal/entries/manual-adjustments', { ...journal(), reason: 'x'.repeat(200_000) });
    expect([tooLarge.status, tooLarge.body.message]).toEqual([413, 'Gönderilen bilgi izin verilen boyutu aşıyor.']);
    expect(await count()).toEqual(before);
  });
});
