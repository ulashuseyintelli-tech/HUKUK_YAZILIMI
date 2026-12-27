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
