import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExpenseSendAction } from '../ExpenseSendAction';
import { api } from '@/lib/api';
vi.mock('@/lib/api', () => ({ api: { sendExpenseEmail: vi.fn(), getExpenseSendClosure: vi.fn(), closeExpenseSend: vi.fn() } }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('existing expense row send action', () => {
  it('requests approval for the existing row and exposes the inbox without claiming a send', async () => {
    vi.mocked(api.sendExpenseEmail).mockResolvedValue({ success: false, approvalRequired: true, approvalRequestId: 'a', approvalStatus: 'PENDING_APPROVAL', message: 'E-posta gönderilmedi; iç onay bekleniyor.' });
    render(<ExpenseSendAction expenseId="existing" status="PENDING" />);
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByRole('link', { name: /Onay Kutusu/ })).toHaveAttribute('href', '/office-approvals?view=mine');
    expect(api.sendExpenseEmail).toHaveBeenCalledExactlyOnceWith('existing'); expect(screen.getByRole('alert').textContent).toContain('gönderilmedi');
  });
  it('does not retain the previous expense response after the row identity changes', async () => {
    let complete!: (value: unknown) => void;
    vi.mocked(api.sendExpenseEmail).mockReturnValue(new Promise(resolve => { complete = resolve; }) as never);
    const view = render(<ExpenseSendAction expenseId="old" status="PENDING" />); fireEvent.click(screen.getByRole('button'));
    view.rerender(<ExpenseSendAction expenseId="new" status="PENDING" />);
    complete({ success: true, message: 'OLD EXPENSE ACCEPTED' });
    await waitFor(() => expect(screen.queryByText('OLD EXPENSE ACCEPTED')).toBeNull());
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('renders an explicit refusal and does not turn it into an empty/success result', async () => {
    vi.mocked(api.sendExpenseEmail).mockRejectedValue(Object.assign(new Error('403'), { status: 403, body: { code: 'EXPENSE_SEND_DENIED', message: 'Masraf gönderimine izin yok.' } }));
    render(<ExpenseSendAction expenseId="denied" status="PENDING" />); fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toContain('Masraf gönderimine izin yok.'); expect(screen.queryByRole('status')).toBeNull();
    expect(api.getExpenseSendClosure).not.toHaveBeenCalled();
  });
});

describe('Y-6 — gönderimden sonra satır sunucudan yeniden okunur', () => {
  const run = async (response: unknown) => {
    vi.mocked(api.sendExpenseEmail).mockImplementation(async () => { if (response instanceof Error) throw response; return response as never; });
    vi.mocked(api.getExpenseSendClosure).mockResolvedValue({ canClose: false, sends: [] } as never);
    const onSent = vi.fn();
    const view = render(<ExpenseSendAction expenseId="e1" status="PENDING" onSent={onSent} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Gönderim Onayını Kontrol Et ve Gönder' })); });
    return { onSent, view };
  };
  it('kabul edilen gönderimde bir kez yeniden okutur; yeni durum gelince sonuç satırda kalır', async () => {
    const { onSent, view } = await run({ success: true, message: 'E-posta kabul edildi.' });
    expect(onSent).toHaveBeenCalledOnce();
    view.rerender(<ExpenseSendAction expenseId="e1" status="SENT" onSent={onSent} />);
    expect(screen.getByRole('status').textContent).toContain('E-posta kabul edildi.');
    expect(onSent).toHaveBeenCalledOnce();
  });
  it('belirsiz sonuçta da yeniden okutur; başarı yazılmaz', async () => {
    const { onSent } = await run({ success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false, message: 'Doğrulanamadı.' });
    expect(onSent).toHaveBeenCalledOnce();
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('onay bekleyen ya da reddedilen istekte satır yeniden okunmaz', async () => {
    expect((await run({ success: false, approvalRequired: true, approvalRequestId: 'a', approvalStatus: 'PENDING_APPROVAL', message: 'Onay.' })).onSent).not.toHaveBeenCalled();
    cleanup();
    expect((await run(Object.assign(new Error('403'), { status: 403, body: { message: 'İzin yok.' } }))).onSent).not.toHaveBeenCalled();
  });
});

describe('F07 K2 — sonucu belirsiz gönderim masraf satırından gerekçeyle kapatılır', () => {
  const UNCERTAIN = { success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false, message: 'Gönderilip gönderilmediği doğrulanamadı.' };
  const send = (over: object = {}) => ({ notificationId: 'bildirim-1', purpose: 'REQUEST' as const, state: 'AVAILABLE' as const, attemptedAt: '2026-12-23T08:00:00.000Z', ...over });
  const closed = send({ state: 'CLOSED', closedAt: '2026-12-23T08:20:00.000Z', reason: 'Müvekkille konuşuldu.' });
  const sendButton = () => screen.getByRole('button', { name: 'Gönderim Onayını Kontrol Et ve Gönder' }) as HTMLButtonElement;
  const press = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); };
  const closeWithReason = async () => {
    await press(screen.getByRole('button', { name: 'Gönderimi kapat' }));
    fireEvent.change(screen.getByLabelText('Kapatma gerekçesi (büro içi)'), { target: { value: 'Müvekkille konuşuldu.' } });
    await press(screen.getByRole('button', { name: 'Kapatmayı onayla' }));
  };

  it('belirsiz sonuç paneli açar; kapatma e-posta göndermez, düğmeyi yeniden açar ve kapanış satırda kalır', async () => {
    vi.mocked(api.sendExpenseEmail).mockResolvedValue(UNCERTAIN);
    vi.mocked(api.getExpenseSendClosure).mockResolvedValue({ canClose: true, sends: [send()] } as never);
    vi.mocked(api.closeExpenseSend).mockResolvedValue({ canClose: true, sends: [closed] } as never);
    render(<ExpenseSendAction expenseId="talep-1" status="PENDING" />);
    expect(api.getExpenseSendClosure).not.toHaveBeenCalled();
    await press(sendButton());
    expect(screen.getByRole('alert').textContent).toContain('doğrulanamadı');
    expect(sendButton().disabled).toBe(true);

    await closeWithReason();
    expect(api.closeExpenseSend).toHaveBeenCalledExactlyOnceWith('talep-1', { notificationId: 'bildirim-1', reason: 'Müvekkille konuşuldu.' });
    expect(api.sendExpenseEmail).toHaveBeenCalledTimes(1);
    expect(sendButton().disabled).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('e-posta yeniden gönderilmedi');
    expect(screen.getByText(/tarihinde kapatıldı/).textContent).toContain('ulaşmış olabilir');
  });

  it('sayfa açıldığında sunucudaki son gönderim belirsizse panel gönderim denenmeden görünür', async () => {
    vi.mocked(api.getExpenseSendClosure).mockResolvedValue({ canClose: false, sends: [send()] } as never);
    render(<ExpenseSendAction expenseId="talep-1" status="PENDING" lastSendUncertain />);
    expect(await screen.findByText(/büro ortağı ya da yöneticisi bu gönderimi gerekçeyle kapatmalıdır/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).toBeNull();
    expect(api.sendExpenseEmail).not.toHaveBeenCalled();
  });

  it('kapatma sonrası yeni gönderim de belirsiz kalırsa yeni kayıt okunur', async () => {
    vi.mocked(api.sendExpenseEmail).mockResolvedValue(UNCERTAIN);
    vi.mocked(api.getExpenseSendClosure).mockResolvedValueOnce({ canClose: true, sends: [send()] } as never)
      .mockResolvedValue({ canClose: true, sends: [closed, send({ notificationId: 'bildirim-2' })] } as never);
    vi.mocked(api.closeExpenseSend).mockResolvedValue({ canClose: true, sends: [closed] } as never);
    render(<ExpenseSendAction expenseId="talep-1" status="PENDING" />);
    await press(sendButton());
    await closeWithReason();
    await press(sendButton());
    expect(api.getExpenseSendClosure).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Gönderimi kapat' })).toBeTruthy();
  });

  it('satır başka talebe geçince öncekinin paneli kalmaz', async () => {
    vi.mocked(api.sendExpenseEmail).mockResolvedValue(UNCERTAIN);
    vi.mocked(api.getExpenseSendClosure).mockResolvedValue({ canClose: true, sends: [send()] } as never);
    const view = render(<ExpenseSendAction expenseId="talep-1" status="PENDING" />);
    await press(sendButton());
    expect(screen.getByRole('button', { name: 'Gönderimi kapat' })).toBeTruthy();
    view.rerender(<ExpenseSendAction expenseId="talep-2" status="PENDING" />);
    expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).toBeNull();
    expect(api.getExpenseSendClosure).toHaveBeenCalledExactlyOnceWith('talep-1');
  });
});

describe('owner kararı 27.12.2026, soru 4 (satır 31) — hazır paketle açılan talep', () => {
  it('sunucunun ret nedeni satırda yazılır; başarı ya da onay gösterilmez', async () => {
    vi.mocked(api.sendExpenseEmail).mockResolvedValue({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'PACKAGE_REQUEST_SEND_DISABLED', retryable: false,
      message: 'Hazır paketle açılan masraf talebi müvekkile e-postayla gönderilemiyor; masraf e-postası gönderilmedi.', requiredInfo: [] } as never);
    render(<ExpenseSendAction expenseId="paket" status="PENDING" />);
    fireEvent.click(screen.getByRole('button', { name: 'Gönderim Onayını Kontrol Et ve Gönder' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Hazır paketle açılan masraf talebi müvekkile e-postayla gönderilemiyor');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('link', { name: /Onay Kutusu/ })).toBeNull();
  });
});
