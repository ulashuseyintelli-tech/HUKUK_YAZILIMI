import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api/client';
import { buildApiHttpError } from '@/lib/api-error';
import { InterestCalculator } from '../interest-calculator';

vi.mock('@/lib/api/client', () => ({ apiClient: { post: vi.fn() } }));
const post = vi.mocked(apiClient.post);

/**
 * FINAL-R03 Y-47 + K-13 — hesap `POST /interest-engine/preview` ile yapılır: oran sunucunun tablosundan okunur, yalnız
 * kullanıcının yazdığı sözleşme oranı (yüzde) gider. Ret, sunucunun yazdığı nedenle gösterilir.
 */
const RESULT = {
  segments: [
    { startDate: '2025-01-01', endDate: '2025-07-01', days: 181, annualRatePct: 24, principal: 100000, interest: 11901.37 },
    { startDate: '2025-07-01', endDate: '2026-01-01', days: 184, annualRatePct: 24, principal: 100000, interest: 12098.63 },
  ],
  estimatedInterest: 24000, currentRate: 24, days: 365, interestType: 'CONTRACTUAL',
};
const ok = (data: unknown = RESULT) => ({ data: { success: true, data } });
const date = (index: number) => document.querySelectorAll('input[type="date"]')[index] as HTMLInputElement;
const calculate = () => fireEvent.click(screen.getByRole('button', { name: 'Hesapla' }));
const page = () => (document.body.textContent ?? '').replace(/\s/g, ' ');

function open({ custom = true } = {}) {
  render(<InterestCalculator initialPrincipal={100000} initialDate="2025-01-01" />);
  fireEvent.change(date(1), { target: { value: '2026-01-01' } });
  if (custom) fireEvent.click(screen.getByRole('checkbox'));
}

beforeEach(() => { post.mockReset(); });
afterEach(() => cleanup());

describe('Faiz hesaplayıcı — sunucu sözleşmesi (Y-47)', () => {
  it('özel oranla hesap: sunucunun beklediği gövde gider, dönemler ve toplam görünür', async () => {
    post.mockResolvedValue(ok());
    open();
    calculate();
    await screen.findByText('Genel Toplam');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/interest-engine/preview', {
      principalAmount: 100000, currency: 'TRY', interestType: 'CONTRACTUAL', startDate: '2025-01-01', endDate: '2026-01-01', fixedRate: 24,
    });
    expect(page()).toContain('Toplam Faiz₺24.000,00');
    expect(page()).toContain('Genel Toplam₺124.000,00');
    expect(page()).toContain('24.00₺12.098,63₺24.000,00');
  });

  it('sonuç, hesaplandığı ana parayla kalır: sonradan değişen girdi eski faizle toplanmaz', async () => {
    post.mockResolvedValue(ok());
    open();
    calculate();
    await screen.findByText('Genel Toplam');
    fireEvent.change(screen.getByPlaceholderText('100.000'), { target: { value: '900000' } });
    expect(page()).toContain('Ana Para₺100.000,00');
    expect(page()).toContain('Genel Toplam₺124.000,00');
  });

  it('yasal / ticari faizde oran gönderilmez; sunucunun reddi nedeniyle gösterilir', async () => {
    const message = '01.01.2025 günü için yasal faiz oranı büronun oran tablosunda yok.';
    post.mockResolvedValue({ data: { success: false, error: { code: 'RATE_NOT_FOUND', message } } });
    open({ custom: false });
    calculate();
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(post.mock.calls[0][1]).toEqual({ principalAmount: 100000, currency: 'TRY', interestType: 'LEGAL_3095', startDate: '2025-01-01', endDate: '2026-01-01' });
    expect(screen.queryByText('Genel Toplam')).toBeNull();
  });

  it('yeniden hesap başarısızsa önceki sonuç ekranda kalmaz', async () => {
    post.mockResolvedValueOnce(ok());
    open();
    calculate();
    await screen.findByText('Genel Toplam');
    post.mockResolvedValueOnce({ data: { success: false, error: { code: 'RATE_NOT_FOUND', message: 'Oran yok.' } } });
    calculate();
    expect((await screen.findByRole('alert')).textContent).toBe('Oran yok.');
    expect(screen.queryByText('Genel Toplam')).toBeNull();
  });

  it.each([
    ['sunucuya ulaşılamıyor', 503, 'Faiz hesaplama servisi şu an erişilemiyor'],
    ['tanınmayan yanıt', null, 'Faiz hesaplanamadı. Tutarı, tarihleri ve oranı kontrol edin.'],
  ])('%s: hata görünür, sonuç yazılmaz', async (_ad, status, text) => {
    post.mockImplementation(async () => {
      if (status) throw buildApiHttpError({ message: 'x' }, status);
      return { data: { success: true } };
    });
    open();
    calculate();
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    expect(screen.queryByText('Genel Toplam')).toBeNull();
  });
});
