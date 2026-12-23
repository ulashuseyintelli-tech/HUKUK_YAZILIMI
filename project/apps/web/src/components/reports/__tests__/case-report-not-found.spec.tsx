import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CaseDebtReport } from '../CaseDebtReport';
import { InterestReport } from '../InterestReport';
import { buildApiHttpError } from '@/lib/api-error';
import { api } from '@/lib/api';

/**
 * FINAL R03 K-EK-09 — kapsam dışı dosyanın raporu sunucuda var olmayan dosyayla aynı 404'ü alır. Ekran bu yanıtı genel
 * "Rapor yüklenemedi" metnine çevirmez; sunucunun iletisini yazar ve önceki raporu ekranda bırakmaz.
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn() } }));
const mocked = api as unknown as { get: ReturnType<typeof vi.fn> };

const NOT_FOUND = { statusCode: 404, message: 'Dosya bulunamadı', error: 'Not Found' };
const INTEREST = {
  caseInfo: { id: 'd1', fileNumber: 'SENTETIK-1', principalAmount: 100, currency: 'TRY' },
  interestDetails: { type: 'YASAL', rate: 9, startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-02-01T00:00:00.000Z', days: 31, calculatedAmount: 1 },
  dailyBreakdown: [],
  summary: { totalDays: 31, averageRate: 9, totalInterest: 1 },
  generatedAt: '2026-02-01T00:00:00.000Z',
};
const calculate = (id: string) => {
  fireEvent.change(screen.getByPlaceholderText('Dosya ID girin...'), { target: { value: id } });
  fireEvent.click(screen.getByRole('button', { name: /Hesapla/ }));
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Tek dosya raporları — kapsam dışı / var olmayan dosya (K-EK-09)', () => {
  it.each([
    ['Dosya Borç Raporu', CaseDebtReport, '/reports/case-debt/gizli?'],
    ['Faiz Raporu', InterestReport, '/reports/interest/gizli?'],
  ] as const)('%s: 404 iletisi olduğu gibi yazılır', async (_name, Report, path) => {
    mocked.get.mockRejectedValue(buildApiHttpError(NOT_FOUND, 404));
    render(<Report />);
    calculate('gizli');
    expect(await screen.findByText('Dosya bulunamadı')).toBeTruthy();
    expect(screen.queryByText('Rapor yüklenemedi')).toBeNull();
    expect(String(mocked.get.mock.calls[0][0]).startsWith(path)).toBe(true);
  });

  it('görünen dosyanın raporu, sonraki kapsam dışı istekte ekranda kalmaz', async () => {
    mocked.get.mockResolvedValueOnce({ data: { data: INTEREST } });
    render(<InterestReport />);
    calculate('d1');
    expect(await screen.findByText('31 gün')).toBeTruthy();
    mocked.get.mockRejectedValueOnce(buildApiHttpError(NOT_FOUND, 404));
    calculate('gizli');
    expect(await screen.findByText('Dosya bulunamadı')).toBeTruthy();
    expect(screen.queryByText('31 gün')).toBeNull();
  });
});
