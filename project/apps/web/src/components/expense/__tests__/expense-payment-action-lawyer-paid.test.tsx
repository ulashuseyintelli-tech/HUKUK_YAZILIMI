import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExpenseCancelAction } from '../ExpenseCancelAction';
import { ExpensePaymentAction } from '../ExpensePaymentAction';

/**
 * F07 R03 PR-1 (§3.3) — avukatın karşıladığı talepte (LAWYER_PAID) ödeme ve iptal eylemleri ekranda görünmez.
 * Sunucu iki işlemi de 409 ile reddeder (K5 kararı gelene kadar); ekran reddedilecek eylemi sunmaz.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), recordExpensePayment: vi.fn(), cancelExpenseRequest: vi.fn() } }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('LAWYER_PAID talepte ödeme ve iptal eylemleri', () => {
  it('ödeme düğmesi LAWYER_PAID için gizlidir; açık durumlarda görünür', () => {
    const view = render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="LAWYER_PAID" />);
    expect(screen.queryByRole('button', { name: 'Ödeme kaydet' })).toBeNull();
    expect(view.container.textContent).toBe('');
    for (const status of ['PENDING', 'SENT', 'REMINDED', 'OVERDUE', 'PARTIAL']) {
      view.rerender(<ExpensePaymentAction expenseId="expense" caseId="case-a" status={status} />);
      expect([status, screen.queryByRole('button', { name: 'Ödeme kaydet' }) !== null]).toEqual([status, true]);
    }
  });

  it('iptal eylemi LAWYER_PAID için gizlidir (mevcut davranış sabitlenir)', () => {
    const view = render(<ExpenseCancelAction expenseId="expense" status="LAWYER_PAID" paidAmount={0} hasPaymentHistory={false} />);
    expect(view.container.textContent).toBe('');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
