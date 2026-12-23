import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SendMessageModal } from '../SendMessageModal';

/**
 * K-EK-23 — sahte gönderimle başarı görünümü yok. Pencere gerçek bir gönderim ucuna bağlı değildir; eskiden bir saniye
 * bekleyip "Mesaj gönderildi! (Simülasyon)" diyor, dosya ekranını yeniliyor ve kapanıyordu.
 */

const network = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({
  api: new Proxy({}, { get: (_target, name) => (name === 'getMessageTemplates' ? async () => [] : network) }),
}));

const PROPS = {
  isOpen: true,
  recipientType: 'CLIENT' as const,
  recipientId: 'muvekkil-1',
  recipientName: 'Sentetik Müvekkil',
  recipientEmail: 'alici@test.invalid',
  recipientPhone: '05001112233',
  caseId: 'dosya-1',
  caseFileNumber: '2026/1',
};

beforeEach(() => {
  vi.useFakeTimers();
  network.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Mesaj Gönder penceresi', () => {
  it.each(['E-posta', 'SMS', 'WhatsApp'])('%s: gönderilmemiş ileti "gönderildi" gösterilmez; gönderimin yapılamadığı ve nereden yapılacağı baştan yazar', async (channel) => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    render(<SendMessageModal {...PROPS} onSuccess={onSuccess} onClose={onClose} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const notice = screen.getByRole('note');
    expect(notice.textContent).toMatch(/Bu pencereden ileti gönderilemez.*Müvekkiller/);

    fireEvent.click(screen.getByRole('button', { name: channel }));
    fireEvent.click(screen.getByRole('radio', { name: 'Özel Mesaj Yaz' }));
    fireEvent.change(screen.getByPlaceholderText('Mesajınızı yazın...'), { target: { value: 'Sentetik ileti' } });
    fireEvent.click(screen.getByRole('button', { name: 'Önizle' }));
    expect(screen.getByText('Sentetik ileti')).toBeTruthy();

    const send = screen.getByRole('button', { name: 'Gönder' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

    expect(alert).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/gönderildi/i);
    expect(screen.getByRole('note')).toBeTruthy();
  });
});
