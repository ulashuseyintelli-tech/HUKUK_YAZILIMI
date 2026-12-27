// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { AuditService } from '../../audit/audit.service';
import { CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { createWorldUser, numberTrace } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Owner kararı 27.12.2026, soru 64 (A) — hareketlerle açıklanamayan avans bakiyesi farkı: belgeli, gerekçeli ve iki kişi onaylı düzeltme
 * kaydı. Yeni satır eklenir; eski satır ve dosya bakiyesi değişmez, sınır kalkar. Gerçek HTTP + tek kullanımlık PostgreSQL; sentetik.
 */
describeAdvanceDb('soru 64 (A) — açıklanamayan bakiye farkının düzeltmesi', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const base = () => `/cases/${t.w.caseId}/balance/difference`;
  const requests = () => t.db.officeApprovalRequest.findMany({ where: { tenantId: t.w.tenantId, actionCode: 'ADVANCE_BALANCE_DIFFERENCE' }, orderBy: { createdAt: 'asc' } });
  /** Bakiye, satırların toplamından `by` kadar ayrılır (eski, nedeni bilinmeyen fark). */
  const drift = (by: number) => t.db.caseBalance.update({ where: { caseId: t.w.caseId }, data: { balance: { increment: by } } });
  const ask = async (amount: string, clientId: string, extra: Row = {}, actor = t.w.adminId) =>
    t.http.post(actor, base(), { amount, clientId, reason: 'Sentetik fark gerekçesi', documentRef: extra.documentRef ?? await t.evidence(), ...extra });
  const open = async (amount: string, clientId: string, extra: Row = {}): Promise<string> => {
    const res = await ask(amount, clientId, extra);
    expect([res.status, res.body.code, res.body.status]).toEqual([201, undefined, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };
  const difference = async () => (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.balanceDifference;
  const adjustments = () => t.db.balanceLedger.findMany({ where: { tenantId: t.w.tenantId, type: 'ADJUST' }, include: { owners: true } });

  it('karar örneği: talep hiçbir kayıt yazmaz; onayla neden yazılır, eski satırlar ve bakiye aynı kalır, sınır kalkar', async () => {
    await t.opening(2000, 3000);
    await drift(-300);
    expect(await t.shownAdvances()).toEqual({ [t.a]: '1700.00', [t.b]: '2700.00' }); // 300 herkesten düşülüyor
    expect(await difference()).toBe('-300.00');
    const preview = await t.http.get(t.w.adminId, `${base()}/preview?clientId=${t.a}&amount=300`);
    expect([preview.status, preview.body.clients]).toEqual([200, [{ clientId: t.a, name: expect.any(String), advanceBefore: '1700.00', advanceAfter: '1700.00', openAmount: '0.00' }]]);
    expect(preview.body.othersNote).toContain('öteki müvekkillerin');
    expect(preview.body.othersNote).not.toMatch(/\d|Synthetic/);
    const before = await t.snapshot();
    const id = await open('300.00', t.a);
    expect(await t.snapshot()).toEqual(before);
    expect((await t.approve(id, t.w.adminId)).status).toBeGreaterThanOrEqual(400); // kendi talebini onaylayamaz
    expect(await t.snapshot()).toEqual(before);
    expect((await t.approve(id)).status).toBe(201);

    const after = await t.snapshot();
    const added = await adjustments();
    expect(added).toEqual([expect.objectContaining({
      source: 'balance_difference', sourceId: null, postingKey: `balance-difference|${id}`, createdById: t.w.adminId,
      owners: [expect.objectContaining({ clientId: t.a, basis: 'DOCUMENTED', reason: 'Sentetik fark gerekçesi', createdById: t.w.adminId })],
    })]);
    expect(Number(added[0].amount)).toBe(-300);
    expect([after.account.balance, after.journals, after.notifications]).toEqual([before.account.balance, before.journals, before.notifications]);
    expect(after.ledger.filter((row: Row) => row.id !== added[0].id)).toEqual(before.ledger);
    expect(await t.shownAdvances()).toEqual({ [t.a]: '1700.00', [t.b]: '3000.00' });
    expect(await difference()).toBeUndefined();
    expect((await t.db.auditLog.findFirstOrThrow({ where: { tenantId: t.w.tenantId, action: 'ADVANCE_BALANCE_DIFFERENCE_RECORDED' } })).metadata)
      .toMatchObject({ clientId: t.a, amount: '300.00', differenceBefore: '-300.00', approvedById: await t.secondPartner(), officeApprovalRequestId: id });
    await t.expectSpent('debit', t.b, 3000);
    await t.expectSpent('debit', t.a, 1700);
    await t.expectClientRefused('debit', t.a, 0.01);
  });

  it('fark müvekkiller arasında ayrı belgeli taleplerle ayrılabilir; tutar kalan farkı aşamaz, fark tahminle bölünmez', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    expect((await ask('300.01', t.a)).body.code).toBe('ADVANCE_DIFFERENCE_AMOUNT_INVALID');
    expect((await t.approve(await open('100', t.a))).status).toBe(201);
    expect(await difference()).toBe('-200.00');
    expect((await ask('200.01', t.b)).body.code).toBe('ADVANCE_DIFFERENCE_AMOUNT_INVALID');
    expect((await t.approve(await open('200', t.b))).status).toBe(201);
    expect(await t.shownAdvances()).toEqual({ [t.a]: '900.00', [t.b]: '800.00' });
    expect((await ask('1', t.a)).body.code).toBe('ADVANCE_DIFFERENCE_NONE');
  });

  it('dosya ekstresi düzeltmeyi yalnız seçilen müvekkile, gerekçe satırıyla taşır; öteki ekstre değişmez', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    expect((await t.approve(await open('300', t.b))).status).toBe(201);
    expect([await t.statementAdvance(t.b), await t.statementAdvance(t.a)]).toEqual([700, 1000]);
  });

  it('bakiye hareketlerin toplamından YÜKSEKSE düzeltme açılmaz: kaynağı bilinmeyen para kimsenin avansına yazılmaz', async () => {
    await t.opening(1000, 1000);
    await drift(250);
    expect(await difference()).toBe('250.00');
    const before = await t.snapshot();
    expect((await ask('250', t.a)).body.code).toBe('ADVANCE_DIFFERENCE_SURPLUS');
    expect([await t.snapshot(), await requests()]).toEqual([before, []]);
  });

  it.each([
    ['belgesiz', { documentRef: 'yok' }, 'ADVANCE_EVIDENCE_INVALID'],
    ['sıfır', { amount: '0' }, 'ADVANCE_DIFFERENCE_AMOUNT_INVALID'],
    ['dosyaya bağlı olmayan müvekkil', { clientId: 'yok' }, 'ADVANCE_CLIENT_INVALID'],
  ])('%s talep açılmaz', async (_name, extra, code) => {
    await t.opening(1000, 1000);
    await drift(-300);
    const res = await ask('300', t.a, extra);
    expect([res.status, res.body.code, (await requests()).length]).toEqual([400, code, 0]);
  });

  it('gerekçesiz ya da üç ondalıklı tutar 400; yetkisiz kişi talep açamaz ve farkı göremez', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    expect((await ask('300', t.a, { reason: ' ' })).status).toBe(400);
    expect((await ask('1.005', t.a)).status).toBe(400);
    const reader = await createWorldUser(t.db, t.w, 'okur');
    expect((await ask('300', t.a, {}, reader)).status).toBe(403);
    expect((await t.http.get(reader, `${base()}/preview?clientId=${t.a}&amount=300`)).status).toBe(403);
    const seen = await t.http.get(reader, `/cases/${t.w.caseId}/balance/ownership?clientId=${t.a}`);
    expect([seen.status, 'balanceDifference' in seen.body]).toEqual([200, false]);
    expect(await requests()).toEqual([]);
  });

  it('talep ile onay arasında fark ya da müvekkilin avansı değiştiyse kayıt yazılmaz, talep beklemede kalır', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const id = await open('300', t.a);
    await drift(-50);
    const before = await t.snapshot();
    expect((await t.approve(id)).body.code).toBe('OFFICE_APPROVAL_REQUEST_STALE');
    expect(await t.snapshot()).toEqual(before);
    expect((await requests()).map((row) => [row.status, row.executionStatus])).toEqual([['PENDING_APPROVAL', 'NOT_RUN']]);
  });

  it('mükerrer istek: aynı içerik tek talep, aynı onay iki kez aynı anda gelse de tek düzeltme satırı', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const documentRef = await t.evidence();
    const twice = await Promise.all([ask('300', t.a, { documentRef }), ask('300.00', t.a, { documentRef })]);
    expect(twice.map((res) => res.status)).toEqual([201, 201]);
    expect(new Set(twice.map((res) => res.body.officeApprovalRequestId)).size).toBe(1);
    const id = twice[0].body.officeApprovalRequestId;
    await t.secondPartner();
    const statuses = (await Promise.all([t.approve(id), t.approve(id)])).map((res) => res.status).sort();
    expect(statuses[0]).toBe(201);
    expect(statuses[1]).toBeGreaterThanOrEqual(400);
    expect(await adjustments()).toHaveLength(1);
  });

  it('aynı farkı kapatan iki ayrı talep aynı anda onaylanırsa yalnız biri yazılır', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const ids = [await open('300', t.a), await open('300', t.b)];
    await t.secondPartner();
    const results = await Promise.all(ids.map((id) => t.approve(id)));
    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    expect(await adjustments()).toHaveLength(1);
    expect((await requests()).filter((row) => row.status === 'PENDING_APPROVAL')).toHaveLength(1);
  });

  it('eş zamanlı gider ile onay birbirini ezmez: iki sırada da müvekkilin avansı aşılmaz', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const id = await open('300', t.b);
    await t.secondPartner();
    const [spent, approved] = await Promise.all([t.write('debit', t.b, 700), t.approve(id)]);
    expect([spent.status, [201, 409].includes(approved.status)]).toEqual([201, true]);
    expect((await t.shownAdvances())[t.b]).toBe('0.00');
  });

  it('yarıda hata: denetim kaydı yazılamazsa karar, satır ve sahip kaydı birlikte geri alınır; yeniden onay çalışır', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const id = await open('300', t.a);
    const before = await t.snapshot();
    const audit = t.app.get(AuditService, { strict: false });
    const original = audit.logInTransaction.bind(audit);
    const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx: any, input: any) => {
      if (input.action === 'ADVANCE_BALANCE_DIFFERENCE_RECORDED') throw new Error('sentetik yarıda hata');
      return original(tx, input);
    });
    expect((await t.approve(id)).status).toBe(500);
    spy.mockRestore();
    expect([await t.snapshot(), (await requests())[0].status, (await requests())[0].executionStatus]).toEqual([before, 'PENDING_APPROVAL', 'NOT_RUN']);
    expect((await t.approve(id)).status).toBe(201);
    expect(await adjustments()).toHaveLength(1);
  });

  it('talep edenin yetkisi onaydan önce alındıysa kayıt yazılmaz', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const id = await open('300', t.a);
    await t.secondPartner();
    await t.db.lawyer.updateMany({ where: { userId: t.w.adminId }, data: { lawyerRank: 'LAWYER' } });
    const before = await t.snapshot();
    expect((await t.approve(id)).body.code).toBe('OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED');
    expect(await t.snapshot()).toEqual(before);
  });

  describe('müvekkil mali izni (soru 17-B) açıkken', () => {
    const saved = process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    beforeEach(() => { delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; });
    afterEach(() => { if (saved === undefined) delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; else process.env.OFFICE_CLIENT_FINANCE_SCOPE = saved; });
    const grant = (userId: string, clientId: string) => t.grantView(userId, `office.client_finance.view:${clientId}`);

    it('müvekkillerden birinin mali izni eksik olan ne farkı görür ne talep açar ne onaylar; tutar hiçbir yanıtta geçmez', async () => {
      for (const id of [t.a]) await grant(t.w.adminId, id);
      await t.addB();
      await grant(t.w.adminId, t.b);
      await t.credit(t.a, 1000);
      await drift(-777.43);
      const partial = await t.secondPartner();
      await grant(partial, t.a);
      const id = await open('777.43', t.a);
      const refused = [
        await t.http.get(partial, `/cases/${t.w.caseId}/balance/ownership`), await t.http.get(partial, `${base()}/preview?clientId=${t.a}&amount=777.43`),
        await ask('777.43', t.a, {}, partial), await t.approve(id, partial), await t.http.get(partial, `/office-approvals/${id}`), await t.http.get(partial, '/office-approvals/inbox'),
      ];
      expect(refused.slice(0, 4).every((res) => res.status === 403 || res.status === 404)).toBe(true);
      for (const res of refused) {
        expect(JSON.stringify(res.body)).not.toMatch(numberTrace('777'));
        expect(JSON.stringify(res.body)).not.toContain('balance_difference');
      }
      expect(await adjustments()).toHaveLength(0);
      await grant(partial, t.b);
      await t.approveOnceAppointed(id, partial);
      expect(await adjustments()).toHaveLength(1);
    });
  });

  it('masraf görünümü kısıtlı onaycı etkisini göremediği düzeltmeye karar veremez', async () => {
    await t.opening(1000, 1000);
    await t.payA(100);
    await drift(-300);
    const id = await open('300', t.a);
    const restricted = await t.restrictedApprover();
    await t.grantView(t.w.adminId, CASE_VIEW_ALL_KEY);
    process.env[EXPENSE_VIEW_SCOPE_FLAG] = 'true';
    process.env[CASE_VIEW_SCOPE_FLAG] = 'true';
    try {
      expect((await t.approve(id, restricted)).status).toBe(403);
      expect(await adjustments()).toHaveLength(0);
    } finally {
      delete process.env[EXPENSE_VIEW_SCOPE_FLAG];
      delete process.env[CASE_VIEW_SCOPE_FLAG];
    }
  });
});
