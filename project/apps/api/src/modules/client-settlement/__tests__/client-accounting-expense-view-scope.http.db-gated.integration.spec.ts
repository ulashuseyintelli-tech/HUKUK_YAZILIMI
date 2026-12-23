// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { buildScopeApp, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CASE_VIEW_ALL_KEY } from '../../case/case-view-scope';
import { cleanupRemainingWorld, createRemainingWorld, createWorldUser, D, RemainingWorld } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { ClientSettlementModule } from '../client-settlement.module';

/**
 * Y-40 — müvekkil cari okumaları (GET /clients/:id/accounting/{movements,summary,summary/by-currency}) masraf görünüm kapsamını
 * (OFFICE_EXPENSE_VIEW_SCOPE_ENABLED) dolanamaz: müvekkilin bütün masraflarını göremeyen kullanıcı 403 ve nedenini alır; eksik
 * toplam üretilmez. Bayrak kapalıyken ek sorgu ve değişiklik yoktur. Aktörler bütün dosyaları görür; tek fark masraf kapsamıdır.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Client accounting expense view scope requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const DENIED = {
  code: 'EXPENSE_VIEW_SCOPE_CLIENT_TOTAL',
  message: 'Bu müvekkilin tüm masraflarını görme yetkiniz olmadığı için müvekkil carisi gösterilemiyor',
};

describeDb('Y-40 — müvekkil carisinde masraf görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const caseFlag = scopeFlag();
  const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  let secondCaseId: string;
  const actors = {} as Record<'none' | 'denied' | 'granted' | 'linked' | 'viewer', string>;
  const http = scopeHttp(() => app);

  const grant = (subjectUserId: string, permissionKey: string, effect: 'ALLOW' | 'DENY') =>
    db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId, permissionKey, effect, scope: 'GLOBAL' } });
  const mk = async (key: string, expense: Array<'ALLOW' | 'DENY'> = []) => {
    const userId = await createWorldUser(db, w, key);
    const lawyer = await db.lawyer.create({ data: { tenantId: w.tenantId, userId, name: 'Synthetic', surname: key, lawyerRank: 'PARTNER' } });
    await grant(userId, CASE_VIEW_ALL_KEY, 'ALLOW');
    for (const effect of expense) await grant(userId, EXPENSE_VIEW_ALL_KEY, effect);
    return { userId, lawyerId: lawyer.id };
  };
  const base = () => `/clients/${w.clientId}/accounting`;
  const PATHS = ['movements', 'summary', 'summary/by-currency'] as const;
  const caseMovements = (caseId: string) => `movements?scope=case&caseId=${caseId}`;
  const get = (actor: string, path: string) => http.get(actor, `${base()}/${path}`);
  /** Okuma anı damgası dışındaki gövde. */
  const body = (res: { body: { data: Record<string, unknown> } }) => ({ ...res.body.data, asOf: undefined });
  const request = (caseId: string, createdById: string, over: Record<string, unknown> = {}) =>
    db.expenseRequest.create({
      data: { tenantId: w.tenantId, caseId, clientId: w.clientId, createdById, totalAmount: D(250), paidTotal: D(0), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED', ...over } as never,
    });
  const deniedBody = (res: { status: number; body: unknown }) => {
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject(DENIED);
    expect(JSON.stringify(res.body)).not.toMatch(/1000|250|F07P1/); // tutar, dosya ve kayıt bilgisi sızmaz
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule]);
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
    secondCaseId = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `F07P1-2-${w.suffix}`, clientId: w.clientId, currency: 'TRY' } })).id;
    await db.caseClient.create({ data: { caseId: secondCaseId, clientId: w.clientId, role: 'ALACAKLI' } });
    actors.none = (await mk('none')).userId;
    actors.denied = (await mk('denied', ['ALLOW', 'DENY'])).userId;
    actors.granted = (await mk('granted', ['ALLOW'])).userId;
    const linked = await mk('linked'); // yalnız ilk dosyaya bağlı
    actors.linked = linked.userId;
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: linked.lawyerId } });
  });
  afterEach(async () => {
    caseFlag.off();
    expenseFlag.off();
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
    expect(await db.tenant.count({ where: { id: { in: [w.tenantId, w.foreignTenantId] } } })).toBe(0);
  });

  it.each(['none', 'denied'] as const)('%s: müvekkilin masrafını göremeyen kullanıcı üç uçta da 403 ve nedeni alır; eksik toplam dönmez', async (key) => {
    for (const path of PATHS) expect((await get(actors[key], path)).status).toBe(200); // bayrak kapalı: bugünkü davranış
    for (const caseScope of [false, true]) {
      if (caseScope) caseFlag.on();
      expenseFlag.on();
      for (const path of [...PATHS, caseMovements(w.caseId), 'movements?group=CASE_CONTEXT']) deniedBody(await get(actors[key], path));
    }
  });

  it('masrafların bir bölümünü gören kullanıcı müvekkil toplamını alamaz; tek dosyanın hareketinde yalnız o dosyanın masrafı aranır', async () => {
    expenseFlag.on();
    for (const path of PATHS) expect((await get(actors.linked, path)).status).toBe(200); // tek masraf kendi dosyasında
    const hidden = await request(secondCaseId, w.adminId);
    for (const path of PATHS) deniedBody(await get(actors.linked, path));
    expect((await get(actors.linked, caseMovements(w.caseId))).status).toBe(200);
    deniedBody(await get(actors.linked, caseMovements(secondCaseId)));
    // İptal edilmiş talep de müvekkilin masrafıdır: ödenmişse hareketlerde görünür, bu yüzden kural durumdan bağımsızdır.
    await db.expenseRequest.update({ where: { id: hidden.id }, data: { status: 'CANCELLED' } });
    for (const path of PATHS) deniedBody(await get(actors.linked, path));
    // Onaylayanı boş olan ve başkasının oluşturduğu talep de gizli sayılır; kullanıcının kendi talebi sayılmaz.
    await db.expenseRequest.update({ where: { id: hidden.id }, data: { createdById: actors.linked } });
    for (const path of PATHS) expect((await get(actors.linked, path)).status).toBe(200);
  });

  it('bütün masrafları gören kullanıcı ve masrafı olmayan müvekkil bugünkü yanıtı aynen alır', async () => {
    await request(secondCaseId, w.adminId);
    const before = await Promise.all(PATHS.map((path) => get(actors.granted, path)));
    expenseFlag.on();
    const after = await Promise.all(PATHS.map((path) => get(actors.granted, path)));
    expect(after.map((r) => [r.status, body(r)])).toEqual(before.map((r) => [r.status, body(r)]));
    expect(after.map((r) => r.status)).toEqual([200, 200, 200]);

    await db.expenseRequest.deleteMany({ where: { tenantId: w.tenantId } });
    for (const path of PATHS) expect((await get(actors.none, path)).status).toBe(200);
  });

  it('başka büronun kullanıcısı ve var olmayan müvekkil masraf varlığını öğrenemez', async () => {
    expenseFlag.on();
    const missing = await http.get(actors.none, '/clients/var-olmayan/accounting/summary');
    const foreign = await http.get(w.foreignAdminId, `${base()}/summary`);
    expect(foreign.status).toBe(missing.status);
    expect(foreign.body.code).toBe(missing.body.code);
    expect(foreign.body.code).not.toBe(DENIED.code);
  });

  it('bayrak kapalıyken masraf kapsamı için ek sorgu yapılmaz', async () => {
    const count = jest.spyOn(db.expenseRequest, 'count');
    try {
      for (const path of PATHS) expect((await get(actors.none, path)).status).toBe(200);
      expect(count).not.toHaveBeenCalled();
    } finally {
      count.mockRestore();
    }
  });
});
