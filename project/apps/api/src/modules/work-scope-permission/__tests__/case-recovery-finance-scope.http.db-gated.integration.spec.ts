/**
 * Owner kararı 27.12.2026, soru 61 (A) — borçludan tahsilat, kalan borç, mahsup, borç bakiyesi, kapak hesabı, fazla ödeme ve bunlardan
 * hesaplanabilen her toplam müvekkil mali iznine bağlıdır.
 * Ölçü "tutar göründü mü" değil "yanıt DEĞİŞTİ Mİ"dir: izinsiz kişinin bütün okuma yanıtları tahsilattan önce ve sonra aynıdır.
 * Rota listesi çalışan uygulamadan okunur: yeni uç kendiliğinden ölçülür. Düzenek: `case-recovery-world.fixture.ts`.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { sentetikOranSatirlari } from '../../../../test/sentetik-oran-satirlari';
import { CaseRecoveryWorld, NOISE, RECOVERY_WORD, RecoveryCase } from './case-recovery-world.fixture';
import { Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Tahsilat görme izni testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const DENIED = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];

dbDescribe('Soru 61 — borçludan tahsilat müvekkil mali iznine bağlıdır (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(900_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CaseRecoveryWorld(db, url!, false);
  /** Tahsilattan önce / sonra farklı yanıt veren adresler. */
  const changed: Record<string, string[]> = {};
  const outside: Record<string, string[]> = {};
  /** Arka plan işinin yürüttüğü tahsilat olayı sayısı. */
  let handled = 0;

  beforeAll(async () => {
    await w.start();
    // Yönetici: hiçbir izin yok. Ortak: yalnız A. İkinci: ikisi de.
    await w.allow(w.partner, w.a);
    for (const client of [w.a, w.b]) await w.allow(w.second, client);
    const look = {
      'izinsiz yönetici': { who: w.admin, urls: [w.only, w.shared, w.own].flatMap((target) => w.caseUrls(target, target === w.own ? w.a : w.b)) },
      'yalnız A izinli ortak': { who: w.partner, urls: [w.only, w.shared].flatMap((target) => w.caseUrls(target, w.b)) },
    };
    await w.drainOutbox();
    const before = new Map<string, Map<string, string>>();
    for (const [name, { who, urls }] of Object.entries(look)) {
      await w.snapshot(who, urls); // ısınma: ilk çağrıda dolan önbellek fark sayılmasın
      before.set(name, await w.snapshot(who, urls));
    }
    await w.collect(w.second, w.only, { receipt: 21777.43, external: 11555.61 });
    await w.collect(w.second, w.shared, { receipt: 71777.43, external: 95555.61 }); // borçtan fazla: fazla ödeme ve kapanan haciz
    await w.collect(w.second, w.own, { receipt: 3777, external: 4555 });
    handled = (await w.drainOutbox()).filter((result) => result.success).length;
    for (const [name, { who, urls }] of Object.entries(look)) {
      const after = await w.snapshot(who, urls);
      const diff = urls.filter(({ route, url: path }) => !NOISE.test(route) && before.get(name)!.get(path) !== after.get(path));
      // Yalnız A izinli kişi A'nın dosyasının tahsilatını büro toplamlarında görür: süzgeçsiz listeler ayrıca ölçülür.
      // Tanınmayan süzgeci yok sayan uç (yanıtı süzgeçsizle aynı) da süzgeçsiz listedir.
      const own = (path: string) => who === w.partner && ((!path.includes(w.only.id) && !path.includes(w.shared.id))
        || (path.includes('?') && after.get(path) === after.get(path.split('?')[0])));
      changed[name] = diff.filter(({ url: path }) => !own(path)).map(({ url: path }) => path);
      outside[name] = diff.filter(({ url: path }) => own(path)).map(({ url: path }) => `${path} ${after.get(path)}`);
    }
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const both = async () => { await w.revokeAll(); await w.allow(w.partner, w.a); for (const client of [w.a, w.b]) await w.allow(w.second, client); };
  const call = (who: Person, verb: 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
    request(w.server)[verb](`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
  const money = (text: string) => text.match(/(?<![\w.])(21777|71777|11777|3777|11555|95555|4555|33333|38222)(?:[.,]\d+)?(?!\w)/g) ?? [];

  it('ölçü duyarlıdır: üç yoldan yazılan tahsilat izinli kişiye görünür', async () => {
    for (const [target, amount] of [[w.only, '21777.43'], [w.shared, '71777.43']] as const) {
      for (const path of [`/cases/${target.id}/collections`, `/collections/case/${target.id}`]) {
        const res = await w.get(w.second, path);
        expect([path, res.status, res.text.includes(amount), res.text.includes(RECOVERY_WORD)]).toEqual([path, 200, true, true]);
      }
      for (const path of ['finance-summary', 'calculation-summary', 'debtor-balances']) expect((await w.get(w.second, `/cases/${target.id}/${path}`)).status).toBe(200);
    }
    // Ortak dosyada mahsup işlemiştir: kalemin tahsil edilen tutarı ve fazla ödeme oluşur.
    const items = await w.get(w.second, `/claim-items/case/${w.shared.id}`);
    expect(Number(items.body.data[0].collectedAmount)).toBe(60000);
    expect(await db.collectionOverpayment.count({ where: { tenantId: w.tenantId, caseId: w.shared.id } })).toBeGreaterThan(0);
  });

  it('arka plan işi izinden etkilenmez: tahsilat olayları işlenir, izinli kişi olayı ve sonucunu görür', async () => {
    expect(handled).toBeGreaterThanOrEqual(6);
    expect((await w.get(w.second, `/icrabot/v28/timeline/${w.shared.id}`)).text).toContain('PAYMENT_RECEIVED');
    expect((await w.get(w.second, `/icrabot/v28/facts/${w.shared.id}`)).text).toContain('PAYMENT_RECEIVED');
    for (const path of ['timeline', 'facts', 'feedback', 'outbox/case']) {
      const res = await w.get(w.admin, `/icrabot/v28/${path}/${w.shared.id}`);
      expect([path, res.status, /PAYMENT|COLLECTED/.test(res.text)]).toEqual([path, 200, false]);
    }
    const action = await db.icrabotOutboxAction.findFirstOrThrow({ where: { tenantId: w.tenantId, caseId: w.shared.id, actionType: { contains: 'PAYMENT_RECEIVED' } } });
    const [hidden, missing] = [await w.get(w.admin, `/icrabot/v28/actions/${action.id}`), await w.get(w.admin, '/icrabot/v28/actions/olmayan')];
    expect([hidden.status, hidden.text.replace(action.id, 'olmayan')]).toEqual([missing.status, missing.text]);
    expect((await w.get(w.second, `/icrabot/v28/actions/${action.id}`)).status).toBe(200);
  });

  it('izinsiz yöneticinin hiçbir okuma yanıtı tahsilatla değişmez', () => expect(changed['izinsiz yönetici']).toEqual([]));

  it('yalnız A izinli ortak: B dosyası ve ortak dosya yanıtları değişmez; süzgeçsiz listelerde yalnız A dosyasının tahsilatı vardır', () => {
    expect(changed['yalnız A izinli ortak']).toEqual([]);
    for (const line of outside['yalnız A izinli ortak']) {
      expect([line.split(' ')[0], money(line).filter((amount) => !/^(3777|4555)/.test(amount))]).toEqual([line.split(' ')[0], []]);
    }
  });

  it('yalnız tahsilat gösteren uçlar, tahsilat olsun olmasın aynı reddi verir', async () => {
    const empty = await w.rich('TBOS', [w.b], 'UNKNOWN');
    for (const target of [empty, w.only, w.shared]) for (const path of [
      `/cases/${target.id}/collections`, `/cases/${target.id}/finance-summary`, `/cases/${target.id}/calculation-summary`, `/cases/${target.id}/debtor-balances`,
      `/cases/${target.id}/claim-liability`, `/cases/${target.id}/claim-liability/history`, `/collections/case/${target.id}`, `/collections/cover/${target.id}`,
      `/collections/check-completion/${target.id}`, `/collections/summary?caseId=${target.id}`, `/reports/case-debt/${target.id}`, `/reports/debt-change/${target.id}?from=2020-01-01`, `/reports/interest/${target.id}`,
      `/reports/collection-history?caseId=${target.id}`, `/interest-engine/case/${target.id}/balance`, `/interest-engine/case/${target.id}/balance/display`,
      `/interest-engine/case/${target.id}/balance/display/shadow-diff`, `/balance-compare/case/${target.id}`, `/summary-engine/case/${target.id}`,
      `/automation/cases/${target.id}/context`, `/risk/case/${target.id}/latest`, `/risk/case/${target.id}/history`, `/ai/case/${target.id}/suggest`, `/ai/case/${target.id}/predict`,
    ]) for (const who of [w.admin, w.partner]) {
      const res = await w.get(who, path);
      expect([path, res.status, res.body.code]).toEqual([path, ...DENIED]);
    }
  });

  it('faiz işleyen dosyada takip günündeki tahsilat, izinsiz kişinin hiçbir okuma yanıtını değiştirmez; faiz raporunu izinli kişi görür', async () => {
    await sentetikOranSatirlari(db, w.tenantId);
    const target = await w.rich('TFAIZ', [w.b], 'ACCRUES');
    const report = async (who: Person) => { const res = await w.get(who, `/reports/interest/${target.id}`); return [res.status, res.body.code ?? res.body.data.periods.map((row: { principal: number }) => row.principal)]; };
    expect(await report(w.second)).toEqual([200, [60000]]);
    const urls = w.caseUrls(target, w.b);
    await w.snapshot(w.admin, urls);
    const before = await w.snapshot(w.admin, urls);
    const paid = await call(w.second, 'post', `/cases/${target.id}/collections`, { idempotencyKey: `f-${target.id}`, amount: 7777.43, type: 'TAHSILAT', channel: 'BANKA', date: '2026-03-02', description: RECOVERY_WORD });
    expect(paid.status).toBe(201);
    expect(await report(w.second)).toEqual([200, [52222.57]]); // ölçü duyarlıdır: rapor tahsilatı düşer
    const after = await w.snapshot(w.admin, urls);
    expect(urls.filter(({ route, url: path }) => !NOISE.test(route) && before.get(path) !== after.get(path)).map(({ url: path }) => path)).toEqual([]);
    for (const who of [w.admin, w.partner]) expect(await report(who)).toEqual(DENIED);
  });

  it('karma yanıtlar sıfır ya da "kayıt yok" demez: alan boştur ve gizlendiği yazar', async () => {
    const row = (await w.get(w.admin, '/cases')).body.data.find((item: { id: string }) => item.id === w.shared.id);
    expect([row.recoveryHidden, row.totalCollected, row.lastCollectionDate, row.riskScore, row.totalClaim]).toEqual([true, null, null, null, 60000]);
    const detail = (await w.get(w.admin, `/cases/${w.shared.id}`)).body;
    expect([detail.recoveryHidden, detail.collections, detail.riskScore]).toEqual([true, null, null]);
    const debtor = (await w.get(w.admin, `/debtors/case/${w.shared.id}/${w.shared.caseDebtorId}`)).body;
    expect([debtor.recoveryHidden, debtor.financialSummary]).toEqual([true, null]);
    const [external] = (await w.get(w.admin, `/case-debtors/${w.shared.caseDebtorId}/external-cases`)).body;
    expect([external.recoveryHidden, external.receivedAmount, external.attachmentStatus, external.notes, external.externalCaseNo]).toEqual([true, null, null, null, '2026/TAB']);
    const item = (await w.get(w.admin, `/claim-items/case/${w.shared.id}`)).body.data[0];
    expect([item.recoveryHidden, item.collectedAmount, Number(item.demandedAmount)]).toEqual([true, null, 60000]);
    const listed = (await w.get(w.admin, `/clients/${w.b}/cases`)).body.cases.find((entry: { id: string }) => entry.id === w.shared.id);
    expect([listed.recoveryHidden, listed.totalCollected]).toEqual([true, null]);
    for (const who of [w.admin, w.partner]) {
      const dashboard = (await w.get(who, '/reports/dashboard')).body.data;
      expect([dashboard.recoveryHidden, dashboard.totalCollection, dashboard.totalCases > 0]).toEqual([true, null, true]);
    }
    for (const path of ['/reports/collection-history', '/reports/collection-summary']) {
      // Hiç izni olmayan kişi sıfırlı rapor değil, izin nedeni alır; bir bölümüne izinli kişi yalnız onları ve eksik olduğunu görür.
      const none = await w.get(w.admin, path);
      expect([path, none.status, none.body.code]).toEqual([path, ...DENIED]);
      const some = await w.get(w.partner, path);
      expect([path, some.status, some.body.data.recoveryHidden, some.text.includes('21777') || some.text.includes('71777')]).toEqual([path, 200, true, false]);
      expect((await w.get(w.second, path)).body.data.recoveryHidden).toBeUndefined();
    }
    // İzinli kişide işaret yoktur ve sayı gerçektir.
    const seen = (await w.get(w.second, '/cases')).body.data.find((entry: { id: string }) => entry.id === w.shared.id);
    expect([seen.recoveryHidden, seen.totalCollected > 0]).toEqual([undefined, true]);
  });

  it('denetim izi tahsilatı söylemez', async () => {
    const ids = (await db.collection.findMany({ where: { tenantId: w.tenantId, caseId: { in: [w.only.id, w.shared.id, w.own.id] } }, select: { id: true } })).map(({ id }) => id);
    expect(await db.auditLog.count({ where: { tenantId: w.tenantId, entityId: { in: ids } } })).toBeGreaterThan(0);
    for (const who of [w.admin]) {
      const all = (await w.get(who, '/audit/logs?limit=500')).body.logs as { action: string; entityType: string; entityId: string }[];
      expect(all.length).toBeGreaterThan(0);
      expect(all.filter((log) => /COLLECTION|RECEIPT_|EXTERNAL_CASE_STATUS|OVERPAYMENT/i.test(`${log.action} ${log.entityType}`) || ids.includes(log.entityId))).toEqual([]);
      const own = await w.get(who, `/audit/entity-history?entityType=COLLECTION&entityId=${ids[0]}`);
      expect(own.text).not.toContain('COLLECTION_CREATE');
    }
    await w.allow(w.admin, w.a); await w.allow(w.admin, w.b);
    expect((await w.get(w.admin, '/audit/logs?limit=500')).text).toContain('COLLECTION_CREATE');
    await both();
  });

  const collectionOf = async (target: RecoveryCase) => (await db.collection.findFirstOrThrow({ where: { tenantId: w.tenantId, caseId: target.id, idempotencyKey: { contains: `t-${target.id}` } } })).id;
  const state = async () => JSON.stringify(await Promise.all([
    db.collection.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }), db.externalCase.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
    db.claimItem.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }), db.officeApprovalRequest.count({ where: { tenantId: w.tenantId } }),
  ]));

  it('yazma uçları da izin ister; reddedilen istek hiçbir satır yazmaz', async () => {
    const before = await state();
    for (const target of [w.only, w.shared]) {
      const collection = await collectionOf(target);
      const [claim, , , external] = target.ids;
      const receipt = { idempotencyKey: `x-${target.id}`, amount: 33333.21, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-12' };
      const writes: ['post' | 'put' | 'patch' | 'delete', string, object?][] = [
        ['post', `/cases/${target.id}/collections`, receipt],
        ['patch', `/cases/${target.id}/collections/${collection}`, { description: 'x' }],
        ['post', `/cases/${target.id}/collections/${collection}/cancel`, { reason: 'x' }],
        ['post', `/cases/${target.id}/collections/${collection}/allocation/complete`, { caseDebtorId: target.caseDebtorId }],
        ['delete', `/cases/${target.id}/collections/${collection}`],
        ['post', '/collections', { ...receipt, caseId: target.id }],
        ['put', `/collections/${collection}`, { description: 'x' }],
        ['post', `/collections/${collection}/cancel`, { cancelReason: 'x' }],
        ['post', `/external-cases/${external}/collection`, { idempotencyKey: 'x', amount: 38222.21, date: '2026-11-12' }],
        ['put', `/external-cases/${external}`, { notes: 'x' }],
        ['post', `/external-cases/${external}/transition-status`, { toStatus: 'HACIZ_TALEP' }],
        ['post', `/external-cases/${external}/close`, { closureReason: 'OTHER' }],
        ['delete', `/external-cases/${external}`],
        ['post', `/cases/${target.id}/payment-preview`, { amount: 100 }],
        ['post', `/cases/${target.id}/claim-liability/preview`, { selections: [] }],
        ['post', `/cases/${target.id}/claim-liability/request`, { selections: [] }],
        ['post', `/summary-engine/case/${target.id}/payment`, { amount: 100 }],
        ['put', `/summary-engine/claim-item/${claim}/demanded-amount`, { demandedAmount: 1 }],
        ['put', `/claim-items/${claim}`, { amount: 1 }],
        ['delete', `/claim-items/${claim}`],
        ['post', `/risk/case/${target.id}/analyze`, {}],
      ];
      for (const who of [w.admin, w.partner]) for (const [verb, path, body] of writes) {
        const res = await call(who, verb, path, body);
        expect([verb, path, res.status, res.body.code]).toEqual([verb, path, ...DENIED]);
      }
    }
    expect(await state()).toBe(before);
  });

  it('kayıt kimliğiyle açılan uçta gizli tahsilat ile olmayan tahsilat aynı yanıtı alır', async () => {
    const [hidden, missing] = [await w.get(w.admin, `/collections/${await collectionOf(w.only)}`), await w.get(w.admin, '/collections/olmayan-kayit')];
    expect([hidden.status, hidden.body]).toEqual([missing.status, missing.body]);
    expect([hidden.status, hidden.body.code]).toEqual(DENIED);
    expect([(await w.get(w.second, '/collections/olmayan-kayit')).status, (await w.get(w.second, `/collections/${await collectionOf(w.only)}`)).status]).toEqual([404, 200]);
  });

  it('izinsiz kişinin yeni haciz kaydı isteği, var olan kaydın tahsilatını döndürmez', async () => {
    const res = await w.post(w.admin, `/case-debtors/${w.shared.caseDebtorId}/external-cases`, { externalOffice: 'Sentetik Dış İcra', externalCaseNo: '2026/TAB', counterpartyName: 'Sentetik', claimAmount: 90000 });
    expect([res.status, res.body.receivedAmount, res.body.attachmentStatus, res.body.recoveryHidden, money(res.text)]).toEqual([201, null, null, true, []]);
  });

  it('kalemin açıklaması da mali izin ister: "tahsil edildi" kalem değişmediğinden kabul / ret farkı tahsilatı ele verirdi', async () => {
    // Yazma yetkisi olan, mali izni geri alınmış kişi (iki kapı ayrıdır).
    await w.revokeAll();
    const res = await call(w.second, 'put', `/claim-items/${w.shared.ids[0]}`, { description: 'Sentetik yeni açıklama' });
    await both();
    expect([res.status, res.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    const open = await call(w.second, 'put', `/claim-items/${w.shared.ids[0]}`, { description: 'Sentetik yeni açıklama' });
    expect([open.status, open.body.data.data.description]).toEqual([200, 'Sentetik yeni açıklama']);
  });

  it('dosya güncelleme yanıtı tahsilat oranından hesaplanan risk puanını taşımaz', async () => {
    const [hidden, seen] = [await call(w.admin, 'put', `/cases/${w.shared.id}`, {}), await call(w.second, 'put', `/cases/${w.shared.id}`, {})];
    // Yazılacak alanı olmayan istek dosyanın tamamını döndürür.
    const whole = await call(w.admin, 'patch', `/cases/${w.shared.id}`, {});
    expect([whole.status, whole.body.collections, whole.body.riskScore, whole.body.recoveryHidden, money(whole.text), whole.text.includes(RECOVERY_WORD)]).toEqual([200, null, null, true, [], false]);
    expect([hidden.status, hidden.body.riskScore, hidden.body.recoveryHidden, seen.status, seen.body.riskScore]).toEqual([200, null, true, 200, 37]);
  });

  it('dosya silme reddi tahsilat, defter ve olay sayısını söylemez', async () => {
    const hidden = await call(w.admin, 'delete', `/cases/${w.shared.id}`);
    // Soru 68-B: izinsize yalnız izin reddi verilir; mali hareketin varlığı da söylenmez
    expect([hidden.status, hidden.body.code]).toEqual([403, 'PERMANENT_DELETE_FINANCE_SCOPE_DENIED']);
    expect(JSON.stringify(hidden.body)).not.toMatch(/tahsilat|hareket|avans|LedgerEntry|IcrabotTimelineEntry|\d+ /i);
    // Mali izni tam ama silme yetkisi olmayan kişi de reddin içinde hareket adı görmez; yetkili kişinin 409 yanıtı case-permanent-delete testindedir
    const seen = await call(w.second, 'delete', `/cases/${w.shared.id}`);
    expect([seen.status, /tahsilat|hareket|LedgerEntry/i.test(JSON.stringify(seen.body))]).toEqual([403, false]);
  });

  it('tahsilat iptal talebi: izinsiz onaycı kutuda görmez ve karar veremez; izinli onaycı karar verir', async () => {
    const collection = await collectionOf(w.only);
    const asked = await w.post(w.second, `/collections/${collection}/cancel`, { cancelReason: 'Sentetik iptal nedeni' });
    expect(asked.status).toBe(201);
    const approval = await db.officeApprovalRequest.findFirstOrThrow({ where: { tenantId: w.tenantId, targetType: 'COLLECTION', targetRef: collection } });
    for (const who of [w.admin, w.partner]) {
      expect((await w.get(who, '/office-approvals/inbox')).text).not.toContain(approval.id);
      expect([(await w.get(who, `/office-approvals/${approval.id}`)).status, (await w.post(who, `/office-approvals/${approval.id}/approve`, {})).status]).toEqual([404, 404]);
    }
    await w.allow(w.partner, w.b);
    expect((await w.get(w.partner, '/office-approvals/inbox')).text).toContain(approval.id);
    // Soru 51 (B): görme izni onay hakkı vermez; ikinci mali yetkili belirlenince karar verilir.
    const closed = await w.post(w.partner, `/office-approvals/${approval.id}/approve`, {});
    expect([closed.status, closed.body.code]).toEqual([409, 'SECOND_FINANCE_APPROVER_MISSING']);
    await w.appoint(w.second, w.partner);
    expect((await w.post(w.partner, `/office-approvals/${approval.id}/approve`, {})).status).toBe(201);
    expect((await db.collection.findUniqueOrThrow({ where: { id: collection } })).status).toBe('CANCELLED');
    await both();
    // İptal de bir mali harekettir: izinsiz kişinin yanıtı yine aynıdır.
    expect((await w.get(w.admin, `/cases/${w.only.id}/collections`)).body.code).toBe(DENIED[1]);
  });

  it('izin geri alınınca, rol değişince ve ikinci müvekkil eklenince kapanır', async () => {
    const sees = async (who: Person, target: RecoveryCase) => (await w.get(who, `/cases/${target.id}/collections`)).status;
    expect([await sees(w.partner, w.own), await sees(w.partner, w.shared)]).toEqual([200, 403]);
    // Rol izin yerine geçmez: yönetici yapılan kişi de göremez.
    await db.user.update({ where: { id: w.partner.userId }, data: { role: 'ADMIN' } });
    expect([await sees(w.partner, w.own), await sees(w.partner, w.shared)]).toEqual([200, 403]);
    await db.user.update({ where: { id: w.partner.userId }, data: { role: 'USER' } });
    await db.permissionGrant.deleteMany({ where: { tenantId: w.tenantId, subjectUserId: w.partner.userId } });
    expect(await sees(w.partner, w.own)).toBe(403);
    await both();
    const joined = await db.caseClient.create({ data: { caseId: w.own.id, clientId: w.b, role: 'ORTAK_ALACAKLI' } });
    expect(await sees(w.partner, w.own)).toBe(403);
    // Ayrılan müvekkil: masraf talebi duran müvekkilin izni, dosya bağı kalktıktan sonra da aranır.
    const trace = await db.expenseRequest.create({ data: { tenantId: w.tenantId, caseId: w.own.id, clientId: w.b, status: 'PENDING', totalAmount: 777.43, createdById: w.second.userId } as never });
    await db.caseClient.delete({ where: { id: joined.id } });
    expect(await sees(w.partner, w.own)).toBe(403);
    await db.expenseRequest.delete({ where: { id: trace.id } });
    expect(await sees(w.partner, w.own)).toBe(200);
  });

  it('aynı anahtarlı eşzamanlı iki tahsilattan biri yazılır; yazım hata verirse hiçbir iz kalmaz', async () => {
    const target = await w.rich('TES', [w.a], 'NO_INTEREST');
    const count = () => db.collection.count({ where: { tenantId: w.tenantId, caseId: target.id } });
    const body = { idempotencyKey: `es-${target.id}`, amount: 777.43, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-10' };
    const [one, two] = await Promise.all([w.post(w.partner, `/cases/${target.id}/collections`, body), w.post(w.partner, `/cases/${target.id}/collections`, body)]);
    expect([one.status, two.status, one.body.id === two.body.id, await count()]).toEqual([201, 201, true, 1]);
    const traces = async () => [await count(), await db.ledgerEntry.count({ where: { tenantId: w.tenantId, caseId: target.id } }), await db.icrabotTimelineEntry.count({ where: { caseId: target.id } })];
    const before = await traces();
    const bad = await w.post(w.partner, `/cases/${target.id}/collections`, { ...body, idempotencyKey: `bozuk-${target.id}`, currency: 'USD' });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(await traces()).toEqual(before);
    // İzinsiz kişi aynı anahtarı denerse "mükerrer" yanıtı değil, izin reddi alır.
    const probe = await w.post(w.admin, `/cases/${target.id}/collections`, body);
    expect([probe.status, probe.body.code]).toEqual(DENIED);
  });
});
