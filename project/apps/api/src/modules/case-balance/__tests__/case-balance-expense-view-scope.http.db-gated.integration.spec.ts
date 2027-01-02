// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { buildScopeApp, CASE_NOT_FOUND, expectHiddenResponse, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CASE_VIEW_ALL_KEY } from '../../case/case-view-scope';
import { cleanupRemainingWorld, createRemainingWorld, createWorldUser, grantWorldFinance, RemainingWorld } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { PrismaService } from '../../../prisma/prisma.service';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { CaseBalanceModule } from '../case-balance.module';

/**
 * Y-76 — masraf avansı bakiyesi ve hareketleri (GET /cases/:caseId/balance, /balance/ledger) masraf ödemesinden doğan defter
 * satırlarını taşır: dosyanın bütün masraf taleplerini göremeyen kullanıcı 403 ve nedenini alır; eksik bakiye ya da eksik hareket
 * listesi üretilmez. Bayrak kapalıyken davranış ve sorgular aynıdır; dosya kapsamının 404'ü önce konuşur.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir ve defter satırını gerçek ödeme komutu yazar.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Case balance expense view scope requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const DENIED = {
  code: 'EXPENSE_VIEW_SCOPE_CASE_BALANCE',
  message:
    'Bu dosyadaki tüm masrafları görme yetkiniz olmadığı için masraf avansı bakiyesi ve hareketleri gösterilemiyor. Gerekiyorsa büro yöneticinizden masraf görüntüleme izni isteyin.',
};
const PATHS = ['balance', 'balance/ledger'] as const;
const SUMMARY = 'balance/expense-actual-summary';

describeDb('Y-76 — dosyanın avans bakiyesinde masraf görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const caseFlag = scopeFlag();
  const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  const actors = {} as Record<'none' | 'denied' | 'granted' | 'linked' | 'outsider', string>;
  const http = scopeHttp(() => app);
  const get = (actor: string, path: string, caseId = w.caseId) => http.get(actor, `/cases/${caseId}/${path}`);

  const mk = async (key: string, grants: Array<[string, 'ALLOW' | 'DENY']>) => {
    const userId = await createWorldUser(db, w, key);
    const lawyer = await db.lawyer.create({ data: { tenantId: w.tenantId, userId, name: 'Synthetic', surname: key, lawyerRank: 'PARTNER' } });
    for (const [permissionKey, effect] of grants) {
      await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: userId, permissionKey, effect, scope: 'GLOBAL' } });
    }
    return { userId, lawyerId: lawyer.id };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, CaseBalanceModule]);
  });
  afterAll(async () => {
    caseFlag.restore();
    expenseFlag.restore();
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    caseFlag.off();
    expenseFlag.off();
    w = await createRemainingWorld(db);
    const cases: [string, 'ALLOW'] = [CASE_VIEW_ALL_KEY, 'ALLOW'];
    actors.none = (await mk('none', [cases])).userId;
    actors.denied = (await mk('denied', [cases, [EXPENSE_VIEW_ALL_KEY, 'ALLOW'], [EXPENSE_VIEW_ALL_KEY, 'DENY']])).userId;
    actors.granted = (await mk('granted', [cases, [EXPENSE_VIEW_ALL_KEY, 'ALLOW']])).userId;
    actors.outsider = (await mk('outsider', [])).userId;
    const linked = await mk('linked', []);
    actors.linked = linked.userId;
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: linked.lawyerId } });
    // Soru 17-B: müvekkilin mali izni hepsinde vardır; ölçülen fark masraf görünüm kapsamıdır.
    await grantWorldFinance(db, w, w.adminId, ...Object.values(actors));
    const paid = await http.post(w.adminId, `/expense-requests/${w.expenseRequestId}/payment`, {
      amount: 333, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey: `y76-${w.suffix}`,
    });
    expect(paid.status).toBe(201);
  });
  afterEach(async () => {
    caseFlag.off();
    expenseFlag.off();
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
    expect(await db.tenant.count({ where: { id: { in: [w.tenantId, w.foreignTenantId] } } })).toBe(0);
  });

  it.each(['none', 'denied'] as const)('%s: masrafı göremeyen kullanıcı iki uçta da 403 ve nedeni alır; tutar, tarih ve açıklama sızmaz', async (key) => {
    for (const path of PATHS) {
      const open = await get(actors[key], path); // bayrak kapalı: bugünkü davranış, ödeme satırı görünür
      expect([open.status, JSON.stringify(open.body).includes('333')]).toEqual([200, true]);
    }
    expenseFlag.on();
    for (const caseScope of [false, true]) {
      if (caseScope) caseFlag.on();
      expect((await http.get(actors[key], `/expense-requests/${w.expenseRequestId}`)).status).toBe(404);
      for (const path of PATHS) {
        const res = await get(actors[key], path);
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject(DENIED);
        expect(JSON.stringify(res.body)).not.toMatch(/333|1000|F07P1|recentLedger|expense_payment/);
      }
    }
  });

  it('dosyaya bağlı ve büro geneli izinli kullanıcı bugünkü yanıtı aynen alır; masraflarının hepsi kendisinin olan da okur', async () => {
    const actorsWithAll = [actors.linked, actors.granted];
    const read = () => Promise.all(actorsWithAll.flatMap((actor) => PATHS.map(async (path) => {
      const res = await get(actor, path);
      return [res.status, res.body];
    })));
    const before = await read();
    expenseFlag.on();
    caseFlag.on();
    expect(await read()).toEqual(before);
    expect(before.map(([status]) => status)).toEqual([200, 200, 200, 200]);

    // Bir masrafı gören ama ötekini göremeyen kullanıcıya eksik bakiye verilmez; iptal edilmiş talep de sayılır.
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { createdById: actors.none } });
    for (const path of PATHS) expect((await get(actors.none, path)).status).toBe(200);
    await db.expenseRequest.create({
      data: { tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: 50, currency: 'TRY', status: 'CANCELLED' } as never,
    });
    for (const path of PATHS) expect((await get(actors.none, path)).body).toMatchObject(DENIED);
  });

  it('masraf talebi olmayan dosya masraf izni istemez', async () => {
    const empty = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `Y76-2-${w.suffix}`, clientId: w.clientId, currency: 'TRY' } })).id;
    expenseFlag.on();
    expect((await get(actors.none, 'balance', empty)).body).toMatchObject({ exists: false, balance: null, recentLedger: [] });
    const ledger = await get(actors.none, 'balance/ledger', empty);
    expect([ledger.status, ledger.body]).toEqual([200, []]);
  });

  it('dosya kapsamının 404\'ü önce konuşur: kapsam dışı, başka büronun ve olmayan dosya masraf nedenini vermez', async () => {
    expenseFlag.on();
    caseFlag.on();
    for (const path of PATHS) {
      expectHiddenResponse(await get(actors.outsider, path), CASE_NOT_FOUND, [w.caseId, '333']);
      expectHiddenResponse(await get(actors.none, path, `yok-${w.suffix}`), CASE_NOT_FOUND, []);
    }
    caseFlag.off();
    for (const path of PATHS) {
      for (const res of [await get(w.foreignAdminId, path), await get(actors.none, path, `yok-${w.suffix}`)]) {
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toMatch(/333|EXPENSE_VIEW_SCOPE/);
      }
    }
  });

  it('gerçekleşen masraf toplamı da aynı kapıdan geçer: gizli masrafı olan dosyada tutar ve adet yerine neden döner', async () => {
    expect((await get(actors.none, SUMMARY)).body.totals).toEqual([{ currency: 'TRY', amount: '0.00', count: 0 }]); // bayrak kapalı: bugünkü davranış
    expenseFlag.on();
    for (const actor of [actors.none, actors.denied]) {
      const res = await get(actor, SUMMARY);
      expect([res.status, Object.keys(res.body).sort()]).toEqual([403, ['code', 'message']]);
      expect(res.body).toMatchObject(DENIED);
      expect(JSON.stringify(res.body)).not.toMatch(/totals|count|amount|\d/);
    }
    for (const actor of [actors.linked, actors.granted]) expect((await get(actor, SUMMARY)).status).toBe(200);
  });

  it('masraf talebi olmayan, TEK gerçekleşen masrafı olan dosya: izinsiz kişi bakiye, hareket ve özetten tutarı çıkaramaz', async () => {
    const only = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `Y76-3-${w.suffix}`, clientId: w.clientId, currency: 'TRY' } })).id;
    const account = await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId: only, balance: 500, currency: 'TRY' } });
    expenseFlag.on();
    const every = [...PATHS, SUMMARY];
    for (const path of every) expect((await get(actors.none, path, only)).status).toBe(200); // yalnız avans: masraf yok
    const key = `y76-gercek-${w.suffix}`;
    const row = await db.balanceLedger.create({
      data: {
        tenantId: w.tenantId, caseBalanceId: account.id, type: 'DEBIT', amount: -73.41, currency: 'TRY', entryKind: 'EXPENSE_ACTUAL',
        postingKey: key, source: `expense_actual:${key}`, sourceId: key, createdById: w.adminId,
      },
    });
    for (const path of every) {
      const res = await get(actors.none, path, only);
      expect([path, res.status]).toEqual([path, 403]);
      expect(res.body).toMatchObject(DENIED);
      expect(JSON.stringify(res.body)).not.toMatch(/73|426|500|\d/);
      expect((await get(actors.granted, path, only)).status).toBe(200);
    }
    expect((await get(actors.granted, SUMMARY, only)).body.totals).toEqual([{ currency: 'TRY', amount: '73.41', count: 1 }]);
    // Masraf talebindeki kuralın aynısı: dosyaya bağlı kişi ve kaydı kendisi yazan kişi görür.
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: actors.linked } });
    await db.caseLawyer.create({ data: { caseId: only, lawyerId: lawyer.id } });
    for (const path of every) expect((await get(actors.linked, path, only)).status).toBe(200);
    await db.balanceLedger.update({ where: { id: row.id }, data: { createdById: actors.none } });
    for (const path of every) expect((await get(actors.none, path, only)).status).toBe(200);
  });

  it('bayrak kapalıyken masraf kapsamı için ek sorgu yapılmaz', async () => {
    const prisma = app.get(PrismaService, { strict: false }); // uygulamanın KENDİ istemcisi (testin `db` istemcisi değil)
    const count = jest.spyOn(prisma.expenseRequest, 'count');
    const actuals = jest.spyOn(prisma.balanceLedger, 'count');
    const resolve = jest.spyOn(app.get(WorkScopePermissionService, { strict: false }), 'resolve');
    try {
      for (const path of [...PATHS, SUMMARY]) expect((await get(actors.none, path)).status).toBe(200);
      expect([count.mock.calls.length, actuals.mock.calls.length, resolve.mock.calls.length]).toEqual([0, 0, 0]);
      expenseFlag.on(); // casuslar gerçekten ölçüyor
      for (const path of PATHS) expect((await get(actors.none, path)).status).toBe(403);
      expect([count.mock.calls.length, resolve.mock.calls.length]).toEqual([4, 2]);
    } finally {
      count.mockRestore();
      actuals.mockRestore();
      resolve.mockRestore();
    }
  });
});
