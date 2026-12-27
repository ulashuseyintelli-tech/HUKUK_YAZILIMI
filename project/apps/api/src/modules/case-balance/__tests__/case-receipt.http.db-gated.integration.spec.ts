/**
 * Dosyaya dekont yükleme (owner kararı 27.12.2026, soru 8-A): gerçek modüller, gerçek HTTP, gerçek PostgreSQL ve geçici bir veri kökü.
 * Uçtan uca: yükle → sahip düzeltme talebi → farklı ikinci kişinin onayı → müvekkil ekstresi. Müvekkil ayrımı, yetki, dosya denetimi,
 * denetim izi ve değiştirilemezlik ayrıca sınanır. Bütün veri sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as request from 'supertest';
import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { describeAdvanceDb, useAdvanceLimitWorld, type Row } from './client-advance-limit.fixture';

const savedEnv = { ...process.env };
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hy-dekont-')));
process.env.HUKUK_DATA_ROOT = root;

const pdf = (text = 'a') => Buffer.from(`%PDF-1.4\nsentetik ${text}\n%%EOF`);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('sentetik')]);
const NAME = 'Dekont şubat.pdf';

describeAdvanceDb('Dosyaya dekont yükleme (8-A)', () => {
  jest.setTimeout(120_000);
  const t = useAdvanceLimitWorld('approval');

  afterEach(() => {
    for (const flag of [CASE_VIEW_SCOPE_FLAG, EXPENSE_VIEW_SCOPE_FLAG]) {
      if (savedEnv[flag] === undefined) delete process.env[flag]; else process.env[flag] = savedEnv[flag];
    }
  });
  afterAll(() => {
    if (savedEnv.HUKUK_DATA_ROOT === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = savedEnv.HUKUK_DATA_ROOT;
    rmSync(root, { recursive: true, force: true });
  });

  const base = (caseId = t.w.caseId) => `/cases/${caseId}/receipts`;
  const upload = (fields: Row = {}, options: { file?: Buffer | null; name?: string; type?: string; actor?: string; caseId?: string } = {}) => {
    const req = request(t.app.getHttpServer()).post(base(options.caseId)).set('x-test-user-id', options.actor ?? t.w.adminId);
    for (const [key, value] of Object.entries(fields)) req.field(key, value);
    return options.file === null ? req : req.attach('file', options.file ?? pdf(), { filename: options.name ?? NAME, contentType: options.type ?? 'application/pdf' });
  };
  const uploaded = async (fields: Row = {}, options: Parameters<typeof upload>[1] = {}): Promise<string> => {
    const res = await upload(fields, options);
    expect([res.status, res.body.message]).toEqual([201, expect.stringContaining('Dekont yüklendi')]);
    return res.body.receiptId;
  };
  const list = (actor = t.w.adminId, clientId?: string, caseId?: string) => t.http.get(actor, `${base(caseId)}${clientId ? `?clientId=${clientId}` : ''}`);
  const content = (id: string, actor = t.w.adminId, caseId?: string) => t.http.get(actor, `${base(caseId)}/${id}/content`);
  const files = () => { const dir = join(root, 'case-documents', t.w.tenantId); return existsSync(dir) ? readdirSync(dir) : []; };
  /** Dosyanın avukatı olan, mali yazım yetkisi (PARTNER / MANAGER) olmayan kullanıcı. */
  const caseLawyer = async (name = 'gorevli', role: 'USER' | 'VIEWER' = 'USER') => {
    const userId = await createWorldUser(t.db, t.w, name, role);
    const lawyer = await t.db.lawyer.create({ data: { tenantId: t.w.tenantId, userId, name: 'Synthetic', surname: name, lawyerRank: 'LAWYER' } });
    await t.db.caseLawyer.create({ data: { caseId: t.w.caseId, lawyerId: lawyer.id } });
    await t.grantFinance(userId);
    return userId;
  };
  const refusedWith = async (res: request.Response, status: number, code?: string) => {
    expect([res.status, res.body.code]).toEqual([status, code]);
    expect([await t.db.caseDocument.count({ where: { case: { tenantId: t.w.tenantId } } }), files()]).toEqual([0, []]);
    return res.body.message as string;
  };

  it('uçtan uca: yükle → sahip belirleme talebi → ikinci kişi onayı → ekstre', async () => {
    await t.addB();
    const movement = await t.legacy(750);
    const statement = () => t.http.post(t.w.adminId, `/client-statements/case/${t.w.caseId}`, {
      periodStart: new Date(Date.now() - 30 * 86_400_000).toISOString(), periodEnd: new Date(Date.now() + 86_400_000).toISOString(), clientId: t.b,
    });
    const blocked = await statement();
    expect([blocked.status, blocked.body.code]).toEqual([409, 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED']);

    const receipt = await uploaded({ clientId: t.b, title: 'Sentetik banka dekontu' });
    const evidence = (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.documents;
    expect(evidence).toEqual([expect.objectContaining({ id: receipt, title: 'Sentetik banka dekontu', clientId: t.b })]);

    const requested = await t.requestOwner(movement, t.b, { documentRef: receipt });
    expect([requested.status, requested.body.status]).toEqual([201, 'PENDING_APPROVAL']);
    const own = await t.approve(requested.body.officeApprovalRequestId, t.w.adminId);
    expect(own.status).toBeGreaterThanOrEqual(400); // kendi talebini onaylama yasağı aynen durur
    expect(await t.db.balanceLedgerOwner.count({ where: { balanceLedgerId: movement } })).toBe(0);
    const approved = await t.approve(requested.body.officeApprovalRequestId);
    expect([approved.status, approved.body.message]).toEqual([201, undefined]);

    expect(await t.db.balanceLedgerOwner.findFirst({ where: { balanceLedgerId: movement } })).toMatchObject({ clientId: t.b, basis: 'DOCUMENTED', documentRef: receipt });
    expect(await t.statementAdvance(t.b)).toBe(750);
  });

  it('dekont tek başına para kaydı, bildirim ya da onay talebi doğurmaz; yükleyen ve zaman denetim izindedir', async () => {
    await t.addB();
    await t.credit(t.b, 100);
    const before = await t.snapshot();
    const approvals = await t.db.officeApprovalRequest.count({ where: { tenantId: t.w.tenantId } });
    const started = Date.now();
    const receipt = await uploaded({ clientId: t.b });
    expect(await t.snapshot()).toEqual(before);
    expect(await t.db.officeApprovalRequest.count({ where: { tenantId: t.w.tenantId } })).toBe(approvals);

    const audits = await t.db.auditLog.findMany({ where: { tenantId: t.w.tenantId, entityType: 'CaseDocument' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'CASE_RECEIPT_UPLOADED', entityId: receipt, userId: t.w.adminId,
      metadata: { caseId: t.w.caseId, clientId: t.b, fileSize: pdf().length, mimeType: 'application/pdf', sha256: createHash('sha256').update(pdf()).digest('hex') },
    });
    expect(audits[0].createdAt.getTime()).toBeGreaterThanOrEqual(started - 5_000);
    expect(JSON.stringify(audits[0])).not.toContain('ubat'); // dosya adı denetim izine yazılmaz
    const [row] = (await list()).body.receipts;
    expect(row).toMatchObject({ id: receipt, title: NAME, fileName: NAME, clientId: t.b, uploadedBy: expect.any(String) });
    expect(JSON.stringify(row)).not.toContain('dekont_'); // saklanan ad yanıta çıkmaz
  });

  it('ortak dosyada müvekkil seçilmeden yüklenmez; dosyaya bağlı olmayan ya da başka büronun müvekkili aynı reddi alır', async () => {
    await t.addB();
    expect(await refusedWith(await upload(), 400, 'RECEIPT_CLIENT_REQUIRED')).toMatch(/hangi müvekkile ait/);
    await refusedWith(await upload({ clientId: '' }), 400, 'RECEIPT_CLIENT_REQUIRED');
    const stranger = await t.db.client.create({ data: { tenantId: t.w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Bagsiz' } });
    const foreign = await t.db.client.create({ data: { tenantId: t.w.foreignTenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Yabanci' } });
    const messages = [];
    // Owner kararı 27.12.2026, soru 17-B: izni olmayan müvekkil adıyla seçilirse ret mali izinden gelir; üçü ayırt edilemez.
    for (const clientId of [stranger.id, foreign.id, 'yok']) messages.push(await refusedWith(await upload({ clientId }), 403, 'CLIENT_FINANCE_SCOPE_DENIED'));
    expect(new Set(messages).size).toBe(1);
    await t.grantFinance(t.w.adminId); // izin verilse de dosyaya bağlı olmayan müvekkil seçilemez
    await refusedWith(await upload({ clientId: stranger.id }), 400, 'ADVANCE_CLIENT_INVALID');
  });

  it('tek müvekkilli dosyada seçim istenmez; müvekkili olmayan dosyaya yüklenmez', async () => {
    await uploaded();
    expect((await list()).body.receipts).toEqual([expect.objectContaining({ clientId: t.a })]);
    await t.db.caseDocument.deleteMany({ where: { caseId: t.w.caseId } });
    rmSync(join(root, 'case-documents', t.w.tenantId), { recursive: true, force: true });
    const empty = await t.db.case.create({ data: { tenantId: t.w.tenantId, fileNumber: `SENT-${t.w.suffix}`, type: 'GENERAL_EXECUTION' } });
    await t.grantView(t.w.adminId, EXPENSE_VIEW_ALL_KEY);
    await refusedWith(await upload({}, { caseId: empty.id }), 400, 'RECEIPT_CLIENT_MISSING');
  });

  it('müvekkil ayrımı: bir müvekkilin listesinde ötekinin dekontu, adı ve içeriği yoktur', async () => {
    await t.addB();
    const forA = await uploaded({ clientId: t.a, title: 'A dekontu' });
    const forB = await uploaded({ clientId: t.b, title: 'B dekontu' }, { file: pdf('b') });
    const lawyer = await caseLawyer();
    for (const [clientId, own, other] of [[t.a, forA, forB], [t.b, forB, forA]]) {
      const { body } = await list(lawyer, clientId);
      expect(body.receipts.map((row: Row) => row.id)).toEqual([own]);
      expect(body.clients.map((client: Row) => client.id)).toEqual([clientId]);
      expect(JSON.stringify(body)).not.toContain(other);
    }
    // Müvekkil belirtilmeden bütün dekontlar yalnız mali yazım yetkilisine gelir.
    const refused = await list(lawyer);
    expect([refused.status, refused.body.code, JSON.stringify(refused.body).includes('dekontu')]).toEqual([403, 'ADVANCE_SHARED_CASE', false]);
    expect((await list()).body.receipts.map((row: Row) => row.id).sort()).toEqual([forA, forB].sort());
  });

  it('mali yazım yetkilisi de müvekkil belirtince yalnız onun adını ve kimliğini alır; başka dekont olduğu yalnız canSeeAll ile bildirilir', async () => {
    await t.addB();
    const forA = await uploaded({ clientId: t.a });
    const forB = await uploaded({ clientId: t.b }, { file: pdf('b') });
    const all = (await list()).body;
    expect(all.clients.map((client: Row) => client.id).sort()).toEqual([t.a, t.b].sort());
    const nameOf = (id: string) => all.clients.find((client: Row) => client.id === id).name as string;
    for (const [clientId, own, otherId, otherReceipt] of [[t.a, forA, t.b, forB], [t.b, forB, t.a, forA]]) {
      const { body } = await list(t.w.adminId, clientId);
      expect(body.clients).toEqual([{ id: clientId, name: nameOf(clientId), detached: false }]);
      expect(body.receipts.map((row: Row) => row.id)).toEqual([own]);
      for (const secret of [otherId, nameOf(otherId), otherReceipt]) expect(JSON.stringify(body)).not.toContain(secret);
      expect([body.canSeeAll, body.selectionRequired, body.canUpload]).toEqual([true, true, true]);
    }
  });

  it('müvekkil dosyadan ayrılınca onun dekontu, dosyanın kalan tek müvekkilinin görünümüne girmez', async () => {
    await t.addB();
    const forB = await uploaded({ clientId: t.b });
    await t.db.caseClient.delete({ where: { id: t.linkB } });
    const lawyer = await caseLawyer();
    for (const res of [await list(lawyer), await list(lawyer, t.a)]) expect([res.status, res.body.receipts]).toEqual([200, []]);
    expect((await content(forB, lawyer)).status).toBe(404);
    expect((await list()).body.receipts.map((row: Row) => row.id)).toEqual([forB]); // mali yetkili belgeli düzeltme için görür
  });

  it('dayanak yalnız ilgili müvekkilin dekontu olur; ötekinin dekontu yokmuş gibi reddedilir', async () => {
    await t.addB();
    const c = await t.addClient('Ucuncu');
    const movement = await t.legacy(300);
    const forC = await uploaded({ clientId: c.id }, { file: pdf('c') });
    const refused = await t.requestOwner(movement, t.b, { documentRef: forC });
    expect([refused.status, refused.body.code]).toEqual([400, 'ADVANCE_EVIDENCE_INVALID']);
    const missing = await t.requestOwner(movement, t.b, { documentRef: 'yok' });
    expect(missing.body.message).toBe(refused.body.message);
    // Düzeltmede önceki sahibin dekontu da kanıttır: paranın kimden geldiğini o gösterir.
    const forB = await uploaded({ clientId: t.b });
    expect((await t.assign(movement, t.b, undefined, { documentRef: forB })).status).toBe(201);
    const current = await t.db.balanceLedgerOwner.findFirstOrThrow({ where: { balanceLedgerId: movement } });
    expect((await t.assign(movement, t.a, current.id, { documentRef: forB })).status).toBe(201);
  });

  it('ödeme düzeltmesinde yalnız talebin müvekkilinin dekontu listelenir ve kabul edilir', async () => {
    await t.addB();
    const payment = await t.payA(200);
    await t.expectSpent('debit', t.a, 150);
    const forA = await uploaded({ clientId: t.a });
    const forB = await uploaded({ clientId: t.b }, { file: pdf('b') });
    const options = await t.http.get(t.w.adminId, `/expense-requests/${t.w.expenseRequestId}/payments/reversal-options`);
    expect(options.body.documents.map((row: Row) => row.id)).toEqual([forA]);
    expect((await t.requestCorrection(payment, forB)).body.code).toBe('ADVANCE_EVIDENCE_INVALID');
    expect((await t.requestCorrection(payment, forA)).body.status).toBe('PENDING_APPROVAL');
  });

  it('yetki: dosya bağı ya da büro geneli masraf izni gerekir; hesap rolü tek başına yetmez (bayraklar kapalıyken de)', async () => {
    const lawyer = await caseLawyer();
    const outsider = await t.restrictedPartner(); // ADMIN hesabı, ortak; dosyaya bağlı değil
    const id = await uploaded({}, { actor: lawyer });
    for (const res of [await list(outsider), await content(id, outsider), await upload({}, { actor: outsider, file: pdf('x') })]) {
      expect([res.status, res.body.code]).toEqual([403, 'RECEIPT_ACCESS_DENIED']);
      expect(res.body.message).toMatch(/dosyaya atan|masraf görüntüleme izni/);
    }
    await t.grantView(outsider, EXPENSE_VIEW_ALL_KEY);
    expect([(await list(outsider)).status, (await content(id, outsider)).status]).toEqual([200, 200]);
    expect(await t.db.caseDocument.count({ where: { caseId: t.w.caseId } })).toBe(1);
  });

  it('yetki: yalnız izleyen hesap yükleyemez; dosya görünüm kapsamı açıkken görevli olmayan 404 alır', async () => {
    const viewer = await caseLawyer('izleyen', 'VIEWER');
    expect((await upload({}, { actor: viewer })).status).toBe(403);
    process.env[CASE_VIEW_SCOPE_FLAG] = 'true';
    const stranger = await createWorldUser(t.db, t.w, 'gorevsiz', 'USER');
    await t.grantFinance(stranger);
    for (const res of [await list(stranger), await content('yok', stranger), await upload({}, { actor: stranger })]) expect(res.status).toBe(404);
    await refusedWith(await list(stranger), 404, undefined);
  });

  it('büro sınırı: başka büronun dosyası ve başka dosyanın dekontu yokmuş gibi 404 döner', async () => {
    const id = await uploaded();
    const foreign = await t.db.case.create({ data: { tenantId: t.w.foreignTenantId, fileNumber: `YAB-${t.w.suffix}`, type: 'GENERAL_EXECUTION' } });
    const other = await t.db.case.create({ data: { tenantId: t.w.tenantId, fileNumber: `BSK-${t.w.suffix}`, type: 'GENERAL_EXECUTION', clientId: t.a } });
    await t.grantView(t.w.adminId, EXPENSE_VIEW_ALL_KEY);
    for (const res of [await list(undefined, undefined, foreign.id), await upload({}, { caseId: foreign.id }), await content(id, undefined, foreign.id), await content(id, undefined, other.id), await content('yok')]) {
      expect(res.status).toBe(404);
    }
    // Dekont olmayan dosya evrakı bu uçtan ne listelenir ne indirilir.
    const plain = await t.evidence('Sentetik evrak');
    expect((await content(plain)).status).toBe(404);
    expect((await list()).body.receipts.map((row: Row) => row.id)).toEqual([id]);
  });

  it('içerik: aynı baytlar, sabit tür ve ad, indirme olarak; dosya diskte değişmişse verilmez', async () => {
    const id = await uploaded({}, { file: PNG, name: 'x.png', type: 'image/png' });
    const res = await content(id).buffer(true).parse((r, done) => { const parts: Buffer[] = []; r.on('data', (p: Buffer) => parts.push(p)); r.on('end', () => done(null, Buffer.concat(parts))); });
    expect(Buffer.compare(res.body, PNG)).toBe(0);
    expect(res.headers).toMatchObject({
      'content-type': 'image/png', 'content-disposition': 'attachment; filename="dekont.png"', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store',
    });
    const [stored] = files();
    writeFileSync(join(root, 'case-documents', t.w.tenantId, stored), Buffer.concat([PNG, Buffer.from('degisti')]));
    expect((await content(id)).status).toBe(404);
  });

  it('dosya denetimi: tür, gerçek içerik, boyut ve boş form Türkçe nedenle reddedilir; kayıt ve dosya kalmaz', async () => {
    const cases: [Parameters<typeof upload>[1], number, RegExp][] = [
      [{ file: null }, 400, /Dosya seçilmedi/],
      [{ file: Buffer.from('<script>1</script>'), name: 'a.html', type: 'text/html' }, 400, /PDF, JPG ya da PNG/],
      [{ file: Buffer.from('MZ sahte'), name: 'a.pdf', type: 'application/pdf' }, 400, /içeriği türüyle uyuşmuyor/],
      [{ file: PNG, name: 'a.pdf', type: 'application/pdf' }, 400, /içeriği türüyle uyuşmuyor/],
      [{ file: Buffer.alloc(0), name: 'a.pdf', type: 'application/pdf' }, 400, /içeriği türüyle uyuşmuyor/],
      [{ file: Buffer.concat([pdf(), Buffer.alloc(10 * 1024 * 1024)]) }, 413, /./],
    ];
    for (const [options, status, text] of cases) expect(await refusedWith(await upload({}, options), status, undefined)).toMatch(text);
    expect((await upload({ beklenmeyen: 'x' })).status).toBe(400);
  });

  it('ad temizleme: yol, denetim karakteri ve aşırı uzun ad saklanan ada ya da dizine karışmaz', async () => {
    await uploaded({}, { name: '../../kaçak\\..\\dekont.pdf' });
    await uploaded({ title: `  Baş\u0007lık\u202e  ` }, { file: pdf('2'), name: `${'u'.repeat(400)}.pdf` });
    expect(files()).toHaveLength(2);
    for (const file of files()) expect(file).toMatch(/^dekont_[0-9a-f-]{36}\.pdf$/);
    const rows: Row[] = (await list()).body.receipts;
    for (const row of rows) {
      expect(row.fileName).not.toMatch(/[\\/\u0000-\u001f\u202e]/);
      expect(row.fileName.length).toBeLessThanOrEqual(200);
    }
    expect(rows.map((row) => row.title)).toContain('Başlık');
  });

  it('aynı dosya aynı müvekkile ikinci kez, eş zamanlı da olsa, tek kayıttır', async () => {
    await t.addB();
    const results = await Promise.all([1, 2, 3].map(() => upload({ clientId: t.a })));
    expect(results.map((res) => res.status)).toEqual([201, 201, 201]);
    expect(new Set(results.map((res) => res.body.receiptId)).size).toBe(1);
    expect(results.filter((res) => res.body.status === 'ALREADY_UPLOADED')).toHaveLength(2);
    expect(files()).toHaveLength(1);
    expect(await t.db.auditLog.count({ where: { tenantId: t.w.tenantId, action: 'CASE_RECEIPT_UPLOADED' } })).toBe(1);
    await uploaded({ clientId: t.b }); // öteki müvekkilde aynı dosya ayrı kayıttır, varlığı söylenmez
  });

  it('kayıt yazılamazsa dosya da kalmaz', async () => {
    const name = `dekont_audit_red_${t.w.suffix.replace(/\W/g, '')}`;
    await t.db.$executeRawUnsafe(`CREATE FUNCTION "${name}"() RETURNS trigger AS $$ BEGIN IF NEW."action" = 'CASE_RECEIPT_UPLOADED' THEN RAISE EXCEPTION 'sentetik'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await t.db.$executeRawUnsafe(`CREATE TRIGGER "${name}" BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION "${name}"()`);
    try {
      expect((await upload()).status).toBe(500);
    } finally {
      await t.db.$executeRawUnsafe(`DROP TRIGGER "${name}" ON "AuditLog"`);
      await t.db.$executeRawUnsafe(`DROP FUNCTION "${name}"()`);
    }
    expect([await t.db.caseDocument.count({ where: { caseId: t.w.caseId } }), files()]).toEqual([0, []]);
  });

  it('dekont değiştirilemez ve silinemez: böyle bir uç yok', async () => {
    const id = await uploaded();
    const server = t.app.getHttpServer();
    for (const method of ['put', 'patch', 'delete'] as const) {
      for (const path of [`${base()}/${id}`, `${base()}/${id}/content`, base()]) {
        expect([method, path, (await request(server)[method](path).set('x-test-user-id', t.w.adminId)).status]).toEqual([method, path, 404]);
      }
    }
    expect(readFileSync(join(root, 'case-documents', t.w.tenantId, files()[0]))).toEqual(pdf());
  });
});
