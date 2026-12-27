/**
 * Dekont (soru 8-A), ortak dosya avansı (11-B) ve müvekkil bazında mali görme izni (17-B) BİRLİKTE (owner kararları 27.12.2026): gerçek
 * modüller, gerçek HTTP, gerçek PostgreSQL. Dünya kural kapalıyken kurulur, ölçüm kural açıkken yapılır. Bütün veri sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as request from 'supertest';
import { describeAdvanceDb, useAdvanceLimitWorld, type Row } from './client-advance-limit.fixture';

const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';
const savedRoot = process.env.HUKUK_DATA_ROOT;
const savedSwitch = process.env[SWITCH];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hy-dekont-izin-')));
process.env.HUKUK_DATA_ROOT = root;
const pdf = (text: string) => Buffer.from(`%PDF-1.4\nsentetik ${text}\n%%EOF`);
const DENIED = 'CLIENT_FINANCE_SCOPE_DENIED';

describeAdvanceDb('Dekont ve ortak avans, müvekkil mali izniyle birlikte (8-A, 11-B, 17-B)', () => {
  jest.setTimeout(120_000);
  const t = useAdvanceLimitWorld();
  beforeEach(() => { process.env[SWITCH] = 'off'; });
  afterAll(() => {
    if (savedSwitch === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = savedSwitch;
    if (savedRoot === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = savedRoot;
    rmSync(root, { recursive: true, force: true });
  });

  const base = () => `/cases/${t.w.caseId}/receipts`;
  const upload = (clientId: string | undefined, title: string) => {
    const req = request(t.app.getHttpServer()).post(base()).set('x-test-user-id', t.w.adminId).field('title', title);
    if (clientId) req.field('clientId', clientId);
    return req.attach('file', pdf(title), { filename: 'dekont.pdf', contentType: 'application/pdf' });
  };
  const uploaded = async (clientId: string, title: string): Promise<string> => {
    const res = await upload(clientId, title);
    expect([res.status, res.body.status]).toEqual([201, 'UPLOADED']);
    return res.body.receiptId;
  };
  const list = (clientId?: string) => t.http.get(t.w.adminId, `${base()}${clientId ? `?clientId=${clientId}` : ''}`);
  const content = (id: string) => t.http.get(t.w.adminId, `${base()}/${id}/content`);
  /** Kural bundan sonra açıktır; kişi yalnız verilen müvekkillere izinlidir. */
  const ruleOn = async (...clientIds: string[]) => {
    delete process.env[SWITCH];
    for (const clientId of clientIds) await t.grantView(t.w.adminId, `office.client_finance.view:${clientId}`);
  };
  const files = () => { const dir = join(root, 'case-documents', t.w.tenantId); return existsSync(dir) ? readdirSync(dir).length : 0; };

  /** A ve B bağlı; C'nin tek izi dekontudur (dosyadan ayrılmış, hareketi yok). */
  const three = async () => {
    await t.addB();
    const c = await t.addClient('Ayrilmis');
    const ids = { a: await uploaded(t.a, 'A dekontu'), b: await uploaded(t.b, 'B dekontu'), c: await uploaded(c.id, 'C dekontu') };
    await t.db.caseClient.delete({ where: { id: c.link } });
    return { ...ids, clientC: c.id };
  };

  it('yalnız A izinli: ötekilerin dekontu, adı, sayısı ve varlığı hiçbir yanıtta yok; bağlı olan ile olmayan aynı yanıtı alır', async () => {
    const receipts = await three();
    await ruleOn(t.a);
    for (const res of [await list(), await list(t.a)]) {
      expect([res.status, res.body.receipts.map((row: Row) => row.id), res.body.clients.map((row: Row) => row.id)]).toEqual([200, [receipts.a], [t.a]]);
      const text = JSON.stringify(res.body);
      for (const secret of [receipts.b, receipts.c, t.b, receipts.clientC, 'Ortakalacakli', 'Ayrilmis']) expect(text).not.toContain(secret);
    }
    // Bütün dosya istenince neden herkese aynı cümleyle yazılır; gizli kayıt olup olmadığını söylemez.
    expect((await list()).body.notice).toContain('görme izniniz olan müvekkillerin');
    const stranger = await t.db.client.create({ data: { tenantId: t.w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Bagsiz' } });
    const before = files();
    const refusals = [];
    for (const clientId of [t.b, receipts.clientC, stranger.id, 'yok']) {
      for (const res of [await list(clientId), await upload(clientId, 'yeni')]) refusals.push(JSON.stringify([res.status, res.body.code, res.body.message]));
    }
    expect(new Set(refusals).size).toBe(1);
    expect(refusals[0]).toContain(DENIED);
    expect([files(), await t.db.caseDocument.count({ where: { caseId: t.w.caseId } })]).toEqual([before, 3]);
    expect([(await content(receipts.a)).status, (await content(receipts.b)).status, (await content(receipts.c)).status, (await content('yok')).status]).toEqual([200, 404, 404, 404]);
    expect((await upload(t.a, 'A ikinci')).status).toBe(201);
  });

  it('hiç izni olmayan yönetici: liste, yükleme ve indirme kapalı; neden yazılı', async () => {
    const receipts = await three();
    await ruleOn();
    const before = files();
    for (const res of [await list(), await list(t.a), await upload(undefined, 'x'), await upload(t.a, 'x'), await content(receipts.a)]) {
      expect([res.status, res.body.code]).toEqual([403, DENIED]);
      expect(JSON.stringify(res.body)).not.toMatch(/dekontu|Synthetic/);
    }
    expect(files()).toBe(before);
  });

  it('dosyaya atanma / masraf izni şartı ayrıca sürer: mali izin tek başına yetmez', async () => {
    await uploaded(t.a, 'A dekontu');
    await t.db.caseLawyer.deleteMany({ where: { caseId: t.w.caseId } });
    await ruleOn(t.a);
    const refused = await list(t.a);
    expect([refused.status, refused.body.code]).toEqual([403, 'RECEIPT_ACCESS_DENIED']);
  });

  it('dayanak seçimi: dosyanın bütün bağlı müvekkillerine izinli kişi de izinsiz (ayrılmış) müvekkilin dekontunu görmez ve seçemez', async () => {
    const receipts = await three();
    const movement = await t.legacy(300);
    await ruleOn(t.a, t.b);
    const ownership = await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`);
    expect([ownership.status, ownership.body.documents.map((row: Row) => row.id).sort()]).toEqual([200, [receipts.a, receipts.b].sort()]);
    const refused = await t.requestOwner(movement, t.a, { documentRef: receipts.c });
    expect([refused.status, refused.body.code]).toEqual([400, 'ADVANCE_EVIDENCE_INVALID']);
    const requested = await t.requestOwner(movement, t.a, { documentRef: receipts.a });
    expect([requested.status, requested.body.status]).toEqual([201, 'PENDING_APPROVAL']);
  });

  describe('yanlış dekontu geçersiz işaretleme (soru 63-A)', () => {
    const mark = (id: string, body: Row = { reason: 'Sentetik: yanlış müvekkil seçildi' }, actor = t.w.adminId) => t.http.post(actor, `${base()}/${id}/invalidate`, body);
    const saved = (id: string) => t.db.caseDocument.findUniqueOrThrow({ where: { id } });

    it('gerekçe zorunlu; belge, müvekkil ve dosya aynı kalır; dayanak listesinden çıkar ve kimliği verilse de kabul edilmez; iz kalır', async () => {
      const receipts = await three();
      const movement = await t.legacy(777.43);
      await ruleOn(t.a, t.b, receipts.clientC);
      const before = await saved(receipts.a);
      const stored = files();
      for (const body of [{}, { reason: '   ' }, { reason: 'x'.repeat(501) }]) expect((await mark(receipts.a, body)).status).toBe(400);
      expect(await saved(receipts.a)).toEqual(before);
      const done = await mark(receipts.a);
      expect([done.status, done.body.status]).toEqual([201, 'INVALIDATED']);
      const after = await saved(receipts.a);
      expect(after).toEqual({ ...before, updatedAt: after.updatedAt, metadata: { ...(before.metadata as object), invalid: { reason: 'Sentetik: yanlış müvekkil seçildi', byId: t.w.adminId, at: expect.any(String) } } });
      expect([files(), (await content(receipts.a)).status]).toEqual([stored, 200]);
      const page = (await list()).body;
      expect(page.canInvalidate).toBe(true);
      expect(page.receipts.find((row: Row) => row.id === receipts.a).invalid).toEqual({ reason: 'Sentetik: yanlış müvekkil seçildi', by: expect.any(String), at: expect.any(String) });
      const documents = (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.documents.map((row: Row) => row.id);
      expect([documents.includes(receipts.a), documents.includes(receipts.b)]).toEqual([false, true]);
      const refused = await t.requestOwner(movement, t.a, { documentRef: receipts.a });
      expect([refused.status, refused.body.code]).toEqual([400, 'ADVANCE_EVIDENCE_INVALID']);
      const logs = await t.db.auditLog.findMany({ where: { tenantId: t.w.tenantId, action: 'CASE_RECEIPT_INVALIDATED' } });
      expect(logs.map((row) => [row.userId, row.entityId])).toEqual([[t.w.adminId, receipts.a]]);
      expect(JSON.stringify(logs)).not.toContain('yanlış müvekkil');
      const again = await mark(receipts.a, { reason: 'başka gerekçe' });
      expect([again.body.status, (await saved(receipts.a)).metadata]).toEqual(['ALREADY_INVALID', after.metadata]);
    });

    it('doğru müvekkile aynı dosya yeniden yüklenir; yanlış işaretlenmişse aynı müvekkile de', async () => {
      await t.addB();
      const wrong = await uploaded(t.a, 'ortak dekont');
      await ruleOn(t.a, t.b);
      await mark(wrong);
      for (const clientId of [t.b, t.a]) expect((await upload(clientId, 'ortak dekont')).body.status).toBe('UPLOADED');
    });

    it('onaya bağlı dekont işaretlenemez; talep reddedilince işaretlenir; onaylanan talebinki hiç işaretlenemez', async () => {
      await t.addB();
      const [rejected, approved] = [await uploaded(t.a, 'red'), await uploaded(t.a, 'onay')];
      const [first, second] = [await t.legacy(100), await t.legacy(200)];
      await ruleOn(t.a, t.b);
      const approver = await t.secondPartner();
      for (const clientId of [t.a, t.b]) await t.grantView(approver, `office.client_finance.view:${clientId}`);
      const pending = (await t.requestOwner(first, t.a, { documentRef: rejected })).body.officeApprovalRequestId;
      const blocked = await mark(rejected);
      expect([blocked.status, blocked.body.code]).toEqual([409, 'RECEIPT_IN_USE']);
      expect((await t.http.post(approver, `/office-approvals/${pending}/reject`, { note: 'Sentetik ret' })).status).toBe(201);
      expect((await mark(rejected)).body.status).toBe('INVALIDATED');
      const other = (await t.requestOwner(second, t.a, { documentRef: approved })).body.officeApprovalRequestId;
      await t.approveOnceAppointed(other, approver); // soru 51-B: ikinci mali yetkili atanana kadar onay kapalı
      expect((await mark(approved)).body.code).toBe('RECEIPT_IN_USE');
      expect((await saved(approved)).metadata).not.toHaveProperty('invalid');
    });

    it('aynı anda işaretleme ve onay talebi: yalnız biri olur', async () => {
      await t.addB();
      const movements = [await t.legacy(100), await t.legacy(200), await t.legacy(300)];
      const ids = [await uploaded(t.a, 'y1'), await uploaded(t.a, 'y2'), await uploaded(t.a, 'y3')];
      await ruleOn(t.a, t.b);
      for (const [index, id] of ids.entries()) {
        const [marked, requested] = await Promise.all([mark(id), t.requestOwner(movements[index], t.a, { documentRef: id })]);
        expect([[201, 400], [409, 201]]).toContainEqual([marked.status, requested.status]);
      }
    });

    it('izinsiz müvekkilin dekontu yok gibidir; dosyanın tamamını göremeyen kişiye geçersiz dekont gösterilmez', async () => {
      const receipts = await three();
      await ruleOn(t.a);
      const refusals = [];
      for (const id of [receipts.b, receipts.c, 'yok']) { const res = await mark(id); refusals.push(JSON.stringify([res.status, res.body.message])); }
      expect([new Set(refusals).size, refusals[0]]).toEqual([1, JSON.stringify([404, 'Dekont bulunamadı'])]);
      expect((await mark(receipts.a)).status).toBe(201);
      expect(((await list()).body.receipts)).toEqual([]);
      expect([(await content(receipts.a)).status, (await mark(receipts.a)).status]).toEqual([404, 404]);
    });

    it('mali kayıt yetkisi olmayan kişi işaretleyemez', async () => {
      const id = await uploaded(t.a, 'A dekontu');
      await t.db.lawyer.updateMany({ where: { userId: t.w.adminId }, data: { lawyerRank: 'LAWYER' } });
      await ruleOn(t.a);
      const res = await mark(id);
      expect([res.status, res.body.code, (await list(t.a)).body.canInvalidate]).toEqual([403, 'RECEIPT_INVALIDATE_DENIED', false]);
    });
  });

  it('yalnız A izinli: sahip belirleme listesi, önizlemesi ve talebi kapalı; ret B yi anlatmaz', async () => {
    const receipts = await three();
    const movement = await t.legacy(300);
    await ruleOn(t.a);
    const path = `/cases/${t.w.caseId}/balance/ledger/${movement}/owner`;
    for (const res of [
      await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership?clientId=${t.a}`), await t.http.get(t.w.adminId, `${path}/preview?clientId=${t.a}`),
      await t.http.get(t.w.adminId, `${path}/preview?clientId=${t.b}`), await t.requestOwner(movement, t.a, { documentRef: receipts.a }),
      await t.write('debit', t.a, 10), await t.write('expense-actual', t.a, 10),
    ]) {
      expect([res.status, res.body.code]).toEqual([403, DENIED]);
      expect(JSON.stringify(res.body)).not.toMatch(/Synthetic|300/);
    }
    expect(await t.db.officeApprovalRequest.count({ where: { tenantId: t.w.tenantId } })).toBe(0);
  });

  it('ödeme düzeltmesi: yalnız A izinli kişiye dosya bakiyesinin durumu (B nin avansından doğan bilgi) yazılmaz; talep ve onay aynen işler', async () => {
    const payment = await t.payA(400);
    await t.addB();
    await t.credit(t.b, 1000); // dosya bakiyesi eksiye düşmez; A'nınki düşer
    expect((await t.write('debit', t.a, 300)).status).toBe(201);
    const options = () => t.http.get(t.w.adminId, `/expense-requests/${t.w.expenseRequestId}/payments/reversal-options`);
    const correction = async () => { const { status, body } = await options(); expect(status).toBe(200); return body.payments[0].correction; };
    expect(await correction()).toMatchObject({ advanceBefore: '100.00', openAmount: '300.00', fileNegative: false });
    // İki durum (dosya bakiyesi eksiye düşüyor / düşmüyor) izinsiz kişide ayırt edilemez.
    await ruleOn(t.a);
    const covered = await correction();
    process.env[SWITCH] = 'off';
    expect((await t.write('debit', t.b, 900)).status).toBe(201);
    expect(await correction()).toMatchObject({ fileNegative: true, note: expect.stringContaining('Dosyanın avans bakiyesi de eksiye düşer') });
    delete process.env[SWITCH];
    expect(await correction()).toEqual(covered);
    expect(covered).not.toHaveProperty('fileNegative');
    const direct = await t.reversePayment(payment);
    expect([direct.status, direct.body.message.includes('Dosyanın avans bakiyesi')]).toEqual([409, false]);
    const requested = await t.requestCorrection(payment, await t.evidence());
    expect([requested.status, requested.body.status, requested.body.message.includes('Dosyanın avans bakiyesi')]).toEqual([201, 'PENDING_APPROVAL', false]);
    // Onay ekranının kaydı tamdır; dosyanın bütün müvekkillerine izinli onaycı etkiyi görür ve onaylar.
    const saved = await t.db.officeApprovalRequest.findUniqueOrThrow({ where: { id: requested.body.officeApprovalRequestId } });
    expect(saved.savedIntent).toMatchObject({ fileNegative: true });
    const approver = await t.secondPartner();
    // Soru 51 (B): onayı yalnız mali yetki sahibi ya da ikinci mali yetkili verir.
    await t.grantView(t.w.adminId, 'office.client_finance.manage');
    await t.grantView(approver, 'office.finance.second_approver');
    await t.grantView(approver, `office.client_finance.view:${t.a}`);
    expect((await t.approve(saved.id)).status).toBeGreaterThanOrEqual(400);
    await t.grantView(approver, `office.client_finance.view:${t.b}`);
    const approved = await t.approve(saved.id);
    expect([approved.status, approved.body.message]).toEqual([201, undefined]);
  });
});
