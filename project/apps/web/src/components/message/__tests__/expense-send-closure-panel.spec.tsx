import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { formatDateTime } from '@/lib/utils';
import { ExpenseSendClosurePanel } from '../ExpenseSendClosurePanel';

/** F07 K2 — sonucu belirsiz masraf gönderimini gerekçeyle kapatma: neyin ve kimin kapatabileceğini sunucu söyler. */

const read = vi.hoisted(() => vi.fn());
const close = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ api: { getExpenseSendClosure: read, closeExpenseSend: close } }));

const AT = '2026-12-23T08:00:00.000Z';
const LATER = '2026-12-23T08:15:00.000Z';
const available = { notificationId: 'bildirim-1', purpose: 'REQUEST', state: 'AVAILABLE', attemptedAt: AT };
const closed = { ...available, state: 'CLOSED', closedAt: LATER, reason: 'Müvekkille konuşuldu.' };

const show = async (props: { expenseId?: string; onClosed?: () => void } = {}) => {
  const view = render(<ExpenseSendClosurePanel expenseId="talep-1" {...props} />);
  await act(async () => undefined);
  return view;
};
const button = (name: RegExp) => screen.queryByRole('button', { name }) as HTMLButtonElement | null;
const press = async (name: RegExp) => { await act(async () => { fireEvent.click(button(name)!); }); };
const writeReason = (value: string) => fireEvent.change(screen.getByLabelText('Kapatma gerekçesi (büro içi)'), { target: { value } });

beforeEach(() => { read.mockReset(); close.mockReset(); });
afterEach(cleanup);

describe('Belirsiz gönderimi kapatma paneli', () => {
  it('belirsiz gönderim yoksa hiçbir şey çizmez', async () => {
    read.mockResolvedValue({ canClose: true, sends: [] });
    const { container } = await show();
    expect(read).toHaveBeenCalledExactlyOnceWith('talep-1');
    expect(container.textContent).toBe('');
  });

  it('yetkili kişi gerekçe yazmadan kapatamaz; sonuçları onaydan önce okur, kapatınca yeni durumu görür', async () => {
    read.mockResolvedValue({ canClose: true, sends: [available] });
    close.mockResolvedValue({ canClose: true, sends: [closed] });
    const onClosed = vi.fn();
    await show({ onClosed });

    expect(screen.getByText(/Masraf e-postası/).textContent).toContain(formatDateTime(AT));
    expect(screen.getByText(/ulaşmış olabilir/)).toBeTruthy();
    expect(button(/Kapatmayı onayla/)).toBeNull();
    await press(/^Gönderimi kapat$/);
    expect(screen.getByText(/yeniden gönderilmez.*yeni iç onay ister.*iki e-posta görebilir.*geri alınamaz/)).toBeTruthy();
    expect(button(/Kapatmayı onayla/)!.disabled).toBe(true);
    writeReason('   ');
    expect(button(/Kapatmayı onayla/)!.disabled).toBe(true);
    writeReason('  Müvekkille konuşuldu. ');
    await press(/Kapatmayı onayla/);

    expect(close).toHaveBeenCalledExactlyOnceWith('talep-1', { notificationId: 'bildirim-1', reason: 'Müvekkille konuşuldu.' });
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toMatch(/^Gönderim kapatıldı; e-posta yeniden gönderilmedi\. Yeni gönderim yeni iç onay ister\.$/);
    expect(screen.getByText(/tarihinde kapatıldı/).textContent).toContain(formatDateTime(LATER));
    expect(screen.getByText(/tarihinde kapatıldı/).textContent).toMatch(/ulaşmış olabilir.*Gerekçe: Müvekkille konuşuldu\./);
    expect(button(/Gönderimi kapat/)).toBeNull();
  });

  it('vazgeçince istek gitmez ve yazılan gerekçe silinir', async () => {
    read.mockResolvedValue({ canClose: true, sends: [available] });
    await show();
    await press(/^Gönderimi kapat$/);
    writeReason('Yarım kalan gerekçe');
    await press(/Vazgeç/);
    expect(close).not.toHaveBeenCalled();
    await press(/^Gönderimi kapat$/);
    expect((screen.getByLabelText('Kapatma gerekçesi (büro içi)') as HTMLTextAreaElement).value).toBe('');
  });

  it('yetkisi olmayana düğme gösterilmez; kimin kapatabileceği yazar', async () => {
    read.mockResolvedValue({ canClose: false, sends: [available] });
    await show();
    expect(button(/kapat/i)).toBeNull();
    expect(screen.getByText(/büro ortağı ya da yöneticisi.*gerekçeyle kapatmalıdır/)).toBeTruthy();
  });

  it('sürüyor olabilecek hatırlatmada düğme yoktur; ne zaman kapatılabileceği yazar', async () => {
    read.mockResolvedValue({ canClose: true, sends: [{ ...available, purpose: 'REMINDER', state: 'SEND_IN_PROGRESS', availableAt: LATER }] });
    await show();
    expect(screen.getByText(/Hatırlatma e-postası/)).toBeTruthy();
    expect(button(/kapat/i)).toBeNull();
    expect(screen.getByText(/hâlâ gönderiliyor olabilir/).textContent).toContain(formatDateTime(LATER));
  });

  it('sunucu reddederse nedeni görünür, güncel durum yeniden okunur ve kapatılmış sayılmaz', async () => {
    read.mockResolvedValueOnce({ canClose: true, sends: [available] }).mockResolvedValueOnce({ canClose: true, sends: [] });
    const message = 'Gönderim kapatılmadı. E-posta sunucusu bu e-postayı kabul etmiş; e-posta gönderilmiş sayılır.';
    close.mockRejectedValue(Object.assign(new Error('409'), { status: 409, body: { code: 'EXPENSE_SEND_PROVIDER_ACCEPTED', message } }));
    const onClosed = vi.fn();
    await show({ onClosed });
    await press(/^Gönderimi kapat$/);
    writeReason('Gerekçe');
    await press(/Kapatmayı onayla/);

    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/ulaşmış olabilir/)).toBeNull();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it('istek sürerken ikinci tıklama yeni istek göndermez', async () => {
    let finish!: (value: unknown) => void;
    read.mockResolvedValue({ canClose: true, sends: [available] });
    close.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await show();
    await press(/^Gönderimi kapat$/);
    writeReason('Gerekçe');
    await press(/Kapatmayı onayla/);
    expect(button(/Kapatılıyor/)!.disabled).toBe(true);
    await press(/Kapatılıyor/);
    await act(async () => { finish({ canClose: true, sends: [closed] }); });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('durum okunamazsa söyler ve yeniden okutur', async () => {
    read.mockRejectedValueOnce(new Error('500')).mockResolvedValueOnce({ canClose: true, sends: [available] });
    await show();
    expect(screen.getByRole('alert').textContent).toContain('Belirsiz gönderimin durumu okunamadı.');
    await press(/Tekrar dene/);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(button(/^Gönderimi kapat$/)).toBeTruthy();
  });

  it('başka talebe geçilince önceki talebin formu ve sonucu taşınmaz', async () => {
    read.mockResolvedValue({ canClose: true, sends: [available] });
    const { rerender } = await show();
    await press(/^Gönderimi kapat$/);
    writeReason('Önceki talebin gerekçesi');
    rerender(<ExpenseSendClosurePanel expenseId="talep-2" />);
    await act(async () => undefined);
    expect(read).toHaveBeenLastCalledWith('talep-2');
    expect(screen.queryByLabelText('Kapatma gerekçesi (büro içi)')).toBeNull();
  });
});
