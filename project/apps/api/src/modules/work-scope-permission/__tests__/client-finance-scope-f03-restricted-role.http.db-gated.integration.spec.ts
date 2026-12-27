/**
 * Owner kararı 27.12.2026, soru 17 (B) — müvekkil bazında mali görme izni KISITLI kurulumda (gerçek AppModule + F03 veritabanı rolü).
 * Bütün okuma uçları aynı taramadan geçer; izin yazımı `F03_PENDING_DB_WRITE_RIGHTS` hakkıyla ve yalnız mali yetki sahibiyle çalışır.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld, FINANCE_KEY } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F03 müvekkil mali izin testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';
const lines = (found: Map<string, Set<string>>) => [...found].map(([route, what]) => `${route} → ${[...what].join(', ')}`);

dbDescribe('F03 kısıtlı profil — müvekkil mali görme izni', () => {
  jest.setTimeout(900_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, true);
  const saved = process.env[SWITCH];

  beforeAll(() => w.start());
  afterAll(async () => { process.env[SWITCH] = saved; await w.stop(); await db.$disconnect(); });
  beforeEach(() => { delete process.env[SWITCH]; });

  it('kural kapalıyken (yalnız test) tarama sızıntı bulur; açıkken izinsiz yönetici hiçbir uçta mali veri görmez', async () => {
    process.env[SWITCH] = 'off';
    const open = await w.sweep(w.admin);
    console.info(`Kısıtlı profil, kural kapalı: ${open.requests} istek, ${open.leaks.size} rota\n${lines(open.leaks).join('\n')}`);
    expect(open.leaks.size).toBeGreaterThan(5);
    delete process.env[SWITCH];
    expect(lines((await w.sweep(w.admin, /Masraf takibi/)).leaks)).toEqual([]);
  });

  it('R06d E1 — izin ekranının müvekkil listesi kısıtlı rolle okunur; yönetici olmayana kapalıdır', async () => {
    const LIST = '/office/view-all-permissions/clients';
    const list = await w.get(w.admin, `${LIST}?search=Birinci`);
    expect([list.status, list.body]).toEqual([200, { items: [{ clientId: w.a, clientName: 'Sentetik Birinci', identityMasked: null }], page: 1, hasMore: false }]);
    expect((await w.get(w.partner, LIST)).status).toBe(403);
  });

  it('mali yetki sahibi izni verir ve geri alır; yalnız o müvekkil açılır', async () => {
    await w.appoint(w.admin);
    const body = { personType: 'lawyer', personId: w.partner.lawyerId, key: FINANCE_KEY(w.a) };
    const given = await w.post(w.admin, '/office/view-all-permissions', { ...body, effect: 'ALLOW' });
    expect([given.status, given.body.code]).toEqual([201, undefined]);
    expect(lines((await w.sweep(w.partner)).leaks)).toEqual([]);
    const sees = async (caseId: string) => (await w.get(w.partner, `/expense-requests/case/${caseId}/summary`)).status;
    expect([await sees(w.ka), await sees(w.kb), await sees(w.kab)]).toEqual([200, 403, 403]);
    expect((await w.post(w.admin, '/office/view-all-permissions/revoke', body)).body.revoked).toBe(1);
    expect(await sees(w.ka)).toBe(403);
    const refused = await w.post(w.partner, '/office/view-all-permissions', { ...body, effect: 'ALLOW' });
    expect([refused.status, refused.body.code]).toEqual([403, 'WORK_SCOPE_ADMIN_REQUIRED']);
  });

  it('Y2 / Y4 — kısıtlı kurulumda da B kaydının varlığı okunmaz: dosya ekstre listesi ve ekstre kimliği aynı reddi verir', async () => {
    await w.revokeAll();
    await w.allow(w.partner, w.a);
    const read = async (path: string) => { const res = await w.get(w.partner, path); return [res.status, res.body.code]; };
    const denied = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];
    for (const status of ['', '?status=VOID', '?status=SUPERSEDED']) for (const caseId of [w.kb, w.kab]) {
      expect(await read(`/client-statements/case/${caseId}${status}`)).toEqual(denied);
    }
    for (const id of [w.ids.get('statement:KB')!, w.ids.get('clientStatement:KB')!, 'olmayan-kayit']) expect(await read(`/client-statements/${id}`)).toEqual(denied);
    expect((await read(`/client-statements/${w.ids.get('statement:KA')}`))[0]).toBe(200);
    // Yazım kapalıdır: kayıt olsun olmasın aynı ret, müvekkil izninden önce.
    const write = async (path: string, body: object) => { const res = await w.post(w.partner, path, body); return [res.status, res.body.code]; };
    for (const id of [w.ids.get('statement:KB')!, 'olmayan-kayit']) expect(await write(`/client-statements/${id}/void`, { note: 'Sentetik' })).toEqual([403, 'F03_READ_ONLY']);
    // Para birimi başına set tablosu bu rolde okunmaz; yanıt yine kayda bağlı değildir.
    expect(await read('/client-statement-sets/olmayan-kayit')).toEqual(await read(`/client-statement-sets/${w.ids.get('clientStatement:KB')}`));
  });
});
