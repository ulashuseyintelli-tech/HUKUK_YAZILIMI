/**
 * Owner mesajı 27.12.2026, 6. başlık — ortak dosya senaryolarının KISITLI kurulum karşılığı (gerçek AppModule + gerçek F03 veritabanı rolü,
 * mali izin kuralı açık). Bu kurulumda para yazımı herkese kapalıdır; yetki verme / alma ve okuma açıktır, bu yüzden yetki değişikliği,
 * ayrılan müvekkil, mükerrer ve yarıda kalan yetki işlemi burada da ölçülür. Tam kurulum: shared-case-authority-lifecycle.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import { RemainingMoneyWrites } from './remaining-money-writes.fixture';
import { FINANCE_KEY, permissionApi, Reply, Row, SharedCase } from './shared-case-authority.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F03 ortak dosya yetki testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
// Kısıtlı bayrak modül yüklenirken okunur; ürün modülleri burada DURAĞAN içe aktarılmaz, `w.start()` bayrağı kurduktan sonra yüklenir.
const SECOND_FINANCE_APPROVER_KEY = 'office.finance.second_approver';
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Ortak dosyada para işlemi ve yetki değişikliği — kısıtlı kurulum (gerçek AppModule + F03 rolü)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, true);
  const api = permissionApi(w);
  let c: SharedCase;

  const outcome = (res: Reply) => [res.status, res.body.code];
  const DENIED = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];
  const CLOSED = [403, 'F03_READ_ONLY'];
  const see = async (who: Person, ...clients: string[]) => { for (const id of clients) expect(outcome(await api.give(w.admin, who, FINANCE_KEY(id)))).toEqual([201, undefined]); };
  const hide = async (who: Person, id: string) => expect((await api.take(w.admin, who, FINANCE_KEY(id))).body.revoked).toBe(1);
  const outstanding = (who: Person, link: string) => w.get(who, `/collection-dispositions/case/${c.caseId}/outstanding?caseClientId=${link}`);

  beforeAll(() => w.start());
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin);
    c = await new SharedCase(w, db).open([w.admin, w.partner, w.second]);
  });
  afterEach(() => jest.restoreAllMocks());

  it('para yazımı: tam yetkili kişide de, izinsiz kişide de, var olmayan kayıtta da aynı kapalı yanıt; aynı anda gelen istekler dahil iz yok', async () => {
    await see(w.admin, c.a, c.b);
    await api.give(w.admin, w.second, SECOND_FINANCE_APPROVER_KEY);
    const before = await c.trace();
    const payout = c.payout(c.linkB, 100.11);
    const writes = Object.entries(c.writes('olmayan-onay', payout));
    const ghost = new SharedCase(w, db);
    Object.assign(ghost, { a: 'yok', b: 'yok', linkA: 'yok', linkB: 'yok', caseId: 'olmayan-dosya', expenseA: 'yok', expenseB: 'yok' });
    const bodies = new Set<string>();
    for (const who of [w.admin, w.partner]) {
      const replies: Array<[string, Reply]> = await Promise.all([
        ...[...writes, ...writes, ...Object.entries(ghost.writes('olmayan-onay', ghost.payout('yok', 1)))].map(async ([name, run]) => [name, await run(who)] as [string, Reply]),
        ...['/client-payouts/request', '/client-payouts'].map(async (path) => [path, await w.post(who, path, payout)] as [string, Reply]),
      ]);
      for (const [name, res] of replies) { expect([name, ...outcome(res)]).toEqual([name, ...CLOSED]); bodies.add(JSON.stringify(res.body)); }
    }
    expect(bodies.size).toBe(1);
    expect(await c.trace()).toEqual(before);
  });

  it('tahsilat, dağıtım, masraf ve öteki para yazımları: izinli kişide de, izni geri alınanda da, aynı anda izin değişirken de iz bırakmaz', async () => {
    const clients = await db.client.findMany({ where: { tenantId: w.tenantId }, select: { id: true } });
    for (const { id } of clients) await w.allow(w.admin, id);
    await see(w.second, c.a, c.b);
    const money = new RemainingMoneyWrites(w, db, c, w.admin);
    const runs = await Promise.all(Object.entries(money.all).map(async ([name, write]) => ({ name, run: await write.prepare() })));
    const before = await money.trace();
    const send = () => Promise.all(runs.map(async ({ name, run }) => { const res = await run(w.admin); return { name, status: res.status, code: res.body.code }; }));
    const allowed = await send();
    const [denied] = await Promise.all([send(), hide(w.admin, c.b), send()]);
    const after = await send();
    const closed = ['F03_READ_ONLY', 'F03_ROLE_DENIED']; // ikincisi: uç kapısı olmayan yazımı veritabanı rolü reddeder
    expect(allowed.filter(({ status, code }) => status !== 403 || !closed.includes(code))).toEqual([]);
    expect([...denied, ...after].filter(({ status, code }) => status !== 403 || ![...closed, 'CLIENT_FINANCE_SCOPE_DENIED'].includes(code))).toEqual([]);
    expect(await money.trace()).toEqual(before);
  });

  it('yetki iptali ve yeniden verme okumayı hemen kapatır ve açar; ortak dosyada iki izin de gerekir', async () => {
    await see(w.partner, c.a);
    expect(outcome(await outstanding(w.partner, c.linkA))).toEqual(DENIED);
    await see(w.partner, c.b);
    expect((await outstanding(w.partner, c.linkA)).status).toBe(200);
    const money = async () => (await Promise.all([c.linkA, c.linkB].map((link) => outstanding(w.partner, link)))).map((res) => Number(res.body.data.outstanding ?? res.body.data).toFixed(2));
    expect(await money()).toEqual(['5000.00', '777.43']);
    await hide(w.partner, c.b);
    for (const link of [c.linkA, c.linkB]) expect(outcome(await outstanding(w.partner, link))).toEqual(DENIED);
    expect(outcome(await w.get(w.partner, `/cases/${c.caseId}/balance`))).toEqual(DENIED);
    await see(w.partner, c.b);
    expect(await money()).toEqual(['5000.00', '777.43']);
  });

  it('rol değişikliği: yönetici yapılan kişi mali izin kazanmaz ve veremez; hesabı kapanan kişi eski jetonla okuyamaz', async () => {
    const user = (data: object) => db.user.update({ where: { id: w.partner.userId }, data });
    try {
      await user({ role: 'ADMIN' });
      expect(outcome(await outstanding(w.partner, c.linkB))).toEqual(DENIED);
      expect(outcome(await api.give(w.partner, w.partner, FINANCE_KEY(c.b)))).toEqual([403, 'CLIENT_FINANCE_MANAGER_REQUIRED']);
      await user({ role: 'USER' });
      await see(w.partner, c.a, c.b);
      expect((await outstanding(w.partner, c.linkB)).status).toBe(200);
      await user({ isActive: false });
      expect((await outstanding(w.partner, c.linkB)).status).toBe(401);
    } finally { await user({ role: 'USER', isActive: true }); }
  });

  it('ayrılan müvekkil: yalnız A izni olana dosya açılmaz; B parası arkada değişse de yanıtları değişmez; ayrılanın izni geri alınır', async () => {
    await see(w.partner, c.a, c.b);
    await db.caseClient.delete({ where: { id: c.linkB } });
    await hide(w.partner, c.b);
    const answers = async () => {
      const out: Row[] = [];
      for (const path of [
        `/cases/${c.caseId}/balance`, `/cases/${c.caseId}/balance/ledger`, `/cases/${c.caseId}/balance/ownership?clientId=${c.a}`,
        `/collection-dispositions/case/${c.caseId}/outstanding?caseClientId=${c.linkA}`, `/expense-requests/case/${c.caseId}/summary`,
        `/client-statements/case/${c.caseId}`, `/clients/${c.a}/accounting/summary?currency=TRY`, `/clients/${c.b}/accounting/summary?currency=TRY`, `/cases/${c.caseId}`,
      ]) { const { status, body } = await w.get(w.partner, path); out.push({ path, status, body }); }
      return out;
    };
    const before = await answers();
    expect(before[0].status).toBe(403);
    expect(before[before.length - 1].status).toBe(200);
    expect(JSON.stringify(before)).not.toMatch(/777[.,]43|666[.,]31|555[.,]27|2443[.,]81/);
    await db.expenseRequest.update({ where: { id: c.expenseB }, data: { paidTotal: 222.23, status: 'PARTIAL' } });
    expect(await answers()).toEqual(before);
  });

  it('eşzamanlı ve mükerrer yetki: altı eş verme tek satır; verme / alma / ret yarışında en çok bir etkin satır kalır ve erişim ona uyar', async () => {
    const key = FINANCE_KEY(c.b);
    await see(w.partner, c.a);
    expect((await Promise.all(Array.from({ length: 6 }, () => api.give(w.admin, w.partner, key)))).map((res) => res.status)).toEqual(Array(6).fill(201));
    expect(await api.active(db, w.partner, key)).toEqual(['ALLOW']);
    for (let round = 0; round < 3; round += 1) {
      const race = await Promise.all([api.give(w.admin, w.partner, key), api.take(w.admin, w.partner, key), api.give(w.admin, w.partner, key, { effect: 'DENY' }), api.take(w.admin, w.partner, key)]);
      expect(race.map((res) => res.status)).toEqual([201, 201, 201, 201]);
      const left = await api.active(db, w.partner, key);
      expect(left.length).toBeLessThanOrEqual(1);
      expect((await outstanding(w.partner, c.linkB)).status).toBe(left[0] === 'ALLOW' ? 200 : 403);
    }
  });

  it('yarıda kalan yetki işlemi: denetim kaydı yazılamazsa verme de geri alma da olmamış sayılır; yinelenince bir kez işler', async () => {
    const { AuditService } = await import('../../audit/audit.service');
    const key = FINANCE_KEY(c.b);
    await see(w.partner, c.a);
    const rows = () => db.permissionGrant.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } });
    for (const [act, held, after] of [['give', [], ['ALLOW']], ['take', ['ALLOW'], []]] as const) {
      const before = await rows();
      const broken = jest.spyOn(AuditService.prototype, 'logInTransaction').mockRejectedValueOnce(new Error('sentetik denetim arızası'));
      expect((await api[act](w.admin, w.partner, key)).status).toBe(500);
      expect(broken).toHaveBeenCalledTimes(1);
      broken.mockRestore();
      expect(await rows()).toEqual(before);
      expect(await api.active(db, w.partner, key)).toEqual(held);
      expect((await api[act](w.admin, w.partner, key)).status).toBe(201);
      expect(await api.active(db, w.partner, key)).toEqual(after);
    }
  });
});
