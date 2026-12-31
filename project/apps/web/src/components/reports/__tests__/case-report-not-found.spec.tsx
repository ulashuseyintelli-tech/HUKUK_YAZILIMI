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
  fireEvent.change(screen.getByPlaceholderText('Dosya numarası girin...'), { target: { value: id } });
  fireEvent.click(screen.getByRole('button', { name: /Hesapla/ }));
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const DEBT = {
  caseInfo: { id: 'd1', fileNumber: 'SENTETIK-1', clientName: 'Sentetik', status: 'DERDEST', openDate: '2026-01-01T00:00:00.000Z' },
  debtors: [],
  claimDetails: {
    principalAmount: 100, currency: 'TRY', interestAmount: null, interestUnavailableReason: 'Faiz hesaplanamadı: oran yok.',
    interestEndDate: '2026-02-01T00:00:00.000Z', expenseAmount: 0, feeAmount: 0, attorneyFeeAmount: 0, otherAmount: 0, totalClaim: null,
  },
  collectionDetails: { totalCollected: 0, collectionCount: 0, byType: {} },
  balance: { remainingDebt: null, remainingPrincipal: 100, remainingInterest: null, remainingExpense: 0, remainingFee: 0, remainingAttorneyFee: 0 },
  calculationDate: '2026-02-01T00:00:00.000Z', generatedAt: '2026-02-01T00:00:00.000Z',
};
describe('Tek dosya raporları — faiz hesap motorundan', () => {
  it('borç raporu: hesaplanamayan faiz, toplam ve kalan borç 0 değil "Hesaplanamadı"dır; neden görünür', async () => {
    mocked.get.mockResolvedValueOnce({ data: { data: DEBT } });
    render(<CaseDebtReport />);
    calculate('d1');
    expect(await screen.findByText('Faiz hesaplanamadı: oran yok.')).toBeTruthy();
    // Faiz, Toplam Alacak, Kalan Borç, Kalan Faiz
    expect(screen.getAllByText('Hesaplanamadı')).toHaveLength(4);
  });

  it('borç raporu: öteki yan alacak ve başka para birimindeki borç görünür; hesaplanamayanın nedeni yazılır', async () => {
    mocked.get.mockResolvedValueOnce({ data: { data: {
      ...DEBT,
      claimDetails: { ...DEBT.claimDetails, interestAmount: 10, interestUnavailableReason: undefined, otherAmount: 50, totalClaim: 160 },
      balance: { remainingDebt: 160, remainingPrincipal: 100, remainingInterest: 10, remainingExpense: 0, remainingFee: 0, remainingAttorneyFee: 0, remainingOther: 40 },
      otherCurrencies: [{ currency: 'USD', totalClaim: null, remainingDebt: null, totalCollected: 5, reason: 'Oran yazılmamış.' }],
    } } });
    render(<CaseDebtReport />);
    calculate('d1');
    expect((await screen.findByTestId('case-debt-other')).textContent).toContain('50,00');
    expect(screen.getByTestId('case-debt-remaining-other').textContent).toContain('40,00');
    const usd = screen.getByTestId('case-debt-currency-USD').textContent;
    expect(usd).toContain('Hesaplanamadı');
    expect(usd).toContain('Oran yazılmamış.');
  });

  it('faiz raporu: kayıtlı takip öncesi faiz ayrıca yazılır', async () => {
    mocked.get.mockResolvedValueOnce({ data: { data: { ...INTEREST, periods: [], interestDetails: { ...INTEREST.interestDetails, calculatedAmount: 301, recordedInterest: 300 } } } });
    render(<InterestReport />);
    calculate('d1');
    expect((await screen.findByTestId('kayitli-faiz')).textContent).toContain('300,00');
  });

  it('faiz raporu: hesaplanamayan faiz ve oran 0 değil "Hesaplanamadı"dır; neden görünür', async () => {
    mocked.get.mockResolvedValueOnce({ data: { data: {
      ...INTEREST, periods: [],
      interestDetails: { ...INTEREST.interestDetails, type: null, rate: null, calculatedAmount: null, unavailableReason: 'Faiz hesaplanamadı: oran yok.' },
      summary: { totalDays: 31, averageRate: null, totalInterest: null },
    } } });
    render(<InterestReport />);
    calculate('d1');
    expect(await screen.findByText('Faiz hesaplanamadı: oran yok.')).toBeTruthy();
    expect(screen.getAllByText('Hesaplanamadı')).toHaveLength(2);
    expect(screen.queryByText(/%null|₺0,00/)).toBeNull();
  });

  it('faiz raporu: oran değişen dönemler ayrı satırda; tür kodu Türkçe yazılır', async () => {
    mocked.get.mockResolvedValueOnce({ data: { data: {
      ...INTEREST, interestDetails: { ...INTEREST.interestDetails, type: 'LEGAL_3095', rate: 28.69 },
      periods: [
        { startDate: '2026-07-01', endDate: '2026-07-31', days: 30, rate: 24, principal: 36500, interest: 720 },
        { startDate: '2026-07-31', endDate: '2026-09-30', days: 61, rate: 31, principal: 36500, interest: 1891 },
      ],
    } } });
    render(<InterestReport />);
    calculate('d1');
    const rows = await screen.findAllByTestId('faiz-donemi');
    expect(rows.map((row) => Array.from(row.children).map((c) => c.textContent))).toEqual([
      ['01.07.2026', '31.07.2026', '30', '%24', expect.stringContaining('36.500,00'), expect.stringContaining('720,00')],
      ['31.07.2026', '30.09.2026', '61', '%31', expect.stringContaining('36.500,00'), expect.stringContaining('1.891,00')],
    ]);
    expect(screen.getAllByText('Yasal Faiz').length).toBeGreaterThan(0);
  });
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
