/**
 * S8-B FAZ-1b — UYAP gate flag + dual-eval. flagOff (default) → legacy status-bazlı (her BLOCKING aday bloklar).
 * flagOn → remaining-bazlı (computeExpenseRemaining≤0 → BLOKLAMAZ; offset/reimbursement-kapalı masraf UYAP'ı açar).
 */
import { Prisma } from '@prisma/client';
import { ExpenseGateService } from '../expense-gate.service';

const D = (n: number) => new Prisma.Decimal(n);

function makeService(opts: { candidates?: any[]; remaining?: Record<string, Prisma.Decimal> } = {}) {
  const prisma = {
    // Kapı büro kapsamlıdır: dosya çağıranın bürosunda bulunur (büro sınırı testleri: expense-gate-tenant-scope.spec.ts)
    case: { findFirst: jest.fn().mockResolvedValue({ id: 'case1' }) },
    expenseRequest: { findMany: jest.fn().mockResolvedValue(opts.candidates ?? []) },
  } as never;
  const readService = {
    computeExpenseRemaining: jest.fn().mockImplementation(async (_db, _t, id) => opts.remaining?.[id] ?? D(0)),
  } as never;
  return new ExpenseGateService(prisma, readService);
}

const blockingExp = (id: string, total: number, paid: number, status = 'PARTIAL') => ({
  id, tenantId: 't1', stageCode: null, totalAmount: D(total), paidTotal: D(paid), status,
});

describe('ExpenseGateService FAZ-1b dual-eval', () => {
  const FLAG = 'EXPENSE_REMAINING_GATE_ENABLED';
  afterEach(() => { delete process.env[FLAG]; });

  it('flagOff (default): legacy — BLOCKING aday remaining>0 olsa da bloklar (offset/reimbursement yoksayılır)', async () => {
    delete process.env[FLAG];
    // legacy remaining = 100-0 = 100; true remaining = 0 (tamamen kapalı) ama flagOff → yine bloklar
    const svc = makeService({ candidates: [blockingExp('er1', 100, 0)], remaining: { er1: D(0) } });
    const r = await svc.checkGate('case1', 't1');
    expect(r.isBlocked).toBe(true);
    expect(r.blockingExpenses[0].remaining).toBe(100); // legacy gösterilir
  });

  it('flagOn: remaining-bazlı — true remaining=0 → BLOKLAMAZ (kapanmış masraf UYAP açar)', async () => {
    process.env[FLAG] = 'true';
    const svc = makeService({ candidates: [blockingExp('er1', 100, 0)], remaining: { er1: D(0) } });
    const r = await svc.checkGate('case1', 't1');
    expect(r.isBlocked).toBe(false);
    expect(r.blockingExpenses).toHaveLength(0);
  });

  it('flagOn: true remaining>0 → bloklar; gösterilen remaining = true', async () => {
    process.env[FLAG] = 'true';
    const svc = makeService({ candidates: [blockingExp('er1', 100, 0)], remaining: { er1: D(40) } });
    const r = await svc.checkGate('case1', 't1');
    expect(r.isBlocked).toBe(true);
    expect(r.blockingExpenses[0].remaining).toBe(40);
  });

  it('flagOn: çok adaylı — yalnız remaining>0 olanlar bloklar', async () => {
    process.env[FLAG] = 'true';
    const svc = makeService({
      candidates: [blockingExp('er1', 100, 0), blockingExp('er2', 50, 0)],
      remaining: { er1: D(0), er2: D(50) },
    });
    const r = await svc.checkGate('case1', 't1');
    expect(r.blockingExpenses.map((e) => e.id)).toEqual(['er2']);
    expect(r.totalPending).toBe(50);
  });

  it('aday yoksa bloklamaz', async () => {
    const svc = makeService({ candidates: [] });
    const r = await svc.checkGate('case1', 't1');
    expect(r.isBlocked).toBe(false);
  });
});

/**
 * Nihai kapanış B02 (rutin kol) — kapı iletisi ve toplamı talebin PARA BİRİMİYLE yazılır. Önceden seçimde para birimi hiç
 * okunmuyor, dövizli talep "TL" diye yazılıyor ve farklı para birimleri tek sayıda toplanıyordu. Yalnız TRY talep içeren
 * yanıt eskisiyle BİREBİR aynıdır (yeni alan yok); kilit kararı (bayrak kapalı / açık) para biriminden etkilenmez.
 */
