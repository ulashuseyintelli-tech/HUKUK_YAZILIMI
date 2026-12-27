/**
 * Owner kararı 27.12.2026, soru 51 (B) — altı hak ayrıdır: dosya görme, görev oluşturma, mali bilgi görme, ödeme oluşturma, ödeme onaylama,
 * yetki yönetimi. Aynı kişi aynı oturum jetonuyla bütün bileşimleri dener; yani hak değişikliğinin anında geçerli olduğu da ölçülür.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, FINANCE_KEY, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Hak matrisi testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

const RIGHTS = ['dosya görme', 'görev oluşturma', 'mali bilgi görme', 'ödeme oluşturma', 'ödeme onaylama', 'yetki yönetimi'] as const;
type Right = (typeof RIGHTS)[number];

dbDescribe('Soru 51 (B) — altı hak, 6x6 matris (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = { finance: process.env.OFFICE_CLIENT_FINANCE_SCOPE, cases: process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED };
  let x: Person;
  let target: Person;

  beforeAll(async () => {
    await w.start();
    x = await w.person('matris', 'USER', 'LAWYER', '40000000082');
    target = await w.person('hedef', 'USER', 'LAWYER', '50000000050');
    delete process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = 'true';
  });
  afterAll(async () => {
    for (const [key, value] of [['OFFICE_CLIENT_FINANCE_SCOPE', saved.finance], ['OFFICE_CASE_VIEW_SCOPE_ENABLED', saved.cases]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await w.stop();
    await db.$disconnect();
  });

  /** `x` tam olarak verilen hakları taşır; jetonu hiç yenilenmez. */
  const give = async (rights: readonly Right[]) => {
    const has = (right: Right) => rights.includes(right);
    await w.revokeAll();
    await w.appoint(w.admin);
    await db.user.update({ where: { id: x.userId }, data: { role: has('yetki yönetimi') ? 'ADMIN' : 'USER' } });
    await db.lawyer.update({ where: { id: x.lawyerId }, data: { lawyerRank: has('ödeme oluşturma') ? 'PARTNER' : 'LAWYER', canApproveOfficeActions: has('ödeme onaylama') } });
    const keys = [
      ...(has('dosya görme') ? ['office.cases.view_all'] : []), ...(has('görev oluşturma') ? ['office.case_tasks.create'] : []),
      ...(has('mali bilgi görme') ? [FINANCE_KEY(w.a)] : []), ...(has('ödeme onaylama') ? [SECOND_FINANCE_APPROVER_KEY] : []),
    ];
    await db.permissionGrant.createMany({ data: keys.map((permissionKey) => ({ tenantId: w.tenantId, subjectUserId: x.userId, permissionKey, scope: 'GLOBAL' as const, effect: 'ALLOW' as const, grantedByUserId: w.admin.userId })) });
    await db.officeApprovalRequest.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'PENDING_APPROVAL', approverUserId: null, decidedAt: null } });
  };

  const operations: Record<Right, () => PromiseLike<{ status: number }>> = {
    'dosya görme': () => w.get(x, `/cases/${w.ka}`),
    'görev oluşturma': () => w.post(x, '/tasks', { title: 'Matris görevi', caseId: w.ka }),
    'mali bilgi görme': () => w.get(x, `/collection-dispositions/case/${w.ka}/outstanding?caseClientId=${w.ids.get('caseClient:KA')}`),
    'ödeme oluşturma': () => w.post(x, '/client-payouts/request', { caseId: w.ka, caseClientId: w.ids.get('caseClient:KA'), amount: '777.43', currency: 'TRY', idempotencyKey: `matris-${randomUUID()}` }),
    'ödeme onaylama': () => w.post(x, `/office-approvals/${w.ids.get('approval:KA')}/approve`, {}),
    'yetki yönetimi': () => w.post(x, '/office/view-all-permissions', { personType: 'lawyer', personId: target.lawyerId, key: 'office.tasks.view_all', effect: 'ALLOW' }),
  };
  const state = async () => ({
    tasks: await db.task.count({ where: { tenantId: w.tenantId } }),
    payouts: await db.officeApprovalRequest.count({ where: { tenantId: w.tenantId, targetType: 'CLIENT_PAYOUT_REQUEST' } }),
    decided: await db.officeApprovalRequest.count({ where: { tenantId: w.tenantId, status: 'APPROVED' } }),
    granted: await db.permissionGrant.count({ where: { tenantId: w.tenantId, subjectUserId: target.userId } }),
  });

  it('altı hakkın hepsini taşıyan kişi altı işlemi de yapar (matris boşuna yeşil değildir)', async () => {
    await give(RIGHTS);
    for (const right of RIGHTS) expect([right, Math.floor((await operations[right]()).status / 100)]).toEqual([right, 2]);
  });

  it.each(RIGHTS)('yalnız "%s" hakkı öteki beş işlemin hiçbirini açmaz', async (own) => {
    await give([own]);
    const before = await state();
    for (const right of RIGHTS) {
      if (right === own) continue;
      const { status } = await operations[right]();
      // 400 yalnız görevdedir: görülemeyen dosya "dosya bulunamadı" yanıtını alır. Aynı gövde bütün haklarla 201 döner (ilk test).
      expect([right, [403, 404, ...(right === 'görev oluşturma' ? [400] : [])].includes(status) || status]).toEqual([right, true]);
    }
    expect(await state()).toEqual(before);
  });

  it.each(RIGHTS)('öteki beş hak birlikte bile "%s" hakkının yerini tutmaz', async (missing) => {
    await give(RIGHTS.filter((right) => right !== missing));
    const before = await state();
    const { status } = await operations[missing]();
    expect([403, 404, ...(missing === 'dosya görme' ? [] : [409])].includes(status) || status).toBe(true);
    expect(await state()).toEqual(before);
  });

  it('mali izin yönetimi genel yetki yönetiminden de ayrıdır: altı hakkın hepsi mali izin verdirmez, geri aldırmaz', async () => {
    await give(RIGHTS);
    for (const [path, extra] of [['', { effect: 'ALLOW' }], ['/revoke', {}]] as const) {
      const res = await w.post(x, `/office/view-all-permissions${path}`, { personType: 'lawyer', personId: x.lawyerId, key: FINANCE_KEY(w.b), ...extra });
      expect(res.status).toBe(403);
    }
  });

  it('ödeme talebi açamayan kişiye ekran nedeni gelir; açabilende alan yoktur', async () => {
    const read = async () => (await operations['mali bilgi görme']() as unknown as { body: { data: Record<string, unknown> } }).body.data;
    await give(['dosya görme', 'mali bilgi görme']);
    expect(await read()).toHaveProperty('payoutRequestDenied', 'Müvekkile ödeme talebini yalnız ortak ya da yönetici konumundaki avukat açar.');
    await give(['dosya görme', 'mali bilgi görme', 'ödeme oluşturma']);
    expect(await read()).not.toHaveProperty('payoutRequestDenied');
  });

  it('rol değişikliği ve hak iptali eski jetonla da anında geçerlidir', async () => {
    await give(RIGHTS);
    await db.user.update({ where: { id: x.userId }, data: { role: 'USER' } });
    expect((await operations['yetki yönetimi']()).status).toBe(403);
    await db.permissionGrant.updateMany({ where: { tenantId: w.tenantId, subjectUserId: x.userId }, data: { validUntil: new Date(Date.now() - 1000) } });
    for (const right of RIGHTS) expect([right, (await operations[right]()).status >= 400]).toEqual([right, true]);
  });
});
