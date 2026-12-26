// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { randomUUID } from 'node:crypto';
import { scopeFlag } from '../../../../test/p3-scope-world';
import { CASE_EXPENSE_TOTALS_HIDDEN_NOTICE } from '../../client-settlement/expense-visibility';
import { EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { describeAdvanceDb, SPEND_PATHS, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Karar 20 (MÜVEKKİL BAZI) — ortak dosyada elle borç ve gerçekleşen gider müvekkilin KENDİ avansını ve dosyanın bakiyesini aşamaz.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir. İki uç da aynı kurala uyar.
 */
describeAdvanceDb('Karar 20 — ortak dosyada gider yalnız müvekkilin kendi avansından yazılır', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();

  describe.each(SPEND_PATHS)('%s', (path) => {
    it("A 0 / B 5.000: A'nın 1.000 gideri 400, hiçbir kayıt değişmez; B kendi 5.000'ini kullanır", async () => {
      await t.opening(0, 5000);
      await t.expectClientRefused(path, t.a, 1000);
      expect([await t.statementAdvance(t.a), await t.statementAdvance(t.b)]).toEqual([0, 5000]);
      await t.expectSpent(path, t.b, 5000);
      expect(await t.fileBalance()).toBe(0);
    });

    it("A 400: 1.000 ve 400,01 reddedilir (iletide yalnız A'nın 400'ü), tam 400 kabul edilir", async () => {
      await t.opening(400, 5000);
      const body = await t.expectClientRefused(path, t.a, 1000);
      expect(body.message).toBe('Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: 400,00 TL, Gerekli: 1.000,00 TL. Kayıt yapılmadı.');
      await t.expectClientRefused(path, t.a, 400.01);
      await t.expectSpent(path, t.a, 400);
      expect([await t.statementAdvance(t.a), await t.statementAdvance(t.b), await t.fileBalance()]).toEqual([0, 5000, 5000]);
      await t.expectClientRefused(path, t.a, 0.01);
    });

    it("A 2.000: 1.000 gider A'dan düşer, B değişmez; müvekkil toplamları dosya bakiyesidir", async () => {
      await t.opening(2000, 5000);
      await t.expectSpent(path, t.a, 1000);
      const [a, b] = [await t.statementAdvance(t.a), await t.statementAdvance(t.b)];
      expect([a, b, a + b]).toEqual([1000, 5000, await t.fileBalance()]);
    });

    it('reddedilen istek anahtarı tüketmez; avans gelince aynı anahtar bir kez yazılır, tekrarı aynı kaydı verir', async () => {
      await t.opening(0, 5000);
      const key = `anahtar-${randomUUID()}`;
      await t.expectClientRefused(path, t.a, 1000, key);
      await t.credit(t.a, 1000);
      const first = await t.expectSpent(path, t.a, 1000, key);
      const again = await t.write(path, t.a, 1000, { key }); // A artık 0: işlenmiş istek yeterlilikten önce yanıtlanır
      expect([again.status, again.body.ledgerId]).toEqual([201, first.ledgerId]);
      expect(await t.fileBalance()).toBe(5000);
    });

    it('eksideki müvekkile eksisi kapanana kadar gider yazılamaz; eski satırlar aynen kalır', async () => {
      await t.addB();
      const old = await t.legacy(-600, t.a);
      await t.credit(t.b, 5000);
      const body = await t.expectClientRefused(path, t.a, 1);
      expect(body.message).toMatch(/Kullanılabilir: 0,00 TL.*eksi kapanmadan yeni gider yazılamaz/);
      // Eski eksi dosya bakiyesini de düşürmüştür: B'nin 5.000'i için dosya sınırı sürer ve neden dosya bakiyesidir.
      const file = await t.write(path, t.b, 5000);
      expect([file.status, file.body.code, file.body.message]).toEqual([400, undefined, expect.stringContaining('Müvekkilin kendi avansı yeterli')]);
      await t.credit(t.a, 600);
      await t.expectClientRefused(path, t.a, 1);
      await t.credit(t.a, 100);
      await t.expectSpent(path, t.a, 100);
      expect(Number((await t.db.balanceLedger.findUniqueOrThrow({ where: { id: old } })).amount)).toBe(-600);
    });

    it('tek müvekkilli dosya aynı kalır: sahibi yazılmamış eski avans kullanılır, dosya sınırı iletisi birebir', async () => {
      await t.legacy(500);
      const refused = await t.write(path, undefined, 501);
      expect([refused.status, refused.body]).toEqual([400, { statusCode: 400, error: 'Bad Request', message: 'Yetersiz bakiye. Mevcut: 500,00 TL, Gerekli: 501,00 TL' }]);
      await t.expectSpent(path, undefined, 200);
      await t.expectSpent(path, t.a, 300); // müvekkilin açıkça seçilmesi ölçü değildir
    });

    it('sahibi belirsiz artı kimsenin avansına girmez; belgeyle belirlenince yalnız sahibi kullanır', async () => {
      const ledgerId = await t.legacy(5000);
      await t.addB(); // eski avansı olan dosyaya ikinci müvekkil eklendi
      await t.credit(t.a, 300);
      const body = await t.expectClientRefused(path, t.a, 301);
      expect(body.message).toContain('"Müvekkili belirle"');
      await t.expectClientRefused(path, t.b, 1);
      await t.expectSpent(path, t.a, 300);
      expect((await t.assign(ledgerId, t.b)).status).toBe(201);
      await t.expectClientRefused(path, t.a, 1);
      await t.expectSpent(path, t.b, 5000);
    });

    it("sahibi belirsiz borç B'nin parasıyla kapatılmaz: net eksik, belirlenene kadar her müvekkilin tutarından düşülür", async () => {
      await t.opening(1000, 5000);
      const debt = await t.legacy(-400);
      const body = await t.expectClientRefused(path, t.a, 601);
      expect(body.message).toMatch(/Kullanılabilir: 600,00 TL.*net eksiği bu tutardan düşüldü/);
      expect(await t.shownAdvances()).toEqual({ [t.a]: '600.00', [t.b]: '4600.00' });
      await t.expectSpent(path, t.a, 600);
      expect((await t.assign(debt, t.a)).status).toBe(201); // borcun A'ya ait olduğu belgelendi
      await t.expectClientRefused(path, t.a, 0.01);
      await t.expectSpent(path, t.b, 5000);
      expect(await t.fileBalance()).toBe(0);
    });

    it('hiç hareketi olmayan müvekkilin tutarı belirsiz borç yüzünden eksiyse ret ve ekran aynı nedeni yazar', async () => {
      await t.opening(1000, 0);
      await t.legacy(-400);
      const body = await t.expectClientRefused(path, t.b, 100);
      expect(body.message).toMatch(/Kullanılabilir: 0,00 TL.*net eksiği bu tutardan düşüldü; eksi kapanmadan yeni gider yazılamaz\..*"Müvekkili belirle"/);
      expect(body.message).not.toContain('Avans eksi');
      const shown = (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.clients.find((c: { id: string }) => c.id === t.b);
      expect(shown.availableAdvance).toBe('-400.00');
      expect(body.message).toBe(`Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: 0,00 TL, Gerekli: 100,00 TL. Kayıt yapılmadı. ${shown.availableAdvanceNote}`);
    });

    it("dağıtım mahsubu harcanamaz: B'nin mahsubu ekstresinde görünür ama A'nın parasıyla gider yazdırmaz", async () => {
      await t.opening(5000, 300);
      await t.postOffsetForB(1000);
      expect([await t.fileBalance(), await t.statementAdvance(t.b)]).toEqual([5300, 1300]);
      const body = await t.expectClientRefused(path, t.b, 1000);
      expect(body.message).toMatch(/Kullanılabilir: 300,00 TL.*Tahsilat dağıtımındaki avans mahsubu bu tutara dahil değildir/);
      await t.expectSpent(path, t.b, 300);
      await t.expectClientRefused(path, t.b, 1);
      await t.expectSpent(path, t.a, 5000);
    });

    it('kısıtlı kullanıcı: bugünkü nötr ileti; tutar, kod ve hangi sınırın yetmediği yazılmaz', async () => {
      const flag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
      await t.opening(400, 5000);
      await t.legacy(70);
      const restricted = await t.restrictedPartner();
      const before = await t.snapshot();
      try {
        flag.on();
        for (const amount of [1000, 9000]) { // müvekkil sınırı ve iki sınır birden
          const res = await t.write(path, t.a, amount, { actor: restricted });
          expect([res.status, res.body]).toEqual([400, { statusCode: 400, error: 'Bad Request', message: `Yetersiz bakiye. ${CASE_EXPENSE_TOTALS_HIDDEN_NOTICE}` }]);
        }
        expect((await t.http.get(restricted, `/cases/${t.w.caseId}/balance/ownership`)).status).toBe(403);
      } finally {
        flag.restore();
      }
      expect(await t.snapshot()).toEqual(before);
    });
  });

  it('eski satırın para birimi hesapla uyuşmuyorsa toplanmaz: ayrı kod; istekteki yanlış para birimi bugünkü koddadır', async () => {
    await t.opening(1000, 5000);
    await t.legacy(10, t.a, { currency: 'USD' });
    const before = await t.snapshot();
    for (const path of SPEND_PATHS) {
      const old = await t.write(path, t.a, 1);
      expect([old.status, old.body.code]).toEqual([409, 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT']);
      const chosen = await t.write(path, t.a, 1, { body: { currency: 'USD' } });
      expect([chosen.status, chosen.body.code]).toEqual([409, 'ADVANCE_CURRENCY_MISMATCH']);
    }
    expect(await t.snapshot()).toEqual(before);
    expect(await t.shownAdvances()).toEqual({ [t.a]: undefined, [t.b]: '5000.00' });
    await t.expectSpent('debit', t.b, 100); // öteki müvekkil etkilenmez
  });

  it('kısıtlı kullanıcı eski satırın para birimi uyuşmazlığını öğrenmez: kodsuz, tutarsız nötr ileti', async () => {
    const flag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
    await t.opening(1000, 5000);
    await t.legacy(10, t.a, { currency: 'USD' });
    const restricted = await t.restrictedPartner();
    const before = await t.snapshot();
    try {
      flag.on();
      for (const path of SPEND_PATHS) {
        const res = await t.write(path, t.a, 1, { actor: restricted });
        expect([res.status, res.body]).toEqual([409, {
          statusCode: 409, error: 'Conflict', message: `Müvekkilin kullanılabilir avansı doğrulanamadı; kayıt yapılmadı. ${CASE_EXPENSE_TOTALS_HIDDEN_NOTICE}`,
        }]);
      }
    } finally {
      flag.restore();
    }
    expect(await t.snapshot()).toEqual(before);
  });

  it('gerçekleşen gider de iki ondalıktan fazlasını kabul etmez (elle borçla aynı)', async () => {
    await t.opening(1000, 5000);
    const before = await t.snapshot();
    for (const path of SPEND_PATHS) expect([path, (await t.write(path, t.a, 10.005)).status]).toEqual([path, 400]);
    expect(await t.snapshot()).toEqual(before);
  });

  it('K-8: tutarı dosya bakiyesi belirliyorsa ekrana sayı yerine neden gelir (farktan B\'nin eksisi çıkmasın); tek müvekkilli dosyada yazılmaz', async () => {
    await t.credit(undefined, 400);
    expect(await t.shownAdvances()).toEqual({ [t.a]: undefined });
    await t.addB();
    await t.legacy(-250, t.b);
    expect(await t.shownAdvances()).toEqual({ [t.a]: undefined, [t.b]: '-250.00' }); // B kendi eksisini görür
    const { clients } = (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body;
    expect(clients.find((c: { id: string }) => c.id === t.a).availableAdvanceNote).toMatch(/^Kullanılabilir tutar dosyanın avans bakiyesiyle sınırlı/);
    const refused = await t.write('debit', t.a, 151);
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe('Yetersiz bakiye. Gerekli: 151,00 TL. Müvekkilin kendi avansı yeterli; dosyanın avans bakiyesi bu tutarı karşılamıyor. Kayıt yapılmadı.');
    await t.expectSpent('debit', t.a, 150);
  });

  it('ödeme geri alma da aynı sınıra bakar (R06b A1): dosya yetse de tek kişi yazamaz; belge ve ikinci kişiyle A eksiye düşer, A yeni gider yazamaz', async () => {
    await t.opening(0, 5000);
    const paymentId = await t.payA(1000);
    await t.expectSpent('expense-actual', t.a, 600);
    const reversed = await t.reversePayment(paymentId);
    expect([reversed.status, reversed.body.code]).toEqual([409, 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE']);
    expect(await t.fileBalance()).toBe(5400);
    await t.correctPayment(paymentId);
    expect(await t.fileBalance()).toBe(4400);
    expect(await t.shownAdvances()).toEqual({ [t.a]: '-600.00', [t.b]: undefined });
    expect(await t.statementAdvance(t.b)).toBe(5000);
    await t.expectClientRefused('debit', t.a, 1);
  });

  it.each(['ödeme geri alma', 'sahip düzeltme'] as const)('%s, gider yolunun dosya avans kilidini bekler ve beklerken hesap satırını tutmaz', async (kind) => {
    await t.addB();
    const ledgerId = await t.legacy(1000);
    const paymentId = await t.payA(1000);
    let done = false;
    let pending!: Promise<{ status: number }>;
    await t.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`advance-currency|${t.w.tenantId}|${t.w.caseId}`}, 0))`;
      pending = (async () => {
        const res = kind === 'ödeme geri alma' ? await t.reversePayment(paymentId) : await t.assign(ledgerId, t.b);
        done = true;
        return res;
      })();
      let waiting = 0;
      for (let i = 0; i < 100 && !done && !waiting; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        // Bu veritabanında bekleyen danışma kilidi; pg_locks anlık görünümdür (işlem içinde donmaz).
        waiting = Number((await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n);
      }
      expect({ waiting, done }).toEqual({ waiting: 1, done: false });
      // Ters sıra (hesap satırı → avans kilidi) gider yoluyla ölü kilit kurardı: satır bekleyen işlemde kilitli olmamalı.
      await tx.$queryRaw`SELECT id FROM "CaseBalance" WHERE "caseId" = ${t.w.caseId} FOR UPDATE NOWAIT`;
    }, { timeout: 30_000 });
    expect((await pending).status).toBe(201);
  });
});
