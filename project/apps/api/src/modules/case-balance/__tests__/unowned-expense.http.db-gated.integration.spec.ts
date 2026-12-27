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
 * Owner kararı 27.12.2026, soru 14 (A) — müvekkili kalmamış dosyanın sonradan bulunan gideri "sahibi bekleyen gider" olarak kaydedilir:
 * belgeli, gerekçeli, iki kişi onaylı; yalnız büronun bütün müvekkillerine mali izni olan kişi görür; kimseye borç yazılmaz.
 */
describeAdvanceDb('soru 14 (A) — sahibi bekleyen gider', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const path = () => `/cases/${t.w.caseId}/unowned-expenses`;
  const table = () => t.db.$queryRaw<Row[]>`SELECT * FROM "UnownedExpense" WHERE "tenantId" = ${t.w.tenantId}`;
  const requests = () => t.db.officeApprovalRequest.findMany({ where: { tenantId: t.w.tenantId, actionCode: 'UNOWNED_EXPENSE_RECORD' } });
  /** Dosyanın tek müvekkili ayrılır; masraf talebi izi kalır. */
  const detach = async () => {
    await t.db.caseClient.deleteMany({ where: { caseId: t.w.caseId } });
    await t.db.case.update({ where: { id: t.w.caseId }, data: { clientId: null } });
  };
  const ask = async (extra: Row = {}, actor = t.w.adminId) => t.http.post(actor, path(), {
    amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Ayrılıktan sonra bulundu', documentRef: extra.documentRef ?? await t.evidence('Makbuz'), ...extra,
  });
  const open = async (extra: Row = {}, actor?: string): Promise<string> => {
    const res = await ask(extra, actor);
    expect([res.status, res.body.code, res.body.status]).toEqual([201, undefined, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };
  afterEach(async () => {
    // Kayıt silinemez; sentetik büro yalnız test bağlantısında, tetikleyici kapatılarak boşaltılır (dünyanın temizliğinden önce koşar).
    await t.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
      await tx.$executeRaw`DELETE FROM "UnownedExpense" WHERE "tenantId" = ${t.w.tenantId}`;
    }).catch(() => undefined);
  });

  it('karar örneği: talep kayıt yazmaz; onayla kaydedilir; avans, sahip, yevmiye, masraf talebi ve bildirim değişmez', async () => {
    await detach();
    const before = await t.snapshot();
    const expenses = await t.db.expenseRequest.findMany({ where: { tenantId: t.w.tenantId }, orderBy: { id: 'asc' } });
    const id = await open();
    expect(await table()).toEqual([]);
    expect((await t.http.get(t.w.adminId, path())).body).toMatchObject({ clientless: true, canRecord: true, pending: 1, rows: [] });
    expect((await t.approve(id, t.w.adminId)).status).toBeGreaterThanOrEqual(400);
    expect((await t.approve(id)).status).toBe(201);
    expect(await table()).toEqual([expect.objectContaining({ caseId: t.w.caseId, description: 'Posta makbuzu', approvalRequestId: id, createdById: t.w.adminId, approvedById: await t.secondPartner() })]);
    expect([await t.snapshot(), await t.db.expenseRequest.findMany({ where: { tenantId: t.w.tenantId }, orderBy: { id: 'asc' } })]).toEqual([before, expenses]);
    const list = await t.http.get(t.w.adminId, path());
    expect([list.status, list.body.pending, list.body.rows]).toEqual([200, 0, [expect.objectContaining({ amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Ayrılıktan sonra bulundu', documentRef: 'Makbuz' })]]);
    expect((await t.db.auditLog.findFirstOrThrow({ where: { tenantId: t.w.tenantId, action: 'UNOWNED_EXPENSE_RECORDED' } })).metadata).toMatchObject({ amount: '777.43', officeApprovalRequestId: id });
  });

  it('dosyada müvekkil varken açılmaz; talepten sonra müvekkil eklenirse onay yazmaz', async () => {
    expect((await ask()).body.code).toBe('UNOWNED_EXPENSE_CLIENT_PRESENT');
    await detach();
    const id = await open();
    await t.db.caseClient.create({ data: { caseId: t.w.caseId, clientId: t.a, role: 'ALACAKLI' } });
    expect((await t.approve(id)).body.code).toBe('UNOWNED_EXPENSE_CLIENT_PRESENT');
    expect(await table()).toEqual([]);
  });

  it('eksik ya da bozuk bilgi, ileri tarih ve başka dosyanın evrakı reddedilir', async () => {
    await detach();
    for (const extra of [{ amount: '0' }, { amount: '1.234' }, { amount: '-5' }, { currency: 'XXX' }, { expenseDate: '2026-02-30' }, { expenseDate: '2999-01-01' }, { reason: '  ' }, { description: '' }]) {
      expect([extra, (await ask(extra)).status]).toEqual([extra, 400]);
    }
    expect((await ask({ documentRef: 'yok' })).body.code).toBe('ADVANCE_EVIDENCE_INVALID');
    expect(await requests()).toEqual([]);
  });

  it('aynı gider ikinci kez yazılmaz: tekrar istek tek taleptir, eş zamanlı iki talepten yalnız biri yazılır', async () => {
    await detach();
    const documentRef = await t.evidence('Makbuz');
    const first = await open({ documentRef });
    expect(await open({ documentRef })).toBe(first);
    const second = await open({ documentRef, reason: 'Başka gerekçe' });
    await t.secondPartner();
    const results = await Promise.all([t.approve(first), t.approve(second), t.approve(first)]);
    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    expect((await table()).length).toBe(1);
    expect((await ask({ documentRef, reason: 'Üçüncü' })).body.code).toBe('UNOWNED_EXPENSE_DUPLICATE');
  });

  it('kayıt değiştirilemez, silinemez; dosya kaydıyla birlikte silinemez', async () => {
    await detach();
    expect((await t.approve(await open())).status).toBe(201);
    await expect(t.db.$executeRaw`UPDATE "UnownedExpense" SET amount = 1 WHERE "tenantId" = ${t.w.tenantId}`).rejects.toThrow(/immutable/);
    await expect(t.db.$executeRaw`DELETE FROM "UnownedExpense" WHERE "tenantId" = ${t.w.tenantId}`).rejects.toThrow(/cannot be deleted/);
    await expect(t.db.case.delete({ where: { id: t.w.caseId } })).rejects.toThrow();
    expect((await table()).length).toBe(1);
  });

  it('yarıda hata: denetim yazılamazsa kayıt ve karar birlikte geri alınır', async () => {
    await detach();
    const id = await open();
    const audit = t.app.get(AuditService, { strict: false });
    const original = audit.logInTransaction.bind(audit);
    const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx: any, input: any) => {
      if (input.action === 'UNOWNED_EXPENSE_RECORDED') throw new Error('sentetik yarıda hata');
      return original(tx, input);
    });
    expect((await t.approve(id)).status).toBe(500);
    spy.mockRestore();
    expect([await table(), (await requests())[0].status]).toEqual([[], 'PENDING_APPROVAL']);
    expect((await t.approve(id)).status).toBe(201);
  });

  describe('müvekkil mali izni (soru 17-B) açıkken', () => {
    const saved = process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    beforeEach(() => { delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; });
    afterEach(() => { if (saved === undefined) delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; else process.env.OFFICE_CLIENT_FINANCE_SCOPE = saved; });
    const grant = (userId: string, clientId: string) => t.grantView(userId, `office.client_finance.view:${clientId}`);

    it('izni eksik kişi kaydın varlığını ayırt edemez: aynı yanıt; onaylayamaz, talebi göremez; bütün izinlerle görür ve onaylar', async () => {
      // Büronun ikinci müvekkili başka bir dosyadadır; izin bu dosyanın değil BÜTÜN müvekkillerin iznidir.
      await t.addB();
      const other = await t.db.case.create({ data: { tenantId: t.w.tenantId, fileNumber: `BASKA-${t.w.tenantId}`, type: (await t.db.case.findUniqueOrThrow({ where: { id: t.w.caseId } })).type, clientId: t.b } as never });
      await detach();
      const partial = await t.secondPartner();
      await grant(partial, t.a);
      const empty = await t.http.get(partial, path());
      expect([empty.status, empty.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
      expect((await ask({}, partial)).body).toEqual(empty.body);
      for (const id of [t.a, t.b]) await grant(t.w.adminId, id);
      const id = await open();
      const pending = await t.http.get(partial, path());
      const seen = await t.http.get(partial, `/office-approvals/${id}`);
      const refused = await t.approve(id, partial);
      expect(refused.status).toBeGreaterThanOrEqual(403);
      expect(await table()).toEqual([]);
      await grant(partial, t.b);
      await t.approveOnceAppointed(id, partial);
      expect((await t.http.get(partial, path())).body.rows).toHaveLength(1);
      await t.db.permissionGrant.deleteMany({ where: { subjectUserId: partial, permissionKey: `office.client_finance.view:${t.b}` } });
      const recorded = await t.http.get(partial, path());
      expect([pending.body, recorded.body]).toEqual([empty.body, empty.body]);
      expect([pending.status, recorded.status]).toEqual([403, 403]);
      for (const res of [pending, seen, refused, recorded]) {
        expect(JSON.stringify(res.body)).not.toMatch(numberTrace('777'));
        expect(JSON.stringify(res.body)).not.toMatch(/Posta|Makbuz/);
      }
      await t.db.case.delete({ where: { id: other.id } });
    });
  });
});
