import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensePaymentReversalAction } from '../ExpensePaymentReversalAction';
import { api } from '@/lib/api';

const identity = vi.hoisted(() => ({ user: { id: 'actor-1', tenantId: 'tenant-1' }, tenant: { id: 'tenant-1' } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpensePaymentReversalOptions: vi.fn(), requestExpensePaymentCorrection: vi.fn() } }));
const props = { expenseId: 'request-1', caseId: 'case-1' };
const source = () => ({ expenseRequestId: props.expenseId, caseId: props.caseId, payments: [{ expensePaymentId: 'payment-1',
  originalAmount: '600.00', currency: 'TRY', paymentDate: '2026-10-01T10:00:00.000Z', eligible: false, completedAt: null,
  blockedReason: 'EXPENSE_PAYMENT_CORRECTION_APPROVAL_REQUIRED', correction: { note: 'Müvekkilin avansı düzeltmeden sonra 0,00 TL olur.' } }],
  documents: [{ id: 'evrak-1', title: 'Sentetik dekont', createdAt: '2026-10-01T10:00:00.000Z' }] });
const completed = () => ({ status: 'REPLAYED' as const, expenseRequestId: props.expenseId, expensePaymentId: 'payment-1',
  expensePaymentReversalId: 'reversal-1', originalAmount: '600.00', currency: 'TRY', completedAt: '2026-11-08T10:00:00.000Z' });
const open = async () => { fireEvent.click(screen.getByRole('button', { name: 'Ödeme düzeltme kaydını aç' })); await screen.findByRole('combobox', { name: 'Ters kaydedilecek ödeme' }); };
const SEND = 'İkinci Kişinin Onayına Gönder';
const pendingApproval = () => ({ status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: 'onay-1', expenseRequestId: 'request-1', expensePaymentId: 'payment-1',
  originalAmount: '600.00', currency: 'TRY', message: 'Onay talebi oluşturuldu, yetkili onayı bekleniyor.' });
