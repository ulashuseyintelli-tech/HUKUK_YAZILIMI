import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { readExpensePaymentHistory } from '../api/expense-payment';
import {
  decideExpensePaymentAttempt, reconcileExpensePaymentAttempt, sha256Hex, type ExpensePaymentRow, type StoredExpensePaymentAttempt,
} from '../expense-payment-attempt';

/**
 * F07 R03 PR-5 (PR-6 tüketimi) — ödeme ekranı sunucunun yeni okuma alanlarını kullanır: ortak kalan (`remaining`), ters
 * çevrilmiş ödeme işareti (`reversedAt`) ve işlem anahtarı özeti (`idempotencyKeyDigest`). Alan yoksa eski yol aynen çalışır.
 * Katman: saf birim; `api` ikamedir. Veriler sentetiktir.
 */
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
afterEach(() => { vi.clearAllMocks(); });

const view = (finance: Record<string, unknown>) => ({ task: {}, clientRequest: {}, finance: { id: 'expense', totalAmount: 1000, paidAmount: 100, remainingAmount: 900, payments: [], ...finance } });
const read = async (finance: Record<string, unknown>) => {
  vi.mocked(api.getExpenseThreeView).mockResolvedValue(view(finance) as never);
  return readExpensePaymentHistory('expense');
};

describe('readExpensePaymentHistory — yeni alanlar', () => {
  it('ortak kalan (mahsup / iade dahil) ve inceleme işareti okunur', async () => {
    const history = await read({ remaining: '500.00', remainingAmount: 500, remainingNeedsReview: false, currency: 'TRY' });
    expect(history.commonRemaining).toBe(500);
    expect(history.remainingNeedsReview).toBe(false);
    expect((await read({ remaining: '0.00', remainingAmount: 0, remainingNeedsReview: true })).remainingNeedsReview).toBe(true);
  });

  it('alan yoksa ya da biçimi bozuksa ortak kalan YOKTUR (eski yol): toplam − ödenen ortak kalan gibi sunulmaz', async () => {
    expect(await read({})).toEqual({ totalAmount: 1000, paidAmount: 100, remainingAmount: 900, payments: [], listExceedsPaid: false });
    for (const remaining of ['abc', '', -5, 500, null, '12.345']) expect((await read({ remaining })).commonRemaining).toBeUndefined();
  });

  it('FINAL R03 B02-EK-1: dağıtıma ayrılan tutar ve takılan dağıtım işareti okunur; alan yoksa ya da bozuksa ikisi de yoktur', async () => {
    expect(await read({ reservedForDistribution: '300.00', distributionBlocked: true })).toMatchObject({ reservedForDistribution: '300.00', distributionBlocked: true });
    expect(await read({ reservedForDistribution: '0.00', distributionBlocked: false })).toMatchObject({ reservedForDistribution: '0.00', distributionBlocked: false });
    for (const reservedForDistribution of [undefined, null, 300, '300', '-1.00', 'abc']) {
      const history = await read({ reservedForDistribution, distributionBlocked: true });
      expect(history).not.toHaveProperty('reservedForDistribution');
      expect(history).not.toHaveProperty('distributionBlocked');
    }
  });

  it('ödeme satırı ters kayıt anını ve anahtar özetini taşır; bozuk özet yok sayılır', async () => {
    const digest = 'a'.repeat(64);
    const history = await read({ payments: [
      { id: 'p1', amount: 400, date: '2031-02-01T12:00:00.000Z', method: 'CASH', reversedAt: '2031-02-02T10:00:00.000Z', idempotencyKeyDigest: digest },
      { id: 'p2', amount: 100, date: '2031-02-03T12:00:00.000Z', method: 'CASH', reversedAt: null, idempotencyKeyDigest: 'kisa' },
    ] });
    expect(history.payments[0]).toMatchObject({ reversedAt: '2031-02-02T10:00:00.000Z', idempotencyKeyDigest: digest });
    expect(history.payments[1].reversedAt).toBeNull();
    expect(history.payments[1].idempotencyKeyDigest).toBeUndefined();
    expect(history.reversalsMarked).toBe(true);
    // Ters çevrilmiş satır ayrı işaretlendiği için "liste ödeneni aşıyor" uyarısına gerek kalmaz.
    expect(history.listExceedsPaid).toBe(false);
  });

  it('eski yanıt (satırda ters kayıt alanı yok): eski "liste ödeneni aşıyor" çıkarımı sürer', async () => {
    const history = await read({ payments: [
      { id: 'p1', amount: 400, date: '2031-02-01T12:00:00.000Z', method: 'CASH' },
      { id: 'p2', amount: 100, date: '2031-02-03T12:00:00.000Z', method: 'CASH' },
    ] });
    expect(history.reversalsMarked).toBeUndefined();
    expect(history.listExceedsPaid).toBe(true);
  });
});

describe('reconcileExpensePaymentAttempt — işlem anahtarı özeti kesin eşleşmedir', () => {
  const content = { amount: '250.00', paymentDate: '2031-03-09', method: 'BANK_TRANSFER', reference: '' };
  const attemptWith = (baselinePaymentIds: string[] | null): StoredExpensePaymentAttempt => {
    const decision = decideExpensePaymentAttempt({
      current: null, scope: { tenantId: 't', userId: 'u', caseId: 'c', expenseId: 'e' }, content, baselinePaymentIds, createKey: () => 'synthetic-key-1',
    });
    if (decision.kind !== 'NEW') throw new Error('beklenmeyen karar');
    return decision.attempt;
  };
  const row = (over: Partial<ExpensePaymentRow> = {}): ExpensePaymentRow => ({ id: 'p-new', amount: 250, date: '2031-03-09T12:00:00.000Z', method: 'BANK_TRANSFER', ...over });

  it('deneme öncesi liste bilinmese de (null) anahtar özeti eşleşen satır KEY_MATCH verir', () => {
    expect(reconcileExpensePaymentAttempt(attemptWith(null), [row()])).toBe('INCONCLUSIVE');
    expect(reconcileExpensePaymentAttempt(attemptWith(null), [row({ idempotencyKeyDigest: sha256Hex('synthetic-key-1') })])).toBe('KEY_MATCH');
  });

  it('içerik farklı görünse de anahtar özeti eşleşiyorsa KEY_MATCH; başka anahtarın özeti eşleşme sayılmaz', () => {
    expect(reconcileExpensePaymentAttempt(attemptWith([]), [row({ amount: 999, idempotencyKeyDigest: sha256Hex('synthetic-key-1') })])).toBe('KEY_MATCH');
    expect(reconcileExpensePaymentAttempt(attemptWith([]), [row({ amount: 999, idempotencyKeyDigest: sha256Hex('synthetic-key-2') })])).toBe('NO_MATCH');
  });

  it('özet taşımayan satırlarda eski içerik karşılaştırması aynen çalışır', () => {
    expect(reconcileExpensePaymentAttempt(attemptWith([]), [row()])).toBe('MATCH');
    expect(reconcileExpensePaymentAttempt(attemptWith(['p-new']), [row()])).toBe('NO_MATCH');
  });
});
