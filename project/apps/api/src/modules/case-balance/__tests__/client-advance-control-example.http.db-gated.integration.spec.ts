// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { randomUUID } from 'node:crypto';
import { CLIENT_REFUSED, describeAdvanceDb, Row, SPEND_PATHS, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b paket B — kontrol örneği, tek dosyada baştan sona: A 1.000 / B 200. B'nin 250 gideri reddedilir; aynı anda gönderilen iki 150
 * giderden biri yazılır; sonuç A 1.000, B 50. Yeniden gönderim, talep iptali ve ödeme iadesi A'nın avansını hiç değiştirmez; belgeli
 * sahip düzeltmesi yalnız iki müvekkil arasındaki payı değiştirir, dosya toplamını değiştirmez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
describeAdvanceDb('Kontrol örneği — A 1.000 / B 200', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const key = () => `ornek-${randomUUID()}`;

  /** Üç bağımsız okuma: sahipli defter toplamları, dosya bakiyesi ve müvekkil ekranındaki tutarlar. */
  const expectBooks = async (a: number, b: number) => {
    const { rows } = (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body;
    const own = (clientId: string) => rows.filter((row: Row) => row.clientId === clientId).reduce((sum: number, row: Row) => sum + Number(row.amount), 0);
    expect([own(t.a), own(t.b), await t.fileBalance()]).toEqual([a, b, a + b]);
    expect(await t.shownAdvances()).toEqual({ [t.a]: a.toFixed(2), [t.b]: b.toFixed(2) });
  };
  const post = (path: string, body: object) => t.http.post(t.w.adminId, `/expense-requests/${path}`, body);

  it.each(SPEND_PATHS)('%s: red, eşzamanlı iki gider, yeniden gönderim, iptal, iade ve sahip düzeltmesi', async (path) => {
    await t.opening(1000, 200);
    await expectBooks(1000, 200);

    // 1) B 250 reddedilir (dosyada 1.200 var); hiçbir kayıt değişmez, ileti A'nın ya da dosyanın tutarını taşımaz.
    const refusedKey = key();
    const refused = await t.expectClientRefused(path, t.b, 250, refusedKey);
    expect(refused.message).toContain('Kullanılabilir: 200,00 TL');
    expect(refused.message).not.toMatch(/1\.000|1\.200/);

    // 2) Aynı anda iki B 150: en çok biri. A her zaman yerinde.
    const keys = [key(), key()];
    const raced = await Promise.all(keys.map(async (k) => {
      const { status, body } = await t.write(path, t.b, 150, { key: k });
      return { key: k, status, body };
    }));
    const [won, lost] = [...raced].sort((x, y) => x.status - y.status);
    expect([won.status, lost.status, lost.body.code]).toEqual([201, 400, CLIENT_REFUSED]);
    await expectBooks(1000, 50);

    // 3) Yeniden gönderim: yazılan anahtar aynı kaydı verir, reddedilenler yine reddedilir.
    const again = await t.write(path, t.b, 150, { key: won.key });
    expect([again.status, again.body.ledgerId]).toEqual([201, won.body.ledgerId]);
    await t.expectClientRefused(path, t.b, 150, lost.key);
    await t.expectClientRefused(path, t.b, 250, refusedKey);
    await expectBooks(1000, 50);

    // 4) İptal: B'nin ödenmemiş talebi iptal edilir, avans oynamaz.
    const newRequest = async (amount: number) => (await t.db.expenseRequest.create({
      data: {
        tenantId: t.w.tenantId, caseId: t.w.caseId, clientId: t.b, createdById: t.w.adminId, totalAmount: amount, paidTotal: 0, currency: 'TRY',
        status: 'SENT', expenseApprovalStatus: 'APPROVED',
      },
    })).id;
    expect((await post(`${await newRequest(100)}/cancel`, { reason: 'Sentetik iptal gerekçesi' })).status).toBe(201);
    await expectBooks(1000, 50);

    // 5) İade: B 100 öder (150), ödemesi geri alınır (50). İade edilen tutarla gider yazılamaz.
    const paidRequest = await newRequest(100);
    const paid = await post(`${paidRequest}/payment`, { amount: 100, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey: key() });
    expect([paid.status, paid.body.code]).toEqual([201, undefined]);
    await expectBooks(1000, 150);
    const { id: paymentId } = await t.db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: paidRequest } });
    expect((await post(`${paidRequest}/payments/${paymentId}/reverse`, { reason: 'Sentetik düzeltme gerekçesi' })).status).toBe(201);
    await expectBooks(1000, 50);
    await t.expectClientRefused(path, t.b, 50.01);

    // 6) Belgeli sahip düzeltmesi: B'nin 30'u yanlışlıkla A'ya yazılmış. Düzeltilince A'dan 30 iner, B'ye 30 çıkar; dosya toplamı ve
    //    hareketin kendisi aynı kalır, sonraki gider sınırı iki müvekkilde de yeni tutardır.
    const misfiled = await t.credit(t.a, 30);
    await expectBooks(1030, 50);
    const movement = () => t.db.balanceLedger.findUniqueOrThrow({ where: { id: misfiled } });
    const before = await movement();
    const { id: currentOwner } = await t.db.balanceLedgerOwner.findFirstOrThrow({ where: { balanceLedgerId: misfiled } });
    expect((await t.assign(misfiled, t.b, currentOwner)).status).toBe(201);
    expect(await movement()).toEqual(before);
    await expectBooks(1000, 80);
    await t.expectClientRefused(path, t.a, 1000.01);
    await t.expectClientRefused(path, t.b, 80.01);

    // 7) Sonuç: B yalnız kendi 80'ini, A 1.000'inin tamamını kullanır.
    await t.expectSpent(path, t.b, 80);
    await t.expectSpent(path, t.a, 1000);
    await expectBooks(0, 0);
  });
});