const confirm = () => {
  fireEvent.change(screen.getByRole('combobox', { name: 'Ters kaydedilecek ödeme' }), { target: { value: 'payment-1' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Dayanak evrak' }), { target: { value: 'evrak-1' } });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Yanlış ödemenin tam düzeltmesi  ' } });
  fireEvent.click(screen.getByRole('checkbox'));
};
beforeEach(() => {
  identity.user = { id: 'actor-1', tenantId: 'tenant-1' }; identity.tenant = { id: 'tenant-1' };
  vi.mocked(api.getExpensePaymentReversalOptions).mockResolvedValue(source()); vi.mocked(api.requestExpensePaymentCorrection).mockResolvedValue(completed());
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('source-bound full expense payment correction', () => {
  it('soru 80: avans yetse de doğrudan düzeltme düğmesi yoktur; evrak, gerekçe ve onayla ikinci kişiye gider', async () => {
    vi.mocked(api.requestExpensePaymentCorrection).mockResolvedValue(pendingApproval());
    const refresh = vi.fn(); render(<ExpensePaymentReversalAction {...props} onReversed={refresh} />);
    expect(screen.getByText(/Avans yetse de dayanak evrak, gerekçe ve ikinci kişinin onayı gerekir/)).toBeTruthy(); await open();
    expect(screen.getByText('600.00 TRY — Dayanak evrak ve ikinci kişinin onayıyla düzeltilebilir.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Ters Kayıt Yap/ })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Ters kaydedilecek ödeme' }), { target: { value: 'payment-1' } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Yanlış ödemenin düzeltmesi' } });
    expect([(screen.getByRole('checkbox') as HTMLInputElement).disabled, (screen.getByRole('button', { name: SEND }) as HTMLButtonElement).disabled]).toEqual([true, true]);
    confirm(); fireEvent.click(screen.getByRole('button', { name: SEND }));
    expect((await screen.findByRole('status')).textContent).toContain('Onaylanana kadar hiçbir kayıt değişmez');
    expect(refresh).not.toHaveBeenCalled(); expect(screen.queryByText(/özgün ödeme geçmiştedir/)).toBeNull();
  });
  it('daha önce düzeltilmiş ödemenin yanıtı tamamlanmış kayıt olarak gösterilir; kaynak bir kez yenilenir', async () => {
    const refresh = vi.fn(); render(<ExpensePaymentReversalAction {...props} onReversed={refresh} />); await open();
    expect((screen.getByRole('button', { name: SEND }) as HTMLButtonElement).disabled).toBe(true);
    confirm(); fireEvent.click(screen.getByRole('button', { name: SEND }));
    await screen.findByRole('status'); expect(api.requestExpensePaymentCorrection).toHaveBeenCalledExactlyOnceWith('request-1', 'payment-1', 'Yanlış ödemenin tam düzeltmesi', 'evrak-1');
    expect(refresh).toHaveBeenCalledOnce(); expect(screen.getByText(/özgün ödeme geçmiştedir/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  it('ödeme tarihi Türkiye takvim günü olarak gün.ay.yıl yazılır, ham değer görünmez', async () => {
    const data = source(); data.payments[0].paymentDate = '2026-11-30T21:30:00.000Z';
    vi.mocked(api.getExpensePaymentReversalOptions).mockResolvedValue(data);
    render(<ExpensePaymentReversalAction {...props} />); await open();
    expect(screen.getByRole('option', { name: /600\.00/ }).textContent).toBe('600.00 TRY — 01.12.2026');
  });
  it.each([403, 404, 409, 500])('a %s rejection is never empty or success and has no automatic retry', async status => {
    const refresh = vi.fn(); vi.mocked(api.requestExpensePaymentCorrection).mockRejectedValue(Object.assign(new Error('Kaynak reddedildi'), { status }));
    render(<ExpensePaymentReversalAction {...props} onReversed={refresh} />); await open(); confirm();
    fireEvent.click(screen.getByRole('button', { name: SEND })); await screen.findByRole('alert');
    expect(screen.queryByRole('status')).toBeNull(); expect(screen.queryByText('Bu talepte kayıtlı ödeme yok.')).toBeNull();
    expect(refresh).not.toHaveBeenCalled(); expect(api.requestExpensePaymentCorrection).toHaveBeenCalledOnce(); expect(screen.queryByRole('combobox')).toBeNull();
  });
  it('F07 K12: yetki koşulu işlemden önce yazılıdır; yetkisiz rolün reddinde sunucunun nedeni ve ne yapılacağı görünür', async () => {
    const message = 'Masraf talebini yalnız büro ortağı ya da yöneticisi iptal edebilir ve ödemesini ters kaydedebilir; kayıt değiştirilmedi. İşlemi bir ortaktan ya da yöneticiden isteyin.';
    vi.mocked(api.getExpensePaymentReversalOptions).mockRejectedValue(Object.assign(new Error('403'), { status: 403, body: { code: 'EXPENSE_CORRECTION_FORBIDDEN', message } }));
    render(<ExpensePaymentReversalAction {...props} />);
    expect(screen.getByText(/^Düzeltmeyi yalnız büro ortağı ya da yöneticisi isteyebilir\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.queryByText('Bu talepte kayıtlı ödeme yok.')).toBeNull(); expect(api.requestExpensePaymentCorrection).not.toHaveBeenCalled();
  });
  it('read refusal is an error, never an empty history', async () => {
    vi.mocked(api.getExpensePaymentReversalOptions).mockRejectedValue(new Error('Erişim reddedildi'));
    render(<ExpensePaymentReversalAction {...props} />); fireEvent.click(screen.getByRole('button')); await screen.findByRole('alert');
    expect(screen.queryByText('Bu talepte kayıtlı ödeme yok.')).toBeNull(); expect(api.requestExpensePaymentCorrection).not.toHaveBeenCalled();
  });
  it('shows an unverifiable source without an enabled command', async () => {
    const data = source(); data.payments[0] = { ...data.payments[0], eligible: false, blockedReason: 'EXPENSE_PAYMENT_REVERSAL_SOURCE_INCONSISTENT', correction: undefined } as any;
    vi.mocked(api.getExpensePaymentReversalOptions).mockResolvedValue(data);
    render(<ExpensePaymentReversalAction {...props} />); fireEvent.click(screen.getByRole('button')); await screen.findByText('600.00 TRY — Kaynak veya işlem koşulları doğrulanamadı.');
    expect(screen.queryByRole('textbox')).toBeNull(); expect(api.requestExpensePaymentCorrection).not.toHaveBeenCalled();
  });
  it('R06b A1: avansı yetmeyen ödemede açık tutar gösterilir; evrak seçilmeden gönderilemez ve onay beklerken tamamlandı denmez', async () => {
    const data = source(); data.payments[0] = { ...data.payments[0], eligible: false, blockedReason: 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE', correction: { note: 'Açık tutar: 200,00 TL.' } } as any;
    vi.mocked(api.getExpensePaymentReversalOptions).mockResolvedValue({ ...data, documents: [{ id: 'evrak-1', title: 'Sentetik dekont', createdAt: '2026-10-01T10:00:00.000Z' }] });
    vi.mocked(api.requestExpensePaymentCorrection).mockResolvedValue({ status: 'PENDING_APPROVAL', officeApprovalRequestId: 'onay-1', expenseRequestId: 'request-1',
      expensePaymentId: 'payment-1', originalAmount: '600.00', currency: 'TRY', message: 'Onay talebi oluşturuldu, yetkili onayı bekleniyor.' });
    const refresh = vi.fn(); render(<ExpensePaymentReversalAction {...props} onReversed={refresh} />); await open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Ters kaydedilecek ödeme' }), { target: { value: 'payment-1' } });
    expect(screen.getByRole('note').textContent).toContain('Açık tutar: 200,00 TL');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Yanlış ödemenin düzeltmesi' } });
    expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Dayanak evrak' }), { target: { value: 'evrak-1' } });
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(screen.getByRole('button', { name: SEND }));
    expect((await screen.findByRole('status')).textContent).toContain('Onaylanana kadar hiçbir kayıt değişmez');
    expect(api.requestExpensePaymentCorrection).toHaveBeenCalledExactlyOnceWith('request-1', 'payment-1', 'Yanlış ödemenin düzeltmesi', 'evrak-1');
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByText(/özgün ödeme geçmiştedir/)).toBeNull();
  });
  it('R06b A1: dosyada evrak yoksa neden yazılır ve gönderme kapalıdır', async () => {
    const data = source(); data.payments[0] = { ...data.payments[0], eligible: false, blockedReason: 'X', correction: { note: 'Açık' } } as any;
    vi.mocked(api.getExpensePaymentReversalOptions).mockResolvedValue({ ...data, documents: [] });
    render(<ExpensePaymentReversalAction {...props} />); await open(); fireEvent.change(screen.getByRole('combobox', { name: 'Ters kaydedilecek ödeme' }), { target: { value: 'payment-1' } });
    expect(screen.getByText(/kayıtlı evrak yok/)).toBeTruthy();
    expect((screen.getByRole('button', { name: SEND }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('retains completed acknowledgement when subsequent source refresh fails', async () => {
    const refresh = vi.fn().mockRejectedValue(new Error('read failed'));
    vi.mocked(api.requestExpensePaymentCorrection).mockResolvedValue({ ...completed(), status: 'REPLAYED' });
    render(<ExpensePaymentReversalAction {...props} onReversed={refresh} />); await open(); confirm();
    fireEvent.click(screen.getByRole('button', { name: SEND }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('güncel liste okunamadı'));
    expect(api.requestExpensePaymentCorrection).toHaveBeenCalledOnce(); expect(screen.queryByRole('alert')).toBeNull();
  });
  it.each(['case', 'request', 'actor', 'tenant'])('discards a late read after %s changes', async kind => {
    let resolve!: (value: any) => void; vi.mocked(api.getExpensePaymentReversalOptions).mockReturnValue(new Promise(done => { resolve = done; }));
    const view = render(<ExpensePaymentReversalAction {...props} />); fireEvent.click(screen.getByRole('button'));
    if (kind === 'actor') identity.user = { ...identity.user, id: 'actor-2' };
    if (kind === 'tenant') identity.tenant = { id: 'tenant-2' };
    view.rerender(<ExpensePaymentReversalAction {...props} caseId={kind === 'case' ? 'case-2' : props.caseId} expenseId={kind === 'request' ? 'request-2' : props.expenseId} />);
    await act(async () => { resolve(source()); }); expect(screen.queryByRole('combobox')).toBeNull(); expect(screen.queryByText(/600.00/)).toBeNull();
  });
  it('a late unmounted command never refreshes another screen', async () => {
    const refresh = vi.fn(); let resolve!: (value: any) => void;
    vi.mocked(api.requestExpensePaymentCorrection).mockReturnValue(new Promise(done => { resolve = done; }));
    const view = render(<ExpensePaymentReversalAction {...props} onReversed={refresh} />); await open(); confirm();
    fireEvent.click(screen.getByRole('button', { name: SEND })); view.unmount(); await act(async () => { resolve(completed()); });
    expect(refresh).not.toHaveBeenCalled();
  });
  it('rejects a mismatched successful financial acknowledgement', async () => {
    const refresh = vi.fn(); vi.mocked(api.requestExpensePaymentCorrection).mockResolvedValue({ ...completed(), currency: 'USD' });
    render(<ExpensePaymentReversalAction {...props} onReversed={refresh} />); await open(); confirm();
    fireEvent.click(screen.getByRole('button', { name: SEND })); await screen.findByRole('alert'); expect(refresh).not.toHaveBeenCalled();
  });
});
