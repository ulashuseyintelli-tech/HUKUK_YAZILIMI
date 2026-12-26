// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { randomUUID } from 'node:crypto';
import { describeAdvanceDb, SPEND_PATHS, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b A4 — bağlı müvekkili kalmayan dosyada masraf (elle borç, gerçekleşen masraf) kesin kaydedilmez: hangi müvekkilin parası olduğu
 * söylenemez. Belge dosyada saklanır, müvekkil belirlendikten sonra kayıt girilir. Gelen avansın yazımı değişmez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
describeAdvanceDb('A4 — bağlı müvekkili olmayan dosyada masraf yazılmaz', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const MESSAGE =
    'Bu dosyaya bağlı müvekkil bulunmuyor; masrafın hangi müvekkile ait olduğu belirlenemediği için kayıt yapılmadı. ' +
    'Masraf belgesini dosyanın evraklarında saklayın; dosyanın müvekkili belirlendikten sonra masrafı kaydedin.';

  /** Dosyada hiçbir müvekkil izi bırakmaz. */
  const unlinkAll = async () => {
    await t.db.expenseRequest.deleteMany({ where: { tenantId: t.w.tenantId } });
    await t.db.collectionDisposition.deleteMany({ where: { tenantId: t.w.tenantId } });
    await t.db.caseClient.deleteMany({ where: { caseId: t.w.caseId } });
    await t.db.case.update({ where: { id: t.w.caseId }, data: { clientId: null } });
  };

  it.each(SPEND_PATHS)('%s: bakiye yetse de 400 ve ne yapılacağı yazılır; hiçbir kayıt değişmez, müvekkil bağlanınca aynı anahtar yazılır', async (path) => {
    await t.legacy(500);
    await unlinkAll();
    const key = `a4-${randomUUID()}`;
    const before = await t.snapshot();
    const res = await t.write(path, undefined, 100, { key });
    expect([res.status, res.body.code, res.body.message]).toEqual([400, 'ADVANCE_CLIENT_MISSING', MESSAGE]);
    expect((await t.write(path, t.a, 100)).body.code).toBe('ADVANCE_CLIENT_INVALID'); // bağlı olmayan müvekkil seçilemez
    expect(await t.snapshot()).toEqual(before);

    await t.db.caseClient.create({ data: { caseId: t.w.caseId, clientId: t.a, role: 'ALACAKLI' } });
    await t.expectSpent(path, undefined, 100, key);
  });

  it('gelen avans bugünkü gibi yazılır; sahibi uydurulmaz', async () => {
    await unlinkAll();
    const ledgerId = await t.credit(undefined, 250);
    expect(await t.db.balanceLedgerOwner.count({ where: { balanceLedgerId: ledgerId } })).toBe(0);
    expect(await t.fileBalance()).toBe(250);
  });

  it.each(SPEND_PATHS)('%s: dosyadan ayrılmış müvekkilin izi kalan dosya da bağlı müvekkilsizdir', async (path) => {
    await t.legacy(500, t.a);
    await t.db.caseClient.deleteMany({ where: { caseId: t.w.caseId } });
    await t.db.case.update({ where: { id: t.w.caseId }, data: { clientId: null } });
    const before = await t.snapshot();
    expect((await t.write(path, undefined, 100)).body.code).toBe('ADVANCE_CLIENT_MISSING');
    expect(await t.snapshot()).toEqual(before);
  });
});
