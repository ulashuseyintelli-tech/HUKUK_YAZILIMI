/**
 * Owner kararı 27.12.2026, soru 17 (B) — tutar yazmadan da B'yi ele veren izler (bağımsız inceleme Y1–Y4 ve incelemede ölçülmeyen yerler).
 * Ölçü: yalnız A izinli kişi, B'nin mali kaydı varken ve yokken AYNI yanıtı alır. Düzenek: `client-finance-world.fixture.ts`.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { automationExpenseSetMetadata } from '../../expense-request/automatic-stage-expense-set';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import { useTariff2026 } from '../../tariff/__tests__/tariff-2026.fixture';

useTariff2026();

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Müvekkil mali iz testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const MONTHLY = 'CLIENT_STATEMENT_MONTHLY_DELIVERY';
const MISSING = 'cmolmayankayit00000000000';
const DENIED = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];

dbDescribe('Soru 17 — müvekkil mali kaydının varlığını açan izler (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const savedMonthly = process.env[MONTHLY];
  const id = (key: string) => w.ids.get(key)!;
  const kind = (res: request.Response) => [res.status, res.body.code];

  beforeAll(() => w.start());
  afterAll(async () => {
    if (savedMonthly === undefined) delete process.env[MONTHLY]; else process.env[MONTHLY] = savedMonthly;
    await w.stop();
    await db.$disconnect();
  });
  beforeEach(() => w.revokeAll());

  const nativeSet = async (clientId: string) => (await db.clientStatementNativeSet.create({ data: {
    tenantId: w.tenantId, clientId, periodStart: new Date('2026-10-31T21:00:00Z'), periodEnd: new Date('2026-11-30T20:59:59.999Z'), sourceCutAt: new Date(),
    sourceCaseIds: [], memberCount: 1, memberHash: 'a'.repeat(64), generatedById: w.admin.userId,
  } })).id;

  it('Y1 — bildirim merkezi: başarısız aylık teslim yalnız izinli müvekkilde görünür', async () => {
    for (const [tag, clientId] of [['KA', w.a], ['KB', w.b]] as const) await db.clientStatementDeliveryLedger.create({ data: {
      tenantId: w.tenantId, clientId, statementId: id(`clientStatement:${tag}`), periodKey: '2026-11', dedupeKey: `teslim-${tag}-${w.suffix}`,
      status: 'FAILED', attempts: 2, recipientEmail: `${tag.toLowerCase()}@example.test`,
    } });
    const seen = async () => {
      const res = await w.get(w.admin, '/client-notifications/overview');
      expect(res.status).toBe(200);
      const rows: Array<{ statementId: string }> = res.body.data.monthlyDeliveries;
      return ['KA', 'KB'].filter((tag) => rows.some((row) => row.statementId === id(`clientStatement:${tag}`)));
    };
    expect(await seen()).toEqual([]);
    await w.allow(w.admin, w.a);
    expect(await seen()).toEqual(['KA']);
    await w.allow(w.admin, w.b);
    expect(await seen()).toEqual(['KA', 'KB']);
  });

  it('Y2 — dosya ekstre listesi: ekstre olsun olmasın, hangi durum sorulursa sorulsun aynı ret', async () => {
    for (const who of [w.partner, w.admin]) {
      await w.allow(who, w.a);
      for (const status of ['', '?status=ACTIVE', '?status=VOID', '?status=SUPERSEDED']) {
        for (const caseId of [w.kb, w.kab]) expect(kind(await w.get(who, `/client-statements/case/${caseId}${status}`))).toEqual(DENIED);
        expect((await w.get(who, `/client-statements/case/${w.ka}${status}`)).status).toBe(200);
      }
    }
  });

  describe('Y3 — dosya geneli masraf setleri', () => {
    const openingOf = (caseId: string, clientId: string) => ({ tenantId: w.tenantId, caseId, clientId, createdById: w.admin.userId, totalAmount: 10, status: 'PENDING' as const, stageCode: 'OPENING', packageCode: 'OPENING' });
    const clean = () => db.expenseRequest.deleteMany({ where: { tenantId: w.tenantId, stageCode: { not: null } } });
    beforeAll(() => db.case.updateMany({ where: { id: { in: [w.ka, w.kab] } }, data: { principalAmount: 10_000 } })); // açılış seti asıl alacak ister
    beforeEach(async () => { await clean(); await w.allow(w.partner, w.a); });
    afterAll(clean);

    it.each(['opening', 'stage/OPENING'])('%s: ortak dosyada B açılış talebi varken ve yokken aynı ret; yalnız A dosyası ve tam izin çalışır', async (path) => {
      const open = (caseId: string) => w.post(w.partner, `/expense-requests/case/${caseId}/${path}`, { clientId: w.a });
      const none = await open(w.kab);
      expect(kind(none)).toEqual(DENIED);
      await db.expenseRequest.create({ data: openingOf(w.kab, w.b) });
      const taken = await open(w.kab);
      expect([taken.status, taken.body]).toEqual([none.status, none.body]);
      expect((await open(w.ka)).status).toBe(201);
      await w.allow(w.partner, w.b);
      expect((await open(w.kab)).status).toBe(400);
      await clean();
      expect((await open(w.kab)).status).toBe(201);
    });

    it('aşama geçişinin seti: B adına oluşturulmuş set ile oluşmamış set ayırt edilemez', async () => {
      const transition = async (caseId: string) => (await db.caseLifecycle.create({ data: { caseId, stage: 'ENFORCEMENT', action: 'Sentetik geçiş', metadata: automationExpenseSetMetadata('RE_NOTIFICATION') as never } })).id;
      const create = (caseId: string, automationTransitionId: string, clientId: string) =>
        w.post(w.partner, `/expense-requests/case/${caseId}/stage/RE_NOTIFICATION`, { automationTransitionId, clientId });
      const [taken, free, own] = [await transition(w.kab), await transition(w.kab), await transition(w.ka)];
      await w.allow(w.partner, w.b);
      expect((await create(w.kab, taken, w.b)).status).toBe(201);
      await w.revokeAll();
      await w.allow(w.partner, w.a);
      const [first, second] = [await create(w.kab, taken, w.a), await create(w.kab, free, w.a)];
      expect(kind(second)).toEqual(DENIED);
      expect([first.status, first.body]).toEqual([second.status, second.body]);
      expect((await create(w.ka, own, w.a)).status).toBe(201);
    });

    it('geçişe bağlı olmayan aşama seti dosya başına tek değildir: B seti varken de yokken de A için oluşur', async () => {
      const create = (clientId: string, who: Person = w.partner) => w.post(who, `/expense-requests/case/${w.kab}/stage/RE_NOTIFICATION`, { clientId });
      expect((await create(w.a)).status).toBe(201);
      await w.allow(w.admin, w.b);
      expect((await create(w.b, w.admin)).status).toBe(201);
      expect((await create(w.a)).status).toBe(201);
    });
  });

  it('yenilenecek ekstreler: "liste eksik" izinden gelir, gizli ekstrenin varlığından değil', async () => {
    const affected = async () => (await w.get(w.admin, '/client-statements/review/affected')).body as { items: Array<{ clientId: string }>; incomplete: boolean };
    await w.allow(w.admin, w.a);
    const before = await affected();
    expect(before.items.every((item) => item.clientId === w.a)).toBe(true);
    // Kişinin açamadığı ekstreler: B'ninkiler ve ortak dosyadakiler.
    const hidden = { tenantId: w.tenantId, OR: [{ clientId: w.b }, { caseId: w.kab }] };
    await db.clientStatement.updateMany({ where: hidden, data: { status: 'VOID' } });
    try {
      expect(await affected()).toEqual(before);
      expect(before.incomplete).toBe(true);
    } finally {
      await db.clientStatement.updateMany({ where: hidden, data: { status: 'ACTIVE' } });
    }
    await w.allow(w.admin, w.b);
    const full = await affected();
    expect([full.incomplete, full.items.some((item) => item.clientId === w.b)]).toEqual([false, true]);
  });

  it('Y4 — kayıttan çözülen uçlar: B kaydı ile olmayan kayıt aynı yanıtı alır; bütün müvekkillere izinli kişiye 404', async () => {
    const [setA, setB] = [await nativeSet(w.a), await nativeSet(w.b)];
    const period = { periodStart: '2026-11-01', periodEnd: '2026-11-30' };
    const targets: Array<[string, (value: string) => string, object | null]> = [
      ...['statement:KB', 'clientStatement:KB'].flatMap((key): Array<[string, (value: string) => string, object | null]> => [
        [id(key), (value) => `/client-statements/${value}`, null],
        [id(key), (value) => `/client-statements/${value}/supersede`, period],
        [id(key), (value) => `/client-statements/${value}/void`, { note: 'Sentetik' }],
        [id(key), (value) => `/client-statements/${value}/monthly-delivery/retry`, {}],
        [id(key), (value) => `/client-statements/${value}/monthly-delivery/reopen`, {}],
      ]),
      [setB, (value) => `/client-statement-sets/${value}`, null],
      [setB, (value) => `/client-statement-sets/${value}/pdf/TRY`, null],
      [setB, (value) => `/client-statement-sets/${value}/supersede`, {}],
      [setB, (value) => `/client-statement-sets/${value}/void`, { note: 'Sentetik' }],
      [setB, (value) => `/client-statement-sets/${value}/monthly-delivery/retry`, {}],
      [setB, (value) => `/client-statement-sets/${value}/monthly-delivery/reopen`, {}],
      [id('block:KB'), (value) => `/expense-block-reasons/${value}/resolve`, {}],
      [id('block:KB'), (value) => `/expense-block-reasons/${value}/cancel`, {}],
      [id('journal-CLIENT_PAYOUT_RECORDED:KB'), (value) => `/accounting-journal/entries/${value}/reverse`, { reason: 'Sentetik ters kayıt gerekçesi', caseId: MISSING, evidenceRef: MISSING }],
    ];
    const go = (who: Person, path: string, body: object | null) => (body ? w.post(who, path, body) : w.get(who, path));
    const differs: string[] = [];
    for (const who of [w.partner, w.admin]) {
      await w.allow(who, w.a);
      for (const [record, path, body] of targets) {
        const [other, missing] = [await go(who, path(record), body), await go(who, path(MISSING), body)];
        const same = JSON.stringify([other.status, other.body]) === JSON.stringify([missing.status, missing.body]);
        if (!same || other.status !== 403) differs.push(`${path(':id')} → B ${other.status} ${other.body.code}, yok ${missing.status} ${missing.body.code}`);
      }
      expect((await go(who, `/client-statements/${id('statement:KA')}`, null)).status).toBe(200);
      // Sentetik setin belgesi yoktur: izinli kişi bütünlük reddini alır, izin reddini değil.
      expect((await go(who, `/client-statement-sets/${setA}`, null)).status).toBe(409);
    }
    expect(differs).toEqual([]);
    await w.allow(w.partner, w.b);
    for (const [, path, body] of targets) expect([path(':id'), (await go(w.partner, path(MISSING), body)).status]).toEqual([path(':id'), 404]);
  });

  it('Y4 — dosya görünüm kapsamı açıkken: izinsiz kayıt, kapsam dışı dosyanın kaydı ve olmayan kayıt aynı yanıtı alır', async () => {
    const common = { tenantId: w.tenantId, periodStart: new Date('2026-11-01'), periodEnd: new Date('2026-11-30'), openingBalance: 0, closingBalance: 5, generatedById: w.second.userId };
    // Ekibinde kimse olmayan A dosyası: mali izin var, dosya kapsamı yok.
    const far = (await db.case.create({ data: { tenantId: w.tenantId, fileNumber: `KU-${w.suffix}`, type: 'GENERAL_EXECUTION', clientId: w.a, createdById: w.second.userId } as never })).id;
    await db.caseClient.create({ data: { caseId: far, clientId: w.a, role: 'ALACAKLI' } });
    const farStatement = (await db.clientStatement.create({ data: { ...common, caseId: far, clientId: w.a } })).id;
    const farBlock = (await db.expenseBlockReason.create({ data: { tenantId: w.tenantId, caseId: far, blockedActionCode: 'BANK_QUERY', reasonCode: 'PAYMENT_NOT_RECEIVED', createdById: w.second.userId } })).id;
    const farJournal = (await db.accountingJournalEntry.create({ data: {
      tenantId: w.tenantId, caseId: far, entryType: 'CLIENT_PAYOUT_RECORDED', sourceType: 'CLIENT_PAYOUT', sourceId: far, sourceAction: 'RECORD', idempotencyKey: `j-uzak-${w.suffix}`, postedById: w.second.userId,
      lines: { create: [1, 2].map((lineNo) => ({ tenantId: w.tenantId, lineNo, accountCode: lineNo === 1 ? 'CLIENT_PAYABLE' as const : 'CASH_CLEARING' as const, direction: lineNo === 1 ? 'DEBIT' as const : 'CREDIT' as const, amount: 5, caseId: far, clientId: w.a })) },
    } })).id;
    const targets: Array<[string[], (value: string) => string, object | null]> = [
      [[id('journal-CLIENT_PAYOUT_RECORDED:KB'), farJournal], (value) => `/accounting-journal/entries/${value}/reverse`, { reason: 'Sentetik ters kayıt gerekçesi', caseId: MISSING, evidenceRef: MISSING }],
      [[id('statement:KB'), farStatement], (value) => `/client-statements/${value}`, null],
      [[id('statement:KB'), farStatement], (value) => `/client-statements/${value}/void`, { note: 'Sentetik' }],
      [[id('block:KB'), farBlock], (value) => `/expense-block-reasons/${value}/resolve`, {}],
      [[id('block:KB'), farBlock], (value) => `/expense-block-reasons/${value}/cancel`, {}],
      [[id('offset:KB')], (value) => `/client-offsets/${value}/detail`, null],
      [[id('manualReversal:KB')], (value) => `/client-payout-manual-reversals/${value}`, null],
      [[id('disposition:KB')], (value) => `/collection-dispositions/${value}/recommend`, {}],
      [[id('fee:KB')], (value) => `/case-fee-agreements/${value}`, null],
    ];
    const go = async (path: string, body: object | null) => { const res = await (body ? w.post(w.partner, path, body) : w.get(w.partner, path)); return [res.status, res.body]; };
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = 'true';
    try {
      await w.allow(w.partner, w.a);
      const differs: string[] = [];
      for (const [records, path, body] of targets) {
        const missing = await go(path(MISSING), body);
        for (const record of records) {
          const seen = await go(path(record), body);
          if (JSON.stringify(seen) !== JSON.stringify(missing) || seen[0] !== 403) differs.push(`${path(':id')} ${record === records[0] ? 'B' : 'kapsam dışı'} ${JSON.stringify(seen).slice(0, 60)} | yok ${JSON.stringify(missing).slice(0, 60)}`);
        }
      }
      expect(differs).toEqual([]);
      await w.allow(w.partner, w.b);
      // Bütün müvekkillere izinli kişide kapsam dışı kayıt ile olmayan kayıt aynı 404'tür.
      for (const [[, record], path, body] of targets) {
        const missing = await go(path(MISSING), body);
        expect([path(':id'), missing[0]]).toEqual([path(':id'), 404]);
        if (record) expect(await go(path(record), body)).toEqual(missing);
      }
    } finally {
      delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
    }
  });

  it('dosyası olmayan müvekkilin genel ekstresi: izni eksik kişi büro düzeyi yanıtlarda tam izinli sayılmaz', async () => {
    const third = (await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Ucuncu', displayName: 'Sentetik Ucuncu' } })).id;
    await w.allow(w.admin, w.a);
    await w.allow(w.admin, w.b);
    const read = async () => (await w.get(w.admin, '/audit/logs?entityType=ClientStatement&limit=200')).body.total;
    const before = await read();
    const statement = (await db.clientStatement.create({ data: { tenantId: w.tenantId, clientId: third, periodStart: new Date('2026-11-01'), periodEnd: new Date('2026-11-30'), openingBalance: 0, closingBalance: 5, generatedById: w.second.userId } })).id;
    try {
      await db.auditLog.create({ data: { tenantId: w.tenantId, action: 'CLIENT_STATEMENT_GENERATED', entityType: 'ClientStatement', entityId: statement } });
      expect(await read()).toBe(before);
      await w.allow(w.admin, third);
      expect(await read()).toBe(before + 1);
    } finally {
      await db.clientStatement.delete({ where: { id: statement } });
      await db.client.delete({ where: { id: third } });
    }
  });

  it('denetim listesi: ekstre üretiminin kapattığı atlama izi mali satırdır; statü reddi müvekkil mali kaydı hakkında bilgi vermez', async () => {
    const task = (await db.task.create({ data: { tenantId: w.tenantId, clientId: w.b, title: 'Sentetik iz' } as never })).id;
    await db.auditLog.createMany({ data: [
      { tenantId: w.tenantId, action: 'MONTHLY_STATEMENT_SKIP_RESOLVED', entityType: 'Task', entityId: task, actorType: 'SYSTEM', metadata: { statementId: id('clientStatement:KB'), periodKey: '2026-11', deliveryProven: false } },
      { tenantId: w.tenantId, action: 'CASE_STATUS_CHANGE_REFUSED', entityType: 'CASE', entityId: w.kb, description: 'Statü değişikliği reddedildi: dosya mali kapanış onayı bekliyor', metadata: { refusedStatus: 'HITAM' } },
      { tenantId: w.tenantId, action: 'UPDATE', entityType: 'Task', entityId: task, description: 'Sentetik görev değişikliği' },
    ] });
    const read = async () => (await w.get(w.admin, '/audit/logs?limit=200')).body as { logs: Array<{ action: string; entityId: string }>; total: number };
    const actions = (page: { logs: Array<{ action: string }> }) => page.logs.map((row) => row.action);
    await w.allow(w.admin, w.a);
    const partial = await read();
    expect(JSON.stringify(partial)).not.toContain(id('clientStatement:KB'));
    expect(actions(partial)).not.toContain('MONTHLY_STATEMENT_SKIP_RESOLVED');
    expect((await w.get(w.admin, '/audit/logs?action=MONTHLY_STATEMENT_SKIP_RESOLVED')).body.total).toBe(0);
    expect(partial.logs.filter((row) => row.entityId === task)).toHaveLength(1); // olağan görev satırı kalır
    const refused = partial.logs.find((row) => row.action === 'CASE_STATUS_CHANGE_REFUSED');
    expect(refused).toBeDefined();
    expect(w.leak('', JSON.stringify(refused))).toBeNull();
    await w.allow(w.admin, w.b);
    expect(actions(await read())).toContain('MONTHLY_STATEMENT_SKIP_RESOLVED');
  });

  it('dosya silme reddi: B mali kaydı olan ve olmayan dosyada ileti aynıdır', async () => {
    const draft = async (tag: string) => {
      const caseId = (await db.case.create({ data: { tenantId: w.tenantId, fileNumber: `${tag}-${w.suffix}`, type: 'GENERAL_EXECUTION', clientId: w.b, createdById: w.admin.userId } as never })).id;
      const caseClientId = (await db.caseClient.create({ data: { caseId, clientId: w.b, role: 'ALACAKLI' } })).id;
      await db.caseDocument.create({ data: { caseId, documentType: 'OTHER', title: 'Sentetik dilekçe' } });
      return { caseId, caseClientId };
    };
    const [plain, paid] = [await draft('KS'), await draft('KP')];
    await db.clientPayout.create({ data: { tenantId: w.tenantId, ...paid, amount: 5, idempotencyKey: `silme-${w.suffix}`, paidById: w.admin.userId } });
    const remove = async (caseId: string) => { const res = await request(w.server).delete(`/api/cases/${caseId}`).set('Authorization', `Bearer ${w.admin.token}`); return [res.status, res.body.message]; };
    await w.allow(w.admin, w.a);
    const [without, withRecord] = [await remove(plain.caseId), await remove(paid.caseId)];
    expect(without[0]).toBe(403); // soru 68 (B): silme önce bütün müvekkillerin mali iznini ister
    expect(withRecord).toEqual(without);
    expect(without[1]).not.toMatch(/belge|ödeme/);
    await w.allow(w.admin, w.b);
    expect((await remove(paid.caseId))[1]).toContain('1 müvekkile ödeme');
    expect((await remove(plain.caseId))[1]).toContain('1 belge');
  });

  it('elle aylık koşu: sayaçlar yalnız izinli müvekkilin satırlarını sayar; daraltıldığı açıkça yazılır', async () => {
    process.env[MONTHLY] = 'true';
    const run = async () => {
      const res = await w.post(w.partner, '/client-statements/monthly-delivery/run-now', {});
      expect(res.status).toBe(201);
      return res.body.result;
    };
    const COUNTS = ['generated', 'reused', 'delivered', 'planned', 'skipped', 'failed', 'reconciled', 'reconciliationRequired'];
    const outcomes = (result: Record<string, number>) => ['delivered', 'planned', 'skipped', 'failed', 'reconciled', 'reconciliationRequired'].reduce((sum, key) => sum + result[key], 0);
    try {
      await w.allow(w.partner, w.a);
      const partial = await run();
      // Soru 61 (A): A'nın B ile ortak dosyası var; satırın sonucu o dosyadaki tahsilatı söylerdi, bu yüzden satır hiç dönmez.
      // Yalnız kendi dosyası olan müvekkilin satırının kaldığı client-statement-shared-case-finance testinde ölçülür.
      expect([partial.targets, partial.scanned, outcomes(partial), partial.incomplete]).toEqual([[], 0, 0, true]);
      await w.revokeAll();
      const none = await run();
      expect([none.scanned, ...COUNTS.map((key) => none[key]), none.targets, none.incomplete]).toEqual([0, ...COUNTS.map(() => 0), [], true]);
      await w.allow(w.partner, w.a);
      await w.allow(w.partner, w.b);
      const full = await run();
      expect([full.scanned, outcomes(full), full.targets.length, full.incomplete]).toEqual([2, 2, 2, undefined]);
      // Dosyası olmayan izinsiz müvekkilin satırı da düşer: eksik sayaç tam gibi gösterilmez.
      const third = (await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Dorduncu', displayName: 'Sentetik Dorduncu' } })).id;
      const dropped = await run();
      expect([dropped.scanned, dropped.targets.length, dropped.incomplete]).toEqual([2, 2, true]);
    } finally {
      delete process.env[MONTHLY];
    }
  });
});
