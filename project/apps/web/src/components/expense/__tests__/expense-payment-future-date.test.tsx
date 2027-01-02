import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { api } from '@/lib/api';

/** R06b S8 — ödeme ekranı ileri tarihi göndermez; gün Türkiye takvimine göredir. Yalnız `Date` ve ağ katmanı taklit edilir. */
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }) }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));

const openAt = async (now: string) => {
  vi.setSystemTime(new Date(now));
  render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PENDING" />);
  fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' }));
  return (await screen.findByLabelText('Masraf ödeme tarihi')) as HTMLInputElement;
};
const pay = (date: HTMLInputElement, day: string) => {
  fireEvent.change(screen.getByLabelText('Masraf ödeme tutarı'), { target: { value: '100,00' } });
  fireEvent.change(date, { target: { value: day } });
  fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  sessionStorage.clear();
  vi.mocked(api.getExpenseRequest).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY' });
  vi.mocked(api.getExpenseThreeView).mockResolvedValue({ task: {}, clientRequest: {}, finance: { id: 'expense', totalAmount: 1000, paidAmount: 0, remainingAmount: 1000, payments: [] } });
  vi.mocked(api.recordExpensePayment).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'PARTIAL', idempotentReplay: false });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

describe('Masraf ödemesi — ileri tarih', () => {
  it('yarın seçilirse neden yazılır, istek gitmez ve deneme kaydı oluşmaz', async () => {
    const date = await openAt('2026-06-10T09:00:00.000Z');
    expect(date.max).toBe('2026-06-10');
    pay(date, '2026-06-11');
    expect((await screen.findByRole('alert')).textContent).toBe('İleri tarihli ödeme kaydedilemez. Ödeme tarihi bugün ya da geçmiş bir gün olmalıdır.');
    expect(api.recordExpensePayment).not.toHaveBeenCalled();
    expect(Object.keys(sessionStorage)).toEqual([]);
  });

  it.each([['00:30 TSİ (UTC günü dün)', '2026-06-09T21:30:00.000Z'], ['08:00 TSİ', '2026-06-10T05:00:00.000Z'], ['23:59 TSİ', '2026-06-10T20:59:00.000Z']])(
    'bugünün ödemesi %s saatinde gönderilir', async (_label, now) => {
      const date = await openAt(now);
      expect(date.max).toBe('2026-06-10');
      pay(date, '2026-06-10');
      await waitFor(() => expect(api.recordExpensePayment).toHaveBeenCalledTimes(1));
      expect(vi.mocked(api.recordExpensePayment).mock.calls[0][1]).toMatchObject({ amount: 100, paymentDate: '2026-06-10T12:00:00.000Z' });
    });
});
