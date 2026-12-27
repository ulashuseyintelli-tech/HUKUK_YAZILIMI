/**
 * MALI-1 bulgu 2 — kısıtlı kurulumda (gerçek AppModule + HTTP + yalnız belgeli hakları taşıyan PostgreSQL rolü) avansın sahibi okunamaz.
 * Dosya bağı kaldırılmış B'nin parası A'nın carisinde ya da dosya bakiyesinde A'nınmış gibi görünmez; tutar yerine nedeni yazılır.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld } from '../../work-scope-permission/__tests__/client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Kısıtlı cari avans testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
// Kuralın kendi dosyasından alınmaz: kısıtlı profil içe aktarma anında okunur, ortam ise `start` içinde kurulur.
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';
type Row = Record<string, any>;

dbDescribe('Kısıtlı kurulum — sahibi okunamayan avans', () => {
  jest.setTimeout(900_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, true);
  const UNREADABLE = /hangi müvekkile ait olduğu bu kurulumda okunamıyor/;
  /** B'nin adı, tutarı ve dosyada başka müvekkil olduğu bilgisi. */
  const TRACES = /5\.?000|Ikinci|SIZINTI|birden çok müvekkil|öteki müvekkil|[Oo]rtak dosya/;
  /** A'ya bağlı dosya; `owner` verilirse o müvekkile yazılmış 5.000,37 avans hareketi vardır. */
  const file = async (tag: string, owner?: string) => {
    const caseId = (await db.case.create({ data: { tenantId: w.tenantId, fileNumber: `${tag}-${w.suffix}`, type: 'GENERAL_EXECUTION', clientId: a } as never })).id;
    await db.caseClient.create({ data: { caseId, clientId: a, role: 'ALACAKLI' } });
    for (const who of [w.admin, w.partner]) await db.caseLawyer.create({ data: { caseId, lawyerId: who.lawyerId } });
    const amount = owner ? 5000.37 : 0;
    const balance = await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId, balance: amount } });
    if (owner) {
      const ledger = await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount, source: 'manual', description: 'SIZINTI avans', createdById: w.admin.userId } });
      await db.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId: ledger.id, clientId: owner, basis: 'SELECTED', createdById: w.admin.userId } });
      if (owner === w.b) w.secretIds.set(`ledger:${tag}`, ledger.id);
    }
    return caseId;
  };
  const ok = async (path: string): Promise<Row> => {
    const res = await w.get(w.partner, path);
    expect({ path, status: res.status, body: res.status === 200 ? undefined : res.body }).toEqual({ path, status: 200, body: undefined });
    return res.body;
  };
  /** Carinin iki özet ucu ve hareketleri. */
  const cari = async (caseId: string) => {
    const summary = (await ok(`/clients/${a}/accounting/summary?currency=TRY`)).data;
    const group = (await ok(`/clients/${a}/accounting/summary/by-currency`)).data.groups.find((g: Row) => g.currency === 'TRY');
    const row = summary.caseBreakdown.find((r: Row) => r.caseId === caseId);
    const native = group.caseBreakdown.find((r: Row) => r.caseId === caseId);
    expect([native.advanceBalance, native.advanceShared, group.caseScopedContext.advanceNote]).toEqual([row.advanceBalance, row.advanceShared, summary.caseScopedContext.advanceNote]);
    const movements = (await ok(`/clients/${a}/accounting/movements?pageSize=200&caseId=${caseId}`)).data.items as Row[];
    return { row, context: summary.caseScopedContext, movements, text: JSON.stringify([summary, group, movements]) };
  };
  let a: string;
  let detached: string;
  let own: string;
  let empty: string;

  const saved = process.env[SWITCH];

  beforeAll(async () => {
    delete process.env[SWITCH]; // mali görme izni kuralı açık
    await w.start();
    a = (await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Kalan', displayName: 'Sentetik Kalan' } })).id;
    [detached, own, empty] = [await file('KD', w.b), await file('KO', a), await file('KS')];
    await w.allow(w.partner, a);
  });
  afterAll(async () => { process.env[SWITCH] = saved; await w.stop(); await db.$disconnect(); });

  it('düzenek: rol sahip tablosunu okuyamaz', async () => {
    const restricted = (w as unknown as { restricted: PrismaClient }).restricted;
    await expect(restricted.balanceLedgerOwner.findFirst()).rejects.toThrow(/42501|permission denied/);
  });

  it('M-1: rol hesap satırını kilitleyemez ama tek görüntüden okuyabilir; ortak yardımcının sahiplik okumasına hakkı yoktur', async () => {
    const restricted = (w as unknown as { restricted: PrismaClient }).restricted;
    const { readCaseAdvance } = await import('../../case-balance/case-advance-reader');
    const scope = { tenantId: w.tenantId, caseId: detached };
    await expect(restricted.$transaction((tx) => readCaseAdvance(tx, { ...scope, lock: true }))).rejects.toThrow(/42501|permission denied/);
    const account = await restricted.$transaction(
      (tx) => tx.caseBalance.findFirst({ where: scope, select: { id: true, balance: true, currency: true } }),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    expect(account?.balance.toString()).toBe('5000.37');
    // Bu yüzden kısıtlı profilin ekranları yardımcıya gelmez (aşağıdaki testler): tutar yerine neden, UYAP hazırlığında 403 döner.
    await expect(readCaseAdvance(restricted, scope)).rejects.toThrow(/42501|permission denied|denied access/);
  });

  it('cari: ayrılmış müvekkilin avansı ne satırda, ne toplamda, ne hareketlerde görünür; neden dosyada kaç müvekkil olduğunu söylemez', async () => {
    const { row, context, movements, text } = await cari(detached);
    expect([row.advanceAccountExists, row.advanceBalance, context.advanceBalance]).toEqual([true, '0', '0']);
    expect(row.advanceShared).toEqual({ registered: null, available: null, reason: expect.stringMatching(UNREADABLE) });
    expect(context.advanceNote).toMatch(/toplama girmedi/);
    expect(movements.filter((m) => m.sourceType === 'CASE_BALANCE')).toEqual([]);
    expect(text).not.toMatch(TRACES);
  });

  it('dosya bakiyesi ve hareketleri: tutar yerine aynı neden', async () => {
    for (const query of ['', `?clientId=${a}`]) {
      const body = await ok(`/cases/${detached}/balance${query}`);
      expect(body).toMatchObject({ exists: true, balance: null, lowThreshold: null, isLow: null, recentLedger: [], balanceNotice: expect.stringMatching(UNREADABLE) });
      expect(JSON.stringify(body)).not.toMatch(TRACES);
    }
    const prepare = await w.post(w.partner, `/cases/${detached}/uyap/prepare`, {});
    expect([prepare.status, prepare.body.code]).toEqual([403, 'F03_READ_ONLY']); // hazırlık kararı (avans yeterliliği) bu kurulumda kapalıdır
    expect(JSON.stringify(prepare.body)).not.toMatch(TRACES);
    const ledger = await w.get(w.partner, `/cases/${detached}/balance/ledger`);
    expect([ledger.status, ledger.body.code]).toEqual([403, 'ADVANCE_OWNER_UNREADABLE']);
    expect(JSON.stringify(ledger.body)).not.toMatch(TRACES);
  });

  it('hareketin tek müvekkile ait olduğu da kanıtlanamaz: yanıt ayrılmış müvekkilli dosyayla aynıdır', async () => {
    const [single, other] = [await cari(own), await cari(detached)];
    expect(single.row.advanceShared).toEqual(other.row.advanceShared);
    expect((await ok(`/cases/${own}/balance`)).balanceNotice).toMatch(UNREADABLE);
  });

  it('hareketi ve bakiyesi olmayan hesap gerçek sıfırını gösterir', async () => {
    const { row } = await cari(empty);
    expect([row.advanceBalance, row.advanceShared]).toEqual(['0', undefined]);
    expect(await ok(`/cases/${empty}/balance`)).toMatchObject({ exists: true, balance: '0' });
  });

  it('denetim listesi: tek izi avans sahipliği olan müvekkilin izni eksikse mali satırlar gelmez; izni verilince gelir', async () => {
    const hidden = await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Izsiz', displayName: 'Sentetik Izsiz' } });
    await file('KI', hidden.id);
    await db.auditLog.create({ data: { tenantId: w.tenantId, userId: w.admin.userId, action: 'BALANCE_LEDGER_OWNER_ASSIGNED', entityType: 'BalanceLedgerOwner', entityId: 'sentetik', description: 'IZSIZ avans', metadata: { clientId: hidden.id, amount: '5000.37' } } as never });
    const logs = async () => {
      const res = await w.get(w.admin, '/audit/logs?limit=100');
      expect(res.status).toBe(200);
      return JSON.stringify(res.body);
    };
    for (const id of [a, w.a, w.b]) await w.allow(w.admin, id);
    try {
      expect(await logs()).not.toMatch(/IZSIZ|5000\.37/);
      await w.allow(w.admin, hidden.id);
      expect(await logs()).toContain('IZSIZ avans');
    } finally { await db.permissionGrant.deleteMany({ where: { tenantId: w.tenantId, subjectUserId: w.admin.userId } }); }
  });

  it('yalnız A izni olan kişi hiçbir okuma ucunda B hareketinin tutarını, metnini ya da kimliğini görmez', async () => {
    const seed = [w.kb, w.kab, w.b, w.ka, w.kaa];
    // Tarife kalemleri (harç, asgari ücret) alacaksız dosyada da kuruşludur. Karşılaştırma dosyası B'nin hiçbir hareketi olmayan `empty`:
    // izinsiz müvekkilin dosyasında bu uçlar kapalıdır (soru 61, A), oradan karşılaştırma alınamaz.
    [w.kb, w.kab, w.b, w.ka, w.kaa] = [detached, detached, a, empty, empty];
    try {
      const found = await w.sweep(w.partner);
      expect([...found.leaks].map(([route, what]) => `${route} → ${[...what].join(', ')}`)).toEqual([]);
      expect(found.requests).toBeGreaterThan(300);
    } finally { [w.kb, w.kab, w.b, w.ka, w.kaa] = seed; }
  });
});
