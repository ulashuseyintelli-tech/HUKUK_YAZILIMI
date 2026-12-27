// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CLIENT_REFUSED, describeAdvanceDb, Row, SPEND_PATHS, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Owner kararı 27.12.2026, soru 11-B — sahibi belli açık yalnız sahibini, sahibi belirsiz açık herkesi sınırlar; dosya toplamı ayrı bir
 * üst sınır değildir. Gider yolları, ödeme geri alma, sahip düzeltmesinin onayı ve ekranlar aynı tutarı kullanır.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
describeAdvanceDb('Soru 11-B — açığın sahibi', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();

  /** Aynı tutarı gösteren üç okuma: avans hareketleri, dosya bakiyesi ucu ve müvekkil carisi. */
  const shown = async (clientId: string) => {
    const list = (await t.shownAdvances())[clientId];
    const file = await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance?clientId=${clientId}`);
    const cari = await t.http.get(t.w.adminId, `/clients/${clientId}/accounting/summary?currency=${t.w.currency ?? 'TRY'}`);
    expect([file.status, cari.status]).toEqual([200, 200]);
    const row = cari.body.data.caseBreakdown.find((r: Row) => r.caseId === t.w.caseId);
    return [list, file.body.advanceShared?.available, row.advanceShared?.available];
  };
  const reduceBalanceOnly = (amount: number) =>
    t.db.caseBalance.update({ where: { caseId: t.w.caseId }, data: { balance: { decrement: amount } } });
  const race = async (sends: (() => PromiseLike<{ status: number; body: Row }>)[]) =>
    (await Promise.all(sends.map(async (send) => { const { status, body } = await send(); return [status, body.code]; }))).sort((x, y) => Number(x[0]) - Number(y[0]));

  describe.each(SPEND_PATHS)('%s', (path) => {
    it('A −300 / B 1.000: B 1.000 kullanır, A kullanamaz; ekranlar aynı tutarı yazar ve A kapatınca B değişmez', async () => {
      await t.addB();
      await t.legacy(-300, t.a);
      await t.credit(t.b, 1000);
      expect(await shown(t.b)).toEqual(['1000.00', '1000.00', '1000.00']);
      expect(await shown(t.a)).toEqual(['-300.00', '0.00', '0.00']);
      await t.expectClientRefused(path, t.a, 0.01);
      await t.expectClientRefused(path, t.b, 1000.01);
      await t.expectSpent(path, t.b, 1000);
      expect(await t.fileBalance()).toBe(-300); // yalnız A'nın açığı kalır
      expect([await t.statementAdvance(t.a), await t.statementAdvance(t.b)]).toEqual([-300, 0]); // B'ye borç yazılmaz
      await t.credit(t.a, 300);
      await t.expectClientRefused(path, t.b, 0.01);
      expect(await t.fileBalance()).toBe(0);
    });

    it('belirsiz −200 de varsa B 800; A\'ya ait olduğu belgelenip onaylanınca B 1.000 ve açık bir kez düşülür', async () => {
      await t.addB();
      await t.legacy(-300, t.a);
      await t.credit(t.b, 1000);
      const debt = await t.legacy(-200);
      expect(await shown(t.b)).toEqual(['800.00', '800.00', '800.00']);
      await t.expectClientRefused(path, t.b, 800.01);
      expect((await t.assign(debt, t.a)).status).toBe(201);
      expect(await shown(t.b)).toEqual(['1000.00', '1000.00', '1000.00']);
      expect((await t.shownAdvances())[t.a]).toBe('-500.00');
      await t.expectSpent(path, t.b, 1000);
      await t.expectClientRefused(path, t.a, 0.01);
    });

    it('belirsiz borcun B\'ye ait olduğu belgelenirse yalnız B\'den düşülür; belirsiz artı kimsenin olmaz', async () => {
      await t.opening(500, 1000);
      const debt = await t.legacy(-200);
      expect(await t.shownAdvances()).toEqual({ [t.a]: '300.00', [t.b]: '800.00' });
      expect((await t.assign(debt, t.b)).status).toBe(201);
      expect(await t.shownAdvances()).toEqual({ [t.a]: '500.00', [t.b]: '800.00' });
      await t.legacy(900);
      expect(await t.shownAdvances()).toEqual({ [t.a]: '500.00', [t.b]: '800.00' });
      await t.expectClientRefused(path, t.a, 500.01);
      await t.expectClientRefused(path, t.b, 800.01);
    });

    it('eşzamanlı: B\'nin iki 600 gideri (A −300, dosya 700) — yalnız biri; B 400 kalır', async () => {
      await t.addB();
      await t.legacy(-300, t.a);
      await t.credit(t.b, 1000);
      for (let round = 0; round < 5; round += 1) {
        expect(await race([() => t.write(path, t.b, 600), () => t.write(path, t.b, 600)])).toEqual([[201, undefined], [400, CLIENT_REFUSED]]);
        expect([(await t.shownAdvances())[t.b], await t.fileBalance()]).toEqual(['400.00', 100]);
        await t.credit(t.b, 600);
      }
    });

    it('eşzamanlı: B gideri ile C gideri, A eksideyken ikisi de kendi avansının tamamını yazar', async () => {
      await t.addB();
      const c = await t.addClient('Ucuncu');
      await t.legacy(-300, t.a);
      await t.credit(t.b, 1000);
      await t.credit(c.id, 400);
      expect(await race([() => t.write(path, t.b, 1000), () => t.write(path, c.id, 400)])).toEqual([[201, undefined], [201, undefined]]);
      expect([await t.fileBalance(), await t.shownAdvances()]).toEqual([-300, { [t.a]: '-300.00', [t.b]: '0.00', [c.id]: '0.00' }]);
    });

    it('eşzamanlı: B gideri ile A\'nın masraf ödemesi (avans kilidini almaz) — yarım görülen ödeme açık sayılıp gideri durdurmaz', async () => {
      await t.addB();
      await t.legacy(-300, t.b);
      for (let round = 0; round < 5; round += 1) {
        await t.credit(t.b, round === 0 ? 1300 : 1000);
        const results = await Promise.all([
          t.write(path, t.b, 1000).then((r) => r.status),
          t.payA(10),
        ]);
        expect(results[0]).toBe(201);
        expect(await t.shownAdvances()).toEqual({ [t.a]: `${10 * (round + 1)}.00`, [t.b]: '0.00' });
      }
    });

    it('dosyadan ayrılmış müvekkilin açığı kalanı sınırlamaz, avansı da kalanın olmaz', async () => {
      await t.opening(400, 1000);
      const debtor = await t.addClient('Ayrilan');
      await t.legacy(-700, debtor.id);
      await t.db.caseClient.delete({ where: { id: debtor.link } });
      await t.db.caseClient.delete({ where: { id: t.linkB } }); // B 1.000 avansıyla ayrıldı
      expect((await t.shownAdvances())[t.a]).toBe('400.00');
      await t.expectClientRefused(path, t.a, 400.01);
      await t.expectSpent(path, t.a, 400);
      const gone = await t.write(path, t.b, 1);
      expect([gone.status, gone.body.code]).toEqual([400, 'ADVANCE_CLIENT_INVALID']);
    });

    it('pasife alınmış müvekkilin açığı ötekini sınırlamaz', async () => {
      await t.addB();
      await t.legacy(-300, t.a);
      await t.credit(t.b, 1000);
      await t.db.client.update({ where: { id: t.a }, data: { isActive: false } });
      await t.expectSpent(path, t.b, 1000);
    });

    it('bakiyesi hareketlerinden düşük eski hesap: açıklanamayan fark sahibi belirsiz açıktır, herkesi sınırlar', async () => {
      await t.opening(500, 1000);
      await reduceBalanceOnly(150);
      expect(await t.shownAdvances()).toEqual({ [t.a]: '350.00', [t.b]: '850.00' });
      const body = await t.expectClientRefused(path, t.b, 850.01);
      expect(body.message).toContain('kayıtlı hareketlerin toplamından düşük');
      await t.expectSpent(path, t.b, 850);
    });

    it.each(['USD', 'EUR'] as const)('%s hesapta aynı kural; tutar o para birimiyle yazılır ve TL gider karışmaz', async (currency) => {
      await t.reset(currency);
      await t.addB();
      await t.legacy(-300, t.a);
      await t.credit(t.b, 1000);
      await t.legacy(-200);
      const body = await t.expectClientRefused(path, t.b, 800.01);
      expect(body.message).toContain(`Kullanılabilir: 800,00 ${currency}`);
      const lira = await t.write(path, t.b, 1, { body: { currency: 'TRY' } });
      expect([lira.status, lira.body.code]).toEqual([409, 'ADVANCE_CURRENCY_MISMATCH']);
      await t.expectSpent(path, t.b, 800);
    });
  });

  it("ödeme geri alma aynı hesabı kullanır: A'nın açığı B'nin harcanmamış ödemesinin geri alınmasını durdurmaz; belirsiz açık durdurur", async () => {
    await t.addB();
    const paymentId = await t.payA(1000);
    await t.legacy(-600, t.b); // açık bu kez B'nin; dosya 400
    const options = async () => (await t.http.get(t.w.adminId, `/expense-requests/${t.w.expenseRequestId}/payments/reversal-options`)).body.payments[0];
    expect(await options()).toMatchObject({ eligible: true, blockedReason: null });
    const unknown = await t.legacy(-100);
    expect(await options()).toMatchObject({ eligible: false, correction: { advanceBefore: '900.00', advanceAfter: '-100.00', openAmount: '100.00' } });
    const refused = await t.reversePayment(paymentId);
    expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE']);
    expect((await t.assign(unknown, t.b)).status).toBe(201);
    const reversed = await t.reversePayment(paymentId);
    expect([reversed.status, reversed.body.code]).toEqual([201, undefined]);
    expect([await t.fileBalance(), await t.shownAdvances()]).toEqual([-700, { [t.a]: '0.00', [t.b]: '-700.00' }]);
  });

  it('onay anı: talepten sonra belirsiz açık doğarsa A\'nın önceden gösterilen etkisi değişir; eski talep yazılmaz', async () => {
    await t.opening(0, 1000);
    const debt = await t.legacy(-200);
    const requested = await t.requestOwner(debt, t.a);
    expect(requested.body.status).toBe('PENDING_APPROVAL');
    await t.legacy(-50);
    expect((await t.approve(requested.body.officeApprovalRequestId)).status).toBe(409);
    expect(await t.db.balanceLedgerOwner.count({ where: { balanceLedgerId: debt } })).toBe(0);
    expect((await t.shownAdvances())[t.b]).toBe('750.00');
  });
});
