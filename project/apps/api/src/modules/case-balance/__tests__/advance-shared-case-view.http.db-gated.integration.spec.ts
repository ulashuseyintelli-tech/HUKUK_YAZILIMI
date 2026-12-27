// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { scopeFlag } from '../../../../test/p3-scope-world';
import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b S41 / K-8 — ortak dosyada (A 1.000, B 200 + 77 mahsup) avans okuma uçları öteki müvekkilin adını, hareketini ve tutarını, dosya
 * toplamını da vermez; yerine neden yazar. Bütün hareketler yalnız sahip atama yetkisi olan kişiye ve müvekkil seçilmeden istenince
 * gelir. Tek müvekkilli dosyada yanıtlar değişmez. Gerçek HTTP + tek kullanımlık PostgreSQL; kayıtlar sentetiktir.
 */
describeAdvanceDb('S41 — ortak dosyada avans okuma uçları', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
  const flags = [scopeFlag(), scopeFlag(EXPENSE_VIEW_SCOPE_FLAG)];
  beforeEach(() => flags.forEach((flag) => flag.off()));
  afterAll(() => flags.forEach((flag) => flag.restore()));

  const get = (actor: string, path = '') => t.http.get(actor, `/cases/${t.w.caseId}/balance${path}`);
  /** Dosyayı gören, sahip atama yetkisi olmayan kullanıcı. */
  const reader = async () => {
    const userId = await createWorldUser(t.db, t.w, 'okur', 'USER');
    await t.grantFinance(userId);
    return userId;
  };
  const shared = async () => {
    await t.opening(1000, 200);
    await t.postOffsetForB(77);
    await t.db.client.update({ where: { id: t.a }, data: { displayName: 'Sentetik A' } });
    await t.db.client.update({ where: { id: t.b }, data: { displayName: 'Sentetik B' } });
  };
  const NOTICE = /birden çok müvekkil/;

  it('müvekkile daraltılan hareket listesi: öteki müvekkilin adı, satırı, tutarı ve mahsup notu yok — yazma yetkisi olanda da', async () => {
    await shared();
    for (const actor of [await reader(), t.w.adminId]) {
      const { status, body } = await get(actor, `/ownership?clientId=${t.a}`);
      expect([status, body.narrowed, body.selectionRequired, body.canWrite]).toEqual([200, true, true, actor === t.w.adminId]);
      expect(body.clients).toEqual([{ id: t.a, name: 'Sentetik A', linked: true, detached: false, availableAdvance: '1000.00' }]);
      expect(body.rows.map((row: Row) => [row.clientId, Number(row.amount), row.assignable])).toEqual([[t.a, 1000, false]]);
      expect(JSON.stringify(body)).not.toMatch(new RegExp(`Sentetik B|${t.b}|1200|"200|"77`));
    }
    const { body: own } = await get(t.w.adminId, `/ownership?clientId=${t.b}`);
    expect(own.clients).toEqual([expect.objectContaining({ id: t.b, name: 'Sentetik B', availableAdvance: '200.00', offsetInReview: '77.00' })]);
    expect(own.rows.map((row: Row) => [Number(row.amount), row.offsetInReview]).sort()).toEqual([[200, undefined], [77, true]]);
  });

  it('düzeltilmiş hareketin geçmişi öteki müvekkili ele vermez; sahibi belirsiz satır listelenmez, net eksiği ayrıca yazılır', async () => {
    await shared();
    const moved = await t.credit(t.b, 30);
    const { id: current } = await t.db.balanceLedgerOwner.findFirstOrThrow({ where: { balanceLedgerId: moved } });
    expect((await t.assign(moved, t.a, current)).status).toBe(201);
    await t.legacy(-40);
    const { body } = await get(await reader(), `/ownership?clientId=${t.a}`);
    expect(body.rows.map((row: Row) => Number(row.amount)).sort()).toEqual([1000, 30]);
    expect(body.rows.find((row: Row) => row.id === moved).history.map((record: Row) => record.clientId)).toEqual([t.a]);
    expect([body.unownedShortfall, JSON.stringify(body).includes(t.b)]).toEqual(['40.00', false]);
  });

  it('bütün hareketler: müvekkil seçilmeden yalnız sahip atama yetkisi olan kişi; öteki kullanıcı nedeni alır', async () => {
    await shared();
    const refused = await get(await reader(), '/ownership');
    expect([refused.status, refused.body.code, NOTICE.test(refused.body.message)]).toEqual([403, 'ADVANCE_SHARED_CASE', true]);
    const full = await get(t.w.adminId, '/ownership');
    expect([full.status, full.body.narrowed, full.body.clients.length, full.body.rows.length]).toEqual([200, undefined, 2, 3]);
    const stranger = (await t.db.client.create({ data: { tenantId: t.w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Bagsiz' } })).id;
    for (const path of ['/ownership', '']) {
      const res = await get(t.w.adminId, `${path}?clientId=${stranger}`);
      expect([path, res.status, res.body.code]).toEqual([path, 400, 'ADVANCE_CLIENT_INVALID']);
    }
  });

  it('dosya bakiyesi, defteri ve yazım yanıtı dosya toplamı yerine neden verir; seçilen müvekkilin kendi avansı gelir', async () => {
    await shared();
    for (const actor of [await reader(), t.w.adminId]) {
      const total = await get(actor);
      expect([total.status, total.body]).toEqual([200, expect.objectContaining({ exists: true, currency: 'TRY', balance: null, lowThreshold: null, isLow: null, recentLedger: [], balanceNotice: expect.stringMatching(NOTICE) })]);
      expect(total.body.advanceShared).toBeUndefined();
      const own = await get(actor, `?clientId=${t.a}`);
      expect([own.body.balance, own.body.advanceShared]).toEqual([null, { registered: '1000.00', available: '1000.00', reason: null }]);
      const ledger = await get(actor, '/ledger');
      expect([ledger.status, ledger.body.code]).toEqual([403, 'ADVANCE_SHARED_CASE']);
    }
    for (const path of ['credit', 'debit', 'expense-actual'] as const) {
      const { status, body } = await t.write(path, t.b, 10);
      expect([path, status, body.newBalance, body.isLow ?? null, NOTICE.test(body.balanceNotice)]).toEqual([path, 201, null, null, true]);
    }
    expect(await t.fileBalance()).toBe(1190);
  });

  it('tek müvekkilli dosyada tutar, defter, liste ve yeni bakiye bugünkü gibi; müvekkil seçilse de aynı', async () => {
    await t.credit(undefined, 700);
    const actor = await reader();
    for (const query of ['', `?clientId=${t.a}`]) {
      const { body } = await get(actor, query);
      expect([Number(body.balance), body.balanceNotice, body.advanceShared, body.recentLedger.length]).toEqual([700, undefined, undefined, 1]);
      const list = await get(actor, `/ownership${query}`);
      expect([list.status, list.body.narrowed, list.body.rows.map((row: Row) => [row.clientId, row.assignable])]).toEqual([200, undefined, [[t.a, true]]]);
    }
    expect((await get(actor, '/ledger')).status).toBe(200);
    expect((await t.write('debit', undefined, 100)).body).toMatchObject({ newBalance: 600 });
  });

  it('yalnız kendi dosyasını gören kişi: müvekkil carisi 403 iken dosyanın avansını tek ve ortak dosyada görür', async () => {
    await t.credit(undefined, 700);
    const userId = await reader();
    const lawyer = await t.db.lawyer.create({ data: { tenantId: t.w.tenantId, userId, name: 'Synthetic', surname: 'okur', lawyerRank: 'PARTNER' } });
    await t.db.caseLawyer.create({ data: { caseId: t.w.caseId, lawyerId: lawyer.id } });
    await t.db.case.create({ data: { tenantId: t.w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `GIZLI-${t.w.suffix}`, caseClients: { create: { clientId: t.a, role: 'ALACAKLI' } } } });
    flags.forEach((flag) => flag.on());
    const summary = await t.http.get(userId, `/clients/${t.a}/accounting/summary?currency=TRY`);
    expect([summary.status, summary.body.code]).toEqual([403, 'CASE_VIEW_SCOPE_CLIENT_TOTAL']);
    expect(Number((await get(userId, `?clientId=${t.a}`)).body.balance)).toBe(700);
    await t.addB();
    await t.credit(t.b, 200);
    const { status, body } = await get(userId, `?clientId=${t.a}`);
    expect([status, body.balance, body.advanceShared]).toEqual([200, null, { registered: '700.00', available: '700.00', reason: null }]);
  });
});
