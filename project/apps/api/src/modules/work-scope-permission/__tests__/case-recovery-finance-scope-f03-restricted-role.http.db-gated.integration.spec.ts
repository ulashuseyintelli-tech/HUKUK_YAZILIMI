/**
 * Owner kararı 27.12.2026, soru 61 (A) — tahsilatın müvekkil mali iznine bağlanması KISITLI kurulumda (gerçek AppModule + F03 veritabanı
 * rolü). Ölçü tam kurulumdakiyle aynıdır: izinsiz kişinin bütün okuma yanıtları tahsilat satırlarından önce ve sonra aynıdır.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseRecoveryWorld, NOISE, RECOVERY_WORD } from './case-recovery-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F03 tahsilat görme izni testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';

dbDescribe('F03 kısıtlı profil — tahsilat müvekkil mali iznine bağlıdır', () => {
  jest.setTimeout(900_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CaseRecoveryWorld(db, url!, true);
  const saved = process.env[SWITCH];
  let changed: string[] = [];
  let seenByPermitted = 0;

  beforeAll(async () => {
    delete process.env[SWITCH];
    await w.start();
    for (const client of [w.a, w.b]) await w.allow(w.second, client);
    const urls = w.caseUrls(w.shared, w.b);
    await w.snapshot(w.admin, urls); // ısınma
    const before = await w.snapshot(w.admin, urls);
    await w.writeRows(w.shared, 71777.43);
    const after = await w.snapshot(w.admin, urls);
    changed = urls.filter(({ route, url: path }) => !NOISE.test(route) && before.get(path) !== after.get(path)).map(({ url: path }) => path);
    seenByPermitted = [...(await w.snapshot(w.second, urls)).values()].filter((body) => body.includes(RECOVERY_WORD) || body.includes('71777.43')).length;
  });
  afterAll(async () => { process.env[SWITCH] = saved; await w.stop(); await db.$disconnect(); });

  it('ölçü duyarlıdır: izinli kişi tahsilatı kısıtlı rolle de okur', async () => {
    const res = await w.get(w.second, `/cases/${w.shared.id}/collections`);
    expect([res.status, res.text.includes('71777.43')]).toEqual([200, true]);
    expect(seenByPermitted).toBeGreaterThan(3);
  });

  it('izinsiz yöneticinin hiçbir okuma yanıtı tahsilatla değişmez', () => expect(changed).toEqual([]));

  it('izinsiz kişi neden okur, sıfır okumaz', async () => {
    const refused = await w.get(w.admin, `/cases/${w.shared.id}/finance-summary`);
    expect([refused.status, refused.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    const row = (await w.get(w.admin, '/cases')).body.data.find((item: { id: string }) => item.id === w.shared.id);
    expect([row.recoveryHidden, row.totalCollected, row.lastCollectionDate]).toEqual([true, null, null]);
  });

  it('kısıtlı kurulumun yazma kapısı değişmez: tahsilat kimseye yazdırılmaz ve ret tahsilat olup olmadığını söylemez', async () => {
    const write = async (who: typeof w.admin, caseId: string) => {
      const res = await request(w.server).post(`/api/cases/${caseId}/collections`).set('Authorization', `Bearer ${who.token}`)
        .send({ idempotencyKey: `x-${caseId}`, amount: 33333.21, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-12' });
      return [res.status, res.body.code];
    };
    for (const who of [w.admin, w.second]) {
      const refused = await write(who, w.shared.id);
      expect(refused[0]).toBe(403);
      expect(await write(who, w.only.id)).toEqual(refused);
    }
    expect(await db.collection.count({ where: { tenantId: w.tenantId, amount: 33333.21 } })).toBe(0);
  });
});
