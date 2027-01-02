// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { describeAdvanceDb, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b Eski 20 (gösterim) — sahibi belirsiz avans hareketlerinin net eksiği bugünkü gibi her müvekkilin kullanılabilir avansından ayrılır;
 * ayrılan tutar artık ayrıca döner. Sahibi belirlenince kaybolur. Gerçek HTTP + tek kullanımlık PostgreSQL; kayıtlar sentetiktir.
 */
describeAdvanceDb('Eski 20 — sahibi belirsiz açığın gösterimi', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
  const list = async () => {
    const res = await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`);
    expect(res.status).toBe(200);
    return res.body;
  };

  it('A 1.000, B 200, sahipsiz -100: ayrılan tutar 100,00 döner; sınır değişmez; sahibi belirlenince kaybolur', async () => {
    await t.opening(1000, 200);
    expect(await list()).not.toHaveProperty('unownedShortfall');
    const row = await t.legacy(-100);
    expect((await list()).unownedShortfall).toBe('100.00');
    expect(await t.shownAdvances()).toEqual({ [t.a]: '900.00', [t.b]: '100.00' });
    await t.expectClientRefused('debit', t.b, 101);
    expect((await t.assign(row, t.b)).status).toBe(201);
    expect(await list()).not.toHaveProperty('unownedShortfall');
    expect(await t.shownAdvances()).toEqual({ [t.a]: '1000.00', [t.b]: '100.00' });
  });

  it('sahipsiz artı eksiği kapatıyorsa ayrılan tutar yoktur; tek müvekkilli dosyada alan dönmez', async () => {
    await t.credit(undefined, 1000);
    await t.legacy(-100);
    expect(await list()).not.toHaveProperty('unownedShortfall');
    await t.addB();
    expect((await list()).unownedShortfall).toBe('100.00');
    await t.legacy(150);
    expect(await list()).not.toHaveProperty('unownedShortfall');
  });
});
