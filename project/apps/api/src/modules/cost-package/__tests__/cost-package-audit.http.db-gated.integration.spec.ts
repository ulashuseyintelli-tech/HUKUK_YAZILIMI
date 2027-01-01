/**
 * Büroya özel masraf paketi tanımı denetim izi bırakır: kim, hangi paketi, hangi kalem ve tutarlarla tanımladı. Kayıt paketle aynı işlemde
 * yazılır; biri yazılamazsa öteki de kalmaz. Kimin tanımlayabileceği bu testin konusu değildir ve değişmemiştir.
 * Gerçek AppModule + HTTP + PostgreSQL; kayıtlar sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditService } from '../../audit/audit.service';
import { ClientFinanceWorld } from '../../work-scope-permission/__tests__/client-finance-world.fixture';
import { CostPackageService } from '../cost-package.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Masraf paketi denetim izi testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('masraf paketi tanımı denetim izi bırakır', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const body = (code: string) => ({ code, name: 'Sentetik paket', items: [{ itemCode: 'SENTETIK_A', label: 'Sentetik kalem', defaultAmount: 1234.56 }] });
  const trail = (entityId?: string) => db.auditLog.findMany({ where: { tenantId: w.tenantId, entityType: 'CostPackage', entityId }, orderBy: { createdAt: 'asc' } });

  beforeAll(() => w.start());
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await db.costPackage.deleteMany({ where: { tenantId: w.tenantId } }); await w.stop(); await db.$disconnect(); });

  it('oluşturma: kişi, paket, kalem ve tutar tek kayıtta durur', async () => {
    const made = await w.post(w.second, '/cost-packages', body('SENTETIK_IZ'));
    expect(made.status).toBe(201);
    expect(await trail(made.body.id)).toEqual([expect.objectContaining({
      action: 'COST_PACKAGE_CREATE', userId: w.second.userId,
      newValues: { code: 'SENTETIK_IZ', name: 'Sentetik paket', items: [{ itemCode: 'SENTETIK_A', label: 'Sentetik kalem', defaultAmount: '1234.56' }] },
    })]);
  });

  it('denetim kaydı yazılamazsa paket de oluşmaz', async () => {
    jest.spyOn(w.app.get(AuditService, { strict: false }), 'logInTransaction').mockRejectedValue(new Error('sentetik'));
    expect((await w.post(w.second, '/cost-packages', body('SENTETIK_YARIM'))).status).toBe(500);
    expect(await db.costPackage.count({ where: { tenantId: w.tenantId, code: 'SENTETIK_YARIM' } })).toBe(0);
  });

  it('bozuk gövde 400 ve nedeniyle reddedilir; paket ve denetim kaydı oluşmaz, geçerli paket yazılır', async () => {
    const valid = body('SENTETIK_BOZUK');
    const item = valid.items[0];
    const bodies: unknown[] = [
      {}, [], { ...valid, code: 5 }, { ...valid, code: undefined }, { ...valid, name: {} }, { ...valid, description: 5 },
      { ...valid, caseTypes: 'CHECK' }, { ...valid, caseTypes: [5] }, { ...valid, items: undefined }, { ...valid, items: 5 }, { ...valid, items: [null] },
      ...[{ itemCode: 5 }, { itemCode: undefined }, { label: null }, { defaultAmount: 'abc' }, { defaultAmount: undefined }, { defaultAmount: null }, { defaultAmount: 1e13 }, { isEditable: 'evet' }, { isRequired: 1 }, { calcRule: 'kural' }]
        .map((change) => ({ ...valid, items: [{ ...item, ...change }] })),
    ];
    const seen: unknown[] = [];
    for (const broken of bodies) {
      const res = await w.post(w.second, '/cost-packages', broken as object);
      seen.push([JSON.stringify(broken), res.status, /masraf paket/i.test(String(res.body.message))]);
    }
    expect(seen).toEqual(bodies.map((broken) => [JSON.stringify(broken), 400, true]));
    expect(await db.costPackage.count({ where: { tenantId: w.tenantId, OR: [{ code: 'SENTETIK_BOZUK' }, { name: 'Sentetik paket', code: '5' }] } })).toBe(0);
    const made = await w.post(w.second, '/cost-packages', { ...valid, code: 'SENTETIK_TAM', description: null, caseTypes: ['CHECK'], items: [{ ...item, defaultAmount: '7.43', isEditable: false, isRequired: null, calcRule: { type: 'per_unit', unitAmount: 7.43, multiplier: 'debtorCount' } }] });
    expect([made.status, made.body.items?.[0]]).toEqual([201, expect.objectContaining({ defaultAmount: '7.43', isEditable: false, isRequired: true })]);
  });

  it('güncelleme: yalnız değişen alanların eski ve yeni değeri yazılır', async () => {
    const made = await w.post(w.second, '/cost-packages', body('SENTETIK_GUNCEL'));
    await (w.app.get(CostPackageService, { strict: false }) as any).update(made.body.id, w.tenantId, { name: 'Yeni ad' }, w.second.userId);
    const [, updated, ...rest] = await trail(made.body.id);
    expect([rest, updated]).toEqual([[], expect.objectContaining({
      action: 'COST_PACKAGE_UPDATE', userId: w.second.userId, oldValues: { name: 'Sentetik paket' }, newValues: { name: 'Yeni ad' },
    })]);
  });
});
