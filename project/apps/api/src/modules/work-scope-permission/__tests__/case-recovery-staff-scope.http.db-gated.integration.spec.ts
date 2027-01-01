/**
 * Owner kararı S40 (A) — mali izni olmayan PERSONEL yalnız görevi için gerekli takip tutarını görür; tahsilat, kalan borç ve müvekkilin
 * mali hareketleri izne bağlıdır. Avukat kartı olmayan kişi ayrı ölçülür: dosyaya personel kartıyla bağlanır, yönetici ve ortaktan ayrı
 * kapılardan geçer. Ölçü soru 61 ile aynıdır: yanıt tahsilattan önce ve sonra harfi harfine aynı olmalıdır (`case-recovery-world.fixture.ts`).
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseRecoveryWorld, NOISE, RECOVERY_WORD } from './case-recovery-world.fixture';
import { Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Personel mali kapsam testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const DENIED = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];

dbDescribe('S40 — mali izni olmayan personel yalnız takip tutarını görür (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(900_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CaseRecoveryWorld(db, url!, false);
  /** `clerk` dosyada görevli; `wide` ayrıca bütün dosyaları görme izinli personel. İkisinin de mali izni yoktur. */
  let clerk: Person; let wide: Person;
  const changed: Record<string, string[]> = {};
  const answered: Record<string, number> = {};

  const staff = async (tckn: string): Promise<Person> => {
    const email = `personel-${randomUUID().slice(0, 8)}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: 'Personel', role: 'USER' } as never });
    const card = await db.staffMember.create({ data: { tenantId: w.tenantId, userId: user.id, firstName: 'Sentetik', lastName: 'Personel', staffType: 'MUHASEBE', tckn } as never });
    for (const { id } of [w.only, w.shared]) await db.caseStaff.create({ data: { caseId: id, staffMemberId: card.id, roleOnCase: 'YAZI_ISLERI', canEdit: true } });
    const token = w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role: 'USER', tokenVersion: user.tokenVersion });
    return { userId: user.id, lawyerId: card.id, token };
  };

  beforeAll(async () => {
    await w.start();
    clerk = await staff('50000000050');
    wide = await staff('60000000028');
    for (const permissionKey of ['office.cases.view_all', 'office.tasks.view_all']) await db.permissionGrant.create({
      data: { tenantId: w.tenantId, subjectUserId: wide.userId, permissionKey, scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: w.admin.userId },
    });
    for (const client of [w.a, w.b]) await w.allow(w.second, client);
    const people = { 'dosyada görevli personel': clerk, 'bütün dosyaları gören personel': wide };
    const urls = [w.only, w.shared].flatMap((target) => w.caseUrls(target, w.b));
    await w.drainOutbox();
    const before = new Map<string, Map<string, string>>();
    for (const [name, who] of Object.entries(people)) {
      await w.snapshot(who, urls); // ısınma: ilk çağrıda dolan önbellek fark sayılmasın
      before.set(name, await w.snapshot(who, urls));
    }
    await w.collect(w.second, w.only, { receipt: 21777.43, external: 11555.61 });
    await w.collect(w.second, w.shared, { receipt: 71777.43, external: 95555.61 }); // borçtan fazla: mahsup, fazla ödeme ve kapanan haciz
    await w.drainOutbox();
    for (const [name, who] of Object.entries(people)) {
      const after = await w.snapshot(who, urls);
      changed[name] = urls.filter(({ route, url: path }) => !NOISE.test(route) && before.get(name)!.get(path) !== after.get(path)).map(({ url: path }) => path);
      answered[name] = [...after.values()].filter((text) => text.startsWith('200')).length;
    }
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  it.each(['dosyada görevli personel', 'bütün dosyaları gören personel'])('%s: hiçbir okuma yanıtı tahsilatla değişmez', (name) => {
    expect(answered[name]).toBeGreaterThan(100); // ölçü boş değildir: uçların çoğu bu kişiye yanıt verir
    expect(changed[name]).toEqual([]);
  });

  it('dosya ayrıntısındaki avukatlar eklenme sırasıyla gelir, satırın veritabanındaki yeriyle değil', async () => {
    const order = async (): Promise<string[]> => JSON.parse([...(await w.snapshot(clerk, [{ route: '/api/cases/:id', url: `/cases/${w.only.id}` }])).values()][0].slice(4)).lawyers.map((row: { id: string }) => row.id);
    const [first, ...rest] = await order();
    const row = await db.caseLawyer.findUniqueOrThrow({ where: { id: first } });
    await db.caseLawyer.update({ where: { id: first }, data: { createdAt: new Date(row.createdAt.getTime() + 60_000) } });
    try { expect(await order()).toEqual([...rest, first]); } finally { await db.caseLawyer.update({ where: { id: first }, data: { createdAt: row.createdAt } }); }
  });

  it('takip tutarı görünür; tahsil edilen, risk puanı ve son tahsilat yerine gizlendiği yazar', async () => {
    for (const who of [clerk, wide]) {
      const row = (await w.get(who, '/cases')).body.data.find((item: { id: string }) => item.id === w.shared.id);
      expect([row.totalClaim, row.recoveryHidden, row.totalCollected, row.lastCollectionDate, row.riskScore]).toEqual([60000, true, null, null, null]);
      const detail = await w.get(who, `/cases/${w.shared.id}`);
      expect([detail.status, Number(detail.body.principalAmount), detail.body.recoveryHidden, detail.body.collections, detail.body.riskScore]).toEqual([200, 60000, true, null, null]);
      const item = (await w.get(who, `/claim-items/case/${w.shared.id}`)).body.data[0];
      expect([Number(item.demandedAmount), item.recoveryHidden, item.collectedAmount]).toEqual([60000, true, null]);
    }
  });

  it('tahsilat, kalan borç ve müvekkil mali hareketi uçları, tahsilat olsun olmasın aynı reddi verir', async () => {
    const empty = await w.rich('SBOS', [w.b], 'UNKNOWN');
    await db.caseStaff.create({ data: { caseId: empty.id, staffMemberId: clerk.lawyerId, roleOnCase: 'YAZI_ISLERI', canEdit: true } });
    for (const { id } of [empty, w.only, w.shared]) for (const who of [clerk, wide]) for (const path of [
      `/cases/${id}/collections`, `/cases/${id}/finance-summary`, `/cases/${id}/calculation-summary`, `/cases/${id}/debtor-balances`, `/cases/${id}/balance`,
      `/collections/case/${id}`, `/collections/cover/${id}`, `/interest-engine/case/${id}/balance`, `/summary-engine/case/${id}`, `/expense-requests/case/${id}/summary`,
    ]) {
      const res = await w.get(who, path);
      expect([path, res.status, res.body.code]).toEqual([path, ...DENIED]);
    }
  });

  it('kalan borç yazılan yazı üretilmez; ret tahsilat bulunup bulunmadığını söylemez', async () => {
    const files = [await w.rich('SYAZI', [w.b], 'UNKNOWN'), w.only, w.shared];
    await db.caseStaff.create({ data: { caseId: files[0].id, staffMemberId: clerk.lawyerId, roleOnCase: 'YAZI_ISLERI', canEdit: true } });
    const third = { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres' };
    for (const { id } of files) for (const [path, body] of [
      ['ihbarname-89-1', third],
      ['ihbarname-89-2', { ...third, firstIhbarnameDate: '2026-10-01' }],
      ['ihbarname-89-3', { ...third, firstIhbarnameDate: '2026-10-01', secondIhbarnameDate: '2026-10-20' }],
      ['seizure-notice', { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }],
      ['sale-request', { assetDetails: { items: ['Sentetik mal'], assetKind: 'DIGER' } }],
    ] as const) for (const who of [clerk, wide]) {
      const res = await w.post(who, `/documents/case/${id}/${path}`, body);
      expect([path, res.status, res.body.code]).toEqual([path, ...DENIED]);
    }
  });

  it('ölçü duyarlıdır: izin verilen personel aynı uçlarda tahsilatı görür, izin geri alınınca yine göremez', async () => {
    const path = `/cases/${w.only.id}/collections`;
    const grant = await w.allow(clerk, w.b);
    const seen = await w.get(clerk, path);
    expect([seen.status, seen.text.includes('21777.43'), seen.text.includes(RECOVERY_WORD)]).toEqual([200, true, true]);
    await db.permissionGrant.delete({ where: { id: grant.id } });
    const res = await w.get(clerk, path);
    expect([res.status, res.body.code]).toEqual(DENIED);
  });
});
