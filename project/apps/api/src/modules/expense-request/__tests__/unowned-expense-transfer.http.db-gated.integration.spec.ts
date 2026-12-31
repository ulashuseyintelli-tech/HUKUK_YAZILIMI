// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { AuditService } from '../../audit/audit.service';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from '../../case-balance/__tests__/client-advance-limit.fixture';

/**
 * Owner kararı 31.12.2026, S33 (A) — sahibi sonradan belli olan giderin müvekkile ya da büroya aktarımı: belgeli, gerekçeli, iki kişi
 * onaylı; bir gider bir kez aktarılır, ilk kayıt değişmez, müvekkile ileti çıkmaz. Gerçek HTTP + tek kullanımlık PostgreSQL; sentetik.
 */
describeAdvanceDb('S33 (A) — sahibi bekleyen giderin aktarımı', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
  const list = (actor = t.w.adminId) => t.http.get(actor, `/cases/${t.w.caseId}/unowned-expenses`);
  const transfers = () => t.db.$queryRaw<Row[]>`SELECT * FROM "UnownedExpenseTransfer" WHERE "tenantId" = ${t.w.tenantId}`;
  const expenses = () => t.db.expenseRequest.findMany({ where: { tenantId: t.w.tenantId }, orderBy: { id: 'asc' } });
  const detach = async () => {
    await t.db.caseClient.deleteMany({ where: { caseId: t.w.caseId } });
    await t.db.case.update({ where: { id: t.w.caseId }, data: { clientId: null } });
  };
  const attach = () => t.db.caseClient.create({ data: { caseId: t.w.caseId, clientId: t.a, role: 'ALACAKLI' } });
  /** Müvekkilsiz dosyada onaylanmış gider; kimliğini döner. */
  const expense = async (): Promise<string> => {
    await detach();
    const res = await t.http.post(t.w.adminId, `/cases/${t.w.caseId}/unowned-expenses`, {
      amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sonradan bulundu', documentRef: await t.evidence('Makbuz'),
    });
    expect((await t.approve(res.body.officeApprovalRequestId)).status).toBe(201);
    return (await t.db.unownedExpense.findFirstOrThrow({ where: { tenantId: t.w.tenantId } })).id;
  };
  const ask = async (id: string, extra: Row = {}, actor = t.w.adminId) => t.http.post(actor, `/cases/${t.w.caseId}/unowned-expenses/${id}/transfer`, {
    target: 'OFFICE', reason: 'Sahibi belli oldu', documentRef: extra.documentRef ?? await t.evidence('Yazı'), ...extra,
  });
  const open = async (id: string, extra: Row = {}): Promise<string> => {
    const res = await ask(id, extra);
    expect([res.status, res.body.code, res.body.status]).toEqual([201, undefined, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };
  afterEach(async () => {
    // Kayıtlar silinemez; sentetik büro yalnız test bağlantısında, tetikleyici kapatılarak boşaltılır (dünyanın temizliğinden önce koşar).
    await t.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
      await tx.$executeRaw`DELETE FROM "UnownedExpenseTransfer" WHERE "tenantId" = ${t.w.tenantId}`;
      await tx.$executeRaw`DELETE FROM "UnownedExpense" WHERE "tenantId" = ${t.w.tenantId}`;
    }).catch(() => undefined);
  });

  it('müvekkile aktarım: talep yazmaz; onayla tek masraf talebi doğar, ilk kayıt aynı kalır, ileti çıkmaz', async () => {
    const id = await expense();
    await attach();
    const [before, original, notifications] = [await expenses(), await t.db.unownedExpense.findUniqueOrThrow({ where: { id } }), await t.db.clientNotification.count({ where: { tenantId: t.w.tenantId } })];
    expect((await list()).body).toMatchObject({ canTransfer: true, clients: [{ id: t.a, name: expect.any(String) }] });
    const approval = await open(id, { target: 'CLIENT', clientId: t.a });
    expect([await expenses(), await transfers()]).toEqual([before, []]);
    expect((await list()).body.rows).toEqual([expect.objectContaining({ id, transferPending: true })]);
    expect((await t.approve(approval, t.w.adminId)).status).toBeGreaterThanOrEqual(400);
    expect((await t.approve(approval)).status).toBe(201);
    const created = (await expenses()).filter((row) => !before.some((old) => old.id === row.id));
    expect(created).toEqual([expect.objectContaining({ caseId: t.w.caseId, clientId: t.a, currency: 'TRY', createdById: t.w.adminId })]);
    expect(Number(created[0].totalAmount)).toBe(777.43);
    expect(await transfers()).toEqual([expect.objectContaining({ unownedExpenseId: id, target: 'CLIENT', expenseRequestId: created[0].id, approvedById: await t.secondPartner() })]);
    expect([await t.db.unownedExpense.findUniqueOrThrow({ where: { id } }), await t.db.clientNotification.count({ where: { tenantId: t.w.tenantId } })]).toEqual([original, notifications]);
    expect((await list()).body.rows[0].transfer).toMatchObject({ target: 'CLIENT', reason: 'Sahibi belli oldu', documentRef: 'Yazı', clientName: expect.any(String) });
    expect((await ask(id)).body.code).toBe('UNOWNED_EXPENSE_ALREADY_TRANSFERRED');
  });

  it('büroya aktarım: müvekkilsiz dosyada da kapanır; hiçbir masraf talebi, avans ya da yevmiye yazılmaz', async () => {
    const id = await expense();
    const before = [await t.snapshot(), await expenses()];
    expect((await t.approve(await open(id))).status).toBe(201);
    expect([await t.snapshot(), await expenses()]).toEqual(before);
    expect(await transfers()).toEqual([expect.objectContaining({ target: 'OFFICE', expenseRequestId: null })]);
    expect((await list()).body.rows[0].transfer).toMatchObject({ target: 'OFFICE', clientName: null });
  });

  it('eksik ya da yanlış hedef, belge ve gerekçe reddedilir; bağlı olmayan müvekkile aktarılmaz', async () => {
    const id = await expense();
    expect((await ask(id, { target: 'CLIENT' })).body.code).toBe('UNOWNED_EXPENSE_CLIENT_REQUIRED');
    expect((await ask(id, { target: 'CLIENT', clientId: t.a })).status).toBe(400); // dosyadan ayrılmış
    expect((await ask(id, { clientId: t.a })).body.code).toBe('UNOWNED_EXPENSE_CLIENT_NOT_ALLOWED');
    for (const extra of [{ target: 'BASKA' }, { reason: ' ' }, { documentRef: 'yok' }]) expect([extra, (await ask(id, extra)).status]).toEqual([extra, 400]);
    expect((await ask('yok')).status).toBe(404);
    expect(await t.db.officeApprovalRequest.count({ where: { tenantId: t.w.tenantId, actionCode: 'UNOWNED_EXPENSE_TRANSFER' } })).toBe(0);
  });

  it('eş zamanlı iki onaydan yalnız biri yazar; talepten sonra müvekkil ayrılırsa onay yazmaz', async () => {
    const id = await expense();
    await attach();
    const toClient = await open(id, { target: 'CLIENT', clientId: t.a });
    await detach();
    const before = await expenses();
    expect((await t.approve(toClient)).status).toBeGreaterThanOrEqual(400);
    expect([await transfers(), await expenses()]).toEqual([[], before]);
    await attach();
    const toOffice = await open(id);
    const results = await Promise.all([t.approve(toClient), t.approve(toOffice)]);
    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    const [row] = await transfers();
    expect([(await transfers()).length, (await expenses()).length - before.length]).toEqual([1, row.target === 'CLIENT' ? 1 : 0]);
  });

  it('izni eksik kişi giderin varlığını ayırt edemez: var olan ve olmayan gider aynı yanıtı verir', async () => {
    await t.addB();
    const id = await expense();
    await t.db.case.create({ data: { tenantId: t.w.tenantId, fileNumber: `BASKA-${t.w.tenantId}`, type: (await t.db.case.findUniqueOrThrow({ where: { id: t.w.caseId } })).type, clientId: t.b } as never });
    const partial = await t.secondPartner();
    await t.revokeFinance(partial, t.b);
    const [known, unknown] = [await ask(id, {}, partial), await ask('yok', {}, partial)];
    expect([known.status, known.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    expect(unknown.body).toEqual(known.body);
  });

  it('kayıt değiştirilemez, silinemez; denetim yazılamazsa masraf talebi de geri alınır', async () => {
    const id = await expense();
    await attach();
    const before = await expenses();
    const approval = await open(id, { target: 'CLIENT', clientId: t.a });
    const audit = t.app.get(AuditService, { strict: false });
    const original = audit.logInTransaction.bind(audit);
    const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx: any, input: any) => {
      if (input.action === 'UNOWNED_EXPENSE_TRANSFERRED') throw new Error('sentetik yarıda hata');
      return original(tx, input);
    });
    expect((await t.approve(approval)).status).toBe(500);
    spy.mockRestore();
    expect([await transfers(), await expenses()]).toEqual([[], before]);
    expect((await t.approve(approval)).status).toBe(201);
    await expect(t.db.$executeRaw`UPDATE "UnownedExpenseTransfer" SET reason = 'x' WHERE "tenantId" = ${t.w.tenantId}`).rejects.toThrow(/immutable/);
    await expect(t.db.$executeRaw`DELETE FROM "UnownedExpenseTransfer" WHERE "tenantId" = ${t.w.tenantId}`).rejects.toThrow(/cannot be deleted/);
  });
});
