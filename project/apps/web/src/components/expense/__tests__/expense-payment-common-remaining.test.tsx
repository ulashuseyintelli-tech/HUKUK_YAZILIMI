import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { api } from '@/lib/api';
import { expensePaymentStorageKey, sha256Hex, type StoredExpensePaymentAttempt } from '@/lib/expense-payment-attempt';

/**
 * F07 R03 PR-5 (PR-6 tüketimi) — ödeme ekranı: ortak kalan, ters çevrilmiş ödeme satırı, işlem anahtarı özetiyle kesin geri okuma.
 *
 * KUSUR (sunucu alanı gelmeden önceki sınır): ekran "toplam − ödenen" değerini gösterip "mahsup ve iade dahil değildir"
 * diyordu; ters çevrilmiş ödeme satırı diğerlerinden ayrılamıyordu; yenilemeden sonra deneme öncesi liste bilinmediğinde
 * geri okuma denemeyi ayırt edemiyordu.
 *
 * Katman: bileşen (vitest + jsdom). `api` sentetik ikamedir; gerçek ağ / veritabanı yoktur.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
vi.mock('@/lib/idempotency-key', () => ({ createIdempotencyKey: vi.fn(() => 'synthetic-key-new') }));

const serve = (finance: Record<string, unknown>) => {
  vi.mocked(api.getExpenseRequest).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY' } as never);
  vi.mocked(api.getExpenseThreeView).mockResolvedValue({ task: {}, clientRequest: {}, finance: { id: 'expense', totalAmount: 1000, paidAmount: 100, remainingAmount: 900, payments: [], ...finance } } as never);
};
const open = async () => { fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' })); await screen.findByLabelText('Masraf ödeme tutarı'); };

beforeEach(() => { sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('ödeme ekranı — ortak kalan', () => {
  it('sunucu ortak kalanı verdiyse o gösterilir ve "mahsup ve iade dahildir" yazılır', async () => {
    serve({ remaining: '500.00', remainingAmount: 500, remainingNeedsReview: false });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    const summary = (await screen.findByTestId('expense-payment-remaining')).textContent ?? '';
    expect(summary).toContain('Kalan: 500,00 TRY');
    expect(summary).toContain('Mahsup ve iade bu tutara dahildir');
    expect(summary).not.toContain('dahil değildir');
    expect(screen.queryByTestId('expense-payment-remaining-review')).toBeNull();
  });

  it('fazla uygulama: kalan 0 ve inceleme notu', async () => {
    serve({ remaining: '0.00', remainingAmount: 0, remainingNeedsReview: true });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    expect((await screen.findByTestId('expense-payment-remaining')).textContent).toContain('Kalan: 0,00 TRY');
    expect(screen.getByTestId('expense-payment-remaining-review').textContent).toMatch(/inceleme gerekir/);
  });

  it('alan yoksa eski metin aynen kalır (eski yol)', async () => {
    serve({});
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    const summary = (await screen.findByTestId('expense-payment-remaining')).textContent ?? '';
    expect(summary).toContain('Kayıtlı ödemelere göre kalan: 900,00 TRY');
    expect(summary).toContain('Mahsup ve iade bu tutara dahil değildir');
  });
});

describe('ödeme ekranı — ters çevrilmiş ödeme satırı ayrı görünür', () => {
  it('ters çevrilmiş satır işaretlenir; "liste ters kaydı ayrı göstermez" uyarısı yazılmaz', async () => {
    serve({ remaining: '900.00', payments: [
      { id: 'p1', amount: 400, date: '2031-02-01T12:00:00.000Z', method: 'CASH', reversedAt: '2031-02-02T10:00:00.000Z', idempotencyKeyDigest: null },
      { id: 'p2', amount: 100, date: '2031-02-03T12:00:00.000Z', method: 'CASH', reversedAt: null, idempotencyKeyDigest: null },
    ] });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    const rows = within(await screen.findByRole('list', { name: 'Önceki ödemeler' })).getAllByRole('listitem');
    expect(rows[0].textContent).toContain('ters çevrildi (02.02.2031)');
    expect(rows[0].getAttribute('data-reversed')).toBe('true');
    expect(rows[1].textContent).not.toContain('ters çevrildi');
    expect(screen.queryByText(/bu liste ters kaydı ayrı göstermez/)).toBeNull();
  });
});

describe('ödeme ekranı — yenilemeden sonra işlem anahtarı özetiyle kesin geri okuma', () => {
  const storeAttempt = (idempotencyKey: string) => {
    const scope = { tenantId: 'tenant', userId: 'actor', caseId: 'case-a', expenseId: 'expense' };
    const storageKey = expensePaymentStorageKey(scope)!;
    const attempt: StoredExpensePaymentAttempt = {
      v: 1, scopeDigest: storageKey.split('.').pop()!, idempotencyKey, contentDigest: 'b'.repeat(64), baselinePaymentIds: null, startedAt: '2031-03-09T10:00:00.000Z',
    };
    sessionStorage.setItem(storageKey, JSON.stringify(attempt));
  };

  it('deneme öncesi liste bilinmese de anahtar özeti eşleşen ödeme "kaydedildi" diye yazılır', async () => {
    storeAttempt('synthetic-key-lost');
    serve({ remaining: '650.00', paidAmount: 350, payments: [
      { id: 'p9', amount: 250, date: '2031-03-09T12:00:00.000Z', method: 'BANK_TRANSFER', reversedAt: null, idempotencyKeyDigest: sha256Hex('synthetic-key-lost') },
    ] });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    const note = (await screen.findByTestId('expense-payment-unresolved')).textContent ?? '';
    expect(note).toContain('bu denemenin işlem anahtarıyla kaydedilmiş bir ödeme görünüyor');
    expect(note).not.toContain('ayırt edemiyor');
    expect(api.recordExpensePayment).not.toHaveBeenCalled();
  });

  it('özet eşleşmiyorsa eski metin (ayırt edilemiyor) kalır', async () => {
    storeAttempt('synthetic-key-lost');
    serve({ remaining: '650.00', paidAmount: 350, payments: [
      { id: 'p9', amount: 250, date: '2031-03-09T12:00:00.000Z', method: 'BANK_TRANSFER', reversedAt: null, idempotencyKeyDigest: sha256Hex('synthetic-key-other') },
    ] });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    expect((await screen.findByTestId('expense-payment-unresolved')).textContent).toContain('ayırt edemiyor');
  });
});
