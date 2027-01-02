// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { AuditService } from '../../audit/audit.service';
import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Owner kararı 31.12.2026, S33 (A) — hareketlerle açıklanamayan avans eksiğini büronun üstlenmesi: belgeli, gerekçeli, iki kişi onaylı.
 * Müvekkile hareket yazılmaz; fazla bakiye ve açıklanamayan fark kendiliğinden kapanmaz. Gerçek HTTP + tek kullanımlık PostgreSQL; sentetik.
 */
describeAdvanceDb('S33 (A) — büro zararı', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
  const path = () => `/cases/${t.w.caseId}/balance/office-loss`;
  const table = () => t.db.$queryRaw<Row[]>`SELECT * FROM "OfficeLoss" WHERE "tenantId" = ${t.w.tenantId}`;
  const requests = () => t.db.officeApprovalRequest.findMany({ where: { tenantId: t.w.tenantId, actionCode: 'OFFICE_LOSS_RECORD' } });
  const drift = (by: number) => t.db.caseBalance.update({ where: { caseId: t.w.caseId }, data: { balance: { increment: by } } });
  const balance = async () => Number((await t.db.caseBalance.findUniqueOrThrow({ where: { caseId: t.w.caseId } })).balance);
  const view = async (actor = t.w.adminId) => (await t.http.get(actor, `/cases/${t.w.caseId}/balance/ownership`)).body;
  const ask = async (amount: string, extra: Row = {}, actor = t.w.adminId) =>
    t.http.post(actor, path(), { amount, reason: 'Sentetik zarar gerekçesi', documentRef: extra.documentRef ?? await t.evidence('Tutanak'), ...extra });
  const open = async (amount: string, extra: Row = {}): Promise<string> => {
    const res = await ask(amount, extra);
    expect([res.status, res.body.code, res.body.status]).toEqual([201, undefined, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };
  afterEach(async () => {
    // Kayıt silinemez; sentetik büro yalnız test bağlantısında, tetikleyici kapatılarak boşaltılır (dünyanın temizliğinden önce koşar).
    await t.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
      await tx.$executeRaw`DELETE FROM "OfficeLoss" WHERE "tenantId" = ${t.w.tenantId}`;
    }).catch(() => undefined);
  });

  it('karar örneği: 5.000 hareket, 4.700 bakiye; talep yazmaz, onayla 300 büroya yazılır, hiçbir müvekkilin hareketi değişmez', async () => {
    await t.opening(2000, 3000);
    await drift(-300);
    const before = await t.snapshot();
    const id = await open('300');
    expect([await t.snapshot(), await table()]).toEqual([before, []]);
    expect(await view()).toMatchObject({ balanceDifference: '-300.00', officeLossPending: 1 });
    expect((await t.approve(id, t.w.adminId)).status).toBeGreaterThanOrEqual(400); // kendi talebini onaylayamaz
    expect(await table()).toEqual([]);
    expect((await t.approve(id)).status).toBe(201);
    expect(await table()).toEqual([expect.objectContaining({ approvalRequestId: id, createdById: t.w.adminId, approvedById: await t.secondPartner(), reason: 'Sentetik zarar gerekçesi' })]);
    const after = await t.snapshot();
    expect([after.ledger, after.journals, after.notifications]).toEqual([before.ledger, before.journals, before.notifications]);
    expect(await balance()).toBe(5000);
    expect(await t.shownAdvances()).toEqual({ [t.a]: '2000.00', [t.b]: '3000.00' });
    const shown = await view();
    expect(shown.balanceDifference).toBeUndefined();
    expect(shown.officeLosses).toEqual([expect.objectContaining({ amount: '300.00', currency: 'TRY', reason: 'Sentetik zarar gerekçesi', documentRef: 'Tutanak' })]);
    expect((await t.db.auditLog.findFirstOrThrow({ where: { tenantId: t.w.tenantId, action: 'OFFICE_LOSS_RECORDED' } })).metadata)
      .toMatchObject({ amount: '300.00', officeApprovalRequestId: id, approvedById: await t.secondPartner() });
  });

  it('kısmi zarar kalan farkı açık bırakır; fark aşılamaz; fazla bakiye ve farksız dosya kapalıdır', async () => {
    await t.opening(1000, 1000);
    expect((await ask('1')).body.code).toBe('ADVANCE_DIFFERENCE_NONE');
    await drift(-300);
    expect((await ask('300.01')).body.code).toBe('ADVANCE_DIFFERENCE_AMOUNT_INVALID');
    expect((await t.approve(await open('277.43'))).status).toBe(201);
    expect((await view()).balanceDifference).toBe('-22.57'); // kalan kendiliğinden kapanmaz
    await drift(100);
    const before = await t.snapshot();
    expect((await ask('1')).body.code).toBe('ADVANCE_DIFFERENCE_SURPLUS');
    expect(await t.snapshot()).toEqual(before);
  });

  it('gerekçesiz, belgesiz ya da bozuk tutarla açılmaz; yetkisiz kişi açamaz', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    for (const extra of [{ reason: '  ' }, { documentRef: 'yok' }, { amount: '1.234' }, { amount: '-5' }]) expect([extra, (await ask('300', extra)).status]).toEqual([extra, 400]);
    const reader = await createWorldUser(t.db, t.w, 'okur');
    await t.grantFinance(reader); // ret yetkiden gelir, mali izinden değil
    const denied = await ask('300', {}, reader);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toMatch(/300/);
    expect(await requests()).toEqual([]);
  });

  it('talepten sonra fark değişirse onay yazmaz; aynı fark iki talepten yalnız biriyle kapanır', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const stale = await open('300');
    await drift(-50);
    expect((await t.approve(stale)).status).toBe(409);
    expect(await table()).toEqual([]);
    const [first, second] = [await open('350'), await open('350', { reason: 'Başka gerekçe' })];
    await t.secondPartner();
    const results = await Promise.all([t.approve(first), t.approve(second)]);
    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    expect([(await table()).length, await balance()]).toEqual([1, 2000]);
  });

  it('kayıt değiştirilemez, silinemez; denetim yazılamazsa bakiye de geri alınır', async () => {
    await t.opening(1000, 1000);
    await drift(-300);
    const id = await open('300');
    const audit = t.app.get(AuditService, { strict: false });
    const original = audit.logInTransaction.bind(audit);
    const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx: any, input: any) => {
      if (input.action === 'OFFICE_LOSS_RECORDED') throw new Error('sentetik yarıda hata');
      return original(tx, input);
    });
    expect((await t.approve(id)).status).toBe(500);
    spy.mockRestore();
    expect([await table(), await balance(), (await requests())[0].status]).toEqual([[], 1700, 'PENDING_APPROVAL']);
    expect((await t.approve(id)).status).toBe(201);
    await expect(t.db.$executeRaw`UPDATE "OfficeLoss" SET amount = 1 WHERE "tenantId" = ${t.w.tenantId}`).rejects.toThrow(/immutable/);
    await expect(t.db.$executeRaw`DELETE FROM "OfficeLoss" WHERE "tenantId" = ${t.w.tenantId}`).rejects.toThrow(/cannot be deleted/);
    expect((await table()).length).toBe(1);
  });
});
