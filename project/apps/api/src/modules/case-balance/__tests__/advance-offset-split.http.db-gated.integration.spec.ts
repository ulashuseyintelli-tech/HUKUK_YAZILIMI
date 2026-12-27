// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { AuditService } from '../../audit/audit.service';
import { numberTrace } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Owner kararı 27.12.2026, soru 12 (A) — tahsilat dağıtımının avans mahsubu belgeyle ve ikinci kişinin onayıyla "borç kapattı" /
 * "serbest avans" diye ayrılır. Serbest kısım kullanılabilir avansa tam bir kez girer; ekstre değişmez. Gerçek HTTP + PostgreSQL.
 */
describeAdvanceDb('soru 12 (A) — avans mahsubunun ayrılması', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const base = (ledgerId: string) => `/cases/${t.w.caseId}/balance/ledger/${ledgerId}/offset-split`;
  const requests = () => t.db.officeApprovalRequest.findMany({ where: { tenantId: t.w.tenantId, actionCode: 'ADVANCE_OFFSET_SPLIT' }, orderBy: { createdAt: 'asc' } });
  const splits = () => t.db.$queryRaw<Row[]>`SELECT * FROM "AdvanceOffsetSplit" WHERE "tenantId" = ${t.w.tenantId}`;
  const listed = async () => (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body as Row;
  /** A 400, B 300 avanslı ortak dosya + B lehine 500 mahsup; mahsup satırının kimliği. */
  const offsetForB = async (): Promise<string> => {
    await t.opening(400, 300);
    await t.postOffsetForB(500);
    return (await t.db.balanceLedger.findFirstOrThrow({ where: { tenantId: t.w.tenantId, source: { startsWith: 'disposition_line:' } } })).id;
  };
  const ask = async (ledgerId: string, closedAmount: string, freeAmount: string, extra: Row = {}, actor = t.w.adminId) => t.http.post(actor, base(ledgerId), {
    closedAmount, freeAmount, reason: 'Sentetik ayrım gerekçesi', documentRef: extra.documentRef ?? await t.evidence(), clientNamedInDocument: true, ...extra,
  });
  const open = async (ledgerId: string, closed: string, free: string, extra: Row = {}): Promise<string> => {
    const res = await ask(ledgerId, closed, free, extra);
    expect([res.status, res.body.code, res.body.status]).toEqual([201, undefined, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };

  it('karar örneği: onaya kadar hiçbir şey değişmez; serbest kısım avansa bir kez girer, borç kapatan kısım girmez, ekstre aynı kalır', async () => {
    const ledgerId = await offsetForB();
    const statement = await t.statementAdvance(t.b);
    const preview = await t.http.get(t.w.adminId, `${base(ledgerId)}/preview?freeAmount=200`);
    expect([preview.status, preview.body.clients]).toEqual([200, [{ clientId: t.b, name: expect.any(String), advanceBefore: '300.00', advanceAfter: '500.00', openAmount: '0.00' }]]);
    const before = await t.snapshot();
    const id = await open(ledgerId, '300', '200');
    expect([await t.snapshot(), (await splits()).length]).toEqual([before, 0]);
    expect((await listed()).rows.find((row: Row) => row.id === ledgerId)).toMatchObject({ offsetInReview: true, splitPending: true });
    expect((await t.approve(id, t.w.adminId)).status).toBeGreaterThanOrEqual(400);
    expect((await t.approve(id)).status).toBe(201);

    const after = await t.snapshot();
    expect([after.ledger, after.owners, after.journals, after.notifications]).toEqual([before.ledger, before.owners, before.journals, before.notifications]);
    expect(Number(after.account.balance) - Number(before.account.balance)).toBe(200);
    expect(await splits()).toEqual([expect.objectContaining({ balanceLedgerId: ledgerId, reason: 'Sentetik ayrım gerekçesi', clientNamedInDocument: true, approvalRequestId: id, createdById: t.w.adminId, approvedById: await t.secondPartner() })]);
    expect(await t.shownAdvances()).toEqual({ [t.a]: '400.00', [t.b]: '500.00' });
    const list = await listed();
    const row = list.rows.find((entry: Row) => entry.id === ledgerId);
    expect([row.offsetInReview, row.offsetSplit, list.clients.map((client: Row) => client.offsetInReview), list.balanceDifference]).toEqual([
      undefined, expect.objectContaining({ closedAmount: '300.00', freeAmount: '200.00' }), [undefined, undefined], undefined]);
    expect(await t.statementAdvance(t.b)).toBe(statement); // mahsup ekstrede zaten vardı: ikinci kez sayılmaz
    await t.expectSpent('debit', t.b, 500);
    await t.expectClientRefused('debit', t.b, 0.01);
    await t.expectSpent('debit', t.a, 400);
  });

  it('bir kez ayrılan mahsup ikinci kez ayrılamaz; ayrım kaydı değiştirilemez ve silinemez', async () => {
    const ledgerId = await offsetForB();
    expect((await t.approve(await open(ledgerId, '0', '500'))).status).toBe(201);
    const before = await t.snapshot();
    expect((await ask(ledgerId, '0', '500')).body.code).toBe('ADVANCE_OFFSET_NOT_SPLITTABLE');
    await expect(t.db.$executeRaw`UPDATE "AdvanceOffsetSplit" SET "freeAmount" = 1 WHERE "balanceLedgerId" = ${ledgerId}`).rejects.toThrow(/immutable/);
    await expect(t.db.$executeRaw`DELETE FROM "AdvanceOffsetSplit" WHERE "balanceLedgerId" = ${ledgerId}`).rejects.toThrow(/cannot be deleted/);
    expect(await t.snapshot()).toEqual(before);
  });

  it('tamamı borç kapattıysa avans değişmez, "incelemede" kalkar', async () => {
    const ledgerId = await offsetForB();
    const file = await t.fileBalance();
    expect((await t.approve(await open(ledgerId, '500', '0'))).status).toBe(201);
    expect([await t.fileBalance(), await t.shownAdvances()]).toEqual([file, { [t.a]: '400.00', [t.b]: '300.00' }]);
    expect((await listed()).clients.some((client: Row) => client.offsetInReview)).toBe(false);
  });

  it('belgede müvekkil adı yoksa tek belge yetmez: ikinci ve farklı destekleyici evrak ister; beyan verilmezse talep açılmaz', async () => {
    const ledgerId = await offsetForB();
    const documentRef = await t.evidence('Adsız dekont');
    const code = async (extra: Row) => (await ask(ledgerId, '300', '200', { documentRef, ...extra })).body.code;
    expect(await code({ clientNamedInDocument: undefined })).toBe('ADVANCE_DOCUMENT_NAME_REVIEW_REQUIRED');
    expect(await code({ clientNamedInDocument: false })).toBe('ADVANCE_SUPPORTING_EVIDENCE_REQUIRED');
    expect(await code({ clientNamedInDocument: false, supportingDocumentRef: documentRef })).toBe('ADVANCE_SUPPORTING_EVIDENCE_REQUIRED');
    expect(await code({ clientNamedInDocument: false, supportingDocumentRef: 'yok' })).toBe('ADVANCE_EVIDENCE_INVALID');
    expect(await requests()).toEqual([]);
    const supportingDocumentRef = await t.evidence('Müvekkil yazışması');
    expect((await t.approve(await open(ledgerId, '300', '200', { documentRef, clientNamedInDocument: false, supportingDocumentRef }))).status).toBe(201);
    expect((await splits())[0]).toMatchObject({ documentRef, supportingDocumentRef, clientNamedInDocument: false });
  });

  it('toplamı mahsuba eşit olmayan, biçimi bozuk ya da mahsup olmayan satır ayrılmaz', async () => {
    const ledgerId = await offsetForB();
    for (const [closed, free] of [['300', '200.01'], ['0', '499.99'], ['501', '0']]) expect((await ask(ledgerId, closed, free)).body.code).toBe('ADVANCE_OFFSET_SPLIT_TOTAL_INVALID');
    expect((await ask(ledgerId, '-1', '501')).status).toBe(400);
    const plain = (await t.db.balanceLedger.findFirstOrThrow({ where: { tenantId: t.w.tenantId, source: 'manual' } })).id;
    expect((await ask(plain, '0', '400')).body.code).toBe('ADVANCE_OFFSET_NOT_SPLITTABLE');
    expect((await ask('yok', '0', '400')).status).toBe(404);
    expect(await requests()).toEqual([]);
  });

  it('müvekkili belirlenmemiş eski mahsup önce sahibini ister', async () => {
    const ledgerId = await offsetForB();
    await t.db.collectionDispositionLine.updateMany({ where: { type: 'OFFSET_CLIENT_ADVANCE', disposition: { tenantId: t.w.tenantId } }, data: { caseClientId: null } });
    expect((await ask(ledgerId, '0', '500')).body.code).toBe('ADVANCE_OFFSET_OWNER_REQUIRED');
    expect((await t.assign(ledgerId, t.b, undefined, { offsetReviewed: true })).status).toBe(201);
    expect((await t.approve(await open(ledgerId, '0', '500'))).status).toBe(201);
    expect((await t.shownAdvances())[t.b]).toBe('800.00');
  });

  it('tek müvekkilli dosyada serbest kısım dosya bakiyesine bir kez eklenir', async () => {
    const ledgerId = await offsetForB();
    // B'nin başka izi kalmasın: dosyanın tek müvekkili A, mahsup A'nın.
    const link = await t.db.caseClient.findFirstOrThrow({ where: { caseId: t.w.caseId, clientId: t.a } });
    await t.db.collectionDispositionLine.updateMany({ where: { disposition: { tenantId: t.w.tenantId }, caseClientId: t.linkB }, data: { caseClientId: link.id } });
    await t.db.$executeRaw`UPDATE "CaseBalance" SET balance = 400 WHERE "caseId" = ${t.w.caseId}`;
    await t.db.balanceLedger.deleteMany({ where: { tenantId: t.w.tenantId, owners: { some: { clientId: t.b } } } });
    await t.db.caseClient.delete({ where: { id: t.linkB } });
    expect((await t.approve(await open(ledgerId, '300', '200'))).status).toBe(201);
    expect(await t.fileBalance()).toBe(600);
    await t.expectSpent('debit', undefined, 600);
  });

  it('dağıtımın tahsilatı iptal edildiyse ayrım yapılamaz; sonradan iptal edilirse serbest kısım kullanılamaz olur', async () => {
    const ledgerId = await offsetForB();
    const id = await open(ledgerId, '0', '500');
    const mark = (at: Date | null) => t.db.collectionDisposition.updateMany({ where: { tenantId: t.w.tenantId }, data: { manualReversalRequiredAt: at } });
    await mark(new Date());
    expect((await t.approve(id)).body.code).toBe('ADVANCE_OFFSET_NOT_SPLITTABLE');
    expect((await splits()).length).toBe(0);
    await mark(null);
    expect((await t.approve(id)).status).toBe(201);
    expect((await t.shownAdvances())[t.b]).toBe('800.00');
    await mark(new Date());
    expect(await t.shownAdvances()).toEqual({ [t.a]: '400.00', [t.b]: '300.00' });
    await t.expectClientRefused('debit', t.b, 301);
  });

  it('mükerrer ve eş zamanlı onay serbest kısmı iki kez eklemez; farklı ayrımın ikinci talebi yazılmaz', async () => {
    const ledgerId = await offsetForB();
    const ids = [await open(ledgerId, '300', '200'), await open(ledgerId, '0', '500')];
    await t.secondPartner();
    const results = await Promise.all([ids[0], ids[1], ids[0]].map((id) => t.approve(id)));
    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    const [split] = await splits();
    expect((await splits()).length).toBe(1);
    expect(await t.fileBalance()).toBe(700 + Number(split.freeAmount));
  });

  it('yarıda hata: denetim yazılamazsa ayrım, bakiye ve karar birlikte geri alınır', async () => {
    const ledgerId = await offsetForB();
    const id = await open(ledgerId, '300', '200');
    const before = await t.snapshot();
    const audit = t.app.get(AuditService, { strict: false });
    const original = audit.logInTransaction.bind(audit);
    const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx: any, input: any) => {
      if (input.action === 'ADVANCE_OFFSET_SPLIT_RECORDED') throw new Error('sentetik yarıda hata');
      return original(tx, input);
    });
    expect((await t.approve(id)).status).toBe(500);
    spy.mockRestore();
    expect([await t.snapshot(), await splits(), (await requests())[0].status]).toEqual([before, [], 'PENDING_APPROVAL']);
    expect((await t.approve(id)).status).toBe(201);
    expect(await t.fileBalance()).toBe(900);
  });

  it('talepten sonra müvekkilin avansı ya da talep edenin yetkisi değiştiyse yazılmaz', async () => {
    const ledgerId = await offsetForB();
    const id = await open(ledgerId, '300', '200');
    await t.expectSpent('debit', t.b, 10);
    expect((await t.approve(id)).body.code).toBe('OFFICE_APPROVAL_REQUEST_STALE');
    const fresh = await open(ledgerId, '300', '200');
    await t.db.lawyer.updateMany({ where: { userId: t.w.adminId }, data: { lawyerRank: 'LAWYER' } });
    expect((await t.approve(fresh)).body.code).toBe('OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED');
    expect(await splits()).toEqual([]);
  });

  describe('müvekkil mali izni (soru 17-B) açıkken', () => {
    const saved = process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    beforeEach(() => { delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; });
    afterEach(() => { if (saved === undefined) delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; else process.env.OFFICE_CLIENT_FINANCE_SCOPE = saved; });

    it('bir müvekkilin izni eksik olan ayıramaz, önizleyemez, onaylayamaz; tutar yanıtta geçmez', async () => {
      const grant = (userId: string, clientId: string) => t.grantView(userId, `office.client_finance.view:${clientId}`);
      await t.addB();
      for (const id of [t.a, t.b]) await grant(t.w.adminId, id);
      await t.credit(t.a, 400);
      await t.appointFinanceApprovers();
      await t.postOffsetForB(777.43);
      await t.dropSecondFinanceApprover();
      const ledgerId = (await t.db.balanceLedger.findFirstOrThrow({ where: { tenantId: t.w.tenantId, source: { startsWith: 'disposition_line:' } } })).id;
      const partial = await t.secondPartner();
      await grant(partial, t.a);
      const id = await open(ledgerId, '0', '777.43');
      const refused = [await ask(ledgerId, '0', '777.43', {}, partial), await t.http.get(partial, `${base(ledgerId)}/preview?freeAmount=777.43`), await t.approve(id, partial)];
      for (const res of refused) {
        expect([403, 404]).toContain(res.status);
        expect(JSON.stringify(res.body)).not.toMatch(numberTrace('777'));
      }
      expect(await splits()).toEqual([]);
      await grant(partial, t.b);
      await t.approveOnceAppointed(id, partial);
    });
  });
});
