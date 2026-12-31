/**
 * Owner kararı 27.12.2026, soru 17 (B) ve 48 (B) — müvekkil bazında mali görme izni, uygulamanın BÜTÜN okuma uçlarında.
 * Düzenek ve ölçü: `client-finance-world.fixture.ts`. Tarama rota listesini çalışan uygulamadan okur; elle liste tutulmaz.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { A_WORD, ClientFinanceWorld, FINANCE_KEY, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Müvekkil mali izin testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
// Bilerek 503 dönen uçlar: sınama ucu, büro ayrımı olmadığı için kapalı üç kayıt geçmişi ve hız sınırı deposu yokken kapanan herkese açık form.
const CLOSED_503 = ['/api/__test__/force-503', '/api/esign/history', '/api/esign/stats', '/api/public/intake/:token', '/api/uyap/history'];
const lines = (found: Map<string, Set<string>>) => [...found].map(([route, what]) => `${route} → ${[...what].join(', ')}`);

dbDescribe('Soru 17 / 48 — müvekkil mali görme izni (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(900_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);

  beforeAll(async () => { await w.start(); await w.seedLateFinanceRecords(); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(() => w.revokeAll());

  it('ölçü duyarlıdır: iki müvekkile de izinli kişide aynı tarama B nin mali verisini bulur', async () => {
    for (const client of [w.a, w.b]) await w.allow(w.admin, client);
    const { leaks, requests } = await w.sweep(w.admin);
    console.info(`Tam izinli: ${requests} istek, ${leaks.size} rota B'nin mali verisini gösterdi\n${lines(leaks).join('\n')}`);
    expect(leaks.size).toBeGreaterThan(30);
  });

  it('izni olmayan yönetici hiçbir okuma ucunda mali veri görmez', async () => {
    const { leaks, binary, failed, requests } = await w.sweep(w.admin, /Masraf takibi/);
    console.info(`İzinsiz yönetici: ${requests} istek; ikili yanıt: ${[...binary].join(', ')}; 5xx: ${JSON.stringify([...failed], null, 1)}`);
    expect(lines(leaks)).toEqual([]);
    // 599 bu düzeneğin zaman aşımı işaretidir, sunucunun yanıtı değildir.
    expect([...failed].filter(([route, answer]) => !answer.startsWith('599') && !(CLOSED_503.includes(route) && answer.startsWith('503')))).toEqual([]);
    // Boş liste "kayıt yok" gibi okunurdu: kayıt olsun olmasın aynı ret döner.
    for (const path of [`/expense-requests/by-case/${w.kb}`, `/expense-requests/client/${w.b}/requests`]) {
      const refused = await w.get(w.admin, path);
      expect([refused.status, refused.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    }
    // Soru 61 (A), 27.12.2026: borçludan tahsilat da müvekkil mali izni ister; liste artık gizli dağıtımla değil, izin reddiyle döner.
    const collections = await w.get(w.admin, `/cases/${w.kab}/collections`);
    expect([collections.status, collections.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
  });

  it('yalnız A izinli ortak: B, dosya toplamı ve fark hiçbir uçta yok; A görünür', async () => {
    await w.allow(w.partner, w.a);
    const { leaks } = await w.sweep(w.partner);
    expect(lines(leaks)).toEqual([]);
    const own = await w.get(w.partner, `/expense-requests/by-case/${w.ka}`);
    expect([own.status, own.text.includes('7100'), own.text.includes(A_WORD)]).toEqual([200, true, true]);
    expect((await w.get(w.partner, `/cases/${w.ka}/balance`)).body.balance).toBe('3300');
    const shared = await w.get(w.partner, `/cases/${w.kab}/balance`);
    expect([shared.body.balance ?? null, JSON.stringify(shared.body).includes('görme izniniz')]).toEqual([null, true]);
  });

  const grant = (who: Person, card: Person, clientId: string, effect: 'ALLOW' | 'DENY' = 'ALLOW', extra: object = {}) =>
    w.post(who, '/office/view-all-permissions', { personType: 'lawyer', personId: card.lawyerId, key: FINANCE_KEY(clientId), effect, reason: 'Sentetik gerekçe', ...extra });
  const revoke = (card: Person, clientId: string) =>
    w.post(w.admin, '/office/view-all-permissions/revoke', { personType: 'lawyer', personId: card.lawyerId, key: FINANCE_KEY(clientId), reason: 'Sentetik geri alma' });
  const sees = async (who: Person, caseId: string) => (await w.get(who, `/expense-requests/case/${caseId}/summary`)).status === 200;

  it('S17: müvekkil mali izni gerekçesiz verilemez ve geri alınamaz; izin olduğu gibi kalır', async () => {
    await w.appoint(w.admin);
    const refused = [400, 'FINANCE_AUTHORITY_REASON_REQUIRED'];
    const card = { personType: 'lawyer', personId: w.partner.lawyerId, key: FINANCE_KEY(w.a) };
    for (const reason of [undefined, null, '', '   ']) {
      const res = await grant(w.admin, w.partner, w.a, 'ALLOW', { reason });
      expect([res.status, res.body.code]).toEqual(refused);
    }
    expect(await sees(w.partner, w.ka)).toBe(false);
    expect((await grant(w.admin, w.partner, w.a)).status).toBe(201);
    const res = await w.post(w.admin, '/office/view-all-permissions/revoke', card);
    expect([res.status, res.body.code]).toEqual(refused);
    expect(await sees(w.partner, w.ka)).toBe(true);
  });

  it('izni yalnız mali yetki sahibi verir ve geri alır; müvekkil müvekkil işler, açık ret üstündür, süre dolunca kapanır, denetim izi kalır', async () => {
    await w.appoint(w.admin);
    expect(await sees(w.partner, w.ka)).toBe(false);
    const own = await grant(w.partner, w.partner, w.a);
    expect([own.status, own.body.code]).toEqual([403, 'WORK_SCOPE_ADMIN_REQUIRED']);
    const audits = () => db.auditLog.count({ where: { tenantId: w.tenantId, userId: w.admin.userId, entityType: 'PERMISSION_GRANT' } });
    const before = await audits();
    expect((await grant(w.admin, w.partner, w.a, 'ALLOW', { reason: 'Sentetik neden' })).status).toBe(201);
    expect([await sees(w.partner, w.ka), await sees(w.partner, w.kb), await sees(w.partner, w.kab), await sees(w.admin, w.ka)]).toEqual([true, false, false, false]);
    // R06d E4: aynı adlı müvekkiller karışmasın; tam numara dönmez.
    await db.client.update({ where: { id: w.a }, data: { tckn: '10000000146' } });
    const state = await w.get(w.admin, `/office/view-all-permissions?personType=lawyer&personId=${w.partner.lawyerId}`);
    expect(state.body.clientFinance).toEqual([{ clientId: w.a, clientName: 'Sentetik Birinci', identityMasked: '100****46', effect: 'ALLOW', validUntil: null }]);
    expect(state.text).not.toContain('10000000146');
    await db.client.update({ where: { id: w.a }, data: { tckn: null } });
    expect((await grant(w.admin, w.partner, w.b)).status).toBe(201);
    expect([await sees(w.partner, w.kb), await sees(w.partner, w.kab)]).toEqual([true, true]);
    expect((await grant(w.admin, w.partner, w.b, 'DENY')).status).toBe(201);
    expect([await sees(w.partner, w.kb), await sees(w.partner, w.kab)]).toEqual([false, false]);
    expect((await revoke(w.partner, w.a)).body.revoked).toBe(1);
    expect(await sees(w.partner, w.ka)).toBe(false);
    expect(await audits()).toBe(before + 4);
    await w.revokeAll();
    await w.allow(w.partner, w.a);
    await db.permissionGrant.updateMany({ where: { tenantId: w.tenantId }, data: { validUntil: new Date(Date.now() - 1000) } });
    expect(await sees(w.partner, w.ka)).toBe(false);
  });

  // R06d E1: hiçbir dosyada görevi olmayan yönetici GET /clients'ta müvekkil göremez; izin veremezse 17-B kurulamaz.
  it('izin ekranının müvekkil listesi: yalnız yönetici, yalnız kendi bürosu, yalnız ad ve maskeli numara; aranır ve sayfalanır', async () => {
    const LIST = '/office/view-all-permissions/clients';
    const other = `${w.tenantId}-diger`;
    const person = (tenantId: string, lastName: string, extra: object = {}) => ({ tenantId, type: 'INDIVIDUAL' as const, firstName: 'Sentetik', lastName, displayName: `Sentetik ${lastName}`, ...extra });
    await db.tenant.create({ data: { id: other, slug: other, name: 'Sentetik diğer büro' } });
    try {
      await db.client.createMany({ data: [
        person(other, 'Yabanci'),
        person(w.tenantId, 'Dosyasiz', { tckn: '10000000146', phone: '05550000000', email: 'sentetik@example.test', notes: 'Sentetik gizli not', isActive: false }),
      ] });
      const all = await w.get(w.admin, LIST);
      expect([all.status, all.body.page, all.body.hasMore]).toEqual([200, 1, false]);
      expect(all.body.items.map((row: { clientName: string }) => row.clientName)).toEqual(['Sentetik Birinci', 'Sentetik Dosyasiz', 'Sentetik Ikinci']);
      expect(all.body.items[1]).toEqual({ clientId: expect.any(String), clientName: 'Sentetik Dosyasiz', identityMasked: '100****46' });
      expect(all.body.items[0]).toEqual({ clientId: w.a, clientName: 'Sentetik Birinci', identityMasked: null });

      const names = async (query: string) => (await w.get(w.admin, `${LIST}?search=${encodeURIComponent(query)}`)).body.items.map((row: { clientId: string }) => row.clientId);
      expect(await names('  birinci   sentetik ')).toEqual([w.a]);
      // Numara ile arama yoktur: parça parça sorularak maskeli numara çözülemesin.
      expect(await names('10000000146')).toEqual([]);
      expect(await names('Yabanci')).toEqual([]);

      const refused = await w.get(w.partner, LIST);
      expect([refused.status, refused.body.code, refused.body.items]).toEqual([403, 'WORK_SCOPE_ADMIN_REQUIRED', undefined]);
      for (const bad of ['page=0', 'page=x', 'page=1&page=2', 'search=a&search=b', `search=${'a'.repeat(101)}`]) expect((await w.get(w.admin, `${LIST}?${bad}`)).status).toBe(400);

      await db.client.createMany({ data: Array.from({ length: 50 }, () => person(w.tenantId, 'Ayni')) });
      const pages = [await w.get(w.admin, `${LIST}?page=1`), await w.get(w.admin, `${LIST}?page=2`)];
      expect(pages.map(({ body }) => [body.items.length, body.hasMore])).toEqual([[50, true], [3, false]]);
      expect(new Set(pages.flatMap(({ body }) => body.items.map((row: { clientId: string }) => row.clientId))).size).toBe(53);
      // GET /clients görevli kapsamı değişmedi: görevi olmayan yönetici orada bu müvekkilleri görmez.
      expect((await w.get(w.admin, '/clients')).text).not.toContain('Dosyasiz');
    } finally {
      await db.client.deleteMany({ where: { OR: [{ tenantId: other }, { tenantId: w.tenantId, lastName: { in: ['Dosyasiz', 'Ayni'] } }] } });
      await db.tenant.delete({ where: { id: other } });
    }
  });

  it('başka büronun ya da olmayan müvekkil için izin yazılmaz', async () => {
    await w.appoint(w.admin);
    for (const id of ['olmayan-muvekkil', w.ka]) {
      const refused = await grant(w.admin, w.partner, id);
      expect([refused.status, refused.body.message]).toEqual([404, 'Müvekkil bulunamadı']);
    }
    expect(await db.permissionGrant.count({ where: { tenantId: w.tenantId, permissionKey: { startsWith: FINANCE_KEY('') } } })).toBe(0);
  });

  it('mali yazım izinsiz müvekkile işlemez; ret iletisi tutar ve müvekkil adı taşımaz', async () => {
    await w.allow(w.partner, w.a);
    const ledger = () => db.balanceLedger.count({ where: { tenantId: w.tenantId } });
    const before = await ledger();
    const credit = (caseId: string) => w.post(w.partner, `/cases/${caseId}/balance/credit`, { amount: 50, currency: 'TRY', source: 'manual', description: 'Sentetik avans' }).set('Idempotency-Key', `avans-${caseId}`);
    for (const caseId of [w.kb, w.kab]) {
      const refused = await credit(caseId);
      expect([refused.status, refused.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
      expect([w.leak('', refused.text), refused.text.includes('Ikinci')]).toEqual([null, false]);
    }
    expect(await ledger()).toBe(before);
    expect((await credit(w.ka)).status).toBe(201);
    expect(await ledger()).toBe(before + 1);
  });

  it('kayıttan çözülen uç: kısmi izinli kişi olmayan kayıtla B kaydını ayırt edemez; bütün müvekkillere izinliye olmayan kayıtta "izniniz yok" denmez', async () => {
    await w.allow(w.admin, w.a);
    const offset = (id: string) => w.get(w.admin, `/client-offsets/${id}/detail`);
    const [other, missing] = [await offset(w.secretIds.get('offset:KB')!), await offset('olmayan-kayit')];
    expect([missing.status, missing.body]).toEqual([other.status, other.body]);
    expect(missing.status).toBe(403);
    await w.allow(w.admin, w.b);
    expect([(await offset('olmayan-kayit')).status, (await offset(w.secretIds.get('offset:KB')!)).status]).toEqual([404, 200]);
  });

  it('dosya silme reddi izinsiz müvekkilin dekont sayısını söylemez; izinli kişiye adet yazılır', async () => {
    const id = (await db.case.create({ data: { tenantId: w.tenantId, fileNumber: `KD-${w.suffix}`, type: 'GENERAL_EXECUTION', clientId: w.a, createdById: w.admin.userId } as never })).id;
    await db.caseClient.createMany({ data: [{ caseId: id, clientId: w.a, role: 'ALACAKLI' }, { caseId: id, clientId: w.b, role: 'ORTAK_ALACAKLI' }] });
    await db.caseDocument.createMany({ data: [1, 2].map((n) => ({ caseId: id, documentType: 'OTHER' as const, title: `Dekont ${n}`, metadata: { kind: 'OFFICE_RECEIPT', clientId: w.b, uploadedById: w.admin.userId } })) });
    await db.caseDocument.create({ data: { caseId: id, documentType: 'OTHER', title: 'Sentetik dilekçe' } });
    await w.allow(w.admin, w.a);
    const remove = () => request(w.server).delete(`/api/cases/${id}`).set('Authorization', `Bearer ${w.admin.token}`);
    const hidden = await remove();
    expect([hidden.status, hidden.body.code, hidden.body.message.includes('belge')]).toEqual([403, 'PERMANENT_DELETE_FINANCE_SCOPE_DENIED', false]); // soru 68 (B)
    await w.allow(w.admin, w.b);
    expect((await remove()).body.message).toContain('3 belge');
  });

  it('onay: izni olan onaycı yoksa talep bekler ve nedeni söylenir; izinsiz kişi görmez, karar veremez; izin verilince karara açılır', async () => {
    await w.appoint(w.admin, w.partner); // soru 51 (B): onayı yalnız mali yetki sahibi ya da ikinci mali yetkili verir
    const approval = (tag: string) => w.ids.get(`approval:${tag}`)!;
    // Talebi açan kendi talebini görür: neden ve çözüm yazılı, tutar yok.
    const mine = await w.get(w.second, `/office-approvals/${approval('KB')}`);
    expect([mine.status, mine.body.data.blockedReason, /1500[.,]37/.test(mine.text)]).toEqual([200, 'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS', false]);
    expect(mine.text).toContain('görme izniniz');
    await w.allow(w.partner, w.a);
    const decide = (tag: string) => w.post(w.partner, `/office-approvals/${approval(tag)}/approve`, {});
    expect((await w.get(w.partner, `/office-approvals/${approval('KB')}`)).status).toBe(404);
    expect([(await decide('KB')).status, (await decide('KAB-B')).status]).toEqual([404, 404]);
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approval('KB') } })).status).toBe('PENDING_APPROVAL');
    const inbox = await w.get(w.partner, '/office-approvals/inbox');
    expect([inbox.text.includes(approval('KA')), inbox.text.includes(approval('KB'))]).toEqual([true, false]);
    await w.allow(w.partner, w.b);
    const open = await w.get(w.partner, `/office-approvals/${approval('KB')}`);
    expect([open.status, /1500[.,]37/.test(open.text), open.body.data.blockedReason ?? null]).toEqual([200, true, null]);
    expect((await decide('KB')).status).toBe(201);
  });

  it('48-B: hiç masraf talebi yok, yalnız elle avans var: mali izin yetmez, masraf görme izni de aranır; onay da veremez', async () => {
    process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED = 'true';
    try {
      await w.appoint(w.admin, w.partner); // ret, ikinci mali yetkili eksikliğinden değil görme izninden gelsin
      const { caseId, approvalId } = await w.advanceOnlyCase();
      await w.allow(w.partner, w.a);
      const balance = async () => { const { body } = await w.get(w.partner, `/cases/${caseId}/balance`); return body.balance ?? null; };
      const decide = () => w.post(w.partner, `/office-approvals/${approvalId}/approve`, {});
      expect(await balance()).toBeNull();
      expect((await w.get(w.partner, `/cases/${caseId}/balance/ledger`)).text).not.toMatch(/812[.,]43/);
      const refused = await decide();
      expect([refused.status, /812[.,]43/.test(refused.text)]).toEqual([403, false]);
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })).status).toBe('PENDING_APPROVAL');
      await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: w.partner.userId, permissionKey: 'office.expenses.view_all', scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: w.admin.userId } });
      expect(await balance()).toBe('812.43');
      expect((await w.get(w.partner, `/cases/${caseId}/balance/ledger`)).text).toMatch(/812[.,]43/); // olumlu kontrol: izin gelince arama tutarı bulur
      // Tersi: masraf görme izni var, müvekkil mali izni yok.
      await db.permissionGrant.deleteMany({ where: { tenantId: w.tenantId, permissionKey: FINANCE_KEY(w.a) } });
      expect(await balance()).toBeNull();
      expect((await decide()).status).toBe(404);
    } finally {
      delete process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED;
    }
  });
});
