import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api/client';
import { buildApiHttpError } from '@/lib/api-error';
import { InterestCalculator } from '../interest-calculator';

vi.mock('@/lib/api/client', () => ({ apiClient: { post: vi.fn() } }));
const post = vi.mocked(apiClient.post);

/**
 * FINAL-R03 Y-47 — sunucu hesabı `{ request, rates }` gövdesiyle ister ve sonucu `{ success, result | error }` zarfında döner.
 * Ekran düz gövde gönderip zarfı okumadığı için hep "Faiz hesaplanamadı" diyordu. Aynı gövdeyi sunucu testi
 * (`interest-engine/__tests__/operational.spec.ts`, Y-47) gerçek hesap motoruyla sabitler.
 */
const RESULT = {
  segments: [
    { periodStart: '2025-01-01', periodEnd: '2025-07-01', days: 181, rate: 0.24, segmentInterest: 11901.37 },
    { periodStart: '2025-07-01', periodEnd: '2026-01-01', days: 184, rate: 0.24, segmentInterest: 12098.63 },
  ],
  totalInterest: 24000, totalDue: 124000,
};
const ok = (result: unknown = RESULT) => ({ data: { success: true, result } });
const date = (index: number) => document.querySelectorAll('input[type="date"]')[index] as HTMLInputElement;
const calculate = () => fireEvent.click(screen.getByRole('button', { name: 'Hesapla' }));
const page = () => (document.body.textContent ?? '').replace(/\s/g, ' ');

function open({ caseId = 'case-1' as string | undefined, custom = true } = {}) {
  render(<InterestCalculator caseId={caseId} initialPrincipal={100000} initialDate="2025-01-01" />);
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
    const [url, body] = post.mock.calls[0] as [string, { rates: Array<{ createdAt: string }> }];
    expect(url).toBe('/interest-engine/calculate');
    expect(body).toEqual({
      request: {
        caseId: 'case-1',
        claimBuckets: [{ id: 'ekran-hesabi', amount: 100000, currency: 'TRY', startDate: '2025-01-01', interestType: 'CONTRACTUAL', dayCountBasis: 365, fixedRate: 0.24 }],
        asOfDate: '2026-01-01', mode: 'PREVIEW',
        options: { dayCountBasis: 365, sameDayPaymentRule: 'START_OF_DAY', roundingMode: 'HALF_UP', roundingScope: 'PER_SEGMENT', gapPolicy: 'BLOCK', claimPriorityRule: 'OLDEST_DUE_FIRST' },
      },
      rates: [{ id: 'ekran-ozel-oran', interestType: 'CONTRACTUAL', validFrom: '2025-01-01', validTo: null, annualRate: 0.24, source: 'CONTRACT', versionHash: 'ozel-oran-0.24', createdAt: expect.any(String) }],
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

  it('yasal / ticari faizde oran tablosu ekranda yoktur: oran uydurulmaz, sunucunun reddi neden ve çözümle gösterilir', async () => {
    post.mockResolvedValue({ data: { success: false, error: { code: 'UNKNOWN_ERROR', message: 'rates are required' } } });
    open({ custom: false });
    calculate();
    expect((await screen.findByRole('alert')).textContent)
      .toBe('Bu faiz türünün oranları hesaplayıcıya aktarılmıyor; faiz hesaplanmadı. "Özel Oran Kullan" ile oranı girerek hesaplayın.');
    const [, body] = post.mock.calls[0] as [string, { request: { claimBuckets: unknown[] }; rates?: unknown }];
    expect(body.request.claimBuckets).toEqual([{ id: 'ekran-hesabi', amount: 100000, currency: 'TRY', startDate: '2025-01-01', interestType: 'LEGAL_3095', dayCountBasis: 365 }]);
    expect(body.rates).toBeUndefined();
    expect(screen.queryByText('Genel Toplam')).toBeNull();
    expect(page()).not.toContain('otomatik olarak uygulanır');
  });

  it('yeniden hesap başarısızsa önceki sonuç ekranda kalmaz; iç ayrıntı gösterilmez', async () => {
    post.mockResolvedValueOnce(ok());
    open();
    calculate();
    await screen.findByText('Genel Toplam');
    post.mockResolvedValueOnce({ data: { success: false, error: { code: 'E_X', message: 'claimBuckets.0.fixedRate: too_big' } } });
    calculate();
    expect((await screen.findByRole('alert')).textContent).toBe('Faiz hesaplanamadı. Tutarı, tarihleri ve oranı kontrol edin.');
    expect(screen.queryByText('Genel Toplam')).toBeNull();
    expect(screen.queryByText(/too_big/)).toBeNull();
  });

  it.each([
    ['görünmeyen dosya', 404, 'Dosya bulunamadı'],
    ['tanınmayan yanıt', null, 'Faiz hesaplanamadı. Tutarı, tarihleri ve oranı kontrol edin.'],
  ])('%s: hata görünür, sonuç yazılmaz', async (_ad, status, text) => {
    post.mockImplementation(async () => {
      if (status) throw buildApiHttpError({ message: 'Dosya bulunamadı' }, status);
      return { data: { success: true } };
    });
    open();
    calculate();
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    expect(screen.queryByText('Genel Toplam')).toBeNull();
  });

  it('dosya yoksa uydurma dosya kimliğiyle istek gitmez; ne yapılacağı söylenir', async () => {
    render(<InterestCalculator initialPrincipal={100000} initialDate="2025-01-01" />);
    fireEvent.change(date(1), { target: { value: '2026-01-01' } });
    calculate();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Faiz hesabı bir dosya için yapılır. Hesaplayıcıyı dosya ekranından açın.'));
    expect(post).not.toHaveBeenCalled();
  });
});
