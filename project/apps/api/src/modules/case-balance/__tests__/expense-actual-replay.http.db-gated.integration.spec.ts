// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { randomUUID } from 'node:crypto';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b — gerçekleşen masrafta yeniden gönderim: aynı anahtar + aynı içerik tek kayıttır; içerik (tutar, açıklama, müvekkil, dosya)
 * farklıysa 409. Önceden farklı tutar da "zaten işlendi" dönüyor ve yeni masraf sessizce yazılmamış oluyordu.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
describeAdvanceDb('Gerçekleşen masraf — aynı anahtar farklı içerikle kullanılamaz', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');

  const refused = async (res: Row, before: unknown) => {
    expect([res.status, res.body.code]).toEqual([409, 'EXPENSE_ACTUAL_KEY_CONFLICT']);
    expect(res.body.message).toBe('Aynı masraf anahtarı farklı içerikle kullanılamaz. Kayıt yapılmadı.');
    expect(await t.snapshot()).toEqual(before);
  };

  it('aynı içerik tek kayıt; tutar, açıklama ya da müvekkil değişirse 409 ve hiçbir kayıt değişmez', async () => {
    await t.opening(1000, 200);
    const key = `yeniden-${randomUUID()}`;
    const body = { description: 'Sentetik keşif gideri' };
    const first = await t.write('expense-actual', t.b, 150, { key, body });
    expect([first.status, first.body.alreadyPosted]).toEqual([201, false]);
    const before = await t.snapshot();
    const again = await t.write('expense-actual', t.b, 150, { key, body });
    expect([again.status, again.body.alreadyPosted, again.body.ledgerId]).toEqual([201, true, first.body.ledgerId]);
    expect(await t.snapshot()).toEqual(before);

    await refused(await t.write('expense-actual', t.b, 151, { key, body }), before);
    await refused(await t.write('expense-actual', t.b, 15, { key, body }), before);
    await refused(await t.write('expense-actual', t.b, 150, { key, body: { description: 'Başka gider' } }), before);
    await refused(await t.write('expense-actual', t.b, 150, { key }), before); // açıklama çıkarıldı
    await refused(await t.write('expense-actual', t.a, 150, { key, body }), before);
  });

  it('aynı anahtar başka dosyada "zaten işlendi" sayılmaz', async () => {
    await t.opening(1000, 200);
    const key = `dosya-${randomUUID()}`;
    expect((await t.write('expense-actual', t.a, 100, { key })).status).toBe(201);
    const other = (await t.db.case.create({ data: { tenantId: t.w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `K20-2-${t.w.suffix}`, clientId: t.a, currency: 'TRY' } })).id;
    await t.db.caseBalance.create({ data: { tenantId: t.w.tenantId, caseId: other, balance: 500, currency: 'TRY' } });
    const before = await t.snapshot();
    await refused(await t.http.post(t.w.adminId, `/cases/${other}/balance/expense-actual`, { amount: 100, currency: 'TRY', postingKey: key }), before);
    expect(Number((await t.db.caseBalance.findUniqueOrThrow({ where: { caseId: other } })).balance)).toBe(500);
  });

  it('eşzamanlı iki farklı tutar aynı anahtarla: biri yazılır, öteki 409', async () => {
    await t.opening(1000, 200);
    const key = `es-${randomUUID()}`;
    const both = await Promise.all([40, 60].map((amount) => t.write('expense-actual', t.a, amount, { key })));
    expect(both.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await t.db.balanceLedger.count({ where: { tenantId: t.w.tenantId, postingKey: key } })).toBe(1);
    expect([1160, 1140]).toContain(await t.fileBalance());
  });
});