describe('ExpenseGateService — kapı iletisi ve toplamı para birimiyle (nihai kapanış B02)', () => {
  const FLAG = 'EXPENSE_REMAINING_GATE_ENABLED';
  afterEach(() => { delete process.env[FLAG]; });
  const inCurrency = (id: string, total: number, paid: number, currency: string | undefined, status = 'PENDING') => ({
    ...blockingExp(id, total, paid, status), currency,
  });
  const row = (id: string, totalAmount: number, paidTotal: number, remaining: number, status = 'PENDING') => ({
    id, stageCode: null, totalAmount, paidTotal, remaining, status,
  });

  it('yalnız TRY talepler: kapı ve özet yanıtı eskisiyle birebir aynıdır (para birimi alanı eklenmez)', async () => {
    const svc = makeService({ candidates: [inCurrency('er1', 1431.1, 0, 'TRY'), inCurrency('er2', 500, 100, 'TRY', 'PARTIAL')] });
    expect(await svc.checkGate('case1', 't1')).toEqual({
      isBlocked: true,
      blockingExpenses: [row('er1', 1431.1, 0, 1431.1), row('er2', 500, 100, 400, 'PARTIAL')],
      totalPending: 1831.1,
      message: '2 adet ödenmemiş masraf talebi var. Toplam: 1831.10 TL',
    });
    expect(await svc.getGateSummary('case1', 't1')).toEqual({
      isBlocked: true,
      totalPending: 1831.1,
      blockingCount: 2,
      expenses: [row('er1', 1431.1, 0, 1431.1), row('er2', 500, 100, 400, 'PARTIAL')],
      canSubmitToUyap: false,
      canSendNotification: false,
      message: 'Masraf ödenmeden UYAP işlemi yapılamaz. Bekleyen: 1831.10 TL',
    });
  });

  it('para birimi alanı boş gelen satır şema varsayılanı (TRY) sayılır: yanıt TRY yanıtıyla aynıdır', async () => {
    const svc = makeService({ candidates: [inCurrency('er1', 250, 0, undefined)] });
    expect(await svc.checkGate('case1', 't1')).toEqual({
      isBlocked: true, blockingExpenses: [row('er1', 250, 0, 250)], totalPending: 250,
      message: '1 adet ödenmemiş masraf talebi var. Toplam: 250.00 TL',
    });
  });

  it('tek USD talep: ileti "TL" yazmaz; toplam ve satır para birimiyle bildirilir', async () => {
    const svc = makeService({ candidates: [inCurrency('er1', 250, 100, 'USD', 'PARTIAL')] });
    const gate = await svc.checkGate('case1', 't1');
    expect(gate).toEqual({
      isBlocked: true,
      blockingExpenses: [{ ...row('er1', 250, 100, 150, 'PARTIAL'), currency: 'USD' }],
      totalPending: 150,
      totalPendingByCurrency: [{ currency: 'USD', amount: 150 }],
      message: '1 adet ödenmemiş masraf talebi var. Toplam: 150.00 USD',
    });
    expect(gate.message).not.toContain('TL');
    const summary = await svc.getGateSummary('case1', 't1');
    expect(summary).toMatchObject({
      totalPending: 150, totalPendingByCurrency: [{ currency: 'USD', amount: 150 }],
      message: 'Masraf ödenmeden UYAP işlemi yapılamaz. Bekleyen: 150.00 USD',
    });
    expect(summary.message).not.toContain('TL');
  });

  it('dövizli toplam ondalık toplanır (kayan nokta artığı üretmez): 0,10 + 0,20 USD = 0,30', async () => {
    const svc = makeService({ candidates: [inCurrency('er1', 0.1, 0, 'usd'), inCurrency('er2', 0.2, 0, 'USD')] });
    const gate = await svc.checkGate('case1', 't1');
    expect(gate.totalPending).toBe(0.3);
    expect(gate.totalPendingByCurrency).toEqual([{ currency: 'USD', amount: 0.3 }]); // küçük harfli kod da USD sayılır
    expect(gate.message).toBe('2 adet ödenmemiş masraf talebi var. Toplam: 0.30 USD');
  });

  it('TRY + USD + EUR: tek "TL" toplamı ÜRETİLMEZ; para birimi başına ayrı (TRY önce, sonra kod sırası); karma sayı toplamı verilmez', async () => {
    const svc = makeService({ candidates: [
      inCurrency('er-usd', 100, 0, 'USD'), inCurrency('er-try-1', 1000, 0, 'TRY'), inCurrency('er-eur', 40, 0, 'EUR'), inCurrency('er-try-2', 431.1, 0, 'TRY'),
    ] });
    const gate = await svc.checkGate('case1', 't1');
    expect(gate.isBlocked).toBe(true);
    expect(gate.blockingExpenses.map((expense) => [expense.id, (expense as { currency?: string }).currency])).toEqual([
      ['er-usd', 'USD'], ['er-try-1', 'TRY'], ['er-eur', 'EUR'], ['er-try-2', 'TRY'],
    ]);
    expect(gate.totalPending).toBeNull(); // 1.571,10 gibi karma bir sayı üretilmez
    expect(gate.totalPendingByCurrency).toEqual([
      { currency: 'TRY', amount: 1431.1 }, { currency: 'EUR', amount: 40 }, { currency: 'USD', amount: 100 },
    ]);
    expect(gate.message).toBe('4 adet ödenmemiş masraf talebi var. Toplam: 1431.10 TL + 40.00 EUR + 100.00 USD');
    expect((await svc.getGateSummary('case1', 't1')).message)
      .toBe('Masraf ödenmeden UYAP işlemi yapılamaz. Bekleyen: 1431.10 TL + 40.00 EUR + 100.00 USD');
  });

  // İnceleme F-7: para birimi sırası çalışma ortamının yerel ayarına bağlı OLMAMALI. Yerel ayar karşılaştırması ters
  // sıra verse de (başka bir ortamı temsilen) çıktı sırası aynıdır: TRY önce, sonra kod sırası (düz karşılaştırma).
  it('para birimi sırası yerel ayardan bağımsızdır: yerel karşılaştırma ters sonuç verse de sıra TRY, sonra kod sırasıdır', async () => {
    const candidates = [
      inCurrency('er-usd', 100, 0, 'USD'), inCurrency('er-gbp', 7, 0, 'GBP'), inCurrency('er-try', 1000, 0, 'TRY'),
      inCurrency('er-chf', 5, 0, 'CHF'), inCurrency('er-eur', 40, 0, 'EUR'),
    ];
    const expectedOrder = ['TRY', 'CHF', 'EUR', 'GBP', 'USD'];
    const expectedMessage = '5 adet ödenmemiş masraf talebi var. Toplam: 1000.00 TL + 5.00 CHF + 40.00 EUR + 7.00 GBP + 100.00 USD';

    const plain = await makeService({ candidates }).checkGate('case1', 't1');
    expect(plain.totalPendingByCurrency?.map((total) => total.currency)).toEqual(expectedOrder);
    expect(plain.message).toBe(expectedMessage);

    const original = String.prototype.localeCompare;
    const reversed = jest.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, that: string) {
      return -original.call(this, that);
    });
    try {
      const gate = await makeService({ candidates }).checkGate('case1', 't1');
      expect(gate.totalPendingByCurrency?.map((total) => total.currency)).toEqual(expectedOrder);
      expect(gate.message).toBe(expectedMessage);
      expect((await makeService({ candidates }).getGateSummary('case1', 't1')).message)
        .toBe('Masraf ödenmeden UYAP işlemi yapılamaz. Bekleyen: 1000.00 TL + 5.00 CHF + 40.00 EUR + 7.00 GBP + 100.00 USD');
    } finally {
      reversed.mockRestore();
    }
  });

  it('kilit kararı para biriminden etkilenmez: bayrak kapalıyken her aday, bayrak açıkken yalnız ortak kalanı pozitif olan bloklar', async () => {
    const candidates = [inCurrency('er-usd', 100, 0, 'USD'), inCurrency('er-try', 1000, 0, 'TRY')];
    const remaining = { 'er-usd': D(0), 'er-try': D(700) };

    delete process.env[FLAG];
    const legacy = await makeService({ candidates, remaining }).checkGate('case1', 't1');
    expect(legacy.blockingExpenses.map((expense) => [expense.id, expense.remaining])).toEqual([['er-usd', 100], ['er-try', 1000]]);
    expect(legacy.message).toBe('2 adet ödenmemiş masraf talebi var. Toplam: 1000.00 TL + 100.00 USD');

    process.env[FLAG] = 'true';
    const byRemaining = await makeService({ candidates, remaining }).checkGate('case1', 't1');
    // Bloklayan yalnız TRY talep kaldı: yanıt yine eski TRY biçimindedir.
    expect(byRemaining).toEqual({
      isBlocked: true, blockingExpenses: [row('er-try', 1000, 0, 700)], totalPending: 700,
      message: '1 adet ödenmemiş masraf talebi var. Toplam: 700.00 TL',
    });
  });
});
