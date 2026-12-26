// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { describeAdvanceDb, Row, useAdvanceLimitWorld } from '../../case-balance/__tests__/client-advance-limit.fixture';

/**
 * R06b S41 — ortak dosyada müvekkil carisi müvekkilin KENDİ kayıtlı avansını, kullanılabilir tutarını ve nedenini taşır; dosya toplamı,
 * öteki müvekkilin ya da sahibi belirsiz hareketler yazılmaz. Kullanılabilir tutarı dosyanın bakiyesi belirliyorsa sayı yerine neden döner
 * (sayı öteki müvekkilin eksisini ele verirdi). Tek müvekkilli dosya değişmez. Gerçek HTTP + tek kullanımlık PostgreSQL; kayıtlar sentetiktir.
 */
describeAdvanceDb('S41 — ortak dosyada müvekkil carisinin avansı', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();

  const get = async (clientId: string, path: string): Promise<Row> => {
    const res = await t.http.get(t.w.adminId, `/clients/${clientId}/accounting/${path}`);
    expect([path, res.status]).toEqual([path, 200]);
    return res.body.data;
  };
  /** İki özet ucunun da aynı dosya satırını ve toplamı verdiğini doğrular. */
  const cari = async (clientId: string) => {
    const summary = await get(clientId, 'summary?currency=TRY');
    const [group] = (await get(clientId, 'summary/by-currency')).groups.filter((g: Row) => g.currency === 'TRY');
    const row = summary.caseBreakdown.find((r: Row) => r.caseId === t.w.caseId);
    const native = group.caseBreakdown.find((r: Row) => r.caseId === t.w.caseId);
    expect([native.advanceBalance, native.advanceShared, group.caseScopedContext.advanceBalance]).toEqual([row.advanceBalance, row.advanceShared, summary.caseScopedContext.advanceBalance]);
    return { row, context: summary.caseScopedContext, text: JSON.stringify([summary, group]) };
  };
  const ledgerMovements = async (clientId: string) =>
    (await get(clientId, 'movements?pageSize=200')).items.filter((m: Row) => m.sourceType === 'CASE_BALANCE').map((m: Row) => [Number(m.amount), m.label]);

  it('A 1.000, B 234, sahipsiz -100: her müvekkil yalnız kendi kayıtlı avansını, kullanılabilir tutarını ve nedenini görür', async () => {
    await t.opening(1000, 234);
    await t.legacy(-100);
    const a = await cari(t.a);
    expect([a.row.advanceBalance, a.row.advanceAccountExists, a.context.advanceBalance]).toEqual(['1000', true, '1000']);
    expect(a.row.advanceShared).toEqual({ registered: '1000.00', available: '900.00', reason: expect.stringMatching(/net eksiği bu tutardan düşüldü/) });
    expect(a.context.advanceNote).toMatch(/yalnız bu müvekkilin kayıtlı avansı/);
    expect(a.text).not.toMatch(/1134|1234|"234/);
    expect(await ledgerMovements(t.a)).toEqual([[1000, 'Masraf/avans hareketi (müvekkilin)']]);

    const b = await cari(t.b);
    expect(b.row.advanceShared).toMatchObject({ registered: '234.00', available: '134.00' });
    expect(b.text).not.toMatch(/1134|1234|"1000/);
    expect(await ledgerMovements(t.b)).toEqual([[234, 'Masraf/avans hareketi (müvekkilin)']]);
  });

  it('dosya sınırı bağlıyorsa sayı yerine neden yazılır; öteki müvekkilin eksisi farktan çıkarılamaz', async () => {
    await t.opening(0, 5000);
    await t.legacy(-600, t.a);
    const b = await cari(t.b);
    expect(b.row.advanceShared).toEqual({ registered: '5000.00', available: null, reason: expect.stringMatching(/^Kullanılabilir tutar dosyanın avans bakiyesiyle sınırlı/) });
    expect(b.row.advanceShared.reason).not.toMatch(/\d/);
    expect(b.text).not.toMatch(/4400|600/);
    const a = await cari(t.a);
    expect(a.row.advanceShared).toEqual({ registered: '-600.00', available: '0.00', reason: expect.stringMatching(/Avans eksi/) });
    expect(a.text).not.toMatch(/4400|5000\.00/);
  });

  it('eski satırın para birimi farklıysa tutar uydurulmaz: neden yazılır', async () => {
    await t.opening(1000, 200);
    await t.legacy(-1, t.a, { currency: 'USD' });
    const summary = await get(t.a, 'summary?currency=TRY');
    const row = summary.caseBreakdown.find((r: Row) => r.caseId === t.w.caseId);
    expect(row.advanceShared).toEqual({ registered: null, available: null, reason: expect.stringMatching(/hesaplanamadı/) });
    expect(summary.caseScopedContext.advanceBalance).toBe('0');
    expect(summary.caseScopedContext.advanceNote).toMatch(/toplama girmedi/);
  });

  it('tek müvekkilli dosya değişmez: dosya bakiyesi ve bütün hareketler', async () => {
    await t.credit(undefined, 700);
    await t.legacy(-50);
    const { row, context } = await cari(t.a);
    expect([row.advanceBalance, context.advanceBalance]).toEqual(['650', '650']);
    expect([row.advanceShared, context.advanceNote]).toEqual([undefined, undefined]);
    expect((await ledgerMovements(t.a)).sort()).toEqual([[-50, 'Masraf/avans hareketi (dosya geneli)'], [700, 'Masraf/avans hareketi (dosya geneli)']]);
  });
});
