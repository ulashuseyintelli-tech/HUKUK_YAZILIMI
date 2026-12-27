/**
 * Owner kararı 27.12.2026, soru 58-A, 59-A, 60-A, 62-A: gerçek AppModule + HTTP + PostgreSQL, kural AÇIK.
 *  58 büro toplamı yalnız bütün müvekkillere izinliye · 59 talebi açan kişiye istisna yok · 60 ücret oranı mali bilgidir ·
 *  62 görev açma izni masraf gecikmesinde ve adres iş akışında da aranır. Bütün veri sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Soru 58-62 testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';
const TASK_KEY = 'office.case_tasks.create';
const lines = (found: Map<string, Set<string>>) => [...found].map(([route, what]) => `${route} → ${[...what].join(', ')}`);

(url ? describe : describe.skip)('Soru 58 / 59 / 60 / 62', () => {
  jest.setTimeout(900_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = process.env[SWITCH];

  beforeAll(() => w.start());
  afterAll(async () => { if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved; await w.stop(); await db.$disconnect(); });
  beforeEach(async () => { delete process.env[SWITCH]; await w.revokeAll(); });

  /** Süzgeçsiz bütün okuma uçları: büro düzeyi yanıtlar. Zaman damgası ve hata günlüğü ölçüye girmez. */
  const office = async () => {
    const out = new Map<string, string>();
    for (const route of w.getRoutes().filter((path) => !path.includes(':') && !/error-logs|health|metrics/.test(path))) {
      const res = await w.get(w.admin, route.replace(/^\/api/, '')).buffer(true).timeout(20_000).catch((error: Error) => ({ status: 599, text: error.message }));
      out.set(route, `${res.status} ${(res.text ?? '').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'ZAMAN')}`);
    }
    return out;
  };

  it('58: bir müvekkile izni olmayan kişinin hiçbir büro yanıtı, o müvekkilin parası değişince değişmez; toplam yalnız bütün izinlerle açılır', async () => {
    await w.allow(w.admin, w.a);
    const [first, second] = [await office(), await office()];
    const steady = [...first].filter(([route, body]) => second.get(route) === body).map(([route]) => route);
    expect(first.size).toBeGreaterThan(80);
    // Ölçü, kendiliğinden değişen yanıtları (süre, bellek…) dışarıda bırakır; mali uçlar içeride kalmalıdır.
    for (const route of ['/api/accounting-journal/trial-balance', '/api/accounting-journal/financial-statements']) expect(steady).toContain(route);
    await db.expenseRequest.create({ data: { tenantId: w.tenantId, caseId: w.kab, clientId: w.b, createdById: w.admin.userId, totalAmount: 777.43, status: 'SENT', sentAt: new Date(), dueDate: new Date(Date.now() - 86_400_000) } as never });
    const link = await db.caseClient.findFirstOrThrow({ where: { caseId: w.kab, clientId: w.b } });
    const payout = await db.clientPayout.create({ data: { tenantId: w.tenantId, caseId: w.kab, caseClientId: link.id, amount: 888.43, idempotencyKey: randomUUID(), paidById: w.admin.userId } });
    await db.accountingJournalEntry.create({
      data: {
        tenantId: w.tenantId, caseId: w.kab, entryType: 'CLIENT_PAYOUT_RECORDED', sourceType: 'CLIENT_PAYOUT', sourceId: payout.id, sourceAction: 'RECORD', idempotencyKey: randomUUID(), postedById: w.admin.userId,
        lines: { create: (['DEBIT', 'CREDIT'] as const).map((direction, i) => ({ tenantId: w.tenantId, lineNo: i + 1, accountCode: i ? 'CASH_CLEARING' as const : 'CLIENT_PAYABLE' as const, direction, amount: 888.43, caseId: w.kab, clientId: w.b, caseClientId: link.id })) },
      },
    });
    const after = await office();
    expect(steady.filter((route) => after.get(route) !== first.get(route))).toEqual([]);
    const total = () => w.get(w.admin, '/accounting-journal/trial-balance');
    const refused = await total();
    expect([refused.status, refused.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    await w.allow(w.admin, w.b);
    expect((await total()).status).toBe(200);
  });

  it('59: masraf talebini ve onay talebini açan kişi, izni yoksa kendi yazdığı tutarı hiçbir uçta göremez; izin verilince görür', async () => {
    const own = await db.expenseRequest.create({
      data: {
        tenantId: w.tenantId, caseId: w.kb, clientId: w.b, createdById: w.second.userId, totalAmount: 1277.43, status: 'PENDING', expenseApprovalStatus: 'PENDING_APPROVAL', notes: 'SIZINTI kendi talebi',
        requestItems: { create: [{ itemCode: 'TEBLIGAT_GIDERI', label: 'SIZINTI kendi kalemi', suggestedAmount: 1277.43, finalAmount: 1277.43 }] },
        auditLogs: { create: [{ action: 'CREATED', details: { totalAmount: 1277.43 }, userId: w.second.userId }] },
      } as never,
    });
    w.ids.set('own:KB', own.id);
    const approval = await db.officeApprovalRequest.create({
      data: {
        tenantId: w.tenantId, actionCode: 'EXPENSE_REQUEST_CREATE_MANUAL', targetType: 'ExpenseRequest', targetRef: own.id, requesterUserId: w.second.userId,
        savedIntent: { caseId: w.kb, clientId: w.b, totalAmount: 1277.43 }, payloadHash: randomUUID(), reason: 'SIZINTI kendi gerekçesi',
      },
    });
    w.ids.set('ownApproval:KB', approval.id);
    // Kişinin kendi açtığı talebin varlığı ondan gizli değildir; tutarı, metni ve gerekçesi gizlidir.
    for (const name of ['pendingExpense', 'approval']) for (const tag of ['KB', 'KAB-B']) w.secretIds.delete(`${name}:${tag}`);
    const { leaks, requests } = await w.sweep(w.second, /1\.?277[.,]43/);
    expect(requests).toBeGreaterThan(1000);
    expect(lines(leaks)).toEqual([]);
    const read = () => w.get(w.second, `/expense-requests/${own.id}`);
    const refused = await read();
    // Var olmayan kayıtla aynı yanıt: varlığı da öğrenilmez.
    const missing = await w.get(w.second, '/expense-requests/yok-boyle-kayit');
    expect([refused.status, refused.body.message]).toEqual([404, missing.body.message]);
    await w.allow(w.second, w.b);
    const shown = await read();
    expect([shown.status, JSON.stringify(shown.body).includes('1277.43')]).toEqual([200, true]);
    expect((await w.get(w.second, `/office-approvals/${approval.id}`)).body.data.reason).toBe('SIZINTI kendi gerekçesi');
  });

  it('60: ücret anlaşmasının oranı mali bilgidir: dosyada görevli kişi izinsiz göremez ve yazamaz', async () => {
    const caseClientId = w.ids.get('caseClient:KB')!;
    const agreement = await db.caseFeeAgreement.create({
      data: { tenantId: w.tenantId, caseClientId, feeType: 'PERCENTAGE_OF_COLLECTION', percentageBps: 1743, status: 'DRAFT', note: 'SIZINTI oran' },
    });
    w.secretIds.set('feeRate:KB', agreement.id);
    w.ids.set('feeRate:KB', agreement.id);
    const { leaks } = await w.sweep(w.partner, /(?<!\d)(1743|17[.,]43)(?!\d)/);
    expect(lines(leaks)).toEqual([]);
    const path = `/case-fee-agreements/${agreement.id}`;
    const refused = await w.get(w.partner, path);
    expect([refused.status, refused.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    const written = await w.post(w.partner, '/case-fee-agreements', { caseClientId, feeType: 'PERCENTAGE_OF_COLLECTION', percentageBps: 1200 });
    expect([written.status, written.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    await w.allow(w.partner, w.b);
    expect((await w.get(w.partner, path)).body.percentageBps).toBe(1743);
  });

  it('62: masraf gecikmesi ve adres iş akışı, yönetici dahil, görev açma izni olmadan görev açmaz; izinle açar', async () => {
    for (const clientId of [w.a, w.b]) await w.allow(w.admin, clientId); // mali izin görev izninin yerine geçmez
    const debtor = await db.debtor.create({ data: { tenantId: w.tenantId, type: 'COMPANY', name: 'Sentetik borçlu' } as never });
    await db.caseDebtor.create({ data: { caseId: w.ka, debtorId: debtor.id } as never });
    const actions: Array<[string, () => Promise<{ status: number; body: any }>]> = [
      ['gecikme', () => w.post(w.admin, `/expense-requests/${w.ids.get('expense:KA')}/create-overdue-task`, {}) as never],
      ['adres', () => w.post(w.admin, `/address-tasks/case/${w.ka}/trigger-address-workflow`, {}) as never],
    ];
    const expenseId = w.ids.get('expense:KA')!;
    await db.expenseRequest.update({ where: { id: expenseId }, data: { dueDate: new Date(Date.now() - 20 * 86_400_000) } });
    await db.clientNotification.create({ data: { tenantId: w.tenantId, clientId: w.a, caseId: w.ka, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'x', body: 'x', status: 'SENT', sentAt: new Date(), dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${expenseId}:1`, sentById: w.admin.userId } });
    await db.task.updateMany({ where: { tenantId: w.tenantId, dedupeKey: { startsWith: 'EXPENSE_OVERDUE' } }, data: { status: 'COMPLETED' } });
    const counts = async () => [await db.task.count({ where: { tenantId: w.tenantId } }), await db.addressTask.count({ where: { tenantId: w.tenantId } })];
    const before = await counts();
    for (const [name, run] of actions) { const res = await run(); expect([name, res.status, res.body.code]).toEqual([name, 403, 'CASE_TASK_CREATE_NOT_ALLOWED']); }
    expect(await counts()).toEqual(before);
    await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: w.admin.userId, permissionKey: TASK_KEY, scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: w.admin.userId } });
    for (const [name, run] of actions) { const res = await run(); expect([name, res.status, res.body.code]).toEqual([name, name === 'adres' ? 200 : 201, undefined]); }
    expect((await counts()).every((count, i) => count > before[i])).toBe(true);
  });
});
