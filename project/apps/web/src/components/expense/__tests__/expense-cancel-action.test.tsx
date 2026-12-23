import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExpenseCancelAction } from '../ExpenseCancelAction';
import { api } from '@/lib/api';

vi.mock('@/lib/api', () => ({ api: { cancelExpenseRequest: vi.fn() } }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const props = { expenseId: 'expense-1', status: 'PENDING', paidAmount: 0, hasPaymentHistory: false };
const fill = () => fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Talep artık gerekli değil  ' } });

describe('unpaid expense cancellation action', () => {
  it('does not refresh a case after its pending action unmounts', async () => {
    let complete!: (value: any) => void; const refresh = vi.fn();
    vi.mocked(api.cancelExpenseRequest).mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const view = render(<ExpenseCancelAction {...props} onCancelled={refresh} />); fill(); fireEvent.click(screen.getByRole('button'));
    view.unmount();
    await act(async () => { complete({ id: props.expenseId, status: 'CANCELLED' }); });
    expect(refresh).not.toHaveBeenCalled();
  });
  it('requires a reason, sends the trimmed reason once and refreshes the real source', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    vi.mocked(api.cancelExpenseRequest).mockResolvedValue({ id: props.expenseId, status: 'CANCELLED' });
    render(<ExpenseCancelAction {...props} onCancelled={refresh} />);
    expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button')); expect(api.cancelExpenseRequest).not.toHaveBeenCalled();
    fill(); fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('status')).textContent).toContain('Gerçekleşmiş masraf ve ödeme kayıtları geri alınmadı');
    expect(api.cancelExpenseRequest).toHaveBeenCalledExactlyOnceWith('expense-1', 'Talep artık gerekli değil');
    expect(refresh).toHaveBeenCalledOnce(); expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
  });
  it.each([{ hasPaymentHistory: undefined }, { paidAmount: 10 }, { paidAmount: 10, hasPaymentHistory: true }, { paidAmount: undefined }, { status: 'PAID' }, { status: 'PARTIAL' }, { status: 'CANCELLED' }])('does not offer cancellation for unsafe or unknown eligibility %j', override => {
    render(<ExpenseCancelAction {...props} {...override} />);
    expect(screen.queryByRole('button')).toBeNull(); expect(api.cancelExpenseRequest).not.toHaveBeenCalled();
  });
  it('F07 K3: ödemeleri ters çevrilmiş talepte (ödenen 0, geçmiş var) iptal koşuluyla birlikte sunulur; ters çevrilmemiş ödeme varsa sunucunun reddi görünür', async () => {
    const message = 'Talebin ters çevrilmemiş ödemesi var; önce ödemenin tamamı ters çevrilmelidir';
    vi.mocked(api.cancelExpenseRequest)
      .mockRejectedValueOnce(Object.assign(new Error('400'), { status: 400, body: { statusCode: 400, message, error: 'Bad Request' } }))
      .mockResolvedValueOnce({ id: props.expenseId, status: 'CANCELLED' });
    const refresh = vi.fn(); render(<ExpenseCancelAction {...props} hasPaymentHistory onCancelled={refresh} />);
    expect(screen.getByText('Talebin ödeme geçmişi var; iptal ancak ödemelerin tamamı ters çevrilmişse yapılır.')).toBeTruthy();
    fill(); fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toBe(message); expect(refresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('status')).textContent).toContain('ödeme kayıtları geri alınmadı'); expect(refresh).toHaveBeenCalledOnce();
  });
  it('ödeme geçmişi olmayan talepte ters kayıt koşulu yazılmaz', () => {
    render(<ExpenseCancelAction {...props} />);
    expect(screen.queryByText(/ödemelerin tamamı ters çevrilmişse/)).toBeNull();
  });
  it('does not duplicate an in-flight command', async () => {
    let complete!: (value: any) => void;
    vi.mocked(api.cancelExpenseRequest).mockReturnValue(new Promise(resolve => { complete = resolve; }));
    render(<ExpenseCancelAction {...props} />); fill();
    fireEvent.click(screen.getByRole('button')); fireEvent.click(screen.getByRole('button'));
    expect(api.cancelExpenseRequest).toHaveBeenCalledOnce();
    complete({ id: props.expenseId, status: 'CANCELLED' }); await screen.findByRole('status');
  });
  it('shows refusal without success or source refresh', async () => {
    const refresh = vi.fn();
    vi.mocked(api.cancelExpenseRequest).mockRejectedValue(Object.assign(new Error('400'), {
      status: 400, body: { statusCode: 400, message: 'Ödeme geçmişi bulunan talep iptal edilemez', error: 'Bad Request' },
    }));
    render(<ExpenseCancelAction {...props} onCancelled={refresh} />); fill(); fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toContain('Ödeme geçmişi');
    expect(screen.queryByRole('status')).toBeNull(); expect(refresh).not.toHaveBeenCalled();
  });
  it('F07 K12: yetki koşulu işlemden önce yazılıdır; yetkisiz rolün reddinde sunucunun nedeni ve ne yapılacağı görünür', async () => {
    const message = 'Masraf talebini yalnız büro ortağı ya da yöneticisi iptal edebilir ve ödemesini ters kaydedebilir; kayıt değiştirilmedi. İşlemi bir ortaktan ya da yöneticiden isteyin.';
    vi.mocked(api.cancelExpenseRequest).mockRejectedValue(Object.assign(new Error('403'), { status: 403, body: { code: 'EXPENSE_CORRECTION_FORBIDDEN', message } }));
    const refresh = vi.fn(); render(<ExpenseCancelAction {...props} onCancelled={refresh} />);
    expect(screen.getByText('Talebi yalnız büro ortağı ya da yöneticisi iptal edebilir.')).toBeTruthy();
    fill(); fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.queryByRole('status')).toBeNull(); expect(refresh).not.toHaveBeenCalled(); expect(api.cancelExpenseRequest).toHaveBeenCalledOnce();
  });
  it.each([{ id: 'another', status: 'CANCELLED' }, { id: props.expenseId, status: 'PENDING' }, null])('does not accept an unrelated or unconfirmed response %j', async response => {
    const refresh = vi.fn(); vi.mocked(api.cancelExpenseRequest).mockResolvedValue(response);
    render(<ExpenseCancelAction {...props} onCancelled={refresh} />); fill(); fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('alert'); expect(screen.queryByRole('status')).toBeNull(); expect(refresh).not.toHaveBeenCalled();
  });
  it('does not carry the old reason/result or invoke refresh after changing the expense identity', async () => {
    let complete!: (value: any) => void; const refresh = vi.fn();
    vi.mocked(api.cancelExpenseRequest).mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const view = render(<ExpenseCancelAction {...props} onCancelled={refresh} />); fill(); fireEvent.click(screen.getByRole('button'));
    view.rerender(<ExpenseCancelAction {...props} expenseId="new-expense" onCancelled={refresh} />);
    complete({ id: props.expenseId, status: 'CANCELLED' });
    await waitFor(() => expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(''));
    expect(screen.queryByRole('status')).toBeNull(); expect(refresh).not.toHaveBeenCalled();
  });
  it('retains confirmed cancellation when only refresh fails and prevents another write', async () => {
    vi.mocked(api.cancelExpenseRequest).mockResolvedValue({ id: props.expenseId, status: 'CANCELLED' });
    render(<ExpenseCancelAction {...props} onCancelled={vi.fn().mockRejectedValue(new Error('read failed'))} />); fill(); fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('güncel liste okunamadı'));
    expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true); expect(api.cancelExpenseRequest).toHaveBeenCalledOnce();
  });
});
